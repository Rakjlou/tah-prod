import { Router, type Request, type Response } from 'express';
import type { Database } from '../db/database.ts';
import type { DocumentStore } from '../movements/documents.ts';
import { findMovement, listCategories } from '../movements/movements.ts';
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
    MAX_LINES,
    parseForm,
    readForm,
    type InvoiceForm
} from './form.ts';
import {
    createDraft,
    createInvoiceMovement,
    deleteDraft,
    getInvoice,
    listAllInvoices,
    listInvoices,
    requireEditable,
    setPaid,
    updateDraft,
    type Invoice,
    type InvoiceKey
} from './invoices.ts';
import type { QontoInvoices } from './qonto-invoices.ts';

/** Factures d'un groupe déjà ouvert par openBand, communes au groupe et à l'admin. */
export function invoiceRoutes(db: Database, documents: DocumentStore, qontoInvoices: QontoInvoices): Router {
    const router = Router();
    const listUrl = (res: Response) => `/groupes/${bandOf(res).id}/factures`;
    const keyOf = (req: Request, res: Response): InvoiceKey => ({ bandId: bandOf(res).id, id: idParam(req, 'id') });
    const incomeCategories = () => listCategories(db).filter(({ type }) => type !== 'expense');

    router.get('/', (_req, res) => {
        renderPage(res, 'invoices', {
            title: `Factures de ${bandOf(res).name}`,
            section: 'invoices',
            url: listUrl(res),
            invoices: listInvoices(db, bandOf(res).id)
        });
    });

    const showForm = (res: Response, form: InvoiceForm, invoice: Invoice | null, error: string | null = null) =>
        renderPage(res, 'invoice-form', {
            title: invoice ? 'Modifier la facture' : 'Nouvelle facture',
            section: 'invoices',
            url: listUrl(res),
            invoice,
            form,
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
        const input = parseForm(form);
        if (typeof input === 'string') {
            res.status(422);
            showForm(res, form, invoice, input);
            return null;
        }
        if (!invoice) return createDraft(db, bandOf(res).id, input);
        updateDraft(db, invoice, input);
        return invoice.id;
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
            section: 'invoices',
            url: listUrl(res),
            invoice,
            movement: invoice.movementId ? findMovement(db, invoice.movementId) : null,
            categories: incomeCategories(),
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

    router.get('/:id/pdf', async (req, res, next) => {
        const invoice = getInvoice(db, keyOf(req, res));
        if (invoice.status === 'draft' || (invoice.status === 'cancelled' && !invoice.qontoId && !invoice.pdfName)) {
            throw new UserError(404, "Cette facture n'a pas été émise.");
        }
        const storedName = invoice.qontoId
            ? await qontoInvoices.file(invoice, 'pdfName')
            : await archivePdf(db, documents, invoice);
        documents.send({ filename: `${fileName(invoice)}.pdf`, storedName })(req, res, next);
    });

    router.get('/:id/avoir', async (req, res, next) => {
        const invoice = getInvoice(db, keyOf(req, res));
        if (!invoice.creditNoteId) throw new UserError(404, "Cette facture n'a pas d'avoir.");
        const storedName = await qontoInvoices.file(invoice, 'creditNotePdfName');
        documents.send({ filename: `Avoir ${fileName(invoice)}.pdf`, storedName })(req, res, next);
    });

    router.post('/:id/emettre', async (req, res) => {
        const key = keyOf(req, res);
        const category = field(req, 'category');
        if (!category) throw new UserError(422, 'Choisis une catégorie, ou « Pas de mouvement ».');
        const number = await qontoInvoices.issue(key, category === 'aucune' ? null : Number(category) || 0, accountOf(res).username);
        flash(req, 'success', `Facture ${number} émise.${category === 'aucune' ? '' : ' Son mouvement attend le paiement.'}`);
        res.redirect(303, `${listUrl(res)}/${key.id}`);
    });

    router.post('/:id/annuler', async (req, res) => {
        const key = keyOf(req, res);
        await qontoInvoices.cancel(key);
        flash(req, 'success', getInvoice(db, key).creditNoteId ? 'Facture annulée par un avoir, à envoyer au client.' : 'Facture annulée.');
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
    act('payee', 'Facture marquée payée.', (key) => setPaid(db, key, true));

    router.post('/:id/non-payee', requireAdmin, (req, res) => {
        const key = keyOf(req, res);
        setPaid(db, key, false);
        flash(req, 'success', 'La facture attend à nouveau son paiement.');
        res.redirect(303, `${listUrl(res)}/${key.id}`);
    });

    router.post('/:id/supprimer', (req, res) => {
        deleteDraft(db, keyOf(req, res));
        flash(req, 'success', 'Brouillon supprimé.');
        res.redirect(303, listUrl(res));
    });

    return router;
}

function fileName({ number }: Invoice): string {
    return number!.replace(/[^\w-]/g, '_');
}

/** Factures de tous les groupes, pour les admins. */
export function allInvoicesRoutes(db: Database): Router {
    const router = Router();
    router.get('/', requireAdmin, (_req, res) => {
        renderPage(res, 'all-invoices', { title: 'Toutes les factures', section: 'bands', invoices: listAllInvoices(db) });
    });
    return router;
}
