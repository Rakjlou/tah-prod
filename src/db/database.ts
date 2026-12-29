/**
 * Seul fichier qui connaît le module SQLite utilisé. Le reste du code ne passe
 * que par la classe Database.
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export type Param = SQLInputValue;

export class Database {
    readonly #db: DatabaseSync;
    #inTransaction = false;

    constructor(file: string, { readOnly = false }: { readOnly?: boolean } = {}) {
        this.#db = new DatabaseSync(file, { enableForeignKeyConstraints: true, timeout: 5000, readOnly });
        if (!readOnly) this.#db.exec('PRAGMA journal_mode = WAL');
    }

    get<Row>(sql: string, ...params: Param[]): Row | undefined {
        return this.#db.prepare(sql).get(...params) as Row | undefined;
    }

    all<Row>(sql: string, ...params: Param[]): Row[] {
        return this.#db.prepare(sql).all(...params) as Row[];
    }

    run(sql: string, ...params: Param[]): { id: number; changes: number } {
        const result = this.#db.prepare(sql).run(...params);
        return { id: Number(result.lastInsertRowid), changes: Number(result.changes) };
    }

    exec(sql: string): void {
        this.#db.exec(sql);
    }

    /**
     * Exécute `work` en entier ou pas du tout. La fonction doit être synchrone :
     * aucune autre requête ne peut alors s'intercaler entre une vérification et
     * l'écriture qui en dépend.
     */
    transaction<Result>(work: () => Result): Result {
        if (this.#inTransaction) {
            throw new Error('Transactions imbriquées non prises en charge');
        }
        this.#db.exec('BEGIN IMMEDIATE');
        this.#inTransaction = true;
        try {
            const result = work();
            if (result instanceof Promise) {
                throw new Error('Une transaction doit être synchrone');
            }
            this.#db.exec('COMMIT');
            return result;
        } catch (error) {
            // Certaines erreurs SQLite annulent déjà la transaction
            if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
            throw error;
        } finally {
            this.#inTransaction = false;
        }
    }

    /** Copie complète et cohérente, y compris ce qui est encore dans le fichier -wal. */
    copyTo(file: string): void {
        this.#db.prepare('VACUUM INTO ?').run(file);
    }

    close(): void {
        this.#db.close();
    }
}
