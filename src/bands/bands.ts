import { requireFreeUsername, ROLE } from '../auth/accounts.ts';
import type { Database } from '../db/database.ts';
import type { Cents } from '../money.ts';
import { UserError } from '../user-error.ts';

export interface Band {
    id: number;
    name: string;
    email: string;
    userId: number;
    archived: boolean;
}

export interface BandSummary extends Band {
    balance: Cents;
    pending: number;
}

export interface Credential {
    id: number;
    label: string;
    username: string;
}

interface BandRow {
    id: number;
    name: string;
    email: string;
    user_id: number;
    archived_at: string | null;
}

function toBand(row: BandRow): Band {
    return { id: row.id, name: row.name, email: row.email, userId: row.user_id, archived: row.archived_at !== null };
}

export function findBand(db: Database, id: number): Band | undefined {
    const row = db.get<BandRow>('SELECT * FROM bands WHERE id = ?', id);
    return row && toBand(row);
}

export function listBands(db: Database): BandSummary[] {
    return db
        .all<BandRow & { balance: number; pending: number }>(
            // Chaque montant est converti en centimes avant l'addition
            `SELECT b.*,
                    COALESCE(SUM(CAST(ROUND(t.amount * 100) AS INTEGER) * (CASE t.type WHEN 'income' THEN 1 ELSE -1 END))
                             FILTER (WHERE t.status = 'validated'), 0) AS balance,
                    COUNT(t.id) FILTER (WHERE t.status = 'pending') AS pending
             FROM bands b LEFT JOIN transactions t ON t.band_id = b.id
             GROUP BY b.id
             ORDER BY b.name COLLATE NOCASE`
        )
        .map((row) => ({ ...toBand(row), balance: row.balance, pending: row.pending }));
}

export function createBand(db: Database, name: string, email: string, passwordHash: string): number {
    return db.transaction(() => {
        requireFreeUsername(db, email);
        const user = db.run('INSERT INTO users (username, password, role) VALUES (?, ?, ?)', email, passwordHash, ROLE.band);
        return db.run('INSERT INTO bands (name, email, user_id) VALUES (?, ?, ?)', name, email, user.id).id;
    });
}

export function renameBand(db: Database, id: number, name: string): void {
    db.run('UPDATE bands SET name = ? WHERE id = ?', name, id);
}

export function setArchived(db: Database, id: number, archived: boolean): void {
    db.run(`UPDATE bands SET archived_at = ${archived ? 'CURRENT_TIMESTAMP' : 'NULL'} WHERE id = ?`, id);
}

export function hasHistory(db: Database, id: number): boolean {
    return (
        db.get(
            `SELECT 1 WHERE EXISTS (SELECT 1 FROM transactions WHERE band_id = ?1)
                 OR EXISTS (SELECT 1 FROM invoices WHERE band_id = ?1)
                 OR EXISTS (SELECT 1 FROM config WHERE key = 'org_band_id' AND CAST(value AS INTEGER) = ?1)`,
            id
        ) !== undefined
    );
}

/** Supprimer un groupe efface tout ce qui en dépend : réservé à un groupe créé par erreur. */
export function deleteBand(db: Database, band: Band): void {
    db.transaction(() => {
        if (hasHistory(db, band.id)) {
            throw new UserError(409, 'Ce groupe a un historique : il peut être archivé, pas supprimé.');
        }
        db.run('DELETE FROM users WHERE id = ?', band.userId);
    });
}

export function listCredentials(db: Database, bandId: number): Credential[] {
    return db.all('SELECT id, label, username FROM band_credentials WHERE band_id = ? ORDER BY label COLLATE NOCASE', bandId);
}

export function createCredential(
    db: Database,
    bandId: number,
    { label, username, passwordHash }: { label: string; username: string; passwordHash: string }
): void {
    db.transaction(() => {
        requireFreeUsername(db, username);
        db.run(
            'INSERT INTO band_credentials (band_id, label, username, password) VALUES (?, ?, ?, ?)',
            bandId,
            label,
            username,
            passwordHash
        );
    });
}

export function deleteCredential(db: Database, id: number): void {
    db.run('DELETE FROM band_credentials WHERE id = ?', id);
}
