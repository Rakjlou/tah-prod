/**
 * Une facture naît brouillon : modifiable, supprimable, sans numéro. L'émettre
 * lui donne sa date et son numéro, et plus rien ne change ensuite sauf son état.
 * Pour corriger une facture émise et pas encore payée, on en émet une autre qui
 * l'annule et la remplace.
 */
import { randomUUID } from 'node:crypto';
import { today, toDay } from '../dates.ts';
import type { Database } from '../db/database.ts';
import { centsFromEuros, eurosFromCents, type Cents } from '../money.ts';
import { createMovement, findMovement, listCategories, removeMovement } from '../movements/movements.ts';
import { getAssociation } from '../settings/settings.ts';
import { UserError } from '../user-error.ts';

export type InvoiceStatus = 'draft' | 'sent' | 'paid' | 'cancelled';

export interface InvoiceLine {
    description: string;
    /** En millièmes : 1500 pour 1,5. */
    quantity: number;
    unitCents: Cents;
}

export interface InvoiceInput {
    serviceDay: string | null;
    clientName: string;
    clientAddress: string;
    clientSiret: string | null;
    notes: string | null;
    paymentDelay: string | null;
    latePenalty: string | null;
    recoveryFee: string | null;
    lines: InvoiceLine[];
}

export interface InvoiceSummary {
    id: number;
    bandId: number;
    /** Null pour un brouillon : le numéro est donné à l'émission. */
    number: string | null;
    status: InvoiceStatus;
    issueDay: string | null;
    clientName: string;
    cents: Cents;
}

export interface Invoice extends InvoiceSummary, Omit<InvoiceInput, 'clientName' | 'lines'> {
    lines: (InvoiceLine & { cents: Cents })[];
    movementId: number | null;
    /** Facture que celle-ci annule et remplace. */
    replaces: { id: number; number: string } | null;
    /** Nom du PDF gardé dans le dossier des documents, une fois la facture émise. */
    pdfName: string | null;
}

export interface InvoiceKey {
    bandId: number;
    id: number;
}

interface InvoiceRow {
    id: number;
    band_id: number;
    invoice_number: string;
    issue_date: string;
    service_date: string | null;
    client_name: string;
    client_address: string;
    client_siret: string | null;
    total_amount: number;
    status: InvoiceStatus;
    notes: string | null;
    transaction_id: number | null;
    payment_delay_text: string | null;
    late_penalty_text: string | null;
    recovery_fee_text: string | null;
    replaces_id: number | null;
    pdf_name: string | null;
}

/** La colonne du numéro est obligatoire et unique : un brouillon y met un texte provisoire. */
const DRAFT_PREFIX = 'BROUILLON-';

function toSummary(row: InvoiceRow): InvoiceSummary {
    return {
        id: row.id,
        bandId: row.band_id,
        number: row.invoice_number.startsWith(DRAFT_PREFIX) ? null : row.invoice_number,
        status: row.status,
        issueDay: row.status === 'draft' ? null : toDay(row.issue_date),
        clientName: row.client_name,
        cents: centsFromEuros(row.total_amount)
    };
}

export function lineCents({ quantity, unitCents }: InvoiceLine): Cents {
    return Math.round((quantity * unitCents) / 1000);
}

export function listInvoices(db: Database, bandId: number): InvoiceSummary[] {
    return db.all<InvoiceRow>('SELECT * FROM invoices WHERE band_id = ? ORDER BY id DESC', bandId).map(toSummary);
}

export function listAllInvoices(db: Database): (InvoiceSummary & { bandName: string })[] {
    return db
        .all<InvoiceRow & { band_name: string }>(
            'SELECT i.*, b.name AS band_name FROM invoices i JOIN bands b ON b.id = i.band_id ORDER BY i.id DESC'
        )
        .map((row) => ({ ...toSummary(row), bandName: row.band_name }));
}

/** Le groupe fait partie de la recherche : on n'atteint jamais la facture d'un autre. */
export function getInvoice(db: Database, { bandId, id }: InvoiceKey): Invoice {
    const row = db.get<InvoiceRow>('SELECT * FROM invoices WHERE band_id = ? AND id = ?', bandId, id);
    if (!row) throw new UserError(404, "Cette facture n'existe pas.");
    const replaced = db.get<{ id: number; number: string }>(
        'SELECT id, invoice_number AS number FROM invoices WHERE id = ?',
        row.replaces_id
    );
    return {
        ...toSummary(row),
        serviceDay: toDay(row.service_date),
        clientAddress: row.client_address,
        clientSiret: row.client_siret,
        notes: row.notes,
        paymentDelay: row.payment_delay_text,
        latePenalty: row.late_penalty_text,
        recoveryFee: row.recovery_fee_text,
        lines: db
            .all<{ description: string; quantity: number; unit_price: number; total: number }>(
                'SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id',
                id
            )
            .map((line) => ({
                description: line.description,
                quantity: Math.round(line.quantity * 1000),
                unitCents: centsFromEuros(line.unit_price),
                cents: centsFromEuros(line.total)
            })),
        movementId: row.transaction_id,
        replaces: replaced ?? null,
        pdfName: row.pdf_name
    };
}

export function createDraft(db: Database, bandId: number, input: InvoiceInput, replacesId: number | null = null): number {
    return db.transaction(() => {
        const { id } = db.run(
            `INSERT INTO invoices (band_id, invoice_number, issue_date, client_name, client_address, total_amount, replaces_id)
             VALUES (?, ?, ?, '', '', 0, ?)`,
            bandId,
            DRAFT_PREFIX + randomUUID(),
            today(),
            replacesId
        );
        write(db, id, input);
        return id;
    });
}

export function updateDraft(db: Database, key: InvoiceKey, input: InvoiceInput): void {
    db.transaction(() => {
        requireDraft(getInvoice(db, key));
        write(db, key.id, input);
    });
}

export function deleteDraft(db: Database, key: InvoiceKey): void {
    db.transaction(() => {
        const invoice = getInvoice(db, key);
        requireDraft(invoice);
        // La version 1 numérotait dès le brouillon : supprimer laisserait un trou dans la suite
        if (invoice.number) throw new UserError(409, 'Ce brouillon a déjà un numéro : il peut être annulé, pas supprimé.');
        db.run('DELETE FROM invoices WHERE id = ?', key.id);
    });
}

/**
 * Donne à la facture sa date, celle du jour, et son numéro. Si une catégorie est
 * choisie, crée aussi le mouvement en attente du paiement.
 */
export function issueInvoice(db: Database, key: InvoiceKey, categoryId: number | null, author: string): string {
    return db.transaction(() => {
        const invoice = getInvoice(db, key);
        requireDraft(invoice);
        if (invoice.cents === 0) throw new UserError(409, 'Le total de la facture est à zéro.');
        const association = getAssociation(db);
        if (!association.name || !association.address) {
            throw new UserError(409, "Un admin doit d'abord renseigner le nom et l'adresse de l'association dans les réglages.");
        }

        const number = invoice.number ?? nextNumber(db, association.invoicePrefix);
        db.run(
            `UPDATE invoices SET status = 'sent', invoice_number = ?, issue_date = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            number,
            today(),
            key.id
        );
        if (invoice.replaces) {
            const replaced = getInvoice(db, { bandId: key.bandId, id: invoice.replaces.id });
            requireReplaceable(db, replaced);
            cancel(db, replaced);
        }
        if (categoryId !== null) addMovement(db, { ...invoice, number }, categoryId, author);
        return number;
    });
}

/** Brouillon qui annulera et remplacera une facture émise, avec le même contenu. */
export function draftReplacement(db: Database, key: InvoiceKey): number {
    const invoice = getInvoice(db, key);
    requireReplaceable(db, invoice);
    return createDraft(db, key.bandId, invoice, key.id);
}

export function cancelInvoice(db: Database, key: InvoiceKey): void {
    db.transaction(() => {
        const invoice = getInvoice(db, key);
        if (invoice.status === 'draft' && invoice.number) return setStatus(db, key.id, 'cancelled');
        requireReplaceable(db, invoice);
        cancel(db, invoice);
    });
}

/** Mouvement en attente pour une facture émise sans lui. */
export function createInvoiceMovement(db: Database, key: InvoiceKey, categoryId: number, author: string): number {
    return db.transaction(() => {
        const invoice = getInvoice(db, key);
        if (!invoice.number || (invoice.status !== 'sent' && invoice.status !== 'paid')) {
            throw new UserError(409, "Cette facture n'est pas émise.");
        }
        if (invoice.movementId) throw new UserError(409, 'Cette facture a déjà un mouvement.');
        return addMovement(db, { ...invoice, number: invoice.number }, categoryId, author);
    });
}

/**
 * Marque le paiement à la main. Quand la facture a un mouvement, c'est sa
 * validation qui la marque payée : voir markValidated.
 */
export function setPaid(db: Database, key: InvoiceKey, paid: boolean): void {
    db.transaction(() => {
        const invoice = getInvoice(db, key);
        if (invoice.status !== (paid ? 'sent' : 'paid')) throw new UserError(409, "L'état de cette facture a changé.");
        const movement = invoice.movementId ? findMovement(db, invoice.movementId) : null;
        if (movement && movement.validated !== paid) {
            throw new UserError(409, "L'état de cette facture suit celui de son mouvement.");
        }
        setStatus(db, key.id, paid ? 'paid' : 'sent');
    });
}

export function setPdfName(db: Database, id: number, name: string): boolean {
    return db.run('UPDATE invoices SET pdf_name = ? WHERE id = ? AND pdf_name IS NULL', name, id).changes > 0;
}

function write(db: Database, id: number, input: InvoiceInput): void {
    const total = input.lines.reduce((sum, line) => sum + lineCents(line), 0);
    db.run(
        `UPDATE invoices
         SET service_date = ?, client_name = ?, client_address = ?, client_siret = ?, notes = ?, payment_delay_text = ?,
             late_penalty_text = ?, recovery_fee_text = ?, total_amount = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        input.serviceDay,
        input.clientName,
        input.clientAddress,
        input.clientSiret,
        input.notes,
        input.paymentDelay,
        input.latePenalty,
        input.recoveryFee,
        eurosFromCents(total),
        id
    );
    db.run('DELETE FROM invoice_items WHERE invoice_id = ?', id);
    for (const [index, line] of input.lines.entries()) {
        db.run(
            'INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, total, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
            id,
            line.description,
            line.quantity / 1000,
            eurosFromCents(line.unitCents),
            eurosFromCents(lineCents(line)),
            index
        );
    }
}

/** Suite continue par année : FAC-2026-001, FAC-2026-002... */
function nextNumber(db: Database, prefix: string): string {
    const start = `${prefix}-${today().slice(0, 4)}-`;
    const last = db.get<{ last: number | null }>(
        `SELECT MAX(CAST(SUBSTR(invoice_number, LENGTH(?1) + 1) AS INTEGER)) AS last FROM invoices
         WHERE SUBSTR(invoice_number, 1, LENGTH(?1)) = ?1`,
        start
    )!.last;
    return start + String((last ?? 0) + 1).padStart(3, '0');
}

function addMovement(
    db: Database,
    invoice: Invoice & { number: string },
    categoryId: number,
    author: string
): number {
    const category = listCategories(db).find(({ id }) => id === categoryId);
    if (!category || category.type === 'expense') throw new UserError(422, 'Choisis une catégorie de recette.');
    const movementId = createMovement(
        db,
        invoice.bandId,
        {
            type: 'income',
            cents: invoice.cents,
            categoryId,
            description: `Facture ${invoice.number}, ${invoice.clientName}`.slice(0, 500),
            // Sans date : il prendra celle du virement
            day: null
        },
        author
    );
    db.run('UPDATE invoices SET transaction_id = ? WHERE id = ?', movementId, invoice.id);
    return movementId;
}

/** Annule et retire le mouvement en attente. La facture reste consultable, avec son numéro. */
function cancel(db: Database, invoice: Invoice): void {
    setStatus(db, invoice.id, 'cancelled');
    if (invoice.movementId) removeMovement(db, invoice.movementId);
}

function setStatus(db: Database, id: number, status: InvoiceStatus): void {
    db.run('UPDATE invoices SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', status, id);
}

function requireDraft(invoice: Invoice): void {
    if (invoice.status !== 'draft') throw new UserError(409, 'Cette facture est émise : son contenu ne peut plus changer.');
}

function requireReplaceable(db: Database, invoice: Invoice): void {
    if (invoice.status !== 'sent') throw new UserError(409, 'Seule une facture émise et pas encore payée peut être annulée.');
    if (!invoice.movementId) return;
    const movement = findMovement(db, invoice.movementId);
    if (movement.validated || movement.linked) {
        throw new UserError(409, 'Cette facture a reçu un paiement : elle ne peut plus être annulée.');
    }
    if (movement.documentCount > 0) {
        throw new UserError(409, 'Le mouvement de cette facture a des justificatifs : retire-les avant de l\'annuler.');
    }
}
