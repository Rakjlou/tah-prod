import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Database } from '../db/database.ts';
import { migrate, MIGRATIONS, missingColumns, schemaVersion } from '../db/migrations.ts';
import { openDatabase } from '../db/open.ts';
import { addAdmin, createTestDatabase } from './support.ts';

describe('Transactions SQLite', () => {
    let db: Database;
    beforeEach(() => {
        db = createTestDatabase();
    });
    afterEach(() => db.close());

    const userCount = () => db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')!.n;

    it('enregistre tout', () => {
        const id = db.transaction(() => addAdmin(db, 'a'));
        assert.equal(id, 1);
        assert.equal(userCount(), 1);
    });

    it("n'enregistre rien en cas d'erreur, et reste utilisable", () => {
        assert.throws(
            () =>
                db.transaction(() => {
                    addAdmin(db, 'a');
                    throw new Error('panne');
                }),
            /panne/
        );
        assert.equal(userCount(), 0);
        db.transaction(() => addAdmin(db, 'b'));
        assert.equal(userCount(), 1);
    });

    it('refuse une fonction asynchrone', () => {
        assert.throws(() => db.transaction(async () => addAdmin(db, 'a')), /synchrone/);
        assert.equal(userCount(), 0);
    });

    it('refuse une transaction dans une autre', () => {
        assert.throws(() => db.transaction(() => db.transaction(() => 1)), /imbriquées/);
    });

    it('fait respecter les clés étrangères', () => {
        assert.throws(() => db.run("INSERT INTO bands (name, email, user_id) VALUES ('x', 'x', 99)"), /FOREIGN KEY/);
    });
});

describe('Migrations', () => {
    let dir: string;
    let db: Database;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tahprod-'));
        db = new Database(path.join(dir, 'tahprod.db'));
    });
    afterEach(() => {
        db.close();
        fs.rmSync(dir, { recursive: true });
    });

    const categoryCount = (from: Database) =>
        from.get<{ n: number }>('SELECT COUNT(*) AS n FROM transaction_categories')!.n;

    /** Crée la base exactement comme la version 1. */
    function createLegacySchema(): void {
        const { SCHEMA_OPERATIONS } = createRequire(import.meta.url)('../../lib/db/schema.js') as {
            SCHEMA_OPERATIONS: { sql: string }[];
        };
        for (const { sql } of SCHEMA_OPERATIONS) db.exec(sql);
    }

    const schemaOf = (from: Database) =>
        from.all("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
    const normalized = (from: Database) => JSON.stringify(schemaOf(from)).replace(/(\\n|\s)+/g, ' ');

    it('prépare une base neuve, sans copie', () => {
        assert.equal(migrate(db, path.join(dir, 'backups')), null);
        assert.equal(schemaVersion(db), MIGRATIONS.length);
        assert.equal(categoryCount(db), 8);
        assert.equal(fs.existsSync(path.join(dir, 'backups')), false);
    });

    it("part du même schéma que la version 1", () => {
        createLegacySchema();
        const fresh = new Database(':memory:');
        migrate(fresh, null, MIGRATIONS.slice(0, 1));
        assert.equal(normalized(fresh), normalized(db));
        fresh.close();
    });

    it('copie une base existante avant de la modifier, et garde ses données', () => {
        createLegacySchema();
        addAdmin(db, 'noe');
        const backup = migrate(db, path.join(dir, 'backups'));
        assert.ok(backup);

        const copy = new Database(backup);
        for (const each of [db, copy]) {
            assert.deepEqual(each.all('SELECT username FROM users').map((row) => ({ ...(row as object) })), [
                { username: 'noe' }
            ]);
            assert.equal(categoryCount(each), 0, "n'ajoute pas de catégories à une base existante");
        }
        assert.equal(schemaVersion(copy), 0);
        copy.close();

        assert.equal(migrate(db, path.join(dir, 'backups')), null, 'ne refait rien au démarrage suivant');
        assert.equal(fs.readdirSync(path.join(dir, 'backups')).length, 1);
    });

    it("laisse la version 1 écrire dans la base mise à jour", () => {
        createLegacySchema();
        migrate(db, null);
        const user = addAdmin(db);
        // Requêtes de lib/db/*.js
        db.run('INSERT INTO bands (name, email, user_id, folder_id, accounting_spreadsheet_id, invoices_folder_id) VALUES (?, ?, ?, ?, ?, ?)', 'Orage', 'o', user, null, null, null);
        db.run("INSERT INTO transaction_categories (name, type) VALUES ('Autre', 'both')");
        db.run('INSERT INTO transactions (band_id, type, amount, category_id, description, transaction_date) VALUES (1, ?, ?, 1, ?, ?)', 'income', 12.5, 'x', null);
        db.run("INSERT INTO transaction_documents (transaction_id, drive_file_id, filename) VALUES (1, 'drive', 'a.pdf')");
        assert.equal(db.all('SELECT * FROM transaction_documents').length, 1);
    });

    it('annule entièrement une migration qui échoue', () => {
        migrate(db, null);
        const broken = [
            ...MIGRATIONS,
            {
                name: 'cassee',
                up: (each: Database) => {
                    each.exec('CREATE TABLE brouillon (id INTEGER)');
                    each.exec('INSERT INTO inconnue VALUES (1)');
                }
            }
        ];
        assert.throws(() => migrate(db, null, broken), /cassee/);
        assert.equal(schemaVersion(db), MIGRATIONS.length);
        assert.equal(db.get("SELECT 1 FROM sqlite_schema WHERE name = 'brouillon'"), undefined);
    });

    it('refuse une base plus récente que le code', () => {
        migrate(db, null);
        db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
        assert.throws(() => migrate(db, null), /plus récente/);
    });

    it('refuse de démarrer sur une base ancienne à qui il manque des colonnes', () => {
        createLegacySchema();
        migrate(db, null);
        assert.deepEqual(missingColumns(db), []);
        db.exec('ALTER TABLE qonto_transaction_links DROP COLUMN allocated_amount');
        assert.deepEqual(missingColumns(db), ['qonto_transaction_links.allocated_amount']);
        assert.throws(() => openDatabase(dir), /qonto_transaction_links\.allocated_amount/);
    });
});
