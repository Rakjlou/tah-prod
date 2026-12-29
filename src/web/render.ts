import type { Response } from 'express';

export interface PageData {
    title: string;
    [key: string]: unknown;
}

/** Affiche une vue de src/views dans la mise en page commune. */
export function renderPage(res: Response, view: string, data: PageData): void {
    // Les messages ne sont retirés de la session que s'ils vont être affichés
    const flash = res.req.session?.flash ?? [];
    if (flash.length > 0) delete res.req.session.flash;

    // `account` manque si la requête a été refusée avant la lecture de la session
    const locals = { ...res.locals, account: res.locals.account ?? null, ...data, flash };
    res.render(view, locals, (error, body) => {
        if (error) return res.req.next!(error);
        res.render('layout', { ...locals, body });
    });
}
