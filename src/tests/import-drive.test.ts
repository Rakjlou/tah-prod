import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DocumentStore } from '../movements/documents.ts';
import { applyImport, planImport, repairName } from '../movements/import-drive.ts';
import { addBand, addMovement, createTestDatabase } from './support.ts';

describe('Récupération des justificatifs de Google Drive', () => {
    const db = createTestDatabase();
    const band = addBand(db, 'Orage').id;
    let root: string;
    let store: DocumentStore;
    let stored: string;
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-'));
        stored = fs.mkdtempSync(path.join(os.tmpdir(), 'tahprod-'));
        store = new DocumentStore(db, stored);
    });
    afterEach(() => {
        db.exec('DELETE FROM transactions');
        for (const dir of [root, stored]) fs.rmSync(dir, { recursive: true });
    });

    const document = (movement: number, filename: string) =>
        db.run("INSERT INTO transaction_documents (transaction_id, drive_file_id, filename) VALUES (?, 'drive', ?)", movement, filename).id;
    const put = (folder: string, name: string, content = name) => {
        const dir = path.join(root, 'Tah Prod - Orage', 'Transactions', folder);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, name), content);
    };
    const contents = (movement: number) =>
        store.list(movement).map(({ filename, storedName }) => [
            filename,
            storedName && fs.readFileSync(path.join(stored, storedName), 'utf8')
        ]);

    it('range chaque fichier avec son mouvement, même si le téléchargement a changé son nom', () => {
        const [first, second] = [addMovement(db, band), addMovement(db, band)];
        document(first, 'facture.pdf');
        document(first, 'facture.pdf');
        document(first, 'devis: "studio".pdf');
        document(second, 'facture.pdf');
        put(`${first}_un_mouvement`, 'facture.pdf', 'A');
        put(`${first}_un_mouvement`, 'facture(1).pdf', 'B');
        put(`${first}_un_mouvement`, 'devis_ _studio_.pdf', 'C');
        put(`${second}_un_mouvement`, 'facture.pdf', 'D');

        const plan = planImport(db, root);
        assert.deepEqual([plan.found.length, plan.missing.length, plan.unknown.length], [4, 0, 0]);
        assert.deepEqual(fs.readdirSync(stored), [], 'rien n\'est copié avant de l\'avoir demandé');
        applyImport(db, store, plan);
        assert.deepEqual(contents(first).map(([, content]) => content).sort(), ['A', 'B', 'C']);
        assert.deepEqual(contents(second), [['facture.pdf', 'D']]);

        const again = planImport(db, root);
        assert.deepEqual([again.found.length, again.missing.length], [0, 0]);
    });

    it('signale ce qui manque et ce qui est en trop, sans rien deviner', () => {
        const [first, second] = [addMovement(db, band), addMovement(db, band)];
        document(first, 'reçu.pdf');
        document(second, 'billet.pdf');
        put(`${first}_un_mouvement`, 'reçu.pdf');
        put(`${first}_un_mouvement`, 'ajouté-dans-drive.pdf');
        put('999_inconnu', 'billet.pdf');
        put('Invoices', 'billet.pdf');
        const plan = planImport(db, root);
        assert.deepEqual(plan.found.map(({ filename }) => filename), ['reçu.pdf']);
        assert.deepEqual(plan.missing.map(({ movementId }) => movementId), [second]);
        assert.deepEqual(plan.unknown.map((file) => path.basename(file)), ['ajouté-dans-drive.pdf']);
    });

    it('répare les accents abîmés par la version 1', () => {
        const broken = Buffer.from('reçu été.pdf').toString('latin1');
        const movement = addMovement(db, band);
        document(movement, broken);
        put(`${movement}_un`, broken);
        applyImport(db, store, planImport(db, root));
        assert.equal(store.list(movement)[0]!.filename, 'reçu été.pdf');
        assert.equal(planImport(db, root).unknown.length, 0);
        for (const name of ['simple.pdf', 'reçu.pdf', '12 €.pdf']) assert.equal(repairName(name), name);
    });
});
