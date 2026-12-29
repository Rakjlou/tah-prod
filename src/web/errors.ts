import type { ErrorRequestHandler, RequestHandler } from 'express';
import { MulterError } from 'multer';
import { UserError } from '../user-error.ts';
import { renderPage } from './render.ts';

export const notFound: RequestHandler = () => {
    throw new UserError(404, "Cette page n'existe pas.");
};

export const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);

    const { status, message } = describe(error);
    if (status >= 500) console.error(error);
    res.status(status);
    renderPage(res, 'error', { title: `Erreur ${status}`, message });
};

function describe(error: unknown): { status: number; message: string } {
    if (error instanceof UserError) return { status: error.status, message: error.message };

    if (error instanceof MulterError) {
        return { status: 413, message: 'Envoie 5 fichiers au plus à la fois, de 15 Mo chacun au maximum.' };
    }

    // Erreurs d'Express sur une requête mal formée ou trop grosse
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
        return { status, message: "La requête n'a pas pu être lue." };
    }
    return { status: 500, message: "Une erreur est survenue. L'action n'a peut-être pas été enregistrée." };
}
