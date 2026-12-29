import { Router, type Request } from 'express';
import type { QontoSync } from '../bank/sync.ts';
import type { Database } from '../db/database.ts';
import { createCategory, deleteCategory, listCategories } from '../movements/movements.ts';
import { UserError } from '../user-error.ts';
import { requireAdmin } from '../web/access.ts';
import { field, idParam, rawField } from '../web/forms.ts';
import { renderPage } from '../web/render.ts';
import { flash } from '../web/session.ts';
import { getAssociation, isIban, isSiret, saveAssociation, type Association } from './settings.ts';

export function settingsRoutes(db: Database, sync: QontoSync): Router {
    const router = Router();
    router.use(requireAdmin);

    router.get('/', (_req, res) => {
        renderPage(res, 'settings', {
            title: 'Réglages',
            section: 'settings',
            association: getAssociation(db),
            qontoLogin: sync.login,
            categories: listCategories(db)
        });
    });

    router.post('/association', (req, res) => {
        saveAssociation(db, readAssociation(req));
        flash(req, 'success', 'Réglages enregistrés. Les factures déjà émises ne changent pas.');
        res.redirect(303, '/reglages');
    });

    router.post('/qonto', async (req, res) => {
        const login = field(req, 'login');
        const secret = rawField(req, 'secret').trim();
        if (!login || !secret) throw new UserError(422, "Indique l'identifiant et la clé secrète.");
        await sync.changeKey({ login, secret });
        flash(req, 'success', 'Qonto accepte cette clé, elle est enregistrée.');
        res.redirect(303, '/reglages');
    });

    router.post('/categories', (req, res) => {
        const type = field(req, 'type');
        const name = field(req, 'name');
        if (!name) throw new UserError(422, 'Indique le nom de la catégorie.');
        if (type !== 'income' && type !== 'expense' && type !== 'both') throw new UserError(422, 'Choisis le sens de la catégorie.');
        createCategory(db, name, type);
        flash(req, 'success', `Catégorie « ${name} » ajoutée.`);
        res.redirect(303, '/reglages');
    });

    router.post('/categories/:id/supprimer', (req, res) => {
        deleteCategory(db, idParam(req, 'id'));
        flash(req, 'success', 'Catégorie supprimée.');
        res.redirect(303, '/reglages');
    });

    return router;
}

function readAssociation(req: Request): Association {
    const association: Association = {
        name: field(req, 'name'),
        address: field(req, 'address'),
        siret: field(req, 'siret'),
        vatMention: field(req, 'vatMention'),
        iban: field(req, 'iban').toUpperCase(),
        bic: field(req, 'bic').toUpperCase(),
        bankName: field(req, 'bankName'),
        footer: field(req, 'footer'),
        invoicePrefix: field(req, 'invoicePrefix'),
        paymentDelayDays: field(req, 'paymentDelayDays'),
        latePenaltyRate: field(req, 'latePenaltyRate')
    };
    if (association.siret && !isSiret(association.siret)) throw new UserError(422, 'Un SIRET compte 14 chiffres.');
    if (association.iban && !isIban(association.iban)) throw new UserError(422, "Cet IBAN n'est pas valide : vérifie la saisie.");
    if (!/^[A-Za-z0-9-]{1,20}$/.test(association.invoicePrefix)) {
        throw new UserError(422, 'Le début des numéros de facture ne peut contenir que des lettres, des chiffres et des tirets.');
    }
    if (!/^\d{1,2}$/.test(association.paymentDelayDays)) throw new UserError(422, 'Le délai de paiement doit être un nombre de jours, 99 au plus.');
    return association;
}
