import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Movement } from '../movements/movements.ts';
import { getMovement, listMovements } from '../movements/movements.ts';
import {
    addAdmin,
    addBand,
    addCredential,
    addLink,
    addMovement,
    categoryId,
    createTestApp,
    logInAs,
    type TestApp
} from './support.ts';

type Agent = Awaited<ReturnType<typeof logInAs>>;

let test: TestApp;
let band: number;
let otherBand: number;
let adminId: number;
let admin: Agent;
let member: Agent;

beforeEach(async () => {
    test = createTestApp();
    adminId = addAdmin(test.db);
    band = addBand(test.db, 'Orage').id;
    otherBand = addBand(test.db, 'Falaises').id;
    addCredential(test.db, band, 'batteur');
    admin = await logInAs(test.app, 'admin');
    member = await logInAs(test.app, 'batteur');
});
afterEach(() => test.close());

const url = (id: number | string = '', bandId = band) => `/groupes/${bandId}/mouvements${id === '' ? '' : `/${id}`}`;
const read = (id: number): Movement => getMovement(test.db, band, id);
const files = () => fs.readdirSync(test.documentsDir);
const fields = (changes: Record<string, string> = {}) => ({
    type: 'expense',
    amount: '1 234,56',
    category: String(categoryId(test.db, 'Studio')),
    description: 'Répétitions',
    day: '2026-12-21',
    ...changes
});
const send = (agent: Agent, path: string, values: Record<string, string> = {}) =>
    agent.post(path).type('form').send(values);

describe('Saisie d\'un mouvement', () => {
    it('par un admin au nom du groupe, sans changer de compte', async () => {
        await admin.post(url()).field(fields()).expect(303).expect('Location', url());

        const [movement] = listMovements(test.db, band);
        assert.partialDeepStrictEqual(movement, {
            bandId: band,
            type: 'expense',
            cents: 123456,
            category: 'Studio',
            description: 'Répétitions',
            day: '2026-12-21',
            validated: false,
            author: 'admin'
        });
        const page = await member.get(url()).expect(200);
        assert.match(page.text, /saisi par admin/);
        assert.match(page.text, /-1\u202f234,56\u00a0€/);
    });

    it('par un membre du groupe, avec ses justificatifs', async () => {
        await member
            .post(url())
            .field(fields())
            .attach('documents', Buffer.from('%PDF-1'), 'reçu été 12 €.pdf')
            .attach('documents', Buffer.from('<script>'), 'page.html')
            .expect(303);

        const [movement] = listMovements(test.db, band);
        assert.equal(movement!.author, 'batteur');
        assert.equal(movement!.documentCount, 2);
        assert.equal(files().length, 2);

        const page = await member.get(url(movement!.id)).expect(200);
        assert.match(page.text, /reçu été 12 €\.pdf/);

        const pdf = await member.get(`${url(movement!.id)}/justificatifs/1`).expect(200);
        assert.equal(pdf.headers['content-type'], 'application/pdf');
        assert.match(pdf.headers['content-disposition']!, /^inline; .*re%C3%A7u%20%C3%A9t%C3%A9%2012%20%E2%82%AC\.pdf/);
        assert.equal(pdf.body.toString(), '%PDF-1');

        const html = await member.get(`${url(movement!.id)}/justificatifs/2`).expect(200);
        assert.equal(html.headers['content-type'], 'application/octet-stream', "n'est jamais interprété par le navigateur");
        assert.match(html.headers['content-disposition']!, /^attachment/);
    });

    it("refuse une saisie incorrecte sans rien garder, et réaffiche ce qui a été tapé", async () => {
        const cases: [Record<string, string>, RegExp][] = [
            [{ type: 'cadeau' }, /dépense ou d&#39;une recette/],
            [{ amount: '0' }, /supérieur à zéro/],
            [{ amount: '-5' }, /supérieur à zéro/],
            [{ amount: '1,234' }, /supérieur à zéro/],
            [{ category: '999' }, /Choisis une catégorie/],
            [{ type: 'income' }, /« Studio » ne convient pas à une recette/],
            [{ description: '  ' }, /Ajoute une description/],
            [{ day: '2026-02-30' }, /date n&#39;est pas valide/]
        ];
        for (const [change, message] of cases) {
            const page = await member
                .post(url())
                .field(fields({ description: 'Gardé', ...change }))
                .attach('documents', Buffer.from('x'), 'a.pdf')
                .expect(422);
            assert.match(page.text, message);
            if (!change.description) assert.match(page.text, /value="Gardé"/);
        }
        assert.deepEqual(listMovements(test.db, band), []);
        assert.deepEqual(files(), []);
    });

    it('limite la taille des fichiers', async () => {
        const page = await member
            .post(url())
            .field(fields())
            .attach('documents', Buffer.alloc(20 * 1024 * 1024 + 1), 'gros.pdf')
            .expect(413);
        assert.match(page.text, /15 Mo/);
        assert.deepEqual(files(), []);
        assert.deepEqual(listMovements(test.db, band), []);
    });
});

describe('Formulaire de saisie', () => {
    it('ne propose que les catégories du sens choisi', async () => {
        const expense = (await member.get(`${url()}/nouveau`).expect(200)).text;
        const income = (await member.get(`${url()}/nouveau?sens=recette`).expect(200)).text;
        assert.match(expense, />Studio</);
        assert.doesNotMatch(expense, />Music revenue</);
        assert.match(income, />Music revenue</);
        assert.doesNotMatch(income, />Studio</);
        assert.match(income, /name="type" value="income"/);
    });
});

describe('Accès aux groupes', () => {
    it("un groupe ne voit ni ne modifie rien chez un autre", async () => {
        const id = addMovement(test.db, otherBand);
        const document = test.db.run(
            "INSERT INTO transaction_documents (transaction_id, drive_file_id, filename, stored_name) VALUES (?, '', 'a.pdf', 'x')",
            id
        ).id;

        // Par l'adresse de l'autre groupe, puis par la sienne avec l'identifiant de l'autre
        for (const base of [url(id, otherBand), url(id)]) {
            await member.get(base).expect(404);
            await member.get(`${base}/justificatifs/${document}`).expect(404);
            await send(member, base, fields()).expect(404);
            await send(member, `${base}/supprimer`).expect(404);
            await send(member, `${base}/justificatifs/${document}/supprimer`).expect(404);
            await member.post(`${base}/justificatifs`).attach('documents', Buffer.from('x'), 'a.pdf').expect(404);
        }
        await member.get(url('', otherBand)).expect(404);
        await member.post(url('', otherBand)).field(fields()).expect(404);
        assert.equal(listMovements(test.db, otherBand)[0]!.description, 'Un mouvement');
        assert.deepEqual(files(), []);
    });

    it("un groupe n'a pas accès aux pages d'administration", async () => {
        const id = addMovement(test.db, band);
        for (const path of ['/groupes', '/groupes/ouvrir?groupe=1', `/groupes/${band}/acces`, '/admins']) {
            await member.get(path).expect(403);
        }
        await send(member, `${url(id)}/valider`).expect(403);
        await send(member, `${url(id)}/remettre-en-attente`).expect(403);
        await send(member, `/groupes/${band}/acces/mot-de-passe`).expect(403);
        await send(member, '/admins', { username: 'intrus', password: 'un-mot-de-passe' }).expect(403);
        assert.equal(read(id).validated, false);
    });

    it('une adresse mal formée répond 404', async () => {
        for (const path of ['/groupes/0/mouvements', '/groupes/1e0/mouvements', url('abc'), url('1.0')]) {
            await admin.get(path).expect(404);
        }
    });

    it("le menu de l'admin garde le dernier groupe ouvert", async () => {
        await admin.get(`/groupes/ouvrir?groupe=${otherBand}`).expect(302).expect('Location', url('', otherBand));
        await admin.get(url('', otherBand)).expect(200);
        const selected = new RegExp(`value="${otherBand}" selected`);
        assert.match((await admin.get('/virements').expect(200)).text, selected);
        await admin.get('/groupes/ouvrir?groupe=').expect(302).expect('Location', '/groupes');
        await admin.get('/groupes').expect(200);
        assert.doesNotMatch((await admin.get('/virements')).text, selected);
    });

    it('la vue globale réunit tous les groupes, pour les admins seulement', async () => {
        addMovement(test.db, band, { euros: 10, validated: true });
        addMovement(test.db, otherBand, { type: 'income', euros: 25.5, validated: true });
        addMovement(test.db, otherBand, { euros: 99 });
        for (const path of ['/groupes', '/mouvements']) {
            assert.match((await admin.get(path).expect(200)).text, /class="balance">15,50\u00a0€/);
            await member.get(path).expect(403);
        }
        const { text } = await admin.get('/mouvements');
        for (const id of [band, otherBand]) assert.match(text, new RegExp(`/groupes/${id}/mouvements/`));
        assert.match((await admin.get('/groupes')).text, /Mouvements en attente<\/strong><span class="tag">1</);
    });
});

describe('Validation', () => {
    it("par un admin, compte dans le solde et bloque les modifications du groupe", async () => {
        const id = addMovement(test.db, band, { euros: 0.1 });
        addMovement(test.db, band, { euros: 0.2, validated: true });
        await send(admin, `${url(id)}/valider`).expect(303);

        const row = test.db.get<{ validated_by: number }>('SELECT validated_by FROM transactions WHERE id = ?', id);
        assert.equal(row!.validated_by, adminId);
        assert.match((await member.get(url())).text, /class="balance">-0,30\u00a0€/);
        assert.match((await admin.get('/groupes')).text, /-0,30\u00a0€/);

        await send(member, url(id), fields()).expect(409);
        await send(member, `${url(id)}/supprimer`).expect(409);
        assert.doesNotMatch((await member.get(url(id))).text, /Modifier/);
        await send(admin, url(id), fields()).expect(303);
        assert.equal(read(id).cents, 123456);
        assert.equal(read(id).validated, true);

        await send(admin, `${url(id)}/remettre-en-attente`).expect(303);
        assert.equal(read(id).validated, false);
    });

    it('un membre peut ajouter un justificatif après coup, mais pas en retirer', async () => {
        const id = addMovement(test.db, band, { validated: true });
        await member.post(`${url(id)}/justificatifs`).attach('documents', Buffer.from('x'), 'a.pdf').expect(303);
        await send(member, `${url(id)}/justificatifs/1/supprimer`).expect(409);
        assert.equal(files().length, 1);
        await send(admin, `${url(id)}/justificatifs/1/supprimer`).expect(303);
        assert.equal(files().length, 0);
        assert.equal(read(id).documentCount, 0);
    });
});

describe('Mouvement lié à un virement', () => {
    let id: number;
    beforeEach(() => {
        id = addMovement(test.db, band, { euros: 30, validated: true });
        addLink(test.db, id, -30);
    });

    it('garde son montant, son sens et son état, même pour un admin', async () => {
        await send(admin, url(id), fields({ amount: '999' })).expect(409);
        await send(admin, url(id), fields({ amount: '30', type: 'income', category: String(categoryId(test.db, 'Gig')) })).expect(409);
        await send(admin, `${url(id)}/remettre-en-attente`).expect(409);
        await send(admin, `${url(id)}/supprimer`).expect(409);
        assert.partialDeepStrictEqual(read(id), { cents: 3000, type: 'expense', validated: true, description: 'Un mouvement' });
    });

    it('laisse modifier le reste, le navigateur n\'envoyant pas les champs bloqués', async () => {
        const { type: _type, amount: _amount, ...rest } = fields({ description: 'Studio, décembre' });
        await send(admin, url(id), rest).expect(303);
        assert.partialDeepStrictEqual(read(id), { cents: 3000, type: 'expense', description: 'Studio, décembre' });
    });

    it('montre le virement aux admins seulement, à la date française', async () => {
        const page = await admin.get(url(id)).expect(200);
        assert.match(page.text, /Festival des Rives/);
        assert.match(page.text, /2 déc\. 2026/);
        assert.doesNotMatch((await member.get(url(id))).text, /Festival des Rives/);
    });
});

describe('Suppression et anciens fichiers', () => {
    it('supprimer un mouvement efface ses fichiers', async () => {
        await member.post(url()).field(fields()).attach('documents', Buffer.from('x'), 'a.pdf').expect(303);
        const [movement] = listMovements(test.db, band);
        await send(member, `${url(movement!.id)}/supprimer`).expect(303);
        assert.deepEqual(listMovements(test.db, band), []);
        assert.deepEqual(files(), []);
    });

    it('un justificatif de la version 1 renvoie vers Google Drive', async () => {
        const id = addMovement(test.db, band);
        test.db.run(
            "INSERT INTO transaction_documents (transaction_id, drive_file_id, filename) VALUES (?, 'abc123', 'vieux.pdf')",
            id
        );
        assert.match((await member.get(url(id))).text, /https:\/\/drive\.google\.com\/file\/d\/abc123\/view/);
        await member.get(`${url(id)}/justificatifs/1`).expect(404);
        await send(admin, `${url(id)}/justificatifs/1/supprimer`).expect(409);
        assert.equal(read(id).documentCount, 1);
    });
});
