import type { RequestHandler } from 'express';
import { UserError } from '../user-error.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const securityHeaders: RequestHandler = (_req, res, next) => {
    res.set({
        'Content-Security-Policy':
            "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        'Referrer-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff'
    });
    next();
};

/**
 * Refuse les écritures déclenchées depuis un autre site. Les navigateurs
 * indiquent l'origine de chaque requête (Sec-Fetch-Site, ou Origin pour les plus
 * anciens), et une page ne peut pas falsifier ces en-têtes. Une requête sans
 * aucun des deux ne vient pas d'un navigateur : elle ne porte donc pas la session
 * de quelqu'un d'autre.
 */
export const rejectCrossSiteWrites: RequestHandler = (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();

    const site = req.get('sec-fetch-site');
    const origin = req.get('origin');
    const allowed = site ? site === 'same-origin' || site === 'none' : !origin || hostOf(origin) === req.get('host');

    if (!allowed) throw new UserError(403, 'Cette action doit être faite depuis Tah Prod.');
    next();
};

function hostOf(origin: string): string | null {
    return URL.canParse(origin) ? new URL(origin).host : null;
}
