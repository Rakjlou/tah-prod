import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { listTransfers } from '../bank/transfers.ts';
import { listMovements } from '../movements/movements.ts';
import { getSetting } from '../settings/settings.ts';
import { FakeQonto } from './fake-qonto.ts';
import {
    addAdmin,
    addBand,
    addCredential,
    addMovement,
    addTransfer,
    categoryId,
    createTestApp,
    logInAs,
    type TestApp
} from './support.ts';

type Agent = Awaited<ReturnType<typeof logInAs>>;

let bank: FakeQonto;
let test: TestApp;
let admin: Agent;
let band: number;

beforeEach(async () => {
    bank = new FakeQonto();
    const qontoUrl = await bank.start();
    test = createTestApp({ qontoUrl, qontoKey: { login: 'asso', secret: 'cle' } });
    addAdmin(test.db);
    band = addBand(test.db, 'Orage').id;
    admin = await logInAs(test.app, 'admin');
});
afterEach(() => {
    test.close();
    bank.stop();
});

const send = (agent: Agent, path: string, values: Record<string, string | string[]> = {}) =>
    agent.post(path).type('form').send(values);
const refresh = () => send(admin, '/virements/actualiser');
const share = (changes: Record<string, string | string[]> = {}) => ({
    remaining: '1000',
    band: String(band),
    category: String(categoryId(test.db, 'Gig')),
    amount: '10',
    description: 'Cachet',
    ...changes
});

describe('Lecture des virements', () => {
    it('lit toutes les pages de tous les comptes', async () => {
        for (let index = 0; index < 150; index++) bank.add('principal', `p${index}`);
        bank.add('epargne', 'e');
        bank.add('principal', 'attente', { status: 'pending' });
        await refresh().expect(303);
        assert.equal(listTransfers(test.db, 'toAssign').length, 151);
        assert.match((await admin.get('/virements')).text, /151 nouveaux virements/);
    });

    it("ne relit ensuite que ce qui a changé, et n'efface aucun choix", async () => {
        const transaction = bank.add('principal', 'a');
        await refresh().expect(303);
        const { id } = listTransfers(test.db, 'toAssign')[0]!;
        await send(admin, `/virements/${id}/mettre-de-cote`).expect(303);

        const later = new Date(Date.now() + 1000).toISOString();
        Object.assign(transaction, { label: 'Nouveau nom', updated_at: later });
        bank.requests = [];
        await refresh().expect(303);
        assert.ok(bank.requests.at(-1)!.searchParams.get('updated_at_from'));
        assert.partialDeepStrictEqual(listTransfers(test.db, 'setAside'), [{ id, label: 'Nouveau nom' }]);

        // Annulé par la banque après coup
        await send(admin, `/virements/${id}/remettre`).expect(303);
        Object.assign(transaction, { status: 'reversed' });
        await refresh().expect(303);
        assert.deepEqual(listTransfers(test.db, 'toAssign'), []);
    });

    it("n'enregistre rien si une page échoue, puis reprend au même point", async () => {
        for (let index = 0; index < 150; index++) bank.add('principal', `p${index}`);
        bank.failOnPage = 2;
        const page = await refresh().expect(502);
        assert.match(page.text, /Rien n&#39;a été modifié/);
        assert.deepEqual(listTransfers(test.db, 'toAssign'), []);
        bank.failure = 429;
        assert.match((await refresh().expect(502)).text, /limite le nombre/);

        bank.failOnPage = 0;
        await refresh().expect(303);
        assert.equal(listTransfers(test.db, 'toAssign').length, 150);
    });

    it('deux demandes simultanées ne lisent la banque qu\'une fois', async () => {
        bank.add('principal', 'a');
        await Promise.all([refresh().expect(303), refresh().expect(303)]);
        assert.equal(bank.requests.filter((url) => url.pathname === '/v2/organization').length, 1);
    });

    it('une clé enregistrée dans les réglages remplace celle du serveur', async () => {
        test.db.run("INSERT INTO config (key, value) VALUES ('qonto_api_secret', 'fausse')");
        assert.match((await refresh().expect(502)).text, /refuse la clé/);
    });

    it("une nouvelle clé n'est enregistrée que si Qonto l'accepte, et n'est jamais réaffichée", async () => {
        await send(admin, '/reglages/qonto', { login: 'asso', secret: 'fausse' }).expect(502);
        assert.equal(getSetting(test.db, 'qonto_api_secret'), null);
        await send(admin, '/reglages/qonto', { login: 'asso', secret: 'cle' }).expect(303);
        assert.equal(getSetting(test.db, 'qonto_api_secret'), 'cle');
        const page = await admin.get('/reglages').expect(200);
        assert.match(page.text, /Clé actuelle : asso/);
        assert.doesNotMatch(page.text, /value="cle"/);
    });

    it("une autre clé relit tout depuis le début", async () => {
        await refresh().expect(303);
        test.db.run(`UPDATE config SET value = '{"login":"autre","at":"2026-12-29T00:00:00.000Z"}' WHERE key = 'qonto_checkpoint'`);
        bank.requests = [];
        await refresh().expect(303);
        assert.equal(bank.requests.at(-1)!.searchParams.get('updated_at_from'), null);
    });
});

describe('Page des virements', () => {
    it('est réservée aux admins', async () => {
        const id = addTransfer(test.db, 10);
        addCredential(test.db, band, 'batteur');
        const member = await logInAs(test.app, 'batteur');
        for (const path of ['/virements', `/virements/${id}`, '/virements/verification']) await member.get(path).expect(403);
        for (const path of ['actualiser', `${id}/attribuer`, `${id}/lier`, `${id}/liens/1/retirer`, `${id}/mettre-de-cote`]) {
            await send(member, `/virements/${path}`, share()).expect(403);
        }
        assert.deepEqual(listMovements(test.db, band), []);
        assert.doesNotMatch((await member.get(`/groupes/${band}/mouvements`)).text, /Virements/);
    });

    it('attribue un virement en une étape', async () => {
        const id = addTransfer(test.db, 10);
        assert.match((await admin.get('/virements')).text, /Virements \(1\)/);
        assert.match((await admin.get(`/virements/${id}`).expect(200)).text, /value="Festival des Rives, Cachet"/);
        await send(admin, `/virements/${id}/attribuer`, share()).expect(303).expect('Location', '/virements');
        assert.partialDeepStrictEqual(listMovements(test.db, band), [{ cents: 1000, validated: true, author: 'admin' }]);
        await send(admin, `/virements/${id}/attribuer`, share()).expect(409);
        assert.equal(listMovements(test.db, band).length, 1);
    });

    it('se partage entre plusieurs groupes en gardant la saisie', async () => {
        const other = addBand(test.db, 'Falaises').id;
        const id = addTransfer(test.db, 10);
        const page = await send(admin, `/virements/${id}/attribuer`, share({ amount: '6,50', action: 'ajouter' })).expect(200);
        assert.match(page.text, /Part 2/);
        assert.match(page.text, /value="6,50"/);
        assert.deepEqual(listMovements(test.db, band), []);

        const gig = String(categoryId(test.db, 'Gig'));
        const both = { band: [String(band), String(other)], category: [gig, gig], description: ['A', 'B'] };
        const refused = await send(admin, `/virements/${id}/attribuer`, share({ ...both, amount: ['6,50', '3,51'] })).expect(422);
        assert.match(refused.text, /dépasse de 0,01/);
        await send(admin, `/virements/${id}/attribuer`, share({ ...both, amount: ['6,50', '3,50'] })).expect(303);
        assert.equal(listMovements(test.db, other)[0]!.cents, 350);
    });

    it('met de côté tous les anciens virements à attribuer', async () => {
        const [old, recent, assigned] = [addTransfer(test.db, 10), addTransfer(test.db, 10), addTransfer(test.db, 10)];
        for (const id of [old, assigned]) test.db.run("UPDATE qonto_transactions SET settled_at = '2025-05-01T10:00:00Z' WHERE id = ?", id);
        await send(admin, `/virements/${assigned}/attribuer`, share()).expect(303);
        await send(admin, '/virements/mettre-de-cote', { before: 'hier' }).expect(422);
        await send(admin, '/virements/mettre-de-cote', { before: '2026-01-01' }).expect(303);
        assert.deepEqual(listTransfers(test.db, 'toAssign').map(({ id }) => id), [recent]);
        assert.deepEqual(listTransfers(test.db, 'setAside').map(({ id }) => id), [old]);
    });

    it('refuse une saisie incomplète', async () => {
        const id = addTransfer(test.db, 10);
        for (const change of [{ band: '' }, { category: '' }, { amount: '0' }, { amount: '-1' }, { description: '' }, { band: '999' }]) {
            await send(admin, `/virements/${id}/attribuer`, share(change)).expect(422);
        }
        await send(admin, `/virements/${id}/attribuer`, { remaining: '1000' }).expect(422);
        assert.deepEqual(listTransfers(test.db, 'assigned'), []);
    });

    it('lie un mouvement déjà saisi, puis retire le lien', async () => {
        const id = addTransfer(test.db, -10);
        const movement = addMovement(test.db, band);
        assert.match((await admin.get(`/virements/${id}`)).text, /Déjà saisi/);
        await send(admin, `/virements/${id}/lier`, { movement: String(movement) }).expect(303);
        const page = await admin.get(`/groupes/${band}/mouvements/${movement}`).expect(200);
        assert.match(page.text, new RegExp(`href="/virements/${id}"`));

        const link = test.db.get<{ id: number }>('SELECT id FROM qonto_transaction_links')!.id;
        await send(admin, `/virements/${id}/liens/${link}/retirer`).expect(303);
        assert.equal(listMovements(test.db, band)[0]!.validated, false);
        assert.equal(listTransfers(test.db, 'toAssign').length, 1);
    });

    it("un mouvement lié en partie ne se valide pas à la main", async () => {
        const movement = addMovement(test.db, band, { euros: 25 });
        await send(admin, `/virements/${addTransfer(test.db, -10)}/lier`, { movement: String(movement) }).expect(303);
        const url = `/groupes/${band}/mouvements/${movement}`;
        assert.match((await admin.get(url)).text, /Il reste 15,00/);
        await send(admin, `${url}/valider`).expect(409);
    });

    it("explique quoi faire sans clé API", async () => {
        const bare = createTestApp();
        try {
            addAdmin(bare.db);
            const agent = await logInAs(bare.app, 'admin');
            assert.match((await agent.get('/virements').expect(200)).text, /clé API Qonto n&#39;est pas|clé API Qonto n'est pas/);
            await send(agent, '/virements/actualiser').expect(409);
            assert.match((await agent.get('/virements/verification').expect(200)).text, /Tout est cohérent/);
        } finally {
            bare.close();
        }
    });
});
