import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as fc from 'fast-check';
import { linkMovement, unlink } from '../bank/matching.ts';
import { today } from '../dates.ts';
import { archiveIssued } from '../invoices/archive.ts';
import { formatQuantity, parseQuantity } from '../invoices/form.ts';
import { getInvoice, lineCents, listInvoices, type Invoice } from '../invoices/invoices.ts';
import { printable } from '../invoices/pdf.ts';
import { DocumentStore } from '../movements/documents.ts';
import { findMovement, listMovements } from '../movements/movements.ts';
import { getAssociation, isIban, setSetting } from '../settings/settings.ts';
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

let test: TestApp;
let band: number;
let adminId: number;
let admin: Agent;
let member: Agent;
const year = today().slice(0, 4);

beforeEach(async () => {
    test = createTestApp();
    adminId = addAdmin(test.db);
    band = addBand(test.db, 'Orage').id;
    addCredential(test.db, band, 'batteur');
    setSetting(test.db, 'association_name', 'Association Test');
    setSetting(test.db, 'association_address', '1 rue des Essais\n75000 Paris');
    admin = await logInAs(test.app, 'admin');
    member = await logInAs(test.app, 'batteur');
});
afterEach(() => test.close());

const url = (id: number | string = '', bandId = band) => `/groupes/${bandId}/factures${id === '' ? '' : `/${id}`}`;
const send = (agent: Agent, path: string, values: Record<string, string | string[]> = {}) =>
    agent.post(path).type('form').send(values);
const fields = (changes: Record<string, string | string[]> = {}) => ({
    clientName: 'Mairie des Rives',
    clientAddress: '2 place du Marché\n13000 Marseille',
    description: ['Concert', 'Déplacement'],
    quantity: ['1', '2,5'],
    unitPrice: ['850', '0,33'],
    ...changes
});
const draft = async (agent = member, changes = {}): Promise<number> => {
    const response = await send(agent, url(), fields(changes)).expect(303);
    return Number(response.headers.location!.split('/').at(-1));
};
const read = (id: number): Invoice => getInvoice(test.db, { bandId: band, id });
const issue = (id: number, category = String(categoryId(test.db, 'Gig')), agent = member) =>
    send(agent, `${url(id)}/emettre`, { category });
const issued = async (category?: string) => {
    const id = await draft();
    await issue(id, category).expect(303);
    return id;
};
const actor = () => ({ userId: adminId, username: 'admin' });
const pdf = async (id: number) => {
    const response = await member.get(`${url(id)}/pdf`).buffer(true).parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
    }).expect(200);
    assert.equal(response.headers['content-type'], 'application/pdf');
    return response.body as Buffer;
};

describe('Brouillon de facture', () => {
    it('se crée sans numéro, avec un total exact au centime', async () => {
        const invoice = read(await draft());
        assert.partialDeepStrictEqual(invoice, { number: null, status: 'draft', cents: 85083, movementId: null });
        assert.deepEqual(invoice.lines.map((line) => line.cents), [85000, 83]);
    });

    it('se modifie et se supprime', async () => {
        const id = await draft();
        await send(member, url(id), fields({ description: 'Concert', quantity: '1', unitPrice: '900' })).expect(303);
        assert.equal(read(id).cents, 90000);
        assert.match((await member.get(`${url(id)}/modifier`)).text, /value="900,00"/);
        await send(member, `${url(id)}/supprimer`).expect(303);
        assert.deepEqual(listInvoices(test.db, band), []);
    });

    it('refuse une saisie incorrecte en gardant ce qui a été tapé', async () => {
        const one = { description: 'Concert', quantity: '1', unitPrice: '10' };
        const cases: [Record<string, string>, RegExp][] = [
            [{ ...one, clientName: '' }, /adresse du client/],
            [{ ...one, clientSiret: '123' }, /14 chiffres/],
            [{ ...one, serviceDay: '2026-02-30' }, /date de la prestation/],
            [{ ...one, quantity: '0' }, /quantité/],
            [{ ...one, unitPrice: '-3' }, /prix/],
            [{ ...one, description: '' }, /description/],
            [{ description: '', quantity: '1', unitPrice: '' }, /au moins une ligne/]
        ];
        for (const [change, message] of cases) {
            const page = await send(member, url(), fields({ notes: 'Gardé', ...change })).expect(422);
            assert.match(page.text, message);
            assert.match(page.text, /Gardé/);
        }
        assert.deepEqual(listInvoices(test.db, band), []);
    });

    it('ajoute et retire des lignes sans rien enregistrer', async () => {
        assert.match((await send(member, url(), fields({ action: 'ajouter' })).expect(200)).text, /Ligne 3/);
        assert.doesNotMatch((await send(member, url(), fields({ action: 'retirer' })).expect(200)).text, /Ligne 2/);
        assert.deepEqual(listInvoices(test.db, band), []);
    });
});

describe('Émission', () => {
    it('donne la date du jour, un numéro, et crée le mouvement en attente', async () => {
        const id = await issued();
        const invoice = read(id);
        assert.partialDeepStrictEqual(invoice, { number: `FAC-${year}-001`, status: 'sent', issueDay: today() });
        assert.partialDeepStrictEqual(findMovement(test.db, invoice.movementId!), {
            type: 'income',
            cents: 85083,
            day: null,
            validated: false,
            author: 'batteur',
            description: `Facture FAC-${year}-001, Mairie des Rives`,
            invoiceId: id
        });
    });

    it('peut se faire sans mouvement, créé plus tard', async () => {
        const id = await issued('aucune');
        assert.deepEqual(listMovements(test.db, band), []);
        const category = String(categoryId(test.db, 'Gig'));
        await send(member, `${url(id)}/mouvement`, { category }).expect(303);
        await send(member, `${url(id)}/mouvement`, { category }).expect(409);
        assert.equal(listMovements(test.db, band).length, 1);
    });

    it('numérote sans trou, au-delà de 999, et sans compter les brouillons', async () => {
        const last = await draft();
        test.db.run('UPDATE invoices SET invoice_number = ?, status = ? WHERE id = ?', `FAC-${year}-999`, 'paid', last);
        await draft();
        assert.equal(read(await issued()).number, `FAC-${year}-1000`);
        assert.equal(read(await issued()).number, `FAC-${year}-1001`);
    });

    it("n'enregistre rien si elle est refusée", async () => {
        const id = await draft();
        await issue(id, '').expect(422);
        await issue(id, '999').expect(422);
        await issue(id, String(categoryId(test.db, 'Studio'))).expect(422);
        setSetting(test.db, 'association_address', '');
        assert.match((await issue(id).expect(409)).text, /réglages/);
        assert.partialDeepStrictEqual(read(id), { status: 'draft', number: null });
        assert.deepEqual(listMovements(test.db, band), []);
    });

    it('fige le contenu', async () => {
        const id = await issued();
        for (const agent of [member, admin]) {
            await send(agent, url(id), fields({ clientName: 'Autre' })).expect(409);
            await agent.get(`${url(id)}/modifier`).expect(409);
            await send(agent, `${url(id)}/supprimer`).expect(409);
            await issue(id, undefined, agent).expect(409);
        }
        assert.equal(read(id).clientName, 'Mairie des Rives');
    });

    it('garde le numéro donné par la version 1 dès le brouillon', async () => {
        const id = await draft();
        test.db.run('UPDATE invoices SET invoice_number = ? WHERE id = ?', `FAC-${year}-007`, id);
        await send(member, `${url(id)}/supprimer`).expect(409);
        await issue(id).expect(303);
        assert.equal(read(id).number, `FAC-${year}-007`);
    });
});

describe('Paiement', () => {
    it("la facture est payée quand son mouvement est lié au virement, et seulement alors", async () => {
        const id = await issued();
        const movement = read(id).movementId!;
        linkMovement(test.db, addTransfer(test.db, 850), movement, actor());
        assert.equal(read(id).status, 'sent', 'il manque 0,83 €');
        const second = addTransfer(test.db, 0.83);
        linkMovement(test.db, second, movement, actor());
        assert.equal(read(id).status, 'paid');
        assert.equal(findMovement(test.db, movement).day, '2026-12-28');

        const link = test.db.get<{ id: number }>('SELECT MAX(id) AS id FROM qonto_transaction_links')!.id;
        unlink(test.db, second, link);
        assert.equal(read(id).status, 'sent');
    });

    it('le montant du mouvement ne peut plus différer de celui de la facture', async () => {
        const id = await issued();
        const movement = read(id).movementId!;
        const values = { type: 'income', category: String(categoryId(test.db, 'Gig')), description: 'Autre nom', day: '' };
        await send(admin, `/groupes/${band}/mouvements/${movement}`, { ...values, amount: '1' }).expect(409);
        await send(member, `/groupes/${band}/mouvements/${movement}`, values).expect(303);
        assert.partialDeepStrictEqual(findMovement(test.db, movement), { cents: 85083, description: 'Autre nom' });
    });

    it('se marque à la main seulement si aucun mouvement ne le fait', async () => {
        const followed = await issued();
        await send(member, `${url(followed)}/payee`).expect(409);
        const alone = await issued('aucune');
        await send(member, `${url(alone)}/payee`).expect(303);
        assert.equal(read(alone).status, 'paid');
        await send(member, `${url(alone)}/non-payee`).expect(403);
        await send(admin, `${url(alone)}/non-payee`).expect(303);
        assert.equal(read(alone).status, 'sent');
    });

    it('supprimer le mouvement laisse la facture à encaisser', async () => {
        const id = await issued();
        await send(member, `/groupes/${band}/mouvements/${read(id).movementId}/supprimer`).expect(303);
        assert.partialDeepStrictEqual(read(id), { status: 'sent', movementId: null });
    });
});

describe('Correction et annulation', () => {
    it("corriger émet une autre facture qui annule et remplace la première", async () => {
        const first = await issued();
        const response = await send(member, `${url(first)}/remplacer`).expect(303);
        const second = Number(response.headers.location!.split('/').at(-2));
        assert.equal(read(first).status, 'sent', "rien ne change tant que la nouvelle n'est pas émise");
        await send(member, url(second), fields({ unitPrice: ['900', '0'] })).expect(303);
        await issue(second).expect(303);

        assert.partialDeepStrictEqual(read(first), { status: 'cancelled', number: `FAC-${year}-001`, movementId: null });
        assert.partialDeepStrictEqual(read(second), { number: `FAC-${year}-002`, replaces: { id: first } });
        assert.deepEqual(listMovements(test.db, band).map(({ cents }) => cents), [90000]);
    });

    it("n'est plus possible une fois un paiement reçu", async () => {
        const id = await issued();
        const replacement = Number(
            (await send(member, `${url(id)}/remplacer`).expect(303)).headers.location!.split('/').at(-2)
        );
        linkMovement(test.db, addTransfer(test.db, 100), read(id).movementId!, actor());
        await send(admin, `${url(id)}/annuler`).expect(409);
        await send(admin, `${url(id)}/remplacer`).expect(409);
        await issue(replacement).expect(409);
        assert.partialDeepStrictEqual(read(replacement), { status: 'draft', number: null });
        assert.equal(read(id).status, 'sent');
    });

    it('annuler garde la facture et retire son mouvement', async () => {
        const id = await issued();
        await send(member, `${url(id)}/annuler`).expect(303);
        assert.partialDeepStrictEqual(read(id), { status: 'cancelled', number: `FAC-${year}-001` });
        assert.deepEqual(listMovements(test.db, band), []);
        assert.equal(read(await issued()).number, `FAC-${year}-002`);
    });
});

describe('PDF', () => {
    it("est gardé tel qu'émis, même si les réglages changent", async () => {
        const id = await issued();
        const original = await pdf(id);
        assert.equal(original.subarray(0, 5).toString(), '%PDF-');
        setSetting(test.db, 'association_name', 'Autre nom');
        assert.deepEqual(await pdf(id), original);
        assert.equal(fs.readdirSync(test.documentsDir).length, 1);
    });

    it('des factures émises par la version 1 est figé au démarrage', async () => {
        const id = await draft();
        await draft();
        test.db.run("UPDATE invoices SET invoice_number = 'FAC-2025-004', status = 'paid' WHERE id = ?", id);
        const documents = new DocumentStore(test.db, test.documentsDir);
        await archiveIssued(test.db, documents);
        await archiveIssued(test.db, documents);
        assert.deepEqual(fs.readdirSync(test.documentsDir), [read(id).pdfName]);
    });

    it("d'un brouillon n'est pas gardé", async () => {
        await pdf(await draft());
        assert.deepEqual(fs.readdirSync(test.documentsDir), []);
    });

    it('remplace les caractères que la police ne connaît pas', () => {
        assert.equal(printable('Émile, œuvre à 1\u202f234,50\u00a0€ – l’été'), 'Émile, œuvre à 1\u00a0234,50\u00a0€ – l’été');
        assert.equal(printable('Dvořák 🎸'), 'Dvorák ?');
    });
});

describe('Accès aux factures', () => {
    it("un groupe n'atteint jamais celles d'un autre", async () => {
        const id = await issued();
        const other = addBand(test.db, 'Falaises').id;
        addCredential(test.db, other, 'intrus');
        const intruder = await logInAs(test.app, 'intrus');
        for (const base of [url(id), url(id, other)]) {
            for (const path of [base, `${base}/pdf`, `${base}/modifier`]) await intruder.get(path).expect(404);
            for (const action of ['', '/emettre', '/payee', '/annuler', '/remplacer', '/supprimer', '/mouvement']) {
                await send(intruder, base + action, fields({ category: '1' })).expect(404);
            }
        }
        assert.equal(read(id).status, 'sent');
        await intruder.get('/factures').expect(403);
        assert.match((await admin.get('/factures').expect(200)).text, /À encaisser : 850,83/);
    });
});

describe('Réglages', () => {
    const association = {
        name: 'Tah',
        address: 'Ici',
        siret: '123 456 789 00012',
        vatMention: 'TVA non applicable',
        iban: 'FR76 3000 6000 0112 3456 7890 189',
        bic: 'agrifrpp',
        bankName: '',
        footer: '',
        invoicePrefix: 'TAH',
        paymentDelayDays: '30',
        latePenaltyRate: '10 %'
    };

    it('sont réservés aux admins et refusent les fautes de frappe', async () => {
        await member.get('/reglages').expect(403);
        await send(member, '/reglages/association', association).expect(403);
        await send(admin, '/reglages/association', { ...association, iban: 'FR76 3000 6000 0112 3456 7890 188' }).expect(422);
        await send(admin, '/reglages/association', { ...association, siret: '12' }).expect(422);
        await send(admin, '/reglages/association', { ...association, invoicePrefix: 'A%' }).expect(422);
        assert.equal(getAssociation(test.db).name, 'Association Test');
        await send(admin, '/reglages/association', association).expect(303);
        assert.partialDeepStrictEqual(getAssociation(test.db), { name: 'Tah', bic: 'AGRIFRPP', invoicePrefix: 'TAH' });
        assert.ok(isIban('GB82 WEST 1234 5698 7654 32'));
    });

    it("ne suppriment pas une catégorie utilisée", async () => {
        await send(admin, '/reglages/categories', { name: 'Répétition', type: 'expense' }).expect(303);
        await send(admin, '/reglages/categories', { name: 'Répétition', type: 'income' }).expect(409);
        const id = categoryId(test.db, 'Répétition');
        await send(admin, `/reglages/categories/${id}/supprimer`).expect(303);
        addMovement(test.db, band);
        await send(admin, `/reglages/categories/${categoryId(test.db, 'Other')}/supprimer`).expect(409);
    });
});

describe('Quantités', () => {
    it('se relisent telles qu\'affichées', () => {
        fc.assert(fc.property(fc.integer({ min: 0, max: 999_999_999 }), (value) => parseQuantity(formatQuantity(value)) === value));
        for (const input of ['', '-1', '1,2345', 'a', '1e3']) assert.equal(parseQuantity(input), null, input);
        assert.equal(lineCents({ description: '', quantity: 1005, unitCents: 1000 }), 1005);
    });
});
