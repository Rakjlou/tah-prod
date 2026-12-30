/**
 * Factures côté Tah Prod : le brouillon, le groupe et le mouvement qui attend le
 * paiement. Qonto fait le reste, voir qonto-invoices.ts : numéro, PDF, avoir.
 * Une fois la facture émise, plus rien ne change sauf son état.
 */
import { createHash, randomUUID } from 'node:crypto';
import { toDay, today } from '../dates.ts';
import type { Database } from '../db/database.ts';
import { centsFromEuros, eurosFromCents, type Cents } from '../money.ts';
import type { DocumentStore } from '../movements/documents.ts';
import { createMovement, findMovement, listCategories, removeMovement } from '../movements/movements.ts';
import { UserError } from '../user-error.ts';

export type InvoiceStatus = 'draft' | 'sent' | 'paid' | 'cancelled';

export interface InvoiceLine {
    title: string;
    details: string | null;
    /** En millièmes : 1500 pour 1,5. */
    quantity: number;
    unitCents: Cents;
}

export interface Client {
    /** Null pour une structure. */
    firstName: string | null;
    /** Nom de la structure, ou nom de famille. */
    name: string;
    siret: string | null;
    email: string | null;
    street: string;
    zip: string;
    city: string;
    /** Code à deux lettres. */
    country: string;
}

export interface InvoiceInput {
    client: Client;
    /** Catégorie du mouvement créé à l'émission. Null pour les brouillons d'avant la version 3.3. */
    categoryId: number | null;
    serviceDay: string | null;
    paymentDays: number;
    notes: string | null;
    lines: InvoiceLine[];
}

export interface InvoiceSummary {
    id: number;
    bandId: number;
    /** Null pour un brouillon : le numéro est donné à l'émission. */
    number: string | null;
    status: InvoiceStatus;
    issueDay: string | null;
    /** Nom complet. */
    clientName: string;
    cents: Cents;
    /** Pour un brouillon, jour où le groupe a demandé à un admin de l'émettre. */
    requestedDay: string | null;
    /**
     * Identifiant chez Qonto. Un brouillon n'en a un que si son émission a été
     * interrompue : il ne change plus tant qu'elle n'a pas été reprise.
     */
    qontoId: string | null;
    movementId: number | null;
    createdDay: string;
}

export interface Invoice extends InvoiceSummary, Omit<InvoiceInput, 'client' | 'lines'> {
    /** Null pour une facture de la version 1, qui n'a qu'un nom et une adresse. */
    client: Client | null;
    clientAddress: string;
    clientSiret: string | null;
    lines: (InvoiceLine & { cents: Cents })[];
    creditNoteId: string | null;
    /** Fichiers gardés dans le dossier des documents. */
    pdfName: string | null;
    creditNotePdfName: string | null;
    /** Dernier envoi au client depuis Tah Prod. */
    sentDay: string | null;
    sentVia: 'email' | 'einvoice' | null;
    creditNoteSentDay: string | null;
    einvoiceStatus: string | null;
    /** Conditions écrites sur les factures de la version 1. */
    paymentDelay: string | null;
    latePenalty: string | null;
    recoveryFee: string | null;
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
    client_first_name: string | null;
    client_email: string | null;
    client_street: string | null;
    client_zip: string | null;
    client_city: string | null;
    client_country: string | null;
    total_amount: number;
    status: InvoiceStatus;
    notes: string | null;
    transaction_id: number | null;
    payment_days: number | null;
    payment_delay_text: string | null;
    late_penalty_text: string | null;
    recovery_fee_text: string | null;
    pdf_name: string | null;
    qonto_id: string | null;
    credit_note_id: string | null;
    credit_note_pdf_name: string | null;
    sent_day: string | null;
    sent_via: 'email' | 'einvoice' | null;
    credit_note_sent_day: string | null;
    einvoice_status: string | null;
    requested_day: string | null;
    category_id: number | null;
    created_at: string;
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
        cents: centsFromEuros(row.total_amount),
        requestedDay: row.status === 'draft' ? row.requested_day : null,
        qontoId: row.qonto_id,
        movementId: row.transaction_id,
        createdDay: toDay(row.created_at) ?? ''
    };
}

function toClient(row: InvoiceRow): Client | null {
    if (row.client_street === null) return null;
    const firstName = row.client_first_name;
    return {
        firstName,
        name: firstName ? row.client_name.slice(firstName.length + 1) : row.client_name,
        siret: row.client_siret,
        email: row.client_email,
        street: row.client_street,
        zip: row.client_zip!,
        city: row.client_city!,
        country: row.client_country!
    };
}

export function lineCents({ quantity, unitCents }: InvoiceLine): Cents {
    return Math.round((quantity * unitCents) / 1000);
}

/** Factures d'un groupe, ou de tous si aucun n'est précisé. */
export function listInvoices(db: Database, bandId?: number): InvoiceSummary[] {
    return db
        .all<InvoiceRow>('SELECT * FROM invoices WHERE ?1 IS NULL OR band_id = ?1 ORDER BY id DESC', bandId ?? null)
        .map(toSummary);
}

/** Le groupe fait partie de la recherche : on n'atteint jamais la facture d'un autre. */
export function getInvoice(db: Database, { bandId, id }: InvoiceKey): Invoice {
    const row = db.get<InvoiceRow>('SELECT * FROM invoices WHERE band_id = ? AND id = ?', bandId, id);
    if (!row) throw new UserError(404, "Cette facture n'existe pas.");
    return {
        ...toSummary(row),
        client: toClient(row),
        categoryId: row.category_id,
        serviceDay: toDay(row.service_date),
        paymentDays: row.payment_days ?? 0,
        clientAddress: row.client_address,
        clientSiret: row.client_siret,
        notes: row.notes,
        paymentDelay: row.payment_delay_text,
        latePenalty: row.late_penalty_text,
        recoveryFee: row.recovery_fee_text,
        lines: db
            .all<{ description: string; details: string | null; quantity: number; unit_price: number; total: number }>(
                'SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id',
                id
            )
            .map((line) => ({
                title: line.description,
                details: line.details,
                quantity: Math.round(line.quantity * 1000),
                unitCents: centsFromEuros(line.unit_price),
                cents: centsFromEuros(line.total)
            })),
        creditNoteId: row.credit_note_id,
        pdfName: row.pdf_name,
        creditNotePdfName: row.credit_note_pdf_name,
        sentDay: row.sent_day,
        sentVia: row.sent_via,
        creditNoteSentDay: row.credit_note_sent_day,
        einvoiceStatus: row.einvoice_status
    };
}

export function createDraft(db: Database, bandId: number, input: InvoiceInput): number {
    return db.transaction(() => {
        const { id } = db.run(
            `INSERT INTO invoices (band_id, invoice_number, issue_date, client_name, client_address, total_amount)
             VALUES (?, ?, ?, '', '', 0)`,
            bandId,
            DRAFT_PREFIX + randomUUID(),
            today()
        );
        write(db, id, input);
        return id;
    });
}

export function updateDraft(db: Database, key: InvoiceKey, input: InvoiceInput): void {
    db.transaction(() => {
        requireEditable(getInvoice(db, key));
        write(db, key.id, input);
    });
}

export function deleteDraft(db: Database, key: InvoiceKey): void {
    db.transaction(() => {
        requireEditable(getInvoice(db, key));
        db.run('DELETE FROM invoices WHERE id = ?', key.id);
    });
}

/** Demande à un admin d'émettre un brouillon, ou retire cette demande. */
export function setRequested(db: Database, key: InvoiceKey, requested: boolean): void {
    db.transaction(() => {
        const invoice = getInvoice(db, key);
        requireEditable(invoice);
        if (requested) requireComplete(invoice);
        db.run('UPDATE invoices SET requested_day = ? WHERE id = ?', requested ? today() : null, key.id);
    });
}

export function countRequested(db: Database): number {
    return db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM invoices i JOIN bands b ON b.id = i.band_id
         WHERE i.status = 'draft' AND i.requested_day IS NOT NULL AND b.archived_at IS NULL`
    )!.count;
}

/**
 * Empreinte de ce qui figure sur la facture. Le groupe peut modifier un brouillon
 * pendant qu'un admin le relit : l'admin n'émet que ce qu'il a eu sous les yeux.
 */
export function contentHash({ client, serviceDay, paymentDays, lines }: Invoice): string {
    return createHash('sha256').update(JSON.stringify([client, serviceDay, paymentDays, lines])).digest('hex');
}

function requireComplete(invoice: Invoice): Client {
    if (!invoice.client) throw new UserError(409, "Complète d'abord le client de cette facture.");
    if (invoice.cents === 0) throw new UserError(409, 'Le total de la facture est à zéro.');
    return invoice.client;
}

/** Vérifie tout ce qui peut l'être avant de parler à Qonto. */
export function requireIssuable(db: Database, invoice: Invoice, categoryId: number | null): Client {
    if (invoice.status !== 'draft') throw new UserError(409, 'Cette facture est déjà émise.');
    requireNoOldNumber(invoice);
    const client = requireComplete(invoice);
    if (categoryId !== null) requireIncomeCategory(db, categoryId);
    return client;
}

/** Retient le brouillon créé chez Qonto, avant de le lui faire émettre. */
export function setQontoId(db: Database, id: number, qontoId: string | null): void {
    db.run('UPDATE invoices SET qonto_id = ? WHERE id = ?', qontoId, id);
}

/**
 * Enregistre ce que Qonto a émis. Si une catégorie est choisie, crée aussi le
 * mouvement en attente du paiement.
 */
export function recordIssue(
    db: Database,
    key: InvoiceKey,
    issued: { number: string; day: string },
    categoryId: number | null,
    author: string
): string {
    return db.transaction(() => {
        // La numérotation de Qonto peut repasser par un numéro de la version 1. La facture
        // est déjà émise : mieux vaut un numéro annoté que de ne pas pouvoir l'enregistrer
        const taken = db.get('SELECT 1 FROM invoices WHERE invoice_number = ? AND id <> ?', issued.number, key.id);
        const number = taken ? `${issued.number} (Qonto ${key.id})` : issued.number;
        db.run(
            `UPDATE invoices SET status = 'sent', invoice_number = ?, issue_date = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            number,
            issued.day,
            key.id
        );
        if (categoryId !== null) addMovement(db, getInvoice(db, key), categoryId, author);
        return number;
    });
}

/** Annule la facture et retire son mouvement en attente. Elle reste consultable. */
export function recordCancellation(db: Database, key: InvoiceKey, creditNoteId: string | null): void {
    db.transaction(() => {
        const invoice = getInvoice(db, key);
        requireCancellable(db, invoice);
        db.run('UPDATE invoices SET credit_note_id = ? WHERE id = ?', creditNoteId, key.id);
        setStatus(db, key.id, 'cancelled');
        if (invoice.movementId) removeMovement(db, invoice.movementId);
    });
}

export function requireCancellable(db: Database, invoice: Invoice): void {
    // La version 1 numérotait dès le brouillon : l'annuler évite un trou dans la suite
    if (invoice.status === 'draft' && invoice.number) return;
    if (invoice.status !== 'sent') throw new UserError(409, 'Seule une facture émise et pas encore payée peut être annulée.');
    if (!invoice.movementId) return;
    const movement = findMovement(db, invoice.movementId);
    if (movement.validated || movement.linked) {
        throw new UserError(409, 'Cette facture a reçu un paiement : elle ne peut plus être annulée.');
    }
    if (movement.documentCount > 0) {
        throw new UserError(409, "Le mouvement de cette facture a des justificatifs : retire-les avant de l'annuler.");
    }
}

/** Mouvement en attente pour une facture émise sans lui. */
export function createInvoiceMovement(db: Database, key: InvoiceKey, categoryId: number, author: string): number {
    return db.transaction(() => {
        const invoice = getInvoice(db, key);
        if (invoice.status !== 'sent' && invoice.status !== 'paid') throw new UserError(409, "Cette facture n'est pas émise.");
        if (invoice.movementId) throw new UserError(409, 'Cette facture a déjà un mouvement.');
        requireIncomeCategory(db, categoryId);
        return addMovement(db, invoice, categoryId, author);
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

/** Garde un fichier de la facture. S'il y en a déjà un, c'est lui qui reste. Renvoie le nom gardé. */
export function setFile(
    db: Database,
    documents: DocumentStore,
    key: InvoiceKey,
    which: 'pdfName' | 'creditNotePdfName',
    content: Buffer
): string {
    const column = which === 'pdfName' ? 'pdf_name' : 'credit_note_pdf_name';
    const name = documents.store(content);
    const { changes } = db.run(`UPDATE invoices SET ${column} = ? WHERE id = ? AND ${column} IS NULL`, name, key.id);
    if (changes === 0) documents.discard([name]);
    return getInvoice(db, key)[which]!;
}

/** Factures dont Qonto ignore le paiement, ou dont un PDF manque encore. */
export function listUnfinished(db: Database): (InvoiceKey & { paid: boolean; qontoPaid: boolean })[] {
    return db
        .all<{ id: number; bandId: number; status: InvoiceStatus; qonto_paid: number }>(
            `SELECT id, band_id AS bandId, status, qonto_paid FROM invoices
             WHERE qonto_id IS NOT NULL AND status <> 'draft'
               AND (pdf_name IS NULL OR (credit_note_id IS NOT NULL AND credit_note_pdf_name IS NULL)
                    OR (status IN ('sent', 'paid') AND qonto_paid <> (status = 'paid')))
             ORDER BY id`
        )
        .map(({ id, bandId, status, qonto_paid }) => ({ id, bandId, paid: status === 'paid', qontoPaid: qonto_paid === 1 }));
}

export function setQontoPaid(db: Database, id: number, paid: boolean): void {
    db.run('UPDATE invoices SET qonto_paid = ? WHERE id = ?', paid ? 1 : 0, id);
}

export function recordSending(db: Database, id: number, what: 'email' | 'einvoice' | 'creditNote', day: string): void {
    if (what === 'creditNote') db.run('UPDATE invoices SET credit_note_sent_day = ? WHERE id = ?', day, id);
    // Un e-mail de rappel ne fait pas oublier le suivi d'une facture électronique
    else db.run("UPDATE invoices SET sent_day = ?, sent_via = CASE sent_via WHEN 'einvoice' THEN sent_via ELSE ? END WHERE id = ?", day, what, id);
}

export function setEinvoiceStatus(db: Database, id: number, status: string): void {
    db.run('UPDATE invoices SET einvoice_status = ? WHERE id = ?', status, id);
}

function write(db: Database, id: number, { client, categoryId, serviceDay, paymentDays, notes, lines }: InvoiceInput): void {
    const total = lines.reduce((sum, line) => sum + lineCents(line), 0);
    db.run(
        `UPDATE invoices
         SET client_first_name = ?, client_name = ?, client_siret = ?, client_email = ?, client_street = ?, client_zip = ?,
             client_city = ?, client_country = ?, client_address = ?, category_id = ?, service_date = ?, payment_days = ?, notes = ?,
             total_amount = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        client.firstName,
        client.firstName ? `${client.firstName} ${client.name}` : client.name,
        client.siret,
        client.email,
        client.street,
        client.zip,
        client.city,
        client.country,
        `${client.street}\n${client.zip} ${client.city}`,
        categoryId,
        serviceDay,
        paymentDays,
        notes,
        eurosFromCents(total),
        id
    );
    db.run('DELETE FROM invoice_items WHERE invoice_id = ?', id);
    for (const [index, line] of lines.entries()) {
        db.run(
            `INSERT INTO invoice_items (invoice_id, description, details, quantity, unit_price, total, sort_order)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            id,
            line.title,
            line.details,
            line.quantity / 1000,
            eurosFromCents(line.unitCents),
            eurosFromCents(lineCents(line)),
            index
        );
    }
}

function addMovement(db: Database, invoice: Invoice, categoryId: number, author: string): number {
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

function requireIncomeCategory(db: Database, categoryId: number): void {
    const category = listCategories(db).find(({ id }) => id === categoryId);
    if (!category || category.type === 'expense') throw new UserError(422, 'Choisis une catégorie de recette.');
}

function setStatus(db: Database, id: number, status: InvoiceStatus): void {
    db.run('UPDATE invoices SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', status, id);
}

export function requireEditable(invoice: Invoice): void {
    if (invoice.status !== 'draft') throw new UserError(409, 'Cette facture est émise : son contenu ne peut plus changer.');
    requireNoOldNumber(invoice);
    if (invoice.qontoId) throw new UserError(409, "L'émission de cette facture a été interrompue : relance-la d'abord.");
}

/** La version 1 numérotait dès le brouillon. Ce numéro n'est pas dans la suite de Qonto. */
function requireNoOldNumber(invoice: Invoice): void {
    if (invoice.number) throw new UserError(409, 'Ce brouillon a un ancien numéro : duplique-le, puis annule-le.');
}
