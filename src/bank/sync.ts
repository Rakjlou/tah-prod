import type { Database } from '../db/database.ts';
import { getSetting, setSetting } from '../settings/settings.ts';
import type { QontoClient } from '../qonto/client.ts';
import { fetchTransactions, type QontoTransaction } from './transactions.ts';

const CHECKPOINT = 'qonto_checkpoint';
/** Relit un peu plus que nécessaire, au cas où les horloges diffèrent. */
const OVERLAP_MS = 60 * 60 * 1000;

interface Checkpoint {
    /** Une autre clé peut donner accès à d'autres comptes : tout est alors relu. */
    login: string;
    at: string;
}

export class QontoSync {
    readonly #db: Database;
    readonly #qonto: QontoClient;
    #running: Promise<number> | null = null;

    constructor(db: Database, qonto: QontoClient) {
        this.#db = db;
        this.#qonto = qonto;
    }

    /** Instant de la dernière lecture complète avec la clé actuelle. */
    get lastRun(): Date | null {
        const checkpoint = this.#checkpoint();
        return checkpoint && new Date(checkpoint.at);
    }

    /** Renvoie le nombre de nouveaux virements. Deux demandes simultanées partagent la même lecture. */
    run(): Promise<number> {
        this.#running ??= this.#run().finally(() => {
            this.#running = null;
        });
        return this.#running;
    }

    async #run(): Promise<number> {
        const login = this.#qonto.login;
        const startedAt = new Date();
        const last = this.lastRun;
        const since = last && new Date(last.getTime() - OVERLAP_MS).toISOString();
        const transactions = await fetchTransactions(this.#qonto, since);

        // Tout ou rien : si une page a échoué, on repartira du même point
        return this.#db.transaction(() => {
            const before = this.#count();
            for (const transaction of transactions) save(this.#db, transaction);
            const checkpoint: Checkpoint = { login: login!, at: startedAt.toISOString() };
            setSetting(this.#db, CHECKPOINT, JSON.stringify(checkpoint));
            return this.#count() - before;
        });
    }

    #checkpoint(): Checkpoint | null {
        const stored = getSetting(this.#db, CHECKPOINT);
        if (!stored) return null;
        const checkpoint = JSON.parse(stored) as Checkpoint;
        return checkpoint.login === this.#qonto.login ? checkpoint : null;
    }

    #count(): number {
        return this.#db.get<{ count: number }>('SELECT COUNT(*) AS count FROM qonto_transactions')!.count;
    }
}

function save(db: Database, transaction: QontoTransaction): void {
    db.run(
        `INSERT INTO qonto_transactions (
             qonto_id, qonto_transaction_id, amount, currency, side, settled_at, emitted_at, label, reference, note,
             operation_type, status, raw_data, organization_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(qonto_id) DO UPDATE SET
             amount = excluded.amount, currency = excluded.currency, side = excluded.side,
             settled_at = excluded.settled_at, emitted_at = excluded.emitted_at, label = excluded.label,
             reference = excluded.reference, note = excluded.note, operation_type = excluded.operation_type,
             status = excluded.status, raw_data = excluded.raw_data, fetched_at = CURRENT_TIMESTAMP`,
        transaction.id,
        transaction.transaction_id,
        transaction.amount,
        transaction.currency,
        transaction.side,
        transaction.settled_at ?? transaction.emitted_at,
        transaction.emitted_at,
        transaction.label,
        transaction.reference,
        transaction.note,
        transaction.operation_type,
        transaction.status,
        JSON.stringify(transaction)
    );
}
