import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as fc from 'fast-check';
import { linkMovement, unlink } from '../bank/matching.ts';
import { addDays, today } from '../dates.ts';
import { archiveIssued } from '../invoices/archive.ts';
import { formatQuantity, parseQuantity } from '../invoices/form.ts';
import { contentHash, getInvoice, lineCents, listInvoices, type Invoice } from '../invoices/invoices.ts';
import { printable } from '../invoices/pdf.ts';
import { DocumentStore } from '../movements/documents.ts';
import { findMovement, listMovements } from '../movements/movements.ts';
import { getInvoiceSettings, setSetting } from '../settings/settings.ts';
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

let qonto: FakeQonto;
let test: TestApp;
let band: number;
let adminId: number;
let admin: Agent;
let member: Agent;

beforeEach(async () => {
    qonto = new FakeQonto();
    test = createTestApp({ qontoUrl: await qonto.start(), qontoKey: { login: 'asso', secret: 'cle' } });
    adminId = addAdmin(test.db);
    band = addBand(test.db, 'Orage').id;
    addCredential(test.db, band, 'batteur');
    admin = await logInAs(test.app, 'admin');
    member = await logInAs(test.app, 'batteur');
});
afterEach(async () => {
    await test.qontoInvoices.catchUp();
    test.close();
    qonto.stop();
});

const url = (id: number | string = '', bandId = band) => `/groupes/${bandId}/factures${id === '' ? '' : `/${id}`}`;
const movements = () => `/groupes/${band}/mouvements`;
const send = (agent: Agent, path: string, values: Record<string, string | string[]> = {}) =>
    agent.post(path).type('form').send(values);
const fields = (changes: Record<string, string | string[]> = {}) => ({
    kind: 'structure',
    name: 'Mairie des Rives',
    siret: '123 456 789 00012',
    street: '2 place du Marché',
    zip: '13000',
    city: 'Marseille',
    country: 'FR',
    paymentDays: '30',
    category: String(categoryId(test.db, 'Gig')),
    title: ['Concert', 'Déplacement'],
    details: ['Première partie', ''],
    quantity: ['1', '2,5'],
    unitPrice: ['850', '0,33'],
    ...changes
});
const draft = async (agent = member, changes = {}): Promise<number> => {
    const response = await send(agent, url(), fields(changes)).expect(303);
    return Number(response.headers.location!.split('/').at(-1));
};
const read = (id: number): Invoice => getInvoice(test.db, { bandId: band, id });
const issue = (id: number, category = String(categoryId(test.db, 'Gig')), agent = admin) =>
    send(agent, `${url(id)}/emettre`, { category, seen: contentHash(read(id)) });
const issued = async (category?: string) => {
    const id = await draft();
    await issue(id, category).expect(303);
    return id;
};
const actor = () => ({ userId: adminId, username: 'admin' });
const pdf = async (id: number, which = 'pdf') => {
    const response = await admin.get(`${url(id)}/${which}`).buffer(true).parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
    }).expect(200);
    assert.equal(response.headers['content-type'], 'application/pdf');
    return response.body as Buffer;
};

/** Facture telle que la version 1 l'enregistrait. */
const oldInvoice = async (status: string) => {
    const { id } = test.db.run(
        `INSERT INTO invoices (band_id, invoice_number, issue_date, client_name, client_address, total_amount, status)
         VALUES (?, 'FAC-2025-004', '2025-03-01', 'Salle des fêtes', '3 rue Haute\n38000 Grenoble', 100, ?)`,
        band,
        status
    );
    test.db.run("INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, total) VALUES (?, 'Concert', 1, 100, 100)", id);
    return id;
};

describe('Brouillon de facture', () => {
    it('se crée sans numéro, avec un total exact au centime', async () => {
        const invoice = read(await draft());
        assert.partialDeepStrictEqual(invoice, { number: null, status: 'draft', cents: 85083, movementId: null });
        assert.deepEqual(invoice.lines.map((line) => line.cents), [85000, 83]);
    });

    it('se modifie et se supprime', async () => {
        const id = await draft();
        await send(member, url(id), fields({ title: 'Concert', details: '', quantity: '1', unitPrice: '900' })).expect(303);
        assert.equal(read(id).cents, 90000);
        assert.match((await member.get(`${url(id)}/modifier`)).text, /value="900,00"/);
        await send(member, `${url(id)}/supprimer`).expect(303);
        assert.deepEqual(listInvoices(test.db, band), []);
    });

    it('refuse une saisie incorrecte en gardant ce qui a été tapé', async () => {
        const one = { title: 'Concert', details: '', quantity: '1', unitPrice: '10' };
        const cases: [Record<string, string>, RegExp][] = [
            [{ ...one, name: '' }, /nom du client/],
            [{ ...one, kind: 'personne' }, /prénom/],
            [{ ...one, zip: '' }, /adresse complète/],
            [{ ...one, country: 'XX' }, /pays/],
            [{ ...one, email: 'moi' }, /e-mail/],
            [{ ...one, category: '' }, /Choisis une catégorie/],
            [{ ...one, category: String(categoryId(test.db, 'Studio')) }, /Choisis une catégorie/],
            [{ ...one, siret: '123' }, /14 chiffres/],
            [{ ...one, siret: '' }, /SIRET de la structure/],
            [{ ...one, serviceDay: '2026-02-30' }, /date de la prestation/],
            [{ ...one, quantity: '0' }, /quantité/],
            [{ ...one, unitPrice: '-3' }, /prix/],
            [{ ...one, title: '' }, /titre/],
            [{ ...one, title: 'x'.repeat(41) }, /40 caractères/],
            [{ title: '', details: '', quantity: '1', unitPrice: '' }, /au moins une ligne/]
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
        assert.partialDeepStrictEqual(invoice, { number: `F-1`, status: 'sent', issueDay: today() });
        assert.partialDeepStrictEqual(findMovement(test.db, invoice.movementId!), {
            type: 'income',
            cents: 85083,
            day: null,
            validated: false,
            author: 'admin',
            description: `Facture F-1, Mairie des Rives`,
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

    it('envoie à Qonto le contenu exact, et réutilise un client identique', async () => {
        setSetting(test.db, 'invoice_vat_mention', 'Association non assujettie');
        await issue(await draft(member, { serviceDay: '2026-12-20' })).expect(303);
        await issue(await draft(member, { siret: '12345678900012' })).expect(303);
        await issue(await draft(member, { street: 'Ailleurs', siret: '12345678900012' })).expect(303);
        await issue(await draft(member, { kind: 'personne', firstName: 'Ada', name: 'Lovelace' })).expect(303);
        assert.deepEqual(qonto.invoices.map((each) => each.client_id), ['client-1', 'client-1', 'client-2', 'client-3']);
        assert.partialDeepStrictEqual(qonto.clients[0], {
            kind: 'company',
            tax_identification_number: '12345678900012',
            billing_address: { street_address: '2 place du Marché', zip_code: '13000', city: 'Marseille', country_code: 'FR' }
        });
        assert.partialDeepStrictEqual(qonto.clients[2], { kind: 'individual', first_name: 'Ada', last_name: 'Lovelace' });
        assert.partialDeepStrictEqual(qonto.invoices[0], {
            status: 'unpaid',
            issue_date: today(),
            due_date: addDays(today(), 30),
            performance_start_date: '2026-12-20',
            payment_methods: { iban: 'IBAN-principal' },
            header: 'Groupe : Orage',
            terms_and_conditions: 'Association non assujettie',
            items: [
                { title: 'Concert', description: 'Première partie', quantity: '1', unit_price: { value: '850.00' }, vat_rate: '0', vat_exemption_reason: 'S293B' },
                { title: 'Déplacement', quantity: '2.5', unit_price: { value: '0.33' } }
            ]
        });
    });

    it("garde un numéro de Qonto déjà pris par la version 1", async () => {
        test.db.run("UPDATE invoices SET invoice_number = 'F-1', status = 'paid' WHERE id = ?", await draft());
        const id = await issued();
        assert.equal(read(id).number, `F-1 (Qonto ${id})`);
    });

    it("n'enregistre rien si elle est refusée", async () => {
        const id = await draft();
        await issue(id, '').expect(422);
        await issue(id, '999').expect(422);
        await issue(id, String(categoryId(test.db, 'Studio'))).expect(422);
        assert.deepEqual(qonto.writes, [], 'Qonto n\'est pas sollicité');
        qonto.fault = { on: /finalize/, kind: 422 };
        assert.match((await issue(id).expect(502)).text, /champ refusé/);
        assert.deepEqual(qonto.invoices, [], 'le brouillon est retiré de Qonto');
        assert.partialDeepStrictEqual(read(id), { status: 'draft', number: null, qontoId: null });
        assert.deepEqual(listMovements(test.db, band), []);
    });

    it('fige le contenu', async () => {
        const id = await issued();
        for (const agent of [member, admin]) {
            await send(agent, url(id), fields({ name: 'Autre' })).expect(409);
            await agent.get(`${url(id)}/modifier`).expect(409);
            await send(agent, `${url(id)}/supprimer`).expect(409);
        }
        await issue(id).expect(409);
        assert.equal(read(id).clientName, 'Mairie des Rives');
    });

    it("n'émet jamais deux fois si une réponse se perd", async () => {
        for (const kind of ['before', 'after'] as const) {
            qonto.invoices = [];
            const id = await draft();
            qonto.fault = { on: /finalize/, kind };
            assert.match((await issue(id).expect(502)).text, /reprendra/);
            assert.equal(read(id).status, 'draft');
            await send(member, url(id), fields({ unitPrice: ['1', '1'] })).expect(409);
            await send(member, `${url(id)}/supprimer`).expect(409);
            assert.match((await member.get(url(id))).text, /interrompue/);

            await issue(id).expect(303);
            assert.deepEqual(qonto.invoices.map(({ status }) => status), ['unpaid'], kind);
            assert.equal(read(id).number, qonto.invoices[0]!.number);
        }
        assert.equal(listMovements(test.db, band).length, 2);
    });

    it('ignore un deuxième clic', async () => {
        const id = await draft();
        const codes = (await Promise.all([issue(id), issue(id)])).map(({ status }) => status).sort();
        assert.deepEqual(codes, [303, 409]);
        assert.equal(qonto.invoices.length, 1);
    });

    it("s'arrête si la facture change pendant l'échange avec Qonto", async () => {
        const id = await draft();
        const pending = issue(id).then((response) => response);
        await send(member, url(id), fields({ unitPrice: ['1', '1'] }));
        const { status } = await pending;
        assert.equal(qonto.invoices.length, status === 303 ? 1 : 0);
        if (status === 303) assert.equal(Number(qonto.invoices[0]!.total_amount.value) * 100, read(id).cents);
    });

    it("n'émet pas un brouillon déjà numéroté par la version 1", async () => {
        const id = await draft();
        test.db.run("UPDATE invoices SET invoice_number = 'FAC-2025-007' WHERE id = ?", id);
        await send(member, `${url(id)}/supprimer`).expect(409);
        await issue(id).expect(409);
        await send(admin, `${url(id)}/annuler`).expect(303);
        assert.partialDeepStrictEqual(read(id), { number: 'FAC-2025-007', status: 'cancelled' });
        assert.deepEqual(qonto.writes, []);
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
        await test.qontoInvoices.catchUp();
        assert.partialDeepStrictEqual(qonto.invoices[0], { status: 'paid', paid_at: '2026-12-28' });

        const link = test.db.get<{ id: number }>('SELECT MAX(id) AS id FROM qonto_transaction_links')!.id;
        unlink(test.db, second, link);
        assert.equal(read(id).status, 'sent');
        await test.qontoInvoices.catchUp();
        assert.equal(qonto.invoices[0]!.status, 'unpaid');
    });

    it('Qonto apprend le paiement plus tard s\'il était en panne', async () => {
        const id = await issued('aucune');
        await test.qontoInvoices.catchUp();
        qonto.fault = { on: /mark_as_paid/, kind: 'before' };
        await send(admin, `${url(id)}/payee`).expect(303);
        await test.qontoInvoices.catchUp();
        await test.qontoInvoices.catchUp();
        assert.equal(qonto.invoices[0]!.status, 'paid');
        const count = qonto.writes.length;
        await test.qontoInvoices.catchUp();
        assert.equal(qonto.writes.length, count, 'une seule fois');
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
        await send(admin, `${url(followed)}/payee`).expect(409);
        const alone = await issued('aucune');
        await send(admin, `${url(alone)}/payee`).expect(303);
        assert.equal(read(alone).status, 'paid');
        await send(member, `${url(alone)}/non-payee`).expect(403);
        await send(admin, `${url(alone)}/non-payee`).expect(303);
        assert.equal(read(alone).status, 'sent');
    });

    it('un admin peut retirer le mouvement, ce qui laisse la facture à encaisser', async () => {
        const id = await issued();
        const path = `/groupes/${band}/mouvements/${read(id).movementId}/supprimer`;
        assert.doesNotMatch((await member.get(url(id))).text, /\/supprimer"/);
        await send(member, path).expect(409);
        await send(admin, path).expect(303);
        assert.partialDeepStrictEqual(read(id), { status: 'sent', movementId: null });
    });
});

describe('Annulation', () => {
    it('crée un avoir, garde la facture et retire son mouvement', async () => {
        const id = await issued();
        await send(admin, `${url(id)}/annuler`).expect(303);
        assert.partialDeepStrictEqual(read(id), { status: 'cancelled', number: 'F-1', creditNoteId: 'avoir-1' });
        assert.deepEqual(listMovements(test.db, band), []);
        assert.equal(qonto.invoices[0]!.status, 'canceled');
        assert.match((await pdf(id, 'avoir')).toString(), /avoir-1/);
    });

    it("n'est plus possible une fois un paiement reçu", async () => {
        const id = await issued();
        linkMovement(test.db, addTransfer(test.db, 100), read(id).movementId!, actor());
        await send(admin, `${url(id)}/annuler`).expect(409);
        assert.equal(read(id).status, 'sent');
        assert.deepEqual(qonto.creditNotes, []);
    });

    it('ne crée pas deux avoirs si une réponse se perd', async () => {
        const id = await issued();
        qonto.fault = { on: /credit_notes/, kind: 'after' };
        await send(admin, `${url(id)}/annuler`).expect(502);
        assert.equal(read(id).status, 'sent');
        await send(admin, `${url(id)}/annuler`).expect(303);
        assert.partialDeepStrictEqual(read(id), { status: 'cancelled', creditNoteId: 'avoir-1' });
        assert.equal(qonto.creditNotes.length, 1);
    });

    it("d'une facture de la version 1 ne passe pas par Qonto", async () => {
        const id = await oldInvoice('sent');
        await send(admin, `${url(id)}/annuler`).expect(303);
        assert.partialDeepStrictEqual(read(id), { status: 'cancelled', creditNoteId: null });
        assert.deepEqual(qonto.writes, []);
    });

    it('dupliquer prépare une copie sans rien enregistrer', async () => {
        const old = await oldInvoice('paid');
        const page = await member.get(`${url(old)}/dupliquer`).expect(200);
        for (const expected of [/value="Salle des fêtes"/, /value="3 rue Haute"/, /value="38000"/, /value="Grenoble"/]) {
            assert.match(page.text, expected);
        }
        assert.equal(listInvoices(test.db, band).length, 1);
    });
});

describe('PDF', () => {
    it('est copié de Qonto dès qu\'il est prêt, une seule fois', async () => {
        qonto.pdfReady = false;
        const id = await issued();
        assert.match((await admin.get(`${url(id)}/pdf`).expect(503)).text, /prépare/);
        qonto.draftPdf = true;
        await admin.get(`${url(id)}/pdf`).expect(503);
        qonto.pdfReady = true;
        await test.qontoInvoices.catchUp();
        assert.equal(fs.readdirSync(test.documentsDir).length, 1);
        qonto.stop();
        assert.match((await pdf(id)).toString(), /facture-1/);
    });

    it('des factures de la version 1 est figé au démarrage', async () => {
        const id = await oldInvoice('paid');
        await draft();
        await issued();
        await test.qontoInvoices.catchUp();
        const documents = new DocumentStore(test.db, test.documentsDir);
        await archiveIssued(test.db, documents);
        await archiveIssued(test.db, documents);
        assert.equal(fs.readdirSync(test.documentsDir).length, 2);
        const original = await pdf(id);
        assert.equal(original.subarray(0, 5).toString(), '%PDF-');
        setSetting(test.db, 'association_name', 'Autre nom');
        assert.deepEqual(await pdf(id), original);
    });

    it("n'existe pas pour un brouillon", async () => {
        await member.get(`${url(await draft())}/pdf`).expect(404);
    });

    it('remplace les caractères que la police ne connaît pas', () => {
        assert.equal(printable('Émile, œuvre à 1\u202f234,50\u00a0€ – l’été'), 'Émile, œuvre à 1\u00a0234,50\u00a0€ – l’été');
        assert.equal(printable('Dvořák 🎸'), 'Dvorák ?');
    });
});

describe('Envoi au client', () => {
    const email = { recipients: 'mairie@example.org, compta@example.org', message: 'Bonjour' };

    it("part par e-mail, facture ou avoir", async () => {
        const id = await issued();
        await send(admin, `${url(id)}/envoyer`, { ...email, recipients: 'personne' }).expect(422);
        await send(admin, `${url(id)}/envoyer`, email).expect(303);
        assert.partialDeepStrictEqual(read(id), { sentDay: today(), sentVia: 'email' });
        await send(admin, `${url(id)}/annuler`).expect(303);
        await send(admin, `${url(id)}/envoyer`, email).expect(303);
        assert.equal(read(id).creditNoteSentDay, today());
        assert.partialDeepStrictEqual(qonto.emails, [
            { about: 'facture-1', send_to: ['mairie@example.org', 'compta@example.org'], email_title: 'Facture F-1' },
            { about: 'avoir-1', email_title: 'Avoir pour la facture F-1' }
        ]);
    });

    it("prévient si l'e-mail est peut-être parti", async () => {
        const id = await issued();
        qonto.fault = { on: /send$/, kind: 'after' };
        assert.match((await send(admin, `${url(id)}/envoyer`, email).expect(502)).text, /peut-être parti/);
        assert.equal(read(id).sentDay, null);
    });

    it("n'est possible que pour une facture émise par Qonto", async () => {
        for (const id of [await draft(), await oldInvoice('sent')]) {
            await send(admin, `${url(id)}/envoyer`, email).expect(409);
            await send(admin, `${url(id)}/envoi-electronique`).expect(409);
        }
        assert.deepEqual(qonto.writes, []);
    });

    it('part en facture électronique si le client est dans l\'annuaire, et se suit', async () => {
        const id = await issued();
        const einvoice = () => send(admin, `${url(id)}/envoi-electronique`);
        qonto.einvoicing = 'disabled';
        assert.match((await einvoice().expect(409)).text, /pas activé/);
        qonto.einvoicing = 'enabled';
        assert.match((await einvoice().expect(409)).text, /annuaire/);
        qonto.directory = ['123456789'];
        qonto.fault = { on: /send_by_einvoice/, kind: 403 };
        assert.match((await einvoice().expect(409)).text, /n&#39;autorise pas/);
        assert.equal(read(id).sentVia, null);

        await einvoice().expect(303);
        assert.equal(read(id).sentVia, 'einvoice');
        await send(admin, `${url(id)}/suivi`).expect(303);
        assert.equal(read(id).einvoiceStatus, 'déposée');
        qonto.invoices[0]!.einvoicing_lifecycle_events.unshift({ status_code: 213, reason: 'SIRET', timestamp: '2026-12-30T10:00:00Z' });
        await send(admin, `${url(id)}/suivi`).expect(303);
        assert.match((await member.get(url(id))).text, /rejetée \(SIRET\)/);
        await send(admin, `${url(id)}/envoyer`, email).expect(303);
        assert.equal(read(id).sentVia, 'einvoice', 'le suivi reste visible');
    });

    it('un particulier ne reçoit pas de facture électronique', async () => {
        const id = await draft(member, { kind: 'personne', firstName: 'Ada' });
        await issue(id).expect(303);
        await send(admin, `${url(id)}/envoi-electronique`).expect(409);
        assert.doesNotMatch((await member.get(url(id))).text, /envoi-electronique/);
    });
});

describe('Droits d\'un groupe sur Qonto', () => {
    const everything = { category: 'aucune', recipients: 'a@example.org', message: 'x' };

    it("aucune de ses actions n'atteint Qonto, dans aucun état de la facture", async () => {
        const drafted = await draft();
        const sent = await issued('aucune');
        const cancelled = await issued('aucune');
        await send(admin, `${url(cancelled)}/annuler`).expect(303);
        const old = await oldInvoice('sent');
        // Un paiement que Qonto ignore encore, et des PDF pas encore copiés
        test.db.run("UPDATE invoices SET status = 'paid', pdf_name = NULL WHERE id = ?", sent);
        await test.qontoInvoices.catchUp();
        test.db.run('UPDATE invoices SET qonto_paid = 0, pdf_name = NULL, credit_note_pdf_name = NULL WHERE qonto_id IS NOT NULL');
        qonto.requests = [];

        for (const id of [drafted, sent, cancelled, old]) {
            const before = read(id);
            for (const action of ['emettre', 'annuler', 'envoyer', 'envoi-electronique', 'suivi', 'payee', 'non-payee']) {
                await send(member, `${url(id)}/${action}`, { ...everything, seen: contentHash(before) }).expect(403);
            }
            assert.deepEqual(read(id), before);
            const page = (await member.get(url(id)).expect(200)).text;
            assert.doesNotMatch(page, /\/(emettre|annuler|envoyer|envoi-electronique|suivi|payee|non-payee)"/);
        }
        await member.get(`${url(sent)}/pdf`).expect(503);
        await member.get(`${url(cancelled)}/avoir`).expect(503);
        await draft();
        await send(member, `${url(drafted)}/demander`).expect(303);
        for (const path of ['/virements/actualiser', '/virements/1/lier', '/virements/1/liens/1/retirer', '/virements/1/attribuer', '/reglages/qonto']) {
            await send(member, path).expect(403);
        }
        assert.deepEqual(qonto.requests, []);
    });

    it('ouvre un PDF déjà copié', async () => {
        const id = await issued();
        await test.qontoInvoices.catchUp();
        qonto.requests = [];
        await member.get(`${url(id)}/pdf`).expect(200);
        assert.deepEqual(qonto.requests, []);
    });
});

describe("Demande d'émission", () => {
    const request = (id: number, action = 'demander') => send(member, `${url(id)}/${action}`);

    it("se signale aux admins jusqu'à l'émission", async () => {
        const id = await draft();
        assert.doesNotMatch((await admin.get('/virements')).text, /Mouvements \(/);
        await request(id).expect(303);
        assert.match((await admin.get('/virements')).text, /Mouvements \(1\)/);
        for (const [agent, path, expected] of [
            [admin, '/mouvements', true],
            [admin, movements(), true],
            [member, movements(), false]
        ] as const) {
            assert.equal((await agent.get(path)).text.includes('<h2>Factures à émettre</h2>'), expected);
        }

        await request(id, 'ne-plus-demander').expect(303);
        assert.doesNotMatch((await admin.get('/virements')).text, /Mouvements \(/);
        await request(id).expect(303);
        await issue(id).expect(303);
        assert.equal(read(id).requestedDay, null);
        assert.doesNotMatch((await admin.get('/virements')).text, /Mouvements \(/);
        await request(id).expect(409);
    });

    it('est refusée pour une facture à zéro', async () => {
        await request(await draft(member, { unitPrice: ['0', '0'] })).expect(409);
    });

    it("l'admin n'émet que ce qu'il a relu", async () => {
        const id = await draft();
        const seen = contentHash(read(id));
        await send(member, url(id), fields({ unitPrice: ['9000', '0,33'] })).expect(303);
        const category = String(categoryId(test.db, 'Gig'));
        assert.match((await send(admin, `${url(id)}/emettre`, { category, seen }).expect(409)).text, /modifiée depuis/);
        assert.deepEqual(qonto.writes, []);
        assert.match((await admin.get(url(id))).text, new RegExp(contentHash(read(id))));
    });
});

describe('Facture et mouvement réunis', () => {
    /** Lignes de la page des mouvements : section, adresse et texte. */
    const lines = async (agent = member, path = movements()) => {
        const { text } = await agent.get(path).expect(200);
        return text.split('<h2>').slice(1).flatMap((section) =>
            [...section.matchAll(/<a class="row" href="([^"]+)">(.*?)<\/a>/gs)].map(([, href, content]) => ({
                section: section.slice(0, section.indexOf('<')),
                href,
                text: content!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
            }))
        );
    };

    it('un seul enregistrement crée la facture, la demande, puis son mouvement, sur une seule ligne', async () => {
        const id = await draft(member, { action: 'demander' });
        assert.equal(read(id).requestedDay, today());
        const only = async (section: string, state: RegExp) => {
            const all = await lines();
            assert.deepEqual(all.map(({ href, section }) => [section, href]), [[section, url(id)]]);
            assert.match(all[0]!.text, state);
        };
        await only('En cours', /Mairie des Rives \+850,83 € .*Émission demandée/);

        assert.match((await admin.get(url(id))).text, /selected>Gig</);
        await issue(id).expect(303);
        const movement = read(id).movementId!;
        await only('En cours', /Facture F-1 .*Gig.* À encaisser/);
        await member.get(`${movements()}/${movement}`).expect(302).expect('Location', url(id));
        assert.match((await member.get(url(id))).text, new RegExp(`/mouvements/${movement}/justificatifs"`));

        linkMovement(test.db, addTransfer(test.db, 850.83), movement, actor());
        await only('Passés', /Facture F-1/);
        assert.match((await member.get(movements())).text, /class="balance">850,83/);
    });

    it('un total à zéro se corrige avant de demander, sans rien enregistrer', async () => {
        const page = await send(member, url(), fields({ action: 'demander', unitPrice: ['0', '0'] })).expect(422);
        assert.match(page.text, /total de la facture est à zéro/);
        assert.deepEqual(listInvoices(test.db, band), []);
    });

    it('réunit tous les états, sans perdre ni doubler une ligne', async () => {
        const drafted = await draft();
        const cancelled = await issued();
        await send(admin, `${url(cancelled)}/annuler`).expect(303);
        const alone = await issued('aucune');
        await send(admin, `${url(alone)}/payee`).expect(303);
        const old = await oldInvoice('sent');
        const pending = addMovement(test.db, band);
        const validated = addMovement(test.db, band, { validated: true });
        const other = addBand(test.db, 'Falaises').id;
        addMovement(test.db, other);

        const all = await lines();
        const inSection = (name: string) => all.filter(({ section }) => section === name).map(({ href }) => href).sort();
        assert.deepEqual(inSection('En cours'), [url(drafted), url(old), `${movements()}/${pending}`].sort());
        assert.deepEqual(inSection('Passés'), [url(cancelled), url(alone), `${movements()}/${validated}`].sort());
        assert.match(all.find(({ href }) => href === url(alone))!.text, /hors solde/);
        assert.equal((await lines(member, `${movements()}?vue=factures`)).length, 4);
        assert.equal((await lines(admin, '/mouvements')).length, 7);
        await member.get(url()).expect(302).expect('Location', `${movements()}?vue=factures`);
    });

    it('un brouillon garde sa place si sa catégorie est supprimée', async () => {
        await send(admin, '/reglages/categories', { name: 'Festival', type: 'income' }).expect(303);
        const category = categoryId(test.db, 'Festival');
        const id = await draft(member, { category: String(category) });
        await send(admin, `/reglages/categories/${category}/supprimer`).expect(303);
        assert.equal(read(id).categoryId, null);
        assert.equal((await lines()).length, 1);
    });
});

describe('Accès aux factures', () => {
    it("un groupe n'atteint jamais celles d'un autre", async () => {
        const id = await issued();
        const other = addBand(test.db, 'Falaises').id;
        addCredential(test.db, other, 'intrus');
        const intruder = await logInAs(test.app, 'intrus');
        for (const base of [url(id), url(id, other)]) {
            for (const path of [base, `${base}/pdf`, `${base}/avoir`, `${base}/dupliquer`, `${base}/modifier`]) await intruder.get(path).expect(404);
            for (const action of ['', '/demander', '/ne-plus-demander', '/supprimer', '/mouvement']) {
                await send(intruder, base + action, fields({ category: '1', recipients: 'a@example.org', message: 'x' })).expect(404);
            }
        }
        assert.equal(read(id).status, 'sent');
        await intruder.get('/mouvements').expect(403);
        assert.match((await admin.get('/factures').redirects(1).expect(200)).text, /850,83\u00a0€ de factures à encaisser/);
    });
});

describe('Réglages', () => {
    const settings = { vatExemption: '', vatMention: 'Non assujettie', paymentDays: '45' };

    it('sont réservés aux admins et refusent les fautes de frappe', async () => {
        await member.get('/reglages').expect(403);
        await send(member, '/reglages/factures', settings).expect(403);
        await send(admin, '/reglages/factures', { ...settings, vatMention: '' }).expect(422);
        await send(admin, '/reglages/factures', { ...settings, vatExemption: 'X' }).expect(422);
        await send(admin, '/reglages/factures', { ...settings, paymentDays: 'a' }).expect(422);
        assert.equal(getInvoiceSettings(test.db).vatExemption, 'S293B');
        await send(admin, '/reglages/factures', settings).expect(303);
        assert.deepEqual(getInvoiceSettings(test.db), settings);
        await issued();
        assert.equal(qonto.invoices[0]!.items[0].vat_exemption_reason, undefined);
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
        assert.equal(lineCents({ title: '', details: null, quantity: 1005, unitCents: 1000 }), 1005);
    });
});
