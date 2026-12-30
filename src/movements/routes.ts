import { Router, type Request, type Response } from 'express';
import { listBands, type Band } from '../bands/bands.ts';
import type { Database } from '../db/database.ts';
import { accountOf, bandOf, openAllBands, requireAdmin } from '../web/access.ts';
import { idParam } from '../web/forms.ts';
import { renderPage } from '../web/render.ts';
import { flash } from '../web/session.ts';
import { UserError } from '../user-error.ts';
import { movementDetails } from './details.ts';
import type { DocumentStore } from './documents.ts';
import { emptyForm, formFrom, parseForm, readForm, type MovementForm } from './form.ts';
import { listEntries, type Entry } from './ledger.ts';
import {
    balance,
    canEdit,
    createMovement,
    deleteMovement,
    getMovement,
    hasFixedAmount,
    listCategories,
    unvalidateMovement,
    updateMovement,
    validateMovement,
    type Movement
} from './movements.ts';

/** Pages d'un groupe déjà ouvert par openBand, communes au groupe et à l'admin. */
export function movementRoutes(db: Database, documents: DocumentStore): Router {
    const router = Router();

    const listUrl = (res: Response) => `/groupes/${bandOf(res).id}/mouvements`;
    const urlOf = (res: Response, id: number) => `${listUrl(res)}/${id}`;
    const target = (req: Request, res: Response) => ({ bandId: bandOf(res).id, id: idParam(req, 'id') });
    const uploads = (req: Request) => (Array.isArray(req.files) ? req.files : []);

    router.get('/', (req, res) => showEntries(db, req, res, bandOf(res)));

    const showNewForm = (res: Response, form: MovementForm, error: string | null) =>
        renderPage(res, 'movement-new', {
            title: 'Nouveau mouvement',
            section: 'movements',
            movementsUrl: listUrl(res),
            categories: listCategories(db).filter(({ type }) => type === 'both' || type === form.type),
            form,
            error
        });

    router.get('/nouveau', (req, res) =>
        showNewForm(res, { ...emptyForm(), type: req.query.sens === 'recette' ? 'income' : 'expense' }, null)
    );

    router.post('/', documents.receive, (req, res) => {
        const files = uploads(req);
        let saved = false;
        try {
            const form = readForm(req);
            const input = parseForm(form, listCategories(db));
            if (typeof input === 'string') {
                res.status(422);
                return showNewForm(res, form, files.length ? `${input} Il faudra choisir à nouveau les justificatifs.` : input);
            }
            db.transaction(() => {
                const id = createMovement(db, bandOf(res).id, input, accountOf(res).username);
                documents.attach(id, files);
            });
            saved = true;
        } finally {
            if (!saved) documents.discard(files.map((file) => file.filename));
        }
        flash(req, 'success', `Mouvement enregistré pour ${bandOf(res).name}.`);
        res.redirect(303, listUrl(res));
    });

    const showMovement = (res: Response, movement: Movement, form?: MovementForm, error?: string) =>
        renderPage(res, 'movement', {
            title: movement.description,
            section: 'movements',
            movementsUrl: listUrl(res),
            ...movementDetails(db, documents, movement, res, form, error)
        });

    router.get('/:id', (req, res) => {
        const movement = getMovement(db, bandOf(res).id, idParam(req, 'id'));
        // Une facture et son mouvement n'ont qu'une page
        if (movement.invoiceId) return res.redirect(`/groupes/${movement.bandId}/factures/${movement.invoiceId}`);
        showMovement(res, movement);
    });

    router.post('/:id', (req, res) => {
        const key = target(req, res);
        const movement = getMovement(db, key.bandId, key.id);
        const form = readForm(req);
        // Champs désactivés dans la page quand le montant est fixé : le navigateur ne les envoie pas
        if (hasFixedAmount(movement)) {
            const { type, amount } = formFrom(movement);
            form.type ||= type;
            form.amount ||= amount;
        }
        const input = parseForm(form, listCategories(db), movement);
        if (typeof input === 'string') {
            res.status(422);
            return showMovement(res, movement, form, input);
        }
        updateMovement(db, key, input, accountOf(res).isAdmin);
        flash(req, 'success', 'Mouvement modifié.');
        res.redirect(303, urlOf(res, key.id));
    });

    router.post('/:id/supprimer', (req, res) => {
        documents.discard(deleteMovement(db, target(req, res), accountOf(res).isAdmin));
        flash(req, 'success', 'Mouvement supprimé.');
        res.redirect(303, listUrl(res));
    });

    router.post('/:id/valider', requireAdmin, (req, res) => {
        validateMovement(db, target(req, res), accountOf(res).userId);
        flash(req, 'success', 'Mouvement validé.');
        res.redirect(303, listUrl(res));
    });

    router.post('/:id/remettre-en-attente', requireAdmin, (req, res) => {
        const key = target(req, res);
        unvalidateMovement(db, key);
        flash(req, 'success', 'Mouvement remis en attente.');
        res.redirect(303, urlOf(res, key.id));
    });

    router.post(
        '/:id/justificatifs',
        // Vérifie le mouvement avant d'écrire quoi que ce soit sur le disque
        (req, res, next) => {
            getMovement(db, bandOf(res).id, idParam(req, 'id'));
            next();
        },
        documents.receive,
        (req, res) => {
            const { bandId, id } = target(req, res);
            const files = uploads(req);
            if (files.length === 0) throw new UserError(422, 'Choisis au moins un fichier.');
            let saved = false;
            try {
                db.transaction(() => {
                    getMovement(db, bandId, id);
                    documents.attach(id, files);
                });
                saved = true;
            } finally {
                if (!saved) documents.discard(files.map((file) => file.filename));
            }
            flash(req, 'success', files.length > 1 ? `${files.length} justificatifs ajoutés.` : 'Justificatif ajouté.');
            res.redirect(303, urlOf(res, id));
        }
    );

    router.get('/:id/justificatifs/:documentId', (req, res, next) => {
        const movement = getMovement(db, bandOf(res).id, idParam(req, 'id'));
        documents.send(documents.get(movement.id, idParam(req, 'documentId')))(req, res, next);
    });

    router.post('/:id/justificatifs/:documentId/supprimer', (req, res) => {
        const movement = getMovement(db, bandOf(res).id, idParam(req, 'id'));
        if (!canEdit(movement, accountOf(res).isAdmin)) {
            throw new UserError(409, 'Ce mouvement est validé : seul un admin peut retirer un justificatif.');
        }
        documents.remove(movement.id, idParam(req, 'documentId'));
        flash(req, 'success', 'Justificatif supprimé.');
        res.redirect(303, urlOf(res, movement.id));
    });

    return router;
}

/** Mouvements de tous les groupes, pour les admins. */
export function allMovementsRoutes(db: Database): Router {
    const router = Router();
    router.get('/', openAllBands, (req, res) => showEntries(db, req, res, null));
    return router;
}

/** Tout ce qui est en cours ou passé, factures comprises, pour un groupe ou pour tous. */
function showEntries(db: Database, req: Request, res: Response, band: Band | null): void {
    const all = listEntries(db, band?.id);
    const view = req.query.vue === 'factures' ? 'factures' : '';
    const entries = view ? all.filter(({ invoice }) => invoice) : all;
    // Pour un admin, ce qui l'attend passe avant le reste
    const toIssue = entries.filter(({ state }) => accountOf(res).isAdmin && state === 'requested');
    const sum = (some: readonly Entry[]) => some.reduce((total, { cents }) => total + cents, 0);
    renderPage(res, 'movements', {
        title: band ? band.name : 'Tous les mouvements',
        section: 'movements',
        url: band ? `/groupes/${band.id}/mouvements` : '/mouvements',
        view,
        balance: balance(all.flatMap(({ movement }) => movement ?? [])),
        unpaid: sum(all.filter(({ state }) => state === 'unpaid')),
        bandNames: band ? null : new Map(listBands(db).map(({ id, name }) => [id, name])),
        toIssue,
        open: entries.filter((entry) => entry.open && !toIssue.includes(entry)),
        done: entries.filter((entry) => !entry.open)
    });
}
