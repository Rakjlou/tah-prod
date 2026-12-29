import type { Request, RequestHandler } from 'express';
import session from 'express-session';
import { findAccount, type Account, type AccountKind } from '../auth/accounts.ts';
import { passwordStamp } from '../auth/passwords.ts';
import type { Database } from '../db/database.ts';
import { SessionStore } from './session-store.ts';

export interface FlashMessage {
    kind: 'success' | 'error';
    text: string;
}

declare module 'express-session' {
    interface SessionData {
        login: { kind: AccountKind; id: number; stamp: string };
        flash: FlashMessage[];
    }
}

declare global {
    namespace Express {
        interface Locals {
            account: Account | null;
        }
    }
}

export function sessions(db: Database, secret: string, maxAge: number): RequestHandler {
    return session({
        name: 'tahprod',
        store: new SessionStore(db, maxAge),
        secret,
        resave: false,
        saveUninitialized: false,
        cookie: { maxAge, httpOnly: true, sameSite: 'lax', secure: 'auto' }
    });
}

/**
 * Relit le compte à chaque requête : un compte supprimé, ou dont les droits ou
 * le mot de passe ont changé, perd son accès aussitôt.
 */
export function loadAccount(db: Database): RequestHandler {
    return (req, res, next) => {
        const login = req.session.login;
        const account = login && findAccount(db, login.kind, login.id);
        const valid = account && passwordStamp(account.passwordHash) === login.stamp;
        if (login && !valid) delete req.session.login;
        res.locals.account = valid ? account : null;
        next();
    };
}

/** Ouvre une session neuve, pour qu'un identifiant de session connu d'avance ne serve à rien. */
export async function logIn(req: Request, account: Account): Promise<void> {
    await promisify((done) => req.session.regenerate(done));
    req.session.login = { kind: account.kind, id: account.id, stamp: passwordStamp(account.passwordHash) };
}

export async function logOut(req: Request): Promise<void> {
    await promisify((done) => req.session.destroy(done));
}

export function flash(req: Request, kind: FlashMessage['kind'], text: string): void {
    (req.session.flash ??= []).push({ kind, text });
}

function promisify(work: (done: (error?: unknown) => void) => void): Promise<void> {
    return new Promise((resolve, reject) => work((error) => (error ? reject(error) : resolve())));
}
