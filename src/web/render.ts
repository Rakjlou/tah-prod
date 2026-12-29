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

    // Le compte et le menu manquent si la requête a été refusée avant leur lecture
    const { account = null, currentBand = null, bandChoices = [], transferCount = 0 } = res.locals;
    const locals = { section: null, ...data, account, currentBand, bandChoices, transferCount, flash };
    res.render(view, locals, (error, body) => {
        if (error) return res.req.next!(error);
        res.render('layout', { ...locals, body });
    });
}
