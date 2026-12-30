import type { RequestHandler, Response } from 'express';
import type { Account } from '../auth/accounts.ts';
import { findBand, listBands, type Band, type BandSummary } from '../bands/bands.ts';
import { countToAssign } from '../bank/transfers.ts';
import type { Database } from '../db/database.ts';
import { countRequested } from '../invoices/invoices.ts';
import { UserError } from '../user-error.ts';
import { idParam } from './forms.ts';

declare module 'express-session' {
    interface SessionData {
        /** Groupe pour lequel un admin agit. Absent : tous les groupes. */
        bandId: number;
    }
}

declare global {
    namespace Express {
        interface Locals {
            /** Groupe de la page en cours, ou dernier groupe ouvert. Null pour tous les groupes. */
            currentBand: Band | null;
            /** Groupes entre lesquels un admin peut choisir. */
            bandChoices: BandSummary[];
            /** Virements à attribuer, pour les admins. */
            transferCount: number;
            /** Factures que des groupes demandent d'émettre, pour les admins. */
            requestCount: number;
        }
    }
}

export function accountOf(res: Response): Account {
    if (!res.locals.account) throw new Error('Cette page demande une connexion');
    return res.locals.account;
}

export const requireAdmin: RequestHandler = (_req, res, next) => {
    if (!accountOf(res).isAdmin) throw new UserError(403, 'Cette page est réservée aux admins.');
    next();
};

/** Prépare le menu commun à toutes les pages. */
export function loadMenu(db: Database): RequestHandler {
    return (req, res, next) => {
        const account = accountOf(res);
        const id = account.isAdmin ? req.session.bandId : account.band?.id;
        res.locals.currentBand = (id && findBand(db, id)) || null;
        res.locals.bandChoices = account.isAdmin ? listBands(db).filter((band) => !band.archived) : [];
        res.locals.transferCount = account.isAdmin ? countToAssign(db) : 0;
        res.locals.requestCount = account.isAdmin ? countRequested(db) : 0;
        next();
    };
}

/**
 * Ouvre un groupe : un admin les ouvre tous, un groupe seulement le sien. Un
 * groupe inaccessible répond comme un groupe inexistant.
 */
export function openBand(db: Database): RequestHandler {
    return (req, res, next) => {
        const account = accountOf(res);
        const band = findBand(db, idParam(req, 'bandId'));
        if (!band || (!account.isAdmin && account.band?.id !== band.id)) {
            throw new UserError(404, "Ce groupe n'existe pas.");
        }
        res.locals.currentBand = band;
        if (account.isAdmin && req.session.bandId !== band.id) req.session.bandId = band.id;
        next();
    };
}

/** Page d'admin qui réunit tous les groupes : on n'agit plus pour l'un d'eux. */
export const openAllBands: RequestHandler = (req, res, next) => {
    requireAdmin(req, res, (error?: unknown) => {
        if (error) return next(error);
        res.locals.currentBand = null;
        delete req.session.bandId;
        next();
    });
};

/** Un groupe archivé reste consultable, mais plus rien ne s'y enregistre. */
export const refuseWritesWhenArchived: RequestHandler = (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && bandOf(res).archived) {
        throw new UserError(409, 'Ce groupe est archivé : un admin doit le rouvrir avant toute modification.');
    }
    next();
};

export function bandOf(res: Response): Band {
    if (!res.locals.currentBand) throw new Error('Cette page demande un groupe');
    return res.locals.currentBand;
}
