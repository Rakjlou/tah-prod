import path from 'node:path';
import express, { type Express } from 'express';
import { transferRoutes } from './bank/routes.ts';
import { QontoSync } from './bank/sync.ts';
import { accountRoutes, adminRoutes } from './auth/routes.ts';
import { bandRoutes } from './bands/routes.ts';
import { formatDay } from './dates.ts';
import type { Database } from './db/database.ts';
import { QontoInvoices } from './invoices/qonto-invoices.ts';
import { allInvoicesRoutes } from './invoices/routes.ts';
import { formatEuros } from './money.ts';
import { DocumentStore } from './movements/documents.ts';
import { signedCents } from './movements/movements.ts';
import { allMovementsRoutes } from './movements/routes.ts';
import { QontoClient, type QontoKey } from './qonto/client.ts';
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

export function createApp(options: AppOptions): { app: Express; qontoInvoices: QontoInvoices } {
    const { db, sessionDb, documentsDir, sessionSecret, sessionMaxAge, qontoKey = null, qontoUrl } = options;
    const documents = new DocumentStore(db, documentsDir);
    const qonto = new QontoClient(db, qontoKey, qontoUrl);
    const sync = new QontoSync(db, qonto);
    const qontoInvoices = new QontoInvoices(db, documents, qonto);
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
    // Une action d'admin a pu changer le paiement d'une facture : Qonto l'apprend une fois la réponse
    // envoyée. Rien de ce que fait un groupe ne déclenche un échange avec Qonto
    app.use((req, res, next) => {
        if (req.method === 'POST' && res.locals.account!.isAdmin) res.on('finish', () => void qontoInvoices.catchUp());
        next();
    });
    app.get('/', (_req, res) => {
        const { account } = res.locals;
        if (account!.isAdmin) return res.redirect('/groupes');
        if (account!.band) return res.redirect(`/groupes/${account!.band.id}/mouvements`);
        renderPage(res, 'no-access', { title: 'Tah Prod' });
    });
    app.use('/groupes', bandRoutes(db, documents, qonto, qontoInvoices));
    app.use('/mouvements', allMovementsRoutes(db));
    app.use('/factures', allInvoicesRoutes(db));
    app.use('/virements', transferRoutes(db, qonto, sync));
    app.use('/reglages', settingsRoutes(db, qonto));
    app.use('/admins', adminRoutes(db));
    app.use('/compte', accountRoutes(db));

    app.use(notFound);
    app.use(handleError);
    return { app, qontoInvoices };
}
