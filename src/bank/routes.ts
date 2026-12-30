import { Router, type Request, type Response } from 'express';
import type { Database } from '../db/database.ts';
import { formatDay, formatInstant, isDay } from '../dates.ts';
import { eurosFromCents, formatEuros, parseEuros } from '../money.ts';
import { listCategories } from '../movements/movements.ts';
import { UserError } from '../user-error.ts';
import { accountOf, requireAdmin } from '../web/access.ts';
import { field, fieldList, idParam } from '../web/forms.ts';
import { renderPage } from '../web/render.ts';
import { flash } from '../web/session.ts';
import { audit } from './audit.ts';
import { assignTransfer, linkMovement, listCandidates, listLinks, unlink, type Share } from './matching.ts';
import type { QontoClient } from '../qonto/client.ts';
import type { QontoSync } from './sync.ts';
import { getTransfer, listTransfers, setAside, setAsideBefore, type Transfer, type TransferFilter } from './transfers.ts';

/** Une part du virement, telle que saisie. */
interface ShareForm {
    band: string;
    category: string;
    amount: string;
    description: string;
}

const VIEWS: Record<string, TransferFilter> = { '': 'toAssign', attribues: 'assigned', 'de-cote': 'setAside' };
const MAX_SHARES = 20;

export function transferRoutes(db: Database, qonto: QontoClient, sync: QontoSync): Router {
    const router = Router();
    router.use(requireAdmin);
    const plural = (count: number, one: string, many: string) => `${count} ${count > 1 ? many : one}`;
    const target = (req: Request) => getTransfer(db, idParam(req, 'id'));

    router.get('/', (req, res) => {
        const view = typeof req.query.vue === 'string' && Object.hasOwn(VIEWS, req.query.vue) ? req.query.vue : '';
        renderPage(res, 'transfers', {
            title: 'Compte Qonto',
            section: 'transfers',
            view,
            transfers: listTransfers(db, VIEWS[view]!),
            configured: qonto.configured,
            lastRun: sync.lastRun && formatInstant(sync.lastRun),
            findingCount: audit(db).length
        });
    });

    router.post('/actualiser', async (req, res) => {
        const added = await sync.run();
        flash(req, 'success', added === 0 ? 'Aucun nouveau virement.' : `${plural(added, 'nouveau virement', 'nouveaux virements')}.`);
        res.redirect(303, '/virements');
    });

    router.post('/mettre-de-cote', (req, res) => {
        const day = field(req, 'before');
        if (!isDay(day)) throw new UserError(422, 'Choisis une date.');
        const count = setAsideBefore(db, day);
        flash(req, 'success', `${plural(count, 'virement antérieur', 'virements antérieurs')} au ${formatDay(day)} mis de côté.`);
        res.redirect(303, '/virements');
    });

    router.get('/verification', (_req, res) => {
        renderPage(res, 'transfer-audit', { title: 'Points à vérifier', section: 'transfers', findings: audit(db) });
    });

    const show = (res: Response, transfer: Transfer, forms: ShareForm[], error: string | null = null) =>
        renderPage(res, 'transfer', {
            title: transfer.label,
            section: 'transfers',
            transfer,
            forms,
            error,
            links: listLinks(db, transfer),
            candidates: listCandidates(db, transfer),
            categories: listCategories(db).filter(({ type }) => type === 'both' || type === transfer.type)
        });
    const describe = ({ label, details }: Transfer) => [label, details].filter(Boolean).join(', ').slice(0, 500);

    router.get('/:id', (req, res) => {
        const transfer = target(req);
        const amount = eurosFromCents(transfer.remaining).toFixed(2).replace('.', ',');
        show(res, transfer, [{ band: '', category: '', amount, description: describe(transfer) }]);
    });

    router.post('/:id/attribuer', (req, res) => {
        const transfer = target(req);
        const forms = readShares(req);
        // Boutons qui changent le nombre de parts en gardant la saisie
        if (field(req, 'action') === 'ajouter') {
            forms.push({ band: '', category: '', amount: '', description: describe(transfer) });
            return show(res, transfer, forms.slice(0, MAX_SHARES));
        }
        if (field(req, 'action') === 'retirer') return show(res, transfer, forms.slice(0, Math.max(1, forms.length - 1)));

        const shares = parseShares(forms);
        try {
            if (typeof shares === 'string') throw new UserError(422, shares);
            assignTransfer(db, transfer.id, shares, Number(field(req, 'remaining')), accountOf(res));
        } catch (error) {
            if (!(error instanceof UserError) || error.status !== 422) throw error;
            res.status(422);
            return show(res, transfer, forms, error.message);
        }
        const { remaining } = getTransfer(db, transfer.id);
        const done = shares.length > 1 ? `${shares.length} mouvements créés et validés.` : 'Mouvement créé et validé.';
        flash(req, 'success', remaining ? `${done} Il reste ${formatEuros(remaining)} à attribuer.` : done);
        res.redirect(303, remaining ? `/virements/${transfer.id}` : '/virements');
    });

    router.post('/:id/lier', (req, res) => {
        const transfer = target(req);
        const unpaid = linkMovement(db, transfer.id, Number(field(req, 'movement')) || 0, accountOf(res));
        flash(
            req,
            'success',
            unpaid ? `Virement lié. Il reste ${formatEuros(unpaid)} à lier sur ce mouvement.` : 'Virement lié et mouvement validé.'
        );
        res.redirect(303, getTransfer(db, transfer.id).remaining ? `/virements/${transfer.id}` : '/virements');
    });

    router.post('/:id/liens/:linkId/retirer', (req, res) => {
        const transfer = target(req);
        unlink(db, transfer.id, idParam(req, 'linkId'));
        flash(req, 'success', 'Lien retiré. Le mouvement repasse en attente.');
        res.redirect(303, `/virements/${transfer.id}`);
    });

    router.post('/:id/mettre-de-cote', (req, res) => {
        setAside(db, target(req).id, true);
        flash(req, 'success', 'Virement mis de côté.');
        res.redirect(303, '/virements');
    });

    router.post('/:id/remettre', (req, res) => {
        const { id } = target(req);
        setAside(db, id, false);
        res.redirect(303, `/virements/${id}`);
    });

    return router;
}

function readShares(req: Request): ShareForm[] {
    const [bands, categories, amounts, descriptions] = ['band', 'category', 'amount', 'description'].map((name) =>
        fieldList(req, name)
    ) as [string[], string[], string[], string[]];
    return bands.slice(0, MAX_SHARES).map((band, index) => ({
        band,
        category: categories[index] ?? '',
        amount: amounts[index] ?? '',
        description: descriptions[index] ?? ''
    }));
}

/** Renvoie les parts à enregistrer, ou le message à afficher. Le reste est vérifié à l'écriture. */
function parseShares(forms: readonly ShareForm[]): Share[] | string {
    const shares: Share[] = [];
    for (const { band, category, amount, description } of forms) {
        if (!band || !category || !description) return 'Choisis le groupe et la catégorie, et garde une description.';
        if (description.length > 500) return 'La description est trop longue (500 caractères au plus).';
        const cents = parseEuros(amount);
        if (!cents) return 'Le montant doit être supérieur à zéro, avec deux décimales au plus. Exemple : 1234,50.';
        shares.push({ bandId: Number(band) || 0, categoryId: Number(category) || 0, cents, description });
    }
    return shares;
}
