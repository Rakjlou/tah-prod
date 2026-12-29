import path from 'node:path';
import express, { type Express } from 'express';
import { QONTO_URL, type QontoKey } from './bank/qonto.ts';
import { transferRoutes } from './bank/routes.ts';
import { QontoSync } from './bank/sync.ts';
import { accountRoutes, adminRoutes } from './auth/routes.ts';
import { bandRoutes } from './bands/routes.ts';
import { formatDay } from './dates.ts';
import type { Database } from './db/database.ts';
import { allInvoicesRoutes } from './invoices/routes.ts';
import { formatEuros } from './money.ts';
import { DocumentStore } from './movements/documents.ts';
import { signedCents } from './movements/movements.ts';
import { settingsRoutes } from './settings/routes.ts';
import { loadMenu } from './web/access.ts';
import { handleError, notFound } from './web/errors.ts';
import { loginRoutes, requireLogin } from './web/login.ts';
import { renderPage } from './web/render.ts';
import { rejectCrossSiteWrites, securityHeaders } from './web/security.ts';
import { loadAccount, sessions } from './web/session.ts';

export interface AppOptions {
    db: Database;
    sessionDb: Database;
    /** Dossier des justificatifs. */
    documentsDir: string;
    sessionSecret: string;
    sessionMaxAge: number;
    qontoKey?: QontoKey | null;
    /** Remplacée par un faux serveur dans les tests. */
    qontoUrl?: string;
}

export function createApp(options: AppOptions): Express {
    const { db, sessionDb, documentsDir, sessionSecret, sessionMaxAge, qontoKey = null, qontoUrl = QONTO_URL } = options;
    const sync = new QontoSync(db, qontoKey, qontoUrl);
    const app = express();
    app.disable('x-powered-by');
    // nginx tourne sur la même machine et indique si la connexion est en HTTPS
    app.set('trust proxy', 'loopback');
    app.set('view engine', 'ejs');
    app.set('views', path.join(import.meta.dirname, 'views'));
    Object.assign(app.locals, { formatDay, formatEuros, signedCents });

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
    app.use(loadMenu(db));
    app.get('/', (_req, res) => {
        const { account } = res.locals;
        if (account!.isAdmin) return res.redirect('/virements');
        if (account!.band) return res.redirect(`/groupes/${account!.band.id}/mouvements`);
        renderPage(res, 'no-access', { title: 'Tah Prod' });
    });
    app.use('/groupes', bandRoutes(db, new DocumentStore(db, documentsDir)));
    app.use('/factures', allInvoicesRoutes(db));
    app.use('/virements', transferRoutes(db, sync));
    app.use('/reglages', settingsRoutes(db, sync));
    app.use('/admins', adminRoutes(db));
    app.use('/compte', accountRoutes(db));

    app.use(notFound);
    app.use(handleError);
    return app;
}
