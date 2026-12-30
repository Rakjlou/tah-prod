import { Router, type Request, type Response } from 'express';
import type { Database } from '../db/database.ts';
import type { DocumentStore } from '../movements/documents.ts';
import { findMovement, listCategories } from '../movements/movements.ts';
import { movementDetails } from '../movements/details.ts';
import type { QontoClient } from '../qonto/client.ts';
import { getInvoiceSettings } from '../settings/settings.ts';
import { UserError } from '../user-error.ts';
import { accountOf, bandOf, requireAdmin } from '../web/access.ts';
import { field, idParam } from '../web/forms.ts';
import { renderPage } from '../web/render.ts';
import { flash } from '../web/session.ts';
import { archivePdf } from './archive.ts';
import {
    COUNTRIES,
    duplicateForm,
    EMPTY_LINE,
    emptyForm,
    formatQuantity,
    formFrom,
    isEmail,
    MAX_LINES,
    parseForm,
    readForm,
    type InvoiceForm
} from './form.ts';
import {
    contentHash,
    createDraft,
    createInvoiceMovement,
    deleteDraft,
    getInvoice,
    lineCents,
    requireEditable,
    setPaid,
    setRequested,
    updateDraft,
    type Invoice,
    type InvoiceKey
} from './invoices.ts';
import type { QontoInvoices } from './qonto-invoices.ts';
import { refreshEinvoice, sendByEmail, sendEinvoice } from './sending.ts';

const REQUESTED = 'Demande envoyée : un admin va relire et émettre la facture.';

/**
 * Factures d'un groupe déjà ouvert par openBand, communes au groupe et à l'admin.
 * Tout ce qui parle à Qonto, ou lui sera signalé, est réservé aux admins.
 */
export function invoiceRoutes(db: Database, documents: DocumentStore, qonto: QontoClient, qontoInvoices: QontoInvoices): Router {
    const router = Router();
    const listUrl = (res: Response) => `/groupes/${bandOf(res).id}/factures`;
    const movementsUrl = (res: Response) => `/groupes/${bandOf(res).id}/mouvements`;
    const keyOf = (req: Request, res: Response): InvoiceKey => ({ bandId: bandOf(res).id, id: idParam(req, 'id') });
    const incomeCategories = () => listCategories(db).filter(({ type }) => type !== 'expense');

    // Les factures sont listées avec les mouvements
    router.get('/', (_req, res) => res.redirect(`${movementsUrl(res)}?vue=factures`));

    const showForm = (res: Response, form: InvoiceForm, invoice: Invoice | null, error: string | null = null) =>
        renderPage(res, 'invoice-form', {
            title: invoice ? 'Modifier la facture' : 'Nouveau mouvement',
            section: 'movements',
            url: listUrl(res),
            movementsUrl: movementsUrl(res),
            invoice,
            form,
            categories: incomeCategories(),
            countries: COUNTRIES,
            error
        });

    /** Enregistre le formulaire, ou le réaffiche. Renvoie l'identifiant de la facture enregistrée. */
    const save = (req: Request, res: Response, invoice: Invoice | null): number | null => {
        const form = readForm(req);
        const action = field(req, 'action');
        if (action === 'ajouter' || action === 'retirer') {
            const lines = action === 'ajouter' ? [...form.lines, EMPTY_LINE] : form.lines.slice(0, -1);
            showForm(res, { ...form, lines: lines.length > 0 ? lines.slice(0, MAX_LINES) : [EMPTY_LINE] }, invoice);
            return null;
        }
        const refuse = (message: string) => {
            res.status(422);
            showForm(res, form, invoice, message);
            return null;
        };
        const input = parseForm(form, incomeCategories());
        if (typeof input === 'string') return refuse(input);
        const wantsIssue = action === 'demander';
        if (wantsIssue && input.lines.every((line) => lineCents(line) === 0)) return refuse('Le total de la facture est à zéro.');

        const id = invoice ? invoice.id : createDraft(db, bandOf(res).id, input);
        if (invoice) updateDraft(db, invoice, input);
        if (wantsIssue) setRequested(db, { bandId: bandOf(res).id, id }, true);
        flash(req, 'success', wantsIssue ? REQUESTED : 'Brouillon enregistré.');
        return id;
    };

    router.get('/nouvelle', (_req, res) => showForm(res, emptyForm(getInvoiceSettings(db)), null));

    router.post('/', (req, res) => {
        const id = save(req, res, null);
        if (id) res.redirect(303, `${listUrl(res)}/${id}`);
    });

    router.get('/:id', (req, res) => {
        const invoice = getInvoice(db, keyOf(req, res));
        renderPage(res, 'invoice', {
            title: invoice.number ? `Facture ${invoice.number}` : 'Brouillon de facture',
            section: 'movements',
            url: listUrl(res),
            invoice,
            ...(invoice.movementId
                ? movementDetails(db, documents, findMovement(db, invoice.movementId), res)
                : { movement: null, categories: incomeCategories() }),
            movementsUrl: movementsUrl(res),
            seen: contentHash(invoice),
            formatQuantity
        });
    });

    router.get('/:id/modifier', (req, res) => {
        const invoice = getInvoice(db, keyOf(req, res));
        requireEditable(invoice);
        showForm(res, formFrom(invoice), invoice);
    });

    router.get('/:id/dupliquer', (req, res) => {
        showForm(res, duplicateForm(getInvoice(db, keyOf(req, res)), getInvoiceSettings(db)), null);
    });

    router.post('/:id', (req, res) => {
        const id = save(req, res, getInvoice(db, keyOf(req, res)));
        if (id) res.redirect(303, `${listUrl(res)}/${id}`);
    });

    /** Un groupe n'ouvre que la copie déjà gardée : seul un admin va la chercher chez Qonto. */
    const qontoFile = async (res: Response, invoice: Invoice, which: 'pdfName' | 'creditNotePdfName'): Promise<string> => {
        if (accountOf(res).isAdmin) return qontoInvoices.file(invoice, which);
        const name = invoice[which];
        if (!name) throw new UserError(503, "Ce PDF n'est pas encore disponible. Réessaie dans quelques minutes.");
        return name;
    };

    router.get('/:id/pdf', async (req, res, next) => {
        const invoice = getInvoice(db, keyOf(req, res));
        if (invoice.status === 'draft' || (invoice.status === 'cancelled' && !invoice.qontoId && !invoice.pdfName)) {
            throw new UserError(404, "Cette facture n'a pas été émise.");
        }
        const storedName = invoice.qontoId ? await qontoFile(res, invoice, 'pdfName') : await archivePdf(db, documents, invoice);
        documents.send({ filename: `${fileName(invoice)}.pdf`, storedName })(req, res, next);
    });

    router.get('/:id/avoir', async (req, res, next) => {
        const invoice = getInvoice(db, keyOf(req, res));
        if (!invoice.creditNoteId) throw new UserError(404, "Cette facture n'a pas d'avoir.");
        const storedName = await qontoFile(res, invoice, 'creditNotePdfName');
        documents.send({ filename: `Avoir ${fileName(invoice)}.pdf`, storedName })(req, res, next);
    });

    router.post('/:id/emettre', requireAdmin, async (req, res) => {
        const key = keyOf(req, res);
        const category = field(req, 'category');
        if (!category) throw new UserError(422, 'Choisis une catégorie, ou « Pas de mouvement ».');
        if (field(req, 'seen') !== contentHash(getInvoice(db, key))) {
            throw new UserError(409, "Cette facture a été modifiée depuis que tu l'as ouverte. Relis-la avant de l'émettre.");
        }
        const number = await qontoInvoices.issue(key, category === 'aucune' ? null : Number(category) || 0, accountOf(res).username);
        flash(req, 'success', `Facture ${number} émise.${category === 'aucune' ? '' : ' Son mouvement attend le paiement.'}`);
        res.redirect(303, `${listUrl(res)}/${key.id}`);
    });

    router.post('/:id/annuler', requireAdmin, async (req, res) => {
        const key = keyOf(req, res);
        await qontoInvoices.cancel(key);
        flash(req, 'success', getInvoice(db, key).creditNoteId ? 'Facture annulée par un avoir, à envoyer au client.' : 'Facture annulée.');
        res.redirect(303, `${listUrl(res)}/${key.id}`);
    });

    router.post('/:id/envoyer', requireAdmin, async (req, res) => {
        const key = keyOf(req, res);
        const recipients = field(req, 'recipients').split(/[\s,;]+/).filter(Boolean);
        const body = field(req, 'message').replace(/\r\n/g, '\n');
        if (recipients.length === 0 || recipients.length > 10 || !recipients.every(isEmail)) {
            throw new UserError(422, 'Indique une à dix adresses e-mail valides, séparées par des virgules.');
        }
        if (!body || body.length > 2000) throw new UserError(422, 'Écris un message, de 2000 caractères au plus.');
        await sendByEmail(db, qonto, key, { recipients, body });
        flash(req, 'success', `E-mail confié à Qonto pour ${recipients.join(', ')}.`);
        res.redirect(303, `${listUrl(res)}/${key.id}`);
    });

    router.post('/:id/envoi-electronique', requireAdmin, async (req, res) => {
        const key = keyOf(req, res);
        await sendEinvoice(db, qonto, key);
        flash(req, 'success', 'Facture électronique confiée à Qonto. Vérifie son suivi dans quelques minutes.');
        res.redirect(303, `${listUrl(res)}/${key.id}`);
    });

    router.post('/:id/suivi', requireAdmin, async (req, res) => {
        const key = keyOf(req, res);
        flash(req, 'success', `Facture électronique : ${await refreshEinvoice(db, qonto, key)}.`);
        res.redirect(303, `${listUrl(res)}/${key.id}`);
    });

    /** Action simple sur une facture, qui revient ensuite à sa page. */
    const act = (path: string, message: string, work: (key: InvoiceKey, req: Request, res: Response) => void) =>
        router.post(`/:id/${path}`, (req, res) => {
            const key = keyOf(req, res);
            work(key, req, res);
            flash(req, 'success', message);
            res.redirect(303, `${listUrl(res)}/${key.id}`);
        });
    act('mouvement', 'Mouvement créé, en attente du paiement.', (key, req, res) =>
        createInvoiceMovement(db, key, Number(field(req, 'category')) || 0, accountOf(res).username)
    );
    act('demander', REQUESTED, (key) => setRequested(db, key, true));
    act('ne-plus-demander', "Demande d'émission retirée.", (key) => setRequested(db, key, false));

    router.post('/:id/payee', requireAdmin, (req, res) => {
        const key = keyOf(req, res);
        setPaid(db, key, true);
        flash(req, 'success', 'Facture marquée payée.');
        res.redirect(303, `${listUrl(res)}/${key.id}`);
    });

    router.post('/:id/non-payee', requireAdmin, (req, res) => {
        const key = keyOf(req, res);
        setPaid(db, key, false);
        flash(req, 'success', 'La facture attend à nouveau son paiement.');
        res.redirect(303, `${listUrl(res)}/${key.id}`);
    });

    router.post('/:id/supprimer', (req, res) => {
        deleteDraft(db, keyOf(req, res));
        flash(req, 'success', 'Brouillon supprimé.');
        res.redirect(303, movementsUrl(res));
    });

    return router;
}

function fileName({ number }: Invoice): string {
    return number!.replace(/[^\w-]/g, '_');
}
