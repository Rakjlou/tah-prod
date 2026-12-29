/**
 * Seul endroit qui crée ou retire un lien entre un virement et un mouvement.
 *
 * Un virement peut se partager entre plusieurs mouvements, et un mouvement être
 * payé par plusieurs virements. Chaque lien porte le montant affecté. Règles
 * toujours vraies pour ce qui passe par ici :
 *
 * - les liens d'un virement ne dépassent jamais son montant ;
 * - les liens d'un mouvement ne dépassent jamais son montant ;
 * - un virement et un mouvement liés vont dans le même sens ;
 * - un mouvement entièrement couvert est validé.
 *
 * Les montants sont relus dans la base au moment d'écrire, jamais reçus du
 * navigateur, et chaque opération tient dans une transaction synchrone.
 */
import { findBand } from '../bands/bands.ts';
import type { Database } from '../db/database.ts';
import { eurosFromCents, formatEuros, type Cents } from '../money.ts';
import {
    createMovement,
    findMovement,
    listCategories,
    markPending,
    markValidated,
    SELECT_MOVEMENT,
    toMovement,
    type Movement,
    type MovementRow
} from '../movements/movements.ts';
import { UserError } from '../user-error.ts';
import { getTransfer, LINK_CENTS, type Transfer } from './transfers.ts';

export interface Admin {
    userId: number;
    username: string;
}

export interface Share {
    bandId: number;
    categoryId: number;
    cents: Cents;
    description: string;
}

export interface TransferLink {
    id: number;
    cents: Cents;
    movement: Movement;
    bandName: string;
}

/**
 * Crée un mouvement validé pour chaque part du virement. `expectedRemaining` est
 * le reste affiché au moment de la saisie : s'il a changé, par exemple après un
 * double envoi du formulaire, rien n'est enregistré.
 */
export function assignTransfer(
    db: Database,
    transferId: number,
    shares: readonly Share[],
    expectedRemaining: Cents,
    admin: Admin
): void {
    db.transaction(() => {
        const transfer = requireOpen(db, transferId);
        if (transfer.remaining !== expectedRemaining) {
            throw new UserError(409, 'Ce virement a été attribué entre-temps. Vérifie ce qu\'il en reste avant de continuer.');
        }
        const total = shares.reduce((sum, share) => sum + share.cents, 0);
        if (shares.length === 0 || shares.some((share) => share.cents <= 0)) {
            throw new UserError(422, 'Chaque part doit être supérieure à zéro.');
        }
        if (total > transfer.remaining) {
            throw new UserError(
                422,
                `Le total dépasse de ${formatEuros(total - transfer.remaining)} ce qui reste à attribuer.`
            );
        }
        const categories = listCategories(db).filter(({ type }) => type === 'both' || type === transfer.type);
        for (const { bandId, categoryId, cents, description } of shares) {
            requireActiveBand(db, bandId);
            if (!categories.some((category) => category.id === categoryId)) {
                throw new UserError(422, 'Cette catégorie ne convient pas au sens du virement.');
            }
            const movementId = createMovement(
                db,
                bandId,
                { type: transfer.type, cents, categoryId, description, day: transfer.day },
                admin.username
            );
            insertLink(db, transfer, movementId, cents, admin);
            markValidated(db, movementId, admin.userId, transfer.day);
        }
    });
}

/**
 * Lie un virement à un mouvement déjà saisi, pour le plus petit des deux restes.
 * Renvoie ce qui reste à payer sur le mouvement.
 */
export function linkMovement(db: Database, transferId: number, movementId: number, admin: Admin): Cents {
    return db.transaction(() => {
        const transfer = requireOpen(db, transferId);
        const movement = findMovement(db, movementId);
        requireActiveBand(db, movement.bandId);
        if (movement.type !== transfer.type) {
            throw new UserError(409, 'Le virement et le mouvement ne vont pas dans le même sens.');
        }
        if (movement.unpaid === 0) throw new UserError(409, 'Ce mouvement est déjà entièrement lié.');

        const cents = Math.min(transfer.remaining, movement.unpaid);
        insertLink(db, transfer, movementId, cents, admin);
        const unpaid = movement.unpaid - cents;
        if (unpaid === 0 && !movement.validated) markValidated(db, movementId, admin.userId, movement.day ?? transfer.day);
        return unpaid;
    });
}

/** Retire un lien. Le mouvement n'est plus justifié par la banque : il repasse en attente. */
export function unlink(db: Database, transferId: number, linkId: number): void {
    db.transaction(() => {
        const link = db.get<{ transaction_id: number }>(
            `SELECT l.transaction_id FROM qonto_transaction_links l
             JOIN qonto_transactions q ON q.qonto_id = l.qonto_id WHERE l.id = ? AND q.id = ?`,
            linkId,
            transferId
        );
        if (!link) throw new UserError(404, "Ce lien n'existe pas.");
        requireActiveBand(db, findMovement(db, link.transaction_id).bandId);
        db.run('DELETE FROM qonto_transaction_links WHERE id = ?', linkId);
        markPending(db, link.transaction_id);
    });
}

export function listLinks(db: Database, transfer: Transfer): TransferLink[] {
    return db
        .all<{ id: number; cents: number; movement_id: number; band_name: string }>(
            `SELECT l.id, ABS(${LINK_CENTS}) AS cents, t.id AS movement_id, b.name AS band_name
             FROM qonto_transaction_links l
             JOIN transactions t ON t.id = l.transaction_id JOIN bands b ON b.id = t.band_id
             WHERE l.qonto_id = ? ORDER BY l.id`,
            transfer.qontoId
        )
        .map((row) => ({
            id: row.id,
            cents: row.cents,
            movement: findMovement(db, row.movement_id),
            bandName: row.band_name
        }));
}

export interface Candidate {
    movement: Movement;
    bandName: string;
    /** Vrai si ce qui reste à payer correspond exactement au virement. */
    exact: boolean;
}

/** Mouvements que ce virement peut payer, les montants identiques d'abord. */
export function listCandidates(db: Database, transfer: Transfer): Candidate[] {
    return db
        .all<MovementRow & { band_name: string }>(
            `SELECT m.*, b.name AS band_name FROM (${SELECT_MOVEMENT}) m JOIN bands b ON b.id = m.band_id
             WHERE m.type = ? AND b.archived_at IS NULL
             ORDER BY m.status = 'validated', COALESCE(m.transaction_date, m.created_at) DESC, m.id DESC`,
            transfer.type
        )
        .map((row) => ({ movement: toMovement(row), bandName: row.band_name }))
        .filter(({ movement }) => movement.unpaid > 0)
        .map((candidate) => ({ ...candidate, exact: candidate.movement.unpaid === transfer.remaining }))
        .sort((a, b) => Number(b.exact) - Number(a.exact));
}

function requireOpen(db: Database, transferId: number): Transfer {
    const transfer = getTransfer(db, transferId);
    if (!transfer.completed) throw new UserError(409, 'Ce virement a été annulé par la banque.');
    if (transfer.remaining === 0) throw new UserError(409, 'Ce virement est déjà entièrement attribué.');
    if (transfer.setAside) throw new UserError(409, "Ce virement est mis de côté : remets-le d'abord dans la liste.");
    return transfer;
}

function requireActiveBand(db: Database, bandId: number): void {
    const band = findBand(db, bandId);
    if (!band) throw new UserError(422, 'Choisis un groupe.');
    if (band.archived) throw new UserError(409, `Le groupe ${band.name} est archivé : rouvre-le avant toute modification.`);
}

/** Remplit les mêmes colonnes que la version 1, qui peut encore lire ces liens. */
function insertLink(db: Database, transfer: Transfer, movementId: number, cents: Cents, admin: Admin): void {
    const sign = transfer.type === 'expense' ? -1 : 1;
    db.run(
        `INSERT INTO qonto_transaction_links (
             transaction_id, qonto_id, qonto_transaction_id, qonto_amount, qonto_currency, qonto_settled_at,
             qonto_label, qonto_reference, qonto_note, qonto_web_url, allocated_amount, linked_by)
         SELECT ?, qonto_id, qonto_transaction_id, ?, currency, settled_at, label, reference, note, qonto_web_url, ?, ?
         FROM qonto_transactions WHERE id = ?`,
        movementId,
        sign * eurosFromCents(transfer.cents),
        sign * eurosFromCents(cents),
        admin.userId,
        transfer.id
    );
}
