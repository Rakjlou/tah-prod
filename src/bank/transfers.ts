import { toDay } from '../dates.ts';
import type { Database } from '../db/database.ts';
import type { Cents } from '../money.ts';
import type { MovementType } from '../movements/movements.ts';
import { UserError } from '../user-error.ts';

/** Une ligne du compte bancaire, dans un sens ou dans l'autre. */
export interface Transfer {
    id: number;
    qontoId: string;
    type: MovementType;
    /** Toujours positif, comme pour un mouvement. */
    cents: Cents;
    /** Ce qui n'est lié à aucun mouvement. */
    remaining: Cents;
    label: string;
    details: string | null;
    day: string | null;
    completed: boolean;
    /** Vrai si un admin a décidé que le reste ne concerne aucun groupe. */
    setAside: boolean;
    /** Groupes entre lesquels il est réparti. */
    bandNames: string[];
}

interface TransferRow {
    id: number;
    qonto_id: string;
    side: 'credit' | 'debit';
    cents: number;
    linked: number;
    label: string | null;
    reference: string | null;
    note: string | null;
    settled_at: string;
    status: string;
    set_aside_at: string | null;
    band_names: string;
}

/**
 * Montant d'un lien `l`, en centimes. Les plus anciens n'ont pas de montant
 * affecté : ils valent alors tout le virement.
 */
export const LINK_CENTS =
    'CAST(ROUND(COALESCE(NULLIF(l.allocated_amount, 0), l.qonto_amount, 0) * 100) AS INTEGER)';

const SELECT = `
    SELECT * FROM (
        SELECT q.*, CAST(ROUND(q.amount * 100) AS INTEGER) AS cents,
               COALESCE((SELECT SUM(ABS(${LINK_CENTS})) FROM qonto_transaction_links l
                         WHERE l.qonto_id = q.qonto_id), 0) AS linked,
               (SELECT json_group_array(DISTINCT b.name) FROM qonto_transaction_links l
                JOIN transactions t ON t.id = l.transaction_id JOIN bands b ON b.id = t.band_id
                WHERE l.qonto_id = q.qonto_id) AS band_names
        FROM qonto_transactions q
    )`;

const TO_ASSIGN = "status = 'completed' AND linked < cents AND set_aside_at IS NULL";
const FILTERS = {
    toAssign: TO_ASSIGN,
    assigned: 'linked > 0',
    setAside: 'set_aside_at IS NOT NULL'
};
export type TransferFilter = keyof typeof FILTERS;

function toTransfer(row: TransferRow): Transfer {
    return {
        id: row.id,
        qontoId: row.qonto_id,
        type: row.side === 'debit' ? 'expense' : 'income',
        cents: row.cents,
        remaining: Math.max(0, row.cents - row.linked),
        label: row.label || 'Virement',
        details: row.reference || row.note,
        day: toDay(row.settled_at),
        completed: row.status === 'completed',
        setAside: row.set_aside_at !== null,
        bandNames: JSON.parse(row.band_names)
    };
}

export function listTransfers(db: Database, filter: TransferFilter): Transfer[] {
    return db.all<TransferRow>(`${SELECT} WHERE ${FILTERS[filter]} ORDER BY settled_at DESC, id DESC`).map(toTransfer);
}

export function countToAssign(db: Database): number {
    return db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM (${SELECT} WHERE ${TO_ASSIGN})`)!.count;
}

export function getTransfer(db: Database, id: number): Transfer {
    const row = db.get<TransferRow>(`${SELECT} WHERE id = ?`, id);
    if (!row) throw new UserError(404, "Ce virement n'existe pas.");
    return toTransfer(row);
}

/** Met de côté tout ce qui reste à attribuer et date d'avant ce jour. Renvoie le nombre de virements. */
export function setAsideBefore(db: Database, day: string): number {
    const old = listTransfers(db, 'toAssign').filter((transfer) => transfer.day !== null && transfer.day < day);
    db.transaction(() => {
        for (const { id } of old) setAside(db, id, true);
    });
    return old.length;
}

export function setAside(db: Database, id: number, aside: boolean): void {
    db.run(`UPDATE qonto_transactions SET set_aside_at = ${aside ? 'CURRENT_TIMESTAMP' : 'NULL'} WHERE id = ?`, id);
}
