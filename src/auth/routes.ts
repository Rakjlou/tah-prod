import { Router } from 'express';
import type { Database } from '../db/database.ts';
import { UserError } from '../user-error.ts';
import { accountOf, requireAdmin } from '../web/access.ts';
import { field, idParam, newPasswordError, rawField } from '../web/forms.ts';
import { renderPage } from '../web/render.ts';
import { flash, logIn } from '../web/session.ts';
import { createAdmin, findAccount, listAdmins, removeAdmin, setPassword } from './accounts.ts';
import { hashPassword, verifyPassword } from './passwords.ts';

/** Son propre mot de passe, pour tout le monde. */
export function accountRoutes(db: Database): Router {
    const router = Router();

    router.get('/', (_req, res) => renderPage(res, 'account', { title: 'Mon compte', section: 'account', error: null }));

    router.post('/mot-de-passe', async (req, res) => {
        const account = accountOf(res);
        const password = rawField(req, 'password');

        let error = newPasswordError(password);
        if (password !== rawField(req, 'confirmation')) error = 'Les deux nouveaux mots de passe sont différents.';
        if (!(await verifyPassword(rawField(req, 'current'), account.passwordHash))) {
            error = 'Le mot de passe actuel est incorrect.';
        }
        if (error) {
            res.status(422);
            return renderPage(res, 'account', { title: 'Mon compte', section: 'account', error });
        }

        setPassword(db, account, await hashPassword(password));
        // Les autres sessions se ferment ; celle-ci continue avec le nouveau mot de passe
        await logIn(req, findAccount(db, account.kind, account.id)!);
        flash(req, 'success', 'Mot de passe modifié. Les autres appareils sont déconnectés.');
        res.redirect(303, '/compte');
    });

    return router;
}

export function adminRoutes(db: Database): Router {
    const router = Router();
    router.use(requireAdmin);

    router.get('/', (_req, res) =>
        renderPage(res, 'admins', { title: 'Admins', section: 'settings', admins: listAdmins(db) })
    );

    router.post('/', async (req, res) => {
        const username = field(req, 'username');
        const password = rawField(req, 'password');
        if (!username) throw new UserError(422, 'Indique un identifiant.');
        const error = newPasswordError(password);
        if (error) throw new UserError(422, error);

        createAdmin(db, username, await hashPassword(password));
        flash(req, 'success', `Admin « ${username} » ajouté.`);
        res.redirect(303, '/admins');
    });

    router.post('/:id/retirer', (req, res) => {
        const id = idParam(req, 'id');
        if (accountOf(res).id === id) throw new UserError(409, 'Tu ne peux pas retirer ton propre compte.');
        const admin = findAccount(db, 'user', id);
        if (!admin?.isAdmin) throw new UserError(404, "Cet admin n'existe pas.");
        removeAdmin(db, id);
        flash(req, 'success', `« ${admin.username} » n'est plus admin.`);
        res.redirect(303, '/admins');
    });

    return router;
}
