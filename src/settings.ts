import type { Database } from './db/database.ts';

/** Réglages gardés dans la table `config`, commune aux deux versions. */
export function getSetting(db: Database, key: string): string | null {
    return db.get<{ value: string | null }>('SELECT value FROM config WHERE key = ?', key)?.value || null;
}

export function setSetting(db: Database, key: string, value: string): void {
    db.run(
        `INSERT INTO config (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
        key,
        value
    );
}
