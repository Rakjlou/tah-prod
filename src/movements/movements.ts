import { LINK_CENTS } from '../bank/transfers.ts';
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
    createdDay: string;
    author: string | null;
    /** Vrai si au moins un virement bancaire est lié à ce mouvement. */
    linked: boolean;
    /** Ce qui n'est couvert par aucun virement. */
    unpaid: Cents;
    documentCount: number;
    /** Facture dont ce mouvement attend ou constate le paiement. */
    invoiceId: number | null;
}

export interface Category {
    id: number;
    name: string;
    type: MovementType | 'both';
}

export interface LinkedTransfer {
    /** Absent si Qonto n'a pas renvoyé ce virement. */
    id: number | null;
    label: string | null;
    day: string | null;
    /** Signé : négatif pour une dépense. */
    cents: Cents;
}

export interface MovementRow {
    id: number;
    band_id: number;
    type: MovementType;
    amount: number;
    category_id: number;
    category: string;
    description: string;
    transaction_date: string | null;
    created_at: string;
    status: 'pending' | 'validated';
    author: string | null;
    linked: number;
    linked_cents: number;
    document_count: number;
    invoice_id: number | null;
}

export const SELECT_MOVEMENT = `
    SELECT t.*, c.name AS category,
           EXISTS (SELECT 1 FROM qonto_transaction_links l WHERE l.transaction_id = t.id) AS linked,
           (SELECT COALESCE(SUM(ABS(${LINK_CENTS})), 0) FROM qonto_transaction_links l
            WHERE l.transaction_id = t.id) AS linked_cents,
           (SELECT COUNT(*) FROM transaction_documents d WHERE d.transaction_id = t.id) AS document_count,
           (SELECT i.id FROM invoices i WHERE i.transaction_id = t.id LIMIT 1) AS invoice_id
    FROM transactions t JOIN transaction_categories c ON c.id = t.category_id`;

export function toMovement(row: MovementRow): Movement {
    const cents = centsFromEuros(row.amount);
    return {
        id: row.id,
        bandId: row.band_id,
        type: row.type,
        cents,
        categoryId: row.category_id,
        category: row.category,
        description: row.description,
        day: toDay(row.transaction_date),
        validated: row.status === 'validated',
        createdDay: toDay(row.created_at) ?? '',
        author: row.author,
        linked: row.linked === 1,
        unpaid: Math.max(0, cents - row.linked_cents),
        documentCount: row.document_count,
        invoiceId: row.invoice_id
    };
}

export function signedCents({ type, cents }: Pick<MovementInput, 'type' | 'cents'>): Cents {
    return type === 'expense' ? -cents : cents;
}

/** Mouvements d'un groupe, ou de tous si aucun n'est précisé. */
export function listMovements(db: Database, bandId?: number): Movement[] {
    return db
        .all<MovementRow>(
            `${SELECT_MOVEMENT} WHERE ?1 IS NULL OR t.band_id = ?1
             ORDER BY COALESCE(t.transaction_date, t.created_at) DESC, t.id DESC`,
            bandId ?? null
        )
        .map(toMovement);
}

/** Le groupe fait partie de la recherche : on n'atteint jamais le mouvement d'un autre. */
export function getMovement(db: Database, bandId: number, id: number): Movement {
    const row = db.get<MovementRow>(`${SELECT_MOVEMENT} WHERE t.band_id = ? AND t.id = ?`, bandId, id);
    if (!row) throw new UserError(404, "Ce mouvement n'existe pas.");
    return toMovement(row);
}

/** Sans vérifier le groupe : réservé au rapprochement bancaire, que seuls les admins utilisent. */
export function findMovement(db: Database, id: number): Movement {
    const row = db.get<MovementRow>(`${SELECT_MOVEMENT} WHERE t.id = ?`, id);
    if (!row) throw new UserError(404, "Ce mouvement n'existe pas.");
    return toMovement(row);
}

export function balance(movements: readonly Movement[]): Cents {
    return movements.filter((movement) => movement.validated).reduce((sum, movement) => sum + signedCents(movement), 0);
}

export function listCategories(db: Database): Category[] {
    return db.all('SELECT id, name, type FROM transaction_categories ORDER BY name COLLATE NOCASE');
}

export function createCategory(db: Database, name: string, type: Category['type']): void {
    if (db.get('SELECT 1 FROM transaction_categories WHERE name = ?', name)) {
        throw new UserError(409, `La catégorie « ${name} » existe déjà.`);
    }
    db.run('INSERT INTO transaction_categories (name, type) VALUES (?, ?)', name, type);
}

export function deleteCategory(db: Database, id: number): void {
    if (db.get('SELECT 1 FROM transactions WHERE category_id = ? LIMIT 1', id)) {
        throw new UserError(409, 'Cette catégorie est utilisée par des mouvements : elle ne peut pas être supprimée.');
    }
    db.run('DELETE FROM transaction_categories WHERE id = ?', id);
}

export function listLinkedTransfers(db: Database, movementId: number): LinkedTransfer[] {
    return db
        .all<{ id: number | null; label: string | null; settled_at: string | null; cents: number }>(
            `SELECT q.id, l.qonto_label AS label, l.qonto_settled_at AS settled_at, ${LINK_CENTS} AS cents
             FROM qonto_transaction_links l LEFT JOIN qonto_transactions q ON q.qonto_id = l.qonto_id
             WHERE l.transaction_id = ? ORDER BY l.qonto_settled_at DESC`,
            movementId
        )
        .map(({ settled_at, ...transfer }) => ({ ...transfer, day: toDay(settled_at) }));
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

/** Le montant et le sens viennent d'un virement ou d'une facture. */
export function hasFixedAmount(movement: Movement): boolean {
    return movement.linked || movement.invoiceId !== null;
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
        if (hasFixedAmount(current) && (current.type !== input.type || current.cents !== input.cents)) {
            const cause = current.linked ? 'lié à un virement' : 'celui d\'une facture';
            throw new UserError(409, `Ce mouvement est ${cause} : son montant et son sens ne peuvent pas changer.`);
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

/** Celui d'une facture s'en va quand elle est annulée. Un admin peut le retirer s'il fait double emploi. */
export function canDelete(movement: Movement, isAdmin: boolean): boolean {
    return canEdit(movement, isAdmin) && !movement.linked && (isAdmin || movement.invoiceId === null);
}

/** Renvoie les fichiers à effacer du disque une fois la suppression enregistrée. */
export function deleteMovement(db: Database, { bandId, id }: { bandId: number; id: number }, isAdmin: boolean): string[] {
    return db.transaction(() => {
        const movement = getMovement(db, bandId, id);
        requireEditable(movement, isAdmin);
        if (movement.linked) {
            throw new UserError(409, 'Ce mouvement est lié à un virement : retire le lien avant de le supprimer.');
        }
        if (!canDelete(movement, isAdmin)) {
            throw new UserError(409, "Ce mouvement est celui d'une facture : demande à un admin de l'annuler.");
        }
        const files = db.all<{ stored_name: string }>(
            'SELECT stored_name FROM transaction_documents WHERE transaction_id = ? AND stored_name IS NOT NULL',
            id
        );
        removeMovement(db, id);
        return files.map((file) => file.stored_name);
    });
}

/** Sans vérification ni transaction : à appeler depuis une opération qui s'en charge. */
export function removeMovement(db: Database, id: number): void {
    markInvoice(db, id, 'paid', 'sent');
    db.run('DELETE FROM transactions WHERE id = ?', id);
}

export function validateMovement(db: Database, { bandId, id }: { bandId: number; id: number }, adminId: number): void {
    db.transaction(() => {
        const movement = getMovement(db, bandId, id);
        if (movement.validated) return;
        if (movement.linked && movement.unpaid > 0) {
            throw new UserError(409, "Ce mouvement n'est lié qu'en partie : lie le reste, ou retire le lien avant de le valider.");
        }
        markValidated(db, id, adminId, movement.day);
    });
}

/** Sans vérification ni transaction : à appeler depuis une opération qui s'en charge. */
export function markValidated(db: Database, id: number, adminId: number, day: string | null): void {
    db.run(
        `UPDATE transactions
         SET status = 'validated', validated_at = CURRENT_TIMESTAMP, validated_by = ?, transaction_date = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        adminId,
        day ?? today(),
        id
    );
    markInvoice(db, id, 'sent', 'paid');
}

/** Sans vérification ni transaction : à appeler depuis une opération qui s'en charge. */
export function markPending(db: Database, id: number): void {
    db.run(
        `UPDATE transactions
         SET status = 'pending', validated_at = NULL, validated_by = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        id
    );
    markInvoice(db, id, 'paid', 'sent');
}

/** Une facture est payée quand son mouvement est validé, et seulement alors. */
function markInvoice(db: Database, movementId: number, from: 'sent' | 'paid', to: 'sent' | 'paid'): void {
    db.run(
        'UPDATE invoices SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE transaction_id = ? AND status = ?',
        to,
        movementId,
        from
    );
}

export function unvalidateMovement(db: Database, { bandId, id }: { bandId: number; id: number }): void {
    db.transaction(() => {
        if (getMovement(db, bandId, id).linked) {
            throw new UserError(409, 'Ce mouvement est lié à un virement : retire le lien pour le remettre en attente.');
        }
        markPending(db, id);
    });
}
