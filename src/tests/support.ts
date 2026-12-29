import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import request from 'supertest';
import { createApp, type AppOptions } from '../app.ts';
import { ROLE } from '../auth/accounts.ts';
import { hashPassword } from '../auth/passwords.ts';
import { Database } from '../db/database.ts';
import { migrate } from '../db/migrations.ts';
import type { QontoInvoices } from '../invoices/qonto-invoices.ts';

export const PASSWORD = 'un-mot-de-passe';
const PASSWORD_HASH = await hashPassword(PASSWORD);

export function createTestDatabase(): Database {
    const db = new Database(':memory:');
    migrate(db, null);
    return db;
}

export interface TestApp {
    app: Express;
    qontoInvoices: QontoInvoices;
    db: Database;
    sessionDb: Database;
    documentsDir: string;
    close: () => void;
}

export function createTestApp(options: Partial<AppOptions> = {}): TestApp {
    const db = createTestDatabase();
    const sessionDb = new Database(':memory:');
    const documentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tahprod-'));
    const { app, qontoInvoices } = createApp({ db, sessionDb, documentsDir, sessionSecret: 'secret-de-test', sessionMaxAge: 60_000, ...options });
    return {
        app,
        qontoInvoices,
        db,
        sessionDb,
        documentsDir,
        close: () => {
            sessionDb.close();
            db.close();
            fs.rmSync(documentsDir, { recursive: true });
        }
    };
}

export function addUser(db: Database, username: string, role: number): number {
    return db.run('INSERT INTO users (username, password, role) VALUES (?, ?, ?)', username, PASSWORD_HASH, role).id;
}

export function addAdmin(db: Database, username = 'admin'): number {
    return addUser(db, username, ROLE.admin);
}

export function addBand(db: Database, name: string): { id: number; userId: number } {
    const username = `${name.toLowerCase()}@example.org`;
    const userId = addUser(db, username, ROLE.band);
    const { id } = db.run('INSERT INTO bands (name, email, user_id) VALUES (?, ?, ?)', name, username, userId);
    return { id, userId };
}

export function addCredential(db: Database, bandId: number, username: string): number {
    return db.run(
        'INSERT INTO band_credentials (band_id, label, username, password) VALUES (?, ?, ?, ?)',
        bandId,
        username,
        username,
        PASSWORD_HASH
    ).id;
}

/** Identifiant de la catégorie d'une base neuve qui porte ce nom. */
export function categoryId(db: Database, name: string): number {
    return db.get<{ id: number }>('SELECT id FROM transaction_categories WHERE name = ?', name)!.id;
}

export function addMovement(
    db: Database,
    bandId: number,
    { type = 'expense', euros = 10, validated = false }: { type?: string; euros?: number; validated?: boolean } = {}
): number {
    return db.run(
        `INSERT INTO transactions (band_id, type, amount, category_id, description, transaction_date, status)
         VALUES (?, ?, ?, ?, 'Un mouvement', '2026-12-01', ?)`,
        bandId,
        type,
        euros,
        categoryId(db, 'Other'),
        validated ? 'validated' : 'pending'
    ).id;
}

export function addTransfer(
    db: Database,
    signedEuros: number,
    { qontoId = randomUUID() as string, label = 'Festival des Rives', status = 'completed' } = {}
): number {
    return db.run(
        `INSERT INTO qonto_transactions (qonto_id, amount, currency, side, settled_at, label, reference, status)
         VALUES (?, ?, 'EUR', ?, '2026-12-27T23:30:00Z', ?, 'Cachet', ?)`,
        qontoId,
        Math.abs(signedEuros),
        signedEuros < 0 ? 'debit' : 'credit',
        label,
        status
    ).id;
}

export function addLink(db: Database, movementId: number, signedEuros: number, qontoId = 'virement-1'): void {
    db.run(
        `INSERT INTO qonto_transaction_links (transaction_id, qonto_id, qonto_label, qonto_settled_at, allocated_amount)
         VALUES (?, ?, 'Festival des Rives', '2026-12-01T23:30:00Z', ?)`,
        movementId,
        qontoId,
        signedEuros
    );
}

export async function logInAs(app: Express, username: string) {
    const agent = request.agent(app);
    await agent.post('/connexion').type('form').send({ username, password: PASSWORD }).expect(303);
    return agent;
}
