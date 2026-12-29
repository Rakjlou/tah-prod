import type { Database } from '../db/database.ts';

/** Valeurs stockées dans users.role, combinables. */
export const ROLE = { admin: 1, band: 2 } as const;

/**
 * On se connecte soit avec le compte principal (table users), soit avec un accès
 * supplémentaire d'un groupe (table band_credentials).
 */
export type AccountKind = 'user' | 'credential';

export interface Account {
    kind: AccountKind;
    id: number;
    /** Ligne de `users` au nom de laquelle les actions sont enregistrées. */
    userId: number;
    username: string;
    isAdmin: boolean;
    band: { id: number; name: string } | null;
    passwordHash: string;
}

interface AccountRow {
    id: number;
    user_id: number;
    username: string;
    password: string;
    role: number;
    band_id: number | null;
    band_name: string | null;
}

const SELECT: Record<AccountKind, string> = {
    user: `SELECT u.id, u.id AS user_id, u.username, u.password, u.role,
                  b.id AS band_id, b.name AS band_name
           FROM users u LEFT JOIN bands b ON b.user_id = u.id`,
    // Un accès de groupe ne donne jamais de droits d'administration
    credential: `SELECT a.id, b.user_id, a.username, a.password, ${ROLE.band} AS role,
                        b.id AS band_id, b.name AS band_name
                 FROM band_credentials a JOIN bands b ON b.id = a.band_id`
};

function toAccount(kind: AccountKind, row: AccountRow | undefined): Account | undefined {
    if (!row) return undefined;
    const isBand = (row.role & ROLE.band) !== 0;
    return {
        kind,
        id: row.id,
        userId: row.user_id,
        username: row.username,
        isAdmin: (row.role & ROLE.admin) !== 0,
        band: isBand && row.band_id !== null ? { id: row.band_id, name: row.band_name! } : null,
        passwordHash: row.password
    };
}

export function findAccountByUsername(db: Database, username: string): Account | undefined {
    return (
        toAccount('user', db.get(`${SELECT.user} WHERE u.username = ?`, username)) ??
        toAccount('credential', db.get(`${SELECT.credential} WHERE a.username = ?`, username))
    );
}

export function findAccount(db: Database, kind: AccountKind, id: number): Account | undefined {
    const alias = kind === 'user' ? 'u' : 'a';
    return toAccount(kind, db.get(`${SELECT[kind]} WHERE ${alias}.id = ?`, id));
}

export function createAdmin(db: Database, username: string, passwordHash: string): number {
    return db.transaction(() => {
        if (findAccountByUsername(db, username)) {
            throw new Error(`L'identifiant « ${username} » est déjà pris`);
        }
        return db.run(
            'INSERT INTO users (username, password, role) VALUES (?, ?, ?)',
            username,
            passwordHash,
            ROLE.admin
        ).id;
    });
}
