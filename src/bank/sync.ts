import type { Database } from '../db/database.ts';
import { getSetting, setSetting } from '../settings/settings.ts';
import { UserError } from '../user-error.ts';
import { fetchTransactions, listAccounts, type QontoKey, type QontoTransaction } from './qonto.ts';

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
    readonly #envKey: QontoKey | null;
    readonly #url: string;
    #running: Promise<number> | null = null;

    constructor(db: Database, envKey: QontoKey | null, url: string) {
        this.#db = db;
        this.#envKey = envKey;
        this.#url = url;
    }

    get configured(): boolean {
        return this.#key() !== null;
    }

    /** Identifiant de la clé actuelle. La clé secrète, elle, n'est jamais montrée. */
    get login(): string | null {
        return this.#key()?.login ?? null;
    }

    /** N'enregistre la clé que si Qonto l'accepte. */
    async changeKey(key: QontoKey): Promise<void> {
        await listAccounts(key, this.#url);
        this.#db.transaction(() => {
            setSetting(this.#db, 'qonto_api_login', key.login);
            setSetting(this.#db, 'qonto_api_secret', key.secret);
        });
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
        const key = this.#key();
        if (!key) throw new UserError(409, "La clé API Qonto n'est pas renseignée.");

        const startedAt = new Date();
        const last = this.lastRun;
        const since = last && new Date(last.getTime() - OVERLAP_MS).toISOString();
        const transactions = await fetchTransactions(key, since, this.#url);

        // Tout ou rien : si une page a échoué, on repartira du même point
        return this.#db.transaction(() => {
            const before = this.#count();
            for (const transaction of transactions) save(this.#db, transaction);
            const checkpoint: Checkpoint = { login: key.login, at: startedAt.toISOString() };
            setSetting(this.#db, CHECKPOINT, JSON.stringify(checkpoint));
            return this.#count() - before;
        });
    }

    #key(): QontoKey | null {
        const login = getSetting(this.#db, 'qonto_api_login') ?? this.#envKey?.login;
        const secret = getSetting(this.#db, 'qonto_api_secret') ?? this.#envKey?.secret;
        return login && secret ? { login, secret } : null;
    }

    #checkpoint(): Checkpoint | null {
        const stored = getSetting(this.#db, CHECKPOINT);
        if (!stored) return null;
        const checkpoint = JSON.parse(stored) as Checkpoint;
        return checkpoint.login === this.#key()?.login ? checkpoint : null;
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
