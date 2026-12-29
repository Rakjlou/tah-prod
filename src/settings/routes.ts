import { Router, type Request } from 'express';
import type { Database } from '../db/database.ts';
import { createCategory, deleteCategory, listCategories } from '../movements/movements.ts';
import type { QontoClient } from '../qonto/client.ts';
import { UserError } from '../user-error.ts';
import { requireAdmin } from '../web/access.ts';
import { field, idParam, rawField } from '../web/forms.ts';
import { renderPage } from '../web/render.ts';
import { flash } from '../web/session.ts';
import { getInvoiceSettings, saveInvoiceSettings, VAT_EXEMPTIONS, type InvoiceSettings } from './settings.ts';

export function settingsRoutes(db: Database, qonto: QontoClient): Router {
    const router = Router();
    router.use(requireAdmin);

    router.get('/', (_req, res) => {
        renderPage(res, 'settings', {
            title: 'Réglages',
            section: 'settings',
            invoiceSettings: getInvoiceSettings(db),
            vatExemptions: VAT_EXEMPTIONS,
            qontoLogin: qonto.login,
            categories: listCategories(db)
        });
    });

    router.post('/factures', (req, res) => {
        saveInvoiceSettings(db, readInvoiceSettings(req));
        flash(req, 'success', 'Réglages enregistrés. Les factures déjà émises ne changent pas.');
        res.redirect(303, '/reglages');
    });

    router.post('/qonto', async (req, res) => {
        const login = field(req, 'login');
        const secret = rawField(req, 'secret').trim();
        if (!login || !secret) throw new UserError(422, "Indique l'identifiant et la clé secrète.");
        await qonto.changeKey({ login, secret });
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

function readInvoiceSettings(req: Request): InvoiceSettings {
    const settings: InvoiceSettings = {
        vatExemption: field(req, 'vatExemption'),
        vatMention: field(req, 'vatMention'),
        paymentDays: field(req, 'paymentDays')
    };
    if (!Object.hasOwn(VAT_EXEMPTIONS, settings.vatExemption)) throw new UserError(422, "Choisis le motif d'absence de TVA.");
    if (!settings.vatExemption && !settings.vatMention) throw new UserError(422, 'Écris la mention de TVA à imprimer.');
    if (settings.vatMention.length > 500) throw new UserError(422, 'La mention de TVA est trop longue (500 caractères au plus).');
    if (!/^\d{1,2}$/.test(settings.paymentDays)) {
        throw new UserError(422, 'Le délai de paiement doit être un nombre de jours, 99 au plus.');
    }
    return settings;
}
