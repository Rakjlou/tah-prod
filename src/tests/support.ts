import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../app.ts';
import { ROLE } from '../auth/accounts.ts';
import { hashPassword } from '../auth/passwords.ts';
import { Database } from '../db/database.ts';
import { migrate } from '../db/migrations.ts';

export const PASSWORD = 'un-mot-de-passe';
const PASSWORD_HASH = await hashPassword(PASSWORD);

export function createTestDatabase(): Database {
    const db = new Database(':memory:');
    migrate(db, null);
    return db;
}

export interface TestApp {
    app: Express;
    db: Database;
    sessionDb: Database;
    close: () => void;
}

export function createTestApp(): TestApp {
    const db = createTestDatabase();
    const sessionDb = new Database(':memory:');
    const app = createApp({ db, sessionDb, sessionSecret: 'secret-de-test', sessionMaxAge: 60_000 });
    return {
        app,
        db,
        sessionDb,
        close: () => {
            sessionDb.close();
            db.close();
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

export async function logInAs(app: Express, username: string) {
    const agent = request.agent(app);
    await agent.post('/connexion').type('form').send({ username, password: PASSWORD }).expect(303);
    return agent;
}
