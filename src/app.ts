import path from 'node:path';
import express, { type Express } from 'express';
import type { Database } from './db/database.ts';
import { handleError, notFound } from './web/errors.ts';
import { loginRoutes, requireLogin } from './web/login.ts';
import { renderPage } from './web/render.ts';
import { rejectCrossSiteWrites, securityHeaders } from './web/security.ts';
import { loadAccount, sessions } from './web/session.ts';

export interface AppOptions {
    db: Database;
    sessionDb: Database;
    sessionSecret: string;
    sessionMaxAge: number;
}

export function createApp({ db, sessionDb, sessionSecret, sessionMaxAge }: AppOptions): Express {
    const app = express();
    app.disable('x-powered-by');
    // nginx tourne sur la même machine et indique si la connexion est en HTTPS
    app.set('trust proxy', 'loopback');
    app.set('view engine', 'ejs');
    app.set('views', path.join(import.meta.dirname, 'views'));

    app.use(securityHeaders);
    app.use('/static', express.static(path.join(import.meta.dirname, 'public')));

    // Avant les sessions : l'outil de déploiement l'appelle sans se connecter
    app.get('/health', (_req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            db.get('SELECT 1 FROM users LIMIT 1');
            res.json({ status: 'ok' });
        } catch (error) {
            console.error('Base de données inaccessible :', error);
            res.status(503).json({ status: 'error' });
        }
    });

    app.use(rejectCrossSiteWrites);
    app.use(express.urlencoded({ extended: false }));
    app.use(sessions(sessionDb, sessionSecret, sessionMaxAge));
    app.use(loadAccount(db));
    app.use(loginRoutes(db));

    app.use(requireLogin);
    app.get('/', (_req, res) => renderPage(res, 'home', { title: 'Accueil' }));

    app.use(notFound);
    app.use(handleError);
    return app;
}
