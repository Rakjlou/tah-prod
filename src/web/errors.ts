import type { ErrorRequestHandler, RequestHandler } from 'express';
import { renderPage } from './render.ts';

/** Erreur dont le message est destiné à la personne qui utilise le site. */
export class HttpError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

export const notFound: RequestHandler = () => {
    throw new HttpError(404, "Cette page n'existe pas.");
};

export const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);

    const { status, message } = describe(error);
    if (status >= 500) console.error(error);
    res.status(status);
    renderPage(res, 'error', { title: `Erreur ${status}`, message });
};

function describe(error: unknown): { status: number; message: string } {
    if (error instanceof HttpError) return { status: error.status, message: error.message };

    // Erreurs d'Express sur une requête mal formée ou trop grosse
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
        return { status, message: "La requête n'a pas pu être lue." };
    }
    return { status: 500, message: "Une erreur est survenue. L'action n'a peut-être pas été enregistrée." };
}
