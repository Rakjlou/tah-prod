import type { Database } from '../db/database.ts';
import { UserError } from '../user-error.ts';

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

/** À appeler dans la même transaction que la création du compte. */
export function requireFreeUsername(db: Database, username: string): void {
    if (findAccountByUsername(db, username)) {
        throw new UserError(409, `L'identifiant « ${username} » est déjà pris.`);
    }
}

export function setPassword(db: Database, account: Pick<Account, 'kind' | 'id'>, passwordHash: string): void {
    const table = account.kind === 'user' ? 'users' : 'band_credentials';
    db.run(`UPDATE ${table} SET password = ? WHERE id = ?`, passwordHash, account.id);
}

export function listAdmins(db: Database): { id: number; username: string }[] {
    return db.all('SELECT id, username FROM users WHERE role & ? ORDER BY username', ROLE.admin);
}

export function createAdmin(db: Database, username: string, passwordHash: string): number {
    return db.transaction(() => {
        requireFreeUsername(db, username);
        return db.run(
            'INSERT INTO users (username, password, role) VALUES (?, ?, ?)',
            username,
            passwordHash,
            ROLE.admin
        ).id;
    });
}

/**
 * Un compte cité dans l'historique (validation, lien bancaire) perd ses droits
 * mais reste dans la base, pour qu'on sache toujours qui a fait quoi.
 */
export function removeAdmin(db: Database, id: number): void {
    db.transaction(() => {
        const isCited = db.get(
            `SELECT 1 WHERE EXISTS (SELECT 1 FROM transactions WHERE validated_by = ?1)
                 OR EXISTS (SELECT 1 FROM qonto_transaction_links WHERE linked_by = ?1)
                 OR EXISTS (SELECT 1 FROM bands WHERE user_id = ?1)`,
            id
        );
        if (isCited) {
            db.run('UPDATE users SET role = role & ~? WHERE id = ?', ROLE.admin, id);
        } else {
            db.run('DELETE FROM users WHERE id = ?', id);
        }
    });
}
