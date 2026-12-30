import { Router, type Request, type Response } from 'express';
import { findAccount, setPassword, type Account } from '../auth/accounts.ts';
import { generatePassword, hashPassword } from '../auth/passwords.ts';
import { audit } from '../bank/audit.ts';
import type { Database } from '../db/database.ts';
import type { DocumentStore } from '../movements/documents.ts';
import type { QontoInvoices } from '../invoices/qonto-invoices.ts';
import { invoiceRoutes } from '../invoices/routes.ts';
import { movementRoutes } from '../movements/routes.ts';
import type { QontoClient } from '../qonto/client.ts';
import { UserError } from '../user-error.ts';
import { bandOf, openAllBands, openBand, refuseWritesWhenArchived, requireAdmin } from '../web/access.ts';
import { field, idParam } from '../web/forms.ts';
import { renderPage } from '../web/render.ts';
import { flash } from '../web/session.ts';
import {
    createBand,
    createCredential,
    deleteBand,
    deleteCredential,
    hasHistory,
    listBands,
    listCredentials,
    renameBand,
    setArchived
} from './bands.ts';

export function bandRoutes(db: Database, documents: DocumentStore, qonto: QontoClient, qontoInvoices: QontoInvoices): Router {
    const router = Router();

    // Accueil des admins
    router.get('/', openAllBands, (_req, res) => {
        const bands = listBands(db);
        renderPage(res, 'bands', {
            title: 'Tous les groupes',
            section: 'bands',
            balance: bands.reduce((sum, band) => sum + band.balance, 0),
            findingCount: audit(db).length,
            active: bands.filter((band) => !band.archived),
            archived: bands.filter((band) => band.archived)
        });
    });

    router.post('/', requireAdmin, async (req, res) => {
        const name = field(req, 'name');
        const email = field(req, 'email');
        if (!name || !email.includes('@')) throw new UserError(422, "Indique le nom du groupe et son adresse e-mail.");

        const password = generatePassword();
        const id = createBand(db, name, email, await hashPassword(password));
        flash(req, 'success', `Groupe « ${name} » créé. Identifiant : ${email}. ${passwordNotice(password)}`);
        res.redirect(303, `/groupes/${id}/acces`);
    });

    // Menu « Agir pour » : l'adresse dépend du groupe choisi
    router.get('/ouvrir', requireAdmin, (req, res) => {
        const id = typeof req.query.groupe === 'string' ? Number(req.query.groupe) : 0;
        res.redirect(Number.isSafeInteger(id) && id > 0 ? `/groupes/${id}/mouvements` : '/groupes');
    });

    router.use('/:bandId/mouvements', openBand(db), refuseWritesWhenArchived, movementRoutes(db, documents));
    router.use('/:bandId/factures', openBand(db), refuseWritesWhenArchived, invoiceRoutes(db, documents, qonto, qontoInvoices));
    router.use('/:bandId/acces', openBand(db), requireAdmin, accessRoutes(db));
    return router;
}

/** Réglages d'un groupe et comptes qui y donnent accès, pour les admins. */
function accessRoutes(db: Database): Router {
    const router = Router();
    const url = (res: Response) => `/groupes/${bandOf(res).id}/acces`;

    const credentialOf = (req: Request, res: Response): Account => {
        const account = findAccount(db, 'credential', idParam(req, 'credentialId'));
        if (account?.band?.id !== bandOf(res).id) throw new UserError(404, "Cet accès n'existe pas.");
        return account;
    };
    const resetPassword = async (req: Request, account: Account) => {
        const password = generatePassword();
        setPassword(db, account, await hashPassword(password));
        flash(req, 'success', `Nouveau mot de passe pour ${account.username}. ${passwordNotice(password)}`);
    };

    router.get('/', (_req, res) => {
        const band = bandOf(res);
        const main = findAccount(db, 'user', band.userId)!;
        renderPage(res, 'band-access', {
            title: `Accès de ${band.name}`,
            section: 'access',
            url: url(res),
            band,
            username: main.username,
            credentials: listCredentials(db, band.id),
            deletable: !hasHistory(db, band.id)
        });
    });

    router.post('/nom', (req, res) => {
        const name = field(req, 'name');
        if (!name) throw new UserError(422, 'Indique le nom du groupe.');
        renameBand(db, bandOf(res).id, name);
        flash(req, 'success', 'Nom modifié.');
        res.redirect(303, url(res));
    });

    router.post('/mot-de-passe', async (req, res) => {
        await resetPassword(req, findAccount(db, 'user', bandOf(res).userId)!);
        res.redirect(303, url(res));
    });

    router.post('/comptes', async (req, res) => {
        const label = field(req, 'label');
        const username = field(req, 'username');
        if (!label || !username) throw new UserError(422, 'Indique à qui sert cet accès et son identifiant.');

        const password = generatePassword();
        createCredential(db, bandOf(res).id, { label, username, passwordHash: await hashPassword(password) });
        flash(req, 'success', `Accès créé. Identifiant : ${username}. ${passwordNotice(password)}`);
        res.redirect(303, url(res));
    });

    router.post('/comptes/:credentialId/mot-de-passe', async (req, res) => {
        await resetPassword(req, credentialOf(req, res));
        res.redirect(303, url(res));
    });

    router.post('/comptes/:credentialId/supprimer', (req, res) => {
        const account = credentialOf(req, res);
        deleteCredential(db, account.id);
        flash(req, 'success', `Accès de ${account.username} supprimé.`);
        res.redirect(303, url(res));
    });

    router.post('/archiver', (req, res) => {
        setArchived(db, bandOf(res).id, true);
        flash(req, 'success', 'Groupe archivé. Ses mouvements restent consultables.');
        res.redirect(303, '/groupes');
    });

    router.post('/rouvrir', (req, res) => {
        setArchived(db, bandOf(res).id, false);
        flash(req, 'success', 'Groupe rouvert.');
        res.redirect(303, url(res));
    });

    router.post('/supprimer', (req, res) => {
        deleteBand(db, bandOf(res));
        flash(req, 'success', `Groupe « ${bandOf(res).name} » supprimé.`);
        res.redirect(303, '/groupes');
    });

    return router;
}

function passwordNotice(password: string): string {
    return `Mot de passe : ${password} (il ne sera plus affiché).`;
}
