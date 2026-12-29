import type { Database } from '../db/database.ts';
import { formatEuros, type Cents } from '../money.ts';

export interface Finding {
    message: string;
    /** Absents si la page correspondante n'existe pas. */
    transferId?: number;
    movement?: { bandId: number; id: number };
}

interface LinkRow {
    id: number;
    movement_id: number;
    band_id: number;
    band_name: string;
    description: string;
    type: 'income' | 'expense';
    movement_status: string;
    movement_amount: number;
    transfer_id: number | null;
    qonto_id: string;
    label: string | null;
    side: 'credit' | 'debit' | null;
    transfer_status: string | null;
    transfer_amount: number | null;
    recorded_amount: number | null;
    allocated: number;
}

/**
 * Cherche les rapprochements incohérents, sans rien modifier. N'utilise que les
 * colonnes de la version 1 : fonctionne aussi sur une base pas encore migrée.
 */
export function audit(db: Database): Finding[] {
    const links = db.all<LinkRow>(
        `SELECT l.id, t.id AS movement_id, t.band_id, b.name AS band_name, t.description, t.type,
                t.status AS movement_status, CAST(ROUND(t.amount * 100) AS INTEGER) AS movement_amount,
                q.id AS transfer_id, l.qonto_id, COALESCE(q.label, l.qonto_label) AS label, q.side,
                q.status AS transfer_status, CAST(ROUND(q.amount * 100) AS INTEGER) AS transfer_amount,
                CAST(ROUND(ABS(l.qonto_amount) * 100) AS INTEGER) AS recorded_amount,
                CAST(ROUND(COALESCE(NULLIF(l.allocated_amount, 0), l.qonto_amount, 0) * 100) AS INTEGER) AS allocated
         FROM qonto_transaction_links l
         JOIN transactions t ON t.id = l.transaction_id JOIN bands b ON b.id = t.band_id
         LEFT JOIN qonto_transactions q ON q.qonto_id = l.qonto_id
         ORDER BY l.id`
    );
    const findings: Finding[] = [];
    const sum = (rows: LinkRow[]): Cents => rows.reduce((total, row) => total + Math.abs(row.allocated), 0);

    for (const rows of Map.groupBy(links, (row) => row.qonto_id).values()) {
        const [first] = rows as [LinkRow, ...LinkRow[]];
        const name = `Virement « ${first.label ?? 'sans nom'} »`;
        const place = first.transfer_id === null ? {} : { transferId: first.transfer_id };
        const report = (message: string) => findings.push({ ...place, message: `${name} : ${message}` });

        const { transfer_amount: amount, recorded_amount: recorded } = first;
        if (first.transfer_id === null || amount === null) {
            report('lié à un mouvement, mais absent des virements lus chez Qonto.');
            continue;
        }
        if (sum(rows) > amount) {
            report(`${formatEuros(sum(rows))} attribués pour un montant réel de ${formatEuros(amount)}.`);
        }
        if (new Set(rows.map((row) => row.movement_id)).size < rows.length) report('lié plusieurs fois au même mouvement.');
        if (first.transfer_status !== 'completed') report('annulé par la banque, mais toujours lié à un mouvement.');
        if (recorded !== null && recorded !== amount) {
            report(`enregistré à ${formatEuros(recorded)} au moment du lien, alors que Qonto indique ${formatEuros(amount)}.`);
        }
    }

    for (const rows of Map.groupBy(links, (row) => row.movement_id).values()) {
        const [first] = rows as [LinkRow, ...LinkRow[]];
        const { band_id: bandId, movement_id: id, movement_amount: amount } = first;
        const report = (message: string) =>
            findings.push({ movement: { bandId, id }, message: `${first.band_name}, « ${first.description} » : ${message}` });

        const isValidated = first.movement_status === 'validated';
        if (sum(rows) > amount || (isValidated && sum(rows) < amount)) {
            report(`montant de ${formatEuros(amount)}, mais ${formatEuros(sum(rows))} de virements liés.`);
        }
        if (!isValidated && sum(rows) >= amount) report('entièrement lié, mais toujours en attente.');
        const expectedSide = first.type === 'expense' ? 'debit' : 'credit';
        const goesTheOtherWay = (row: LinkRow) =>
            (row.side !== null && row.side !== expectedSide) || (first.type === 'expense' ? row.allocated > 0 : row.allocated < 0);
        if (rows.some(goesTheOtherWay)) report("lié à un virement de sens contraire.");
    }
    return findings;
}
