import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { findAccountByUsername } from '../auth/accounts.ts';
import { findBand, listBands } from '../bands/bands.ts';
import { toDay, today } from '../dates.ts';
import {
    addAdmin,
    addBand,
    addCredential,
    addLink,
    addMovement,
    createTestApp,
    logInAs,
    PASSWORD,
    type TestApp
} from './support.ts';

type Agent = Awaited<ReturnType<typeof logInAs>>;

let test: TestApp;
let admin: Agent;

beforeEach(async () => {
    test = createTestApp();
    addAdmin(test.db);
    admin = await logInAs(test.app, 'admin');
});
afterEach(() => test.close());

const send = (agent: Agent, path: string, values: Record<string, string> = {}) =>
    agent.post(path).type('form').send(values);
const canLogIn = async (username: string, password = PASSWORD) =>
    (await request(test.app).post('/connexion').type('form').send({ username, password })).status === 303;
const shownPassword = (html: string) => /Mot de passe : (\S+)/.exec(html)![1]!;

describe('Groupes', () => {
    it('se créent avec un mot de passe affiché une seule fois', async () => {
        const created = await send(admin, '/groupes', { name: 'Orage', email: 'orage@example.org' }).expect(303);
        const page = await admin.get(created.headers.location!).expect(200);
        assert.ok(await canLogIn('orage@example.org', shownPassword(page.text)));
        assert.doesNotMatch((await admin.get(created.headers.location!)).text, /Mot de passe : /);
    });

    it('refusent un identifiant déjà pris ou une saisie incomplète', async () => {
        addCredential(test.db, addBand(test.db, 'Orage').id, 'batteur@example.org');
        await send(admin, '/groupes', { name: 'Autre', email: 'batteur@example.org' }).expect(409);
        await send(admin, '/groupes', { name: '', email: 'x@example.org' }).expect(422);
        await send(admin, '/groupes', { name: 'Autre', email: 'x' }).expect(422);
        assert.equal(listBands(test.db).length, 1);
        assert.equal(findAccountByUsername(test.db, 'x@example.org'), undefined);
    });

    it("s'archivent : consultables, mais en lecture seule jusqu'à la réouverture", async () => {
        const band = addBand(test.db, 'Orage');
        const id = addMovement(test.db, band.id);
        const member = await logInAs(test.app, 'orage@example.org');
        const movements = `/groupes/${band.id}/mouvements`;

        await send(admin, `/groupes/${band.id}/acces/archiver`).expect(303);
        assert.match((await member.get(movements).expect(200)).text, /lecture seule/);
        for (const agent of [admin, member]) await send(agent, `${movements}/${id}/supprimer`).expect(409);
        assert.doesNotMatch((await admin.get('/admins')).text, new RegExp(`<option value="${band.id}"`));

        await send(admin, `/groupes/${band.id}/acces/rouvrir`).expect(303);
        await send(member, `${movements}/${id}/supprimer`).expect(303);
    });

    it("ne se suppriment que sans historique", async () => {
        const used = addBand(test.db, 'Orage');
        const organization = addBand(test.db, 'Association');
        const mistake = addBand(test.db, 'Erreur');
        addMovement(test.db, used.id);
        test.db.run("INSERT INTO config (key, value) VALUES ('org_band_id', ?)", String(organization.id));

        await send(admin, `/groupes/${used.id}/acces/supprimer`).expect(409);
        await send(admin, `/groupes/${organization.id}/acces/supprimer`).expect(409);
        await send(admin, `/groupes/${mistake.id}/acces/supprimer`).expect(303);
        assert.deepEqual(listBands(test.db).map((band) => band.name), ['Association', 'Orage']);
        assert.equal(findAccountByUsername(test.db, 'erreur@example.org'), undefined);
    });

    it('se renomment', async () => {
        const { id } = addBand(test.db, 'Orage');
        await send(admin, `/groupes/${id}/acces/nom`, { name: 'Orages' }).expect(303);
        assert.equal(findBand(test.db, id)!.name, 'Orages');
    });
});

describe('Accès supplémentaires', () => {
    it("s'ajoutent, changent de mot de passe et se suppriment", async () => {
        const url = `/groupes/${addBand(test.db, 'Orage').id}/acces`;
        await send(admin, `${url}/comptes`, { label: 'Batteur', username: 'batteur' }).expect(303);
        const first = shownPassword((await admin.get(url)).text);
        assert.ok(await canLogIn('batteur', first));

        const { id } = findAccountByUsername(test.db, 'batteur')!;
        await send(admin, `${url}/comptes/${id}/mot-de-passe`).expect(303);
        const second = shownPassword((await admin.get(url)).text);
        assert.ok(!(await canLogIn('batteur', first)));
        assert.ok(await canLogIn('batteur', second));

        await send(admin, `${url}/comptes/${id}/supprimer`).expect(303);
        assert.ok(!(await canLogIn('batteur', second)));
    });

    it("ne se modifient pas depuis la page d'un autre groupe", async () => {
        const credential = addCredential(test.db, addBand(test.db, 'Orage').id, 'batteur');
        const other = `/groupes/${addBand(test.db, 'Falaises').id}/acces/comptes/${credential}`;
        await send(admin, `${other}/supprimer`).expect(404);
        await send(admin, `${other}/mot-de-passe`).expect(404);
        assert.ok(await canLogIn('batteur'));
    });

    it('le compte principal peut recevoir un nouveau mot de passe', async () => {
        const url = `/groupes/${addBand(test.db, 'Orage').id}/acces`;
        await send(admin, `${url}/mot-de-passe`).expect(303);
        assert.ok(!(await canLogIn('orage@example.org')));
        assert.ok(await canLogIn('orage@example.org', shownPassword((await admin.get(url)).text)));
    });
});

describe('Admins', () => {
    it("s'ajoutent et se retirent, sauf soi-même", async () => {
        await send(admin, '/admins', { username: 'court', password: 'court' }).expect(422);
        await send(admin, '/admins', { username: 'autre', password: PASSWORD }).expect(303);
        const other = await logInAs(test.app, 'autre');

        const self = findAccountByUsername(test.db, 'admin')!.id;
        await send(admin, `/admins/${self}/retirer`).expect(409);
        await send(admin, `/admins/${findAccountByUsername(test.db, 'autre')!.id}/retirer`).expect(303);
        await other.get('/groupes').expect(302);
        assert.equal(findAccountByUsername(test.db, 'autre'), undefined);
    });

    it("cités dans l'historique, perdent leurs droits sans en disparaître", async () => {
        const id = addAdmin(test.db, 'ancien');
        const movement = addMovement(test.db, addBand(test.db, 'Orage').id);
        addLink(test.db, movement, -10);
        test.db.run('UPDATE transactions SET validated_by = ?', id);
        const former = await logInAs(test.app, 'ancien');

        await send(admin, `/admins/${id}/retirer`).expect(303);
        await former.get('/groupes').expect(403);
        assert.equal(findAccountByUsername(test.db, 'ancien')!.isAdmin, false);
    });

    it("ne se retirent pas par l'identifiant d'un groupe", async () => {
        const { userId } = addBand(test.db, 'Orage');
        await send(admin, `/admins/${userId}/retirer`).expect(404);
        assert.ok(await canLogIn('orage@example.org'));
    });
});

describe('Mon compte', () => {
    it('change le mot de passe et ferme les autres sessions', async () => {
        const other = await logInAs(test.app, 'admin');
        const change = (values: Record<string, string>) =>
            send(admin, '/compte/mot-de-passe', {
                current: PASSWORD,
                password: 'un-nouveau-secret',
                confirmation: 'un-nouveau-secret',
                ...values
            });

        assert.match((await change({ current: 'faux' }).expect(422)).text, /actuel est incorrect/);
        assert.match((await change({ confirmation: 'autre' }).expect(422)).text, /différents/);
        assert.match((await change({ password: 'court', confirmation: 'court' }).expect(422)).text, /10 caractères/);
        assert.ok(await canLogIn('admin'));

        await change({}).expect(303);
        await admin.get('/compte').expect(200);
        await other.get('/compte').expect(302);
        assert.ok(await canLogIn('admin', 'un-nouveau-secret'));
    });
});

describe('Dates', () => {
    it('sont celles de la France, y compris pour les instants enregistrés par la version 1', () => {
        assert.equal(toDay('2026-12-01'), '2026-12-01');
        assert.equal(toDay('2026-12-01T23:30:00.000Z'), '2026-12-02');
        assert.equal(toDay('n\'importe quoi'), null);
        assert.equal(toDay(null), null);
        assert.equal(today(new Date('2026-06-30T22:30:00Z')), '2026-07-01');
    });
});
