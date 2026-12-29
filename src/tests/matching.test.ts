import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as fc from 'fast-check';
import { audit } from '../bank/audit.ts';
import { assignTransfer, linkMovement, listCandidates, unlink } from '../bank/matching.ts';
import { getTransfer, listTransfers, setAside } from '../bank/transfers.ts';
import { setArchived } from '../bands/bands.ts';
import type { Database } from '../db/database.ts';
import { findMovement, listMovements } from '../movements/movements.ts';
import { UserError } from '../user-error.ts';
import { addAdmin, addBand, addLink, addMovement, addTransfer, categoryId, createTestDatabase } from './support.ts';

let db: Database;
let admin: { userId: number; username: string };
let band: number;
let otherBand: number;

beforeEach(() => {
    db = createTestDatabase();
    admin = { userId: addAdmin(db), username: 'admin' };
    band = addBand(db, 'Orage').id;
    otherBand = addBand(db, 'Falaises').id;
});
afterEach(() => db.close());

const share = (cents: number, bandId = band, category = 'Gig') => ({
    bandId,
    categoryId: categoryId(db, category),
    cents,
    description: 'Cachet'
});
const linkIds = () => db.all<{ id: number }>('SELECT id FROM qonto_transaction_links ORDER BY id').map(({ id }) => id);
const refuses = (work: () => void, message: RegExp) =>
    assert.throws(work, (error) => error instanceof UserError && message.test(error.message));

describe('Attribuer un virement', () => {
    it('crée un mouvement validé, daté du virement en heure française', () => {
        const id = addTransfer(db, 1200);
        assignTransfer(db, id, [share(120000)], 120000, admin);
        const [movement] = listMovements(db, band);
        assert.partialDeepStrictEqual(movement, {
            type: 'income',
            cents: 120000,
            day: '2026-12-28',
            validated: true,
            author: 'admin',
            linked: true,
            unpaid: 0
        });
        assert.equal(getTransfer(db, id).remaining, 0);
        assert.deepEqual(listTransfers(db, 'toAssign'), []);
        assert.deepEqual(audit(db), []);
    });

    it('se partage au centime près entre plusieurs groupes', () => {
        const id = addTransfer(db, -108.91);
        assignTransfer(db, id, [share(9195, band, 'Studio'), share(1696, otherBand, 'Studio')], 10891, admin);
        assert.equal(getTransfer(db, id).remaining, 0);
        assert.equal(listMovements(db, band)[0]!.type, 'expense');
        assert.equal(listMovements(db, otherBand)[0]!.cents, 1696);
        assert.deepEqual(audit(db), []);
    });

    it('refuse tout, sans rien garder, si une seule part est incorrecte', () => {
        const id = addTransfer(db, 100);
        setArchived(db, otherBand, true);
        refuses(() => assignTransfer(db, id, [share(5000), share(5001)], 10000, admin), /dépasse de 0,01/);
        refuses(() => assignTransfer(db, id, [share(5000), share(0)], 10000, admin), /supérieure à zéro/);
        refuses(() => assignTransfer(db, id, [], 10000, admin), /supérieure à zéro/);
        refuses(() => assignTransfer(db, id, [share(5000), share(1, 999)], 10000, admin), /Choisis un groupe/);
        refuses(() => assignTransfer(db, id, [share(5000), share(1, otherBand)], 10000, admin), /archivé/);
        refuses(() => assignTransfer(db, id, [share(5000), share(1, band, 'Studio')], 10000, admin), /ne convient pas/);
        assert.deepEqual(listMovements(db, band), []);
        assert.equal(getTransfer(db, id).remaining, 10000);
    });

    it("n'enregistre pas deux fois un formulaire envoyé deux fois", () => {
        const id = addTransfer(db, 100);
        assignTransfer(db, id, [share(4000)], 10000, admin);
        refuses(() => assignTransfer(db, id, [share(4000)], 10000, admin), /entre-temps/);
        assert.equal(listMovements(db, band).length, 1);
    });

    it('refuse un virement annulé ou mis de côté', () => {
        refuses(() => assignTransfer(db, addTransfer(db, 5, { status: 'reversed' }), [share(500)], 500, admin), /annulé/);
        const id = addTransfer(db, 5);
        setAside(db, id, true);
        refuses(() => assignTransfer(db, id, [share(500)], 500, admin), /mis de côté/);
    });
});

describe('Lier un mouvement déjà saisi', () => {
    it('le valide quand il est entièrement couvert, en gardant sa date', () => {
        const movement = addMovement(db, band, { euros: 70 });
        assert.equal(linkMovement(db, addTransfer(db, -70), movement, admin), 0);
        assert.partialDeepStrictEqual(findMovement(db, movement), { validated: true, day: '2026-12-01' });
    });

    it('accepte un paiement en plusieurs virements', () => {
        const movement = addMovement(db, band, { type: 'income', euros: 100 });
        assert.equal(linkMovement(db, addTransfer(db, 30), movement, admin), 7000);
        assert.equal(findMovement(db, movement).validated, false);
        const second = addTransfer(db, 90);
        assert.equal(linkMovement(db, second, movement, admin), 0);
        assert.equal(findMovement(db, movement).validated, true);
        assert.equal(getTransfer(db, second).remaining, 2000);
        assert.deepEqual(audit(db), []);
    });

    it("n'affecte jamais deux fois le même argent", () => {
        const transfer = addTransfer(db, -70);
        const [first, second] = [addMovement(db, band, { euros: 70 }), addMovement(db, otherBand, { euros: 70 })];
        linkMovement(db, transfer, first, admin);
        refuses(() => linkMovement(db, transfer, second, admin), /déjà entièrement attribué/);
        refuses(() => linkMovement(db, addTransfer(db, -70), first, admin), /déjà entièrement lié/);
        assert.equal(findMovement(db, second).validated, false);
    });

    it('refuse un sens contraire', () => {
        refuses(() => linkMovement(db, addTransfer(db, 10), addMovement(db, band), admin), /même sens/);
    });

    it('propose les mouvements du même sens, le même montant en premier', () => {
        addMovement(db, band, { euros: 20 });
        const exact = addMovement(db, band, { euros: 10 });
        addMovement(db, band, { euros: 10, type: 'income' });
        const candidates = listCandidates(db, getTransfer(db, addTransfer(db, -10)));
        assert.deepEqual(candidates.map((each) => each.exact), [true, false]);
        assert.equal(candidates[0]!.movement.id, exact);
    });
});

describe('Retirer un lien', () => {
    it('libère le virement et remet le mouvement en attente', () => {
        const movement = addMovement(db, band);
        const transfer = addTransfer(db, -10);
        linkMovement(db, transfer, movement, admin);
        const other = addTransfer(db, -10);
        refuses(() => unlink(db, other, linkIds()[0]!), /n'existe pas/);
        unlink(db, transfer, linkIds()[0]!);
        assert.partialDeepStrictEqual(findMovement(db, movement), { validated: false, linked: false });
        assert.equal(getTransfer(db, transfer).remaining, 1000);
    });
});

describe('Règles de rapprochement', () => {
    it("restent vraies quelle que soit la suite d'opérations", () => {
        const amount = fc.integer({ min: 1, max: 30_000 });
        const signed = fc.tuple(amount, fc.boolean()).map(([cents, isExpense]) => (isExpense ? -cents : cents));
        const pick = fc.nat({ max: 50 });
        const operation = fc.oneof(
            fc.record({ kind: fc.constant('assign' as const), transfer: pick, shares: fc.array(amount, { minLength: 1, maxLength: 3 }) }),
            fc.record({ kind: fc.constant('link' as const), transfer: pick, movement: pick }),
            fc.record({ kind: fc.constant('unlink' as const), link: pick })
        );
        const scenario = fc.record({
            transfers: fc.array(signed, { minLength: 1, maxLength: 4 }),
            movements: fc.array(signed, { minLength: 1, maxLength: 4 }),
            operations: fc.array(operation, { minLength: 1, maxLength: 12 })
        });

        let done = 0;
        fc.assert(
            fc.property(scenario, ({ transfers, movements, operations }) => {
                db.exec('DELETE FROM qonto_transaction_links; DELETE FROM transactions; DELETE FROM qonto_transactions');
                const transferIds = transfers.map((cents) => addTransfer(db, cents / 100));
                for (const cents of movements) {
                    addMovement(db, band, { type: cents < 0 ? 'expense' : 'income', euros: Math.abs(cents) / 100 });
                }
                const at = <T>(list: T[], index: number) => list[index % list.length]!;

                for (const step of operations) {
                    try {
                        if (step.kind === 'assign') {
                            const transfer = getTransfer(db, at(transferIds, step.transfer));
                            const shares = step.shares.map((cents) => share(cents, band, 'Other'));
                            assignTransfer(db, transfer.id, shares, transfer.remaining, admin);
                        } else if (step.kind === 'link') {
                            const ids = db.all<{ id: number }>('SELECT id FROM transactions').map(({ id }) => id);
                            linkMovement(db, at(transferIds, step.transfer), at(ids, step.movement), admin);
                        } else {
                            const links = db.all<{ id: number; transfer: number }>(
                                `SELECT l.id, q.id AS transfer FROM qonto_transaction_links l
                                 JOIN qonto_transactions q ON q.qonto_id = l.qonto_id`
                            );
                            if (links.length === 0) continue;
                            const link = at(links, step.link);
                            unlink(db, link.transfer, link.id);
                        }
                        done++;
                    } catch (error) {
                        if (!(error instanceof UserError)) throw error;
                    }
                    checkRules();
                }
            }),
            { numRuns: 300 }
        );
        assert.ok(done > 300, `trop peu d'opérations acceptées (${done}) pour que le test ait un sens`);
    });

    /** Recalcule tout depuis les lignes brutes, sans passer par le code testé. */
    function checkRules(): void {
        const cents = (euros: number) => Math.round(euros * 100);
        const links = db.all<{ transaction_id: number; qonto_id: string; allocated_amount: number }>(
            'SELECT * FROM qonto_transaction_links'
        );
        for (const { qonto_id, amount, side } of db.all<{ qonto_id: string; amount: number; side: string }>(
            'SELECT * FROM qonto_transactions'
        )) {
            const own = links.filter((link) => link.qonto_id === qonto_id);
            assert.ok(own.every((link) => (side === 'debit' ? link.allocated_amount < 0 : link.allocated_amount > 0)));
            assert.ok(own.reduce((sum, link) => sum + Math.abs(cents(link.allocated_amount)), 0) <= cents(amount));
        }
        for (const { id, amount, type, status } of db.all<{ id: number; amount: number; type: string; status: string }>(
            'SELECT * FROM transactions'
        )) {
            const own = links.filter((link) => link.transaction_id === id);
            const covered = own.reduce((sum, link) => sum + cents(link.allocated_amount), 0);
            assert.ok(Math.abs(covered) <= cents(amount));
            assert.ok(type === 'expense' ? covered <= 0 : covered >= 0);
            assert.equal(status === 'validated', Math.abs(covered) === cents(amount));
        }
    }
});

describe('Vérification des rapprochements existants', () => {
    const messages = () => audit(db).map(({ message }) => message);

    it('repère un même virement compté deux fois', () => {
        addTransfer(db, -70, { qontoId: 'q' });
        for (const id of [band, otherBand]) addLink(db, addMovement(db, id, { euros: 70, validated: true }), -70, 'q');
        assert.equal(messages().length, 1);
        assert.match(messages()[0]!, /140,00.*montant réel de 70,00/);
    });

    it('repère un montant modifié après coup, un sens contraire, un virement annulé ou inconnu', () => {
        addTransfer(db, -30, { qontoId: 'q' });
        addTransfer(db, 10, { qontoId: 'r', status: 'reversed' });
        addLink(db, addMovement(db, band, { euros: 999, validated: true }), -30, 'q');
        addLink(db, addMovement(db, band, { euros: 10, validated: true }), 10, 'r');
        addLink(db, addMovement(db, band, { euros: 5, validated: true }), -5, 'inconnu');
        const all = messages().join('\n');
        assert.match(all, /montant de 999,00.*30,00/);
        assert.match(all, /sens contraire/);
        assert.match(all, /annulé par la banque/);
        assert.match(all, /absent des virements lus/);
        assert.equal(messages().length, 4);
    });

    it("accepte les liens d'origine, sans montant affecté", () => {
        addTransfer(db, -30, { qontoId: 'q' });
        const movement = addMovement(db, band, { euros: 30, validated: true });
        db.run("INSERT INTO qonto_transaction_links (transaction_id, qonto_id, qonto_amount) VALUES (?, 'q', -30)", movement);
        assert.deepEqual(messages(), []);
        assert.equal(findMovement(db, movement).unpaid, 0);
    });
});
