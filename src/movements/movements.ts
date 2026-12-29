import { toDay, today } from '../dates.ts';
import type { Database } from '../db/database.ts';
import { centsFromEuros, eurosFromCents, type Cents } from '../money.ts';
import { UserError } from '../user-error.ts';

export type MovementType = 'income' | 'expense';

export interface MovementInput {
    type: MovementType;
    /** Toujours positif : le sens est donné par `type`. */
    cents: Cents;
    categoryId: number;
    description: string;
    day: string | null;
}

export interface Movement extends MovementInput {
    id: number;
    bandId: number;
    category: string;
    validated: boolean;
    author: string | null;
    /** Vrai si au moins un virement bancaire est lié à ce mouvement. */
    linked: boolean;
    documentCount: number;
}

export interface Category {
    id: number;
    name: string;
    type: MovementType | 'both';
}

export interface LinkedTransfer {
    label: string | null;
    day: string | null;
    /** Signé : négatif pour une dépense. */
    cents: Cents;
    url: string | null;
}

interface MovementRow {
    id: number;
    band_id: number;
    type: MovementType;
    amount: number;
    category_id: number;
    category: string;
    description: string;
    transaction_date: string | null;
    status: 'pending' | 'validated';
    author: string | null;
    linked: number;
    document_count: number;
}

const SELECT = `
    SELECT t.*, c.name AS category,
           EXISTS (SELECT 1 FROM qonto_transaction_links l WHERE l.transaction_id = t.id) AS linked,
           (SELECT COUNT(*) FROM transaction_documents d WHERE d.transaction_id = t.id) AS document_count
    FROM transactions t JOIN transaction_categories c ON c.id = t.category_id`;

function toMovement(row: MovementRow): Movement {
    return {
        id: row.id,
        bandId: row.band_id,
        type: row.type,
        cents: centsFromEuros(row.amount),
        categoryId: row.category_id,
        category: row.category,
        description: row.description,
        day: toDay(row.transaction_date),
        validated: row.status === 'validated',
        author: row.author,
        linked: row.linked === 1,
        documentCount: row.document_count
    };
}

export function signedCents({ type, cents }: Pick<MovementInput, 'type' | 'cents'>): Cents {
    return type === 'expense' ? -cents : cents;
}

export function listMovements(db: Database, bandId: number): Movement[] {
    return db
        .all<MovementRow>(
            `${SELECT} WHERE t.band_id = ? ORDER BY COALESCE(t.transaction_date, t.created_at) DESC, t.id DESC`,
            bandId
        )
        .map(toMovement);
}

/** Le groupe fait partie de la recherche : on n'atteint jamais le mouvement d'un autre. */
export function getMovement(db: Database, bandId: number, id: number): Movement {
    const row = db.get<MovementRow>(`${SELECT} WHERE t.band_id = ? AND t.id = ?`, bandId, id);
    if (!row) throw new UserError(404, "Ce mouvement n'existe pas.");
    return toMovement(row);
}

export function balance(movements: readonly Movement[]): Cents {
    return movements.filter((movement) => movement.validated).reduce((sum, movement) => sum + signedCents(movement), 0);
}

export function listCategories(db: Database): Category[] {
    return db.all('SELECT id, name, type FROM transaction_categories ORDER BY name COLLATE NOCASE');
}

export function listLinkedTransfers(db: Database, movementId: number): LinkedTransfer[] {
    return db
        .all<{ label: string | null; settled_at: string | null; amount: number; url: string | null }>(
            `SELECT qonto_label AS label, qonto_settled_at AS settled_at, qonto_web_url AS url,
                    COALESCE(allocated_amount, qonto_amount) AS amount
             FROM qonto_transaction_links WHERE transaction_id = ? ORDER BY qonto_settled_at DESC`,
            movementId
        )
        .map(({ label, settled_at, amount, url }) => ({
            label,
            day: toDay(settled_at),
            cents: centsFromEuros(amount),
            url
        }));
}

export function createMovement(db: Database, bandId: number, input: MovementInput, author: string): number {
    return db.run(
        `INSERT INTO transactions (band_id, type, amount, category_id, description, transaction_date, author)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        bandId,
        input.type,
        eurosFromCents(input.cents),
        input.categoryId,
        input.description,
        input.day,
        author
    ).id;
}

/** Un mouvement validé n'est plus modifiable que par un admin. */
export function canEdit(movement: Movement, isAdmin: boolean): boolean {
    return isAdmin || !movement.validated;
}

function requireEditable(movement: Movement, isAdmin: boolean): void {
    if (!canEdit(movement, isAdmin)) {
        throw new UserError(409, 'Ce mouvement est validé : demande à un admin de le modifier.');
    }
}

export function updateMovement(
    db: Database,
    { bandId, id }: { bandId: number; id: number },
    input: MovementInput,
    isAdmin: boolean
): void {
    db.transaction(() => {
        const current = getMovement(db, bandId, id);
        requireEditable(current, isAdmin);
        if (current.linked && (current.type !== input.type || current.cents !== input.cents)) {
            throw new UserError(409, 'Ce mouvement est lié à un virement : son montant et son sens ne peuvent pas changer.');
        }
        db.run(
            `UPDATE transactions
             SET type = ?, amount = ?, category_id = ?, description = ?, transaction_date = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            input.type,
            eurosFromCents(input.cents),
            input.categoryId,
            input.description,
            input.day,
            id
        );
    });
}

/** Renvoie les fichiers à effacer du disque une fois la suppression enregistrée. */
export function deleteMovement(db: Database, { bandId, id }: { bandId: number; id: number }, isAdmin: boolean): string[] {
    return db.transaction(() => {
        const movement = getMovement(db, bandId, id);
        requireEditable(movement, isAdmin);
        if (movement.linked) {
            throw new UserError(409, 'Ce mouvement est lié à un virement : retire le lien avant de le supprimer.');
        }
        const files = db.all<{ stored_name: string }>(
            'SELECT stored_name FROM transaction_documents WHERE transaction_id = ? AND stored_name IS NOT NULL',
            id
        );
        db.run('DELETE FROM transactions WHERE id = ?', id);
        return files.map((file) => file.stored_name);
    });
}

export function validateMovement(db: Database, { bandId, id }: { bandId: number; id: number }, adminId: number): void {
    db.transaction(() => {
        const movement = getMovement(db, bandId, id);
        if (movement.validated) return;
        db.run(
            `UPDATE transactions
             SET status = 'validated', validated_at = CURRENT_TIMESTAMP, validated_by = ?, transaction_date = ?,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            adminId,
            movement.day ?? today(),
            id
        );
    });
}

export function unvalidateMovement(db: Database, { bandId, id }: { bandId: number; id: number }): void {
    db.transaction(() => {
        if (getMovement(db, bandId, id).linked) {
            throw new UserError(409, 'Ce mouvement est lié à un virement : retire le lien pour le remettre en attente.');
        }
        db.run(
            `UPDATE transactions
             SET status = 'pending', validated_at = NULL, validated_by = NULL, updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            id
        );
    });
}
