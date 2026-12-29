import { Router, type RequestHandler } from 'express';
import { findAccountByUsername } from '../auth/accounts.ts';
import { verifyPassword } from '../auth/passwords.ts';
import type { Database } from '../db/database.ts';
import { renderPage } from './render.ts';
import { logIn, logOut } from './session.ts';

export const requireLogin: RequestHandler = (req, res, next) => {
    if (res.locals.account) return next();
    const suite = req.method === 'GET' && req.originalUrl !== '/' ? `?suite=${encodeURIComponent(req.originalUrl)}` : '';
    res.redirect(`/connexion${suite}`);
};

export function loginRoutes(db: Database): Router {
    const router = Router();

    router.get('/connexion', (req, res) => {
        if (res.locals.account) return res.redirect('/');
        renderPage(res, 'login', { title: 'Connexion', username: '', next: localPath(req.query.suite), error: null });
    });

    router.post('/connexion', async (req, res) => {
        const username = text(req.body?.username).trim();
        const next = localPath(req.body?.suite);
        const account = findAccountByUsername(db, username);

        if (!(await verifyPassword(text(req.body?.password), account?.passwordHash))) {
            res.status(401);
            return renderPage(res, 'login', {
                title: 'Connexion',
                username,
                next,
                error: 'Identifiant ou mot de passe incorrect.'
            });
        }
        await logIn(req, account!);
        res.redirect(303, next);
    });

    router.post('/deconnexion', async (req, res) => {
        await logOut(req);
        res.redirect(303, '/connexion');
    });

    return router;
}

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

/** N'accepte qu'un chemin de ce site, pour ne pas renvoyer vers un autre après la connexion. */
function localPath(value: unknown): string {
    const base = 'http://local.invalid';
    const path = text(value);
    if (!path.startsWith('/') || !URL.canParse(path, base)) return '/';
    const url = new URL(path, base);
    return url.origin === base ? url.pathname + url.search : '/';
}
