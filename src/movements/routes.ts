import { Router, type Request, type Response } from 'express';
import type { Database } from '../db/database.ts';
import { accountOf, bandOf, openAllBands, requireAdmin } from '../web/access.ts';
import { idParam } from '../web/forms.ts';
import { renderPage } from '../web/render.ts';
import { flash } from '../web/session.ts';
import { UserError } from '../user-error.ts';
import type { DocumentStore } from './documents.ts';
import { emptyForm, formFrom, parseForm, readForm, type MovementForm } from './form.ts';
import {
    balance,
    canEdit,
    createMovement,
    deleteMovement,
    getMovement,
    hasFixedAmount,
    listAllMovements,
    listCategories,
    listLinkedTransfers,
    listMovements,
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

    router.get('/', (_req, res) => {
        const movements = listMovements(db, bandOf(res).id);
        renderPage(res, 'movements', {
            title: bandOf(res).name,
            section: 'movements',
            url: listUrl(res),
            balance: balance(movements),
            pending: movements.filter((movement) => !movement.validated),
            validated: movements.filter((movement) => movement.validated)
        });
    });

    const showNewForm = (res: Response, form: MovementForm, error: string | null) =>
        renderPage(res, 'movement-new', {
            title: 'Nouveau mouvement',
            section: 'movements',
            url: listUrl(res),
            categories: listCategories(db),
            form,
            error
        });

    router.get('/nouveau', (_req, res) => showNewForm(res, emptyForm(), null));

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

    const showMovement = (res: Response, movement: Movement, form: MovementForm, error: string | null) => {
        const { isAdmin } = accountOf(res);
        renderPage(res, 'movement', {
            title: movement.description,
            section: 'movements',
            url: listUrl(res),
            movement,
            form,
            error,
            categories: listCategories(db),
            documents: documents.list(movement.id),
            transfers: isAdmin ? listLinkedTransfers(db, movement.id) : [],
            locked: hasFixedAmount(movement),
            editable: canEdit(movement, isAdmin) && !bandOf(res).archived
        });
    };

    router.get('/:id', (req, res) => {
        const movement = getMovement(db, bandOf(res).id, idParam(req, 'id'));
        showMovement(res, movement, formFrom(movement), null);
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
    router.get('/', openAllBands, (_req, res) => {
        const movements = listAllMovements(db);
        renderPage(res, 'movements', {
            title: 'Tous les mouvements',
            section: 'movements',
            url: null,
            balance: balance(movements),
            pending: movements.filter((movement) => !movement.validated),
            validated: movements.filter((movement) => movement.validated)
        });
    });
    return router;
}
