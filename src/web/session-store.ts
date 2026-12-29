import session from 'express-session';
import type { Database } from '../db/database.ts';

type Callback = (error?: unknown) => void;

const PURGE_INTERVAL_MS = 60 * 60 * 1000;

/** Sessions gardées dans SQLite, pour survivre à un redémarrage. */
export class SessionStore extends session.Store {
    readonly #db: Database;
    readonly #maxAge: number;
    #nextPurge = 0;

    constructor(db: Database, maxAge: number) {
        super();
        this.#db = db;
        this.#maxAge = maxAge;
        db.exec(`CREATE TABLE IF NOT EXISTS web_sessions (
            id TEXT PRIMARY KEY,
            data TEXT NOT NULL,
            expires_at INTEGER NOT NULL
        )`);
    }

    override get(id: string, callback: (error: unknown, data?: session.SessionData | null) => void): void {
        let data: session.SessionData | null;
        try {
            const row = this.#db.get<{ data: string }>(
                'SELECT data FROM web_sessions WHERE id = ? AND expires_at > ?',
                id,
                Date.now()
            );
            data = row ? JSON.parse(row.data) : null;
        } catch (error) {
            return callback(error);
        }
        callback(null, data);
    }

    override set(id: string, data: session.SessionData, callback: Callback = () => {}): void {
        this.#write(callback, () => {
            this.#purge();
            this.#db.run(
                `INSERT INTO web_sessions (id, data, expires_at) VALUES (?, ?, ?)
                 ON CONFLICT (id) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at`,
                id,
                JSON.stringify(data),
                this.#expiry(data)
            );
        });
    }

    override touch(id: string, data: session.SessionData, callback: Callback = () => {}): void {
        this.#write(callback, () => {
            this.#db.run('UPDATE web_sessions SET expires_at = ? WHERE id = ?', this.#expiry(data), id);
        });
    }

    override destroy(id: string, callback: Callback = () => {}): void {
        this.#write(callback, () => {
            this.#db.run('DELETE FROM web_sessions WHERE id = ?', id);
        });
    }

    #write(callback: Callback, work: () => void): void {
        try {
            work();
        } catch (error) {
            return callback(error);
        }
        callback();
    }

    #expiry(data: session.SessionData): number {
        return data.cookie.expires ? new Date(data.cookie.expires).getTime() : Date.now() + this.#maxAge;
    }

    #purge(): void {
        const now = Date.now();
        if (now < this.#nextPurge) return;
        this.#nextPurge = now + PURGE_INTERVAL_MS;
        this.#db.run('DELETE FROM web_sessions WHERE expires_at <= ?', now);
    }
}
