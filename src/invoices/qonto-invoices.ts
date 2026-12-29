/**
 * Émission et annulation des factures par Qonto.
 *
 * Une demande à Qonto peut aboutir sans que sa réponse arrive. Chaque étape est
 * donc retenue avant la suivante, et une action relancée regarde d'abord où en
 * est Qonto : une facture ne doit jamais être émise deux fois.
 */
import { isDeepStrictEqual } from 'node:util';
import { findBand } from '../bands/bands.ts';
import { addDays, today } from '../dates.ts';
import type { Database } from '../db/database.ts';
import { centsFromEuros, eurosFromCents } from '../money.ts';
import type { DocumentStore } from '../movements/documents.ts';
import { findMovement } from '../movements/movements.ts';
import { QontoRefusal, type QontoClient } from '../qonto/client.ts';
import { getInvoiceSettings } from '../settings/settings.ts';
import { UserError } from '../user-error.ts';
import {
    getInvoice,
    listUnfinished,
    recordCancellation,
    recordIssue,
    requireCancellable,
    requireIssuable,
    setFile,
    setQontoId,
    setQontoPaid,
    type Client,
    type Invoice,
    type InvoiceKey,
    type InvoiceLine
} from './invoices.ts';

/** Champs utilisés d'une facture ou d'un avoir, tels que Qonto les nomme. */
interface QontoFile {
    /** Absent tant que Qonto fabrique le PDF. */
    attachment_id?: string | null;
    finalized_at?: string | null;
}

interface QontoInvoice extends QontoFile {
    id: string;
    status: 'draft' | 'unpaid' | 'paid' | 'canceled';
    /** Provisoire pour un brouillon. */
    number: string | null;
    issue_date: string;
    total_amount: { value: string };
    credit_notes_ids?: string[] | null;
}

interface QontoCustomer {
    id: string;
    kind: string;
    name?: string | null;
    first_name?: string | null;
    last_name?: string | null;
    email?: string | null;
    currency?: string | null;
    tax_identification_number?: string | null;
    billing_address?: { street_address?: string; zip_code?: string; city?: string; country_code?: string } | null;
}

/** Qonto fabrique ses PDF en 10 à 40 secondes environ. */
const PDF_DELAYS_MS = [15_000, 60_000];
/** Au-delà, le PDF joint à la facture est forcément le bon. */
const PDF_SETTLED_MS = 10 * 60_000;

export class QontoInvoices {
    readonly #db: Database;
    readonly #documents: DocumentStore;
    readonly #qonto: QontoClient;
    readonly #busy = new Set<number>();
    #catchingUp: Promise<void> | null = null;
    #again = false;

    constructor(db: Database, documents: DocumentStore, qonto: QontoClient) {
        this.#db = db;
        this.#documents = documents;
        this.#qonto = qonto;
    }

    /** Fait émettre un brouillon par Qonto et renvoie son numéro. */
    issue(key: InvoiceKey, categoryId: number | null, author: string): Promise<string> {
        return this.#alone(key, async () => {
            const invoice = getInvoice(this.#db, key);
            const client = requireIssuable(this.#db, invoice, categoryId);
            const { number, issue_date } =
                (await this.#resume(invoice)) ?? (await this.#create({ ...invoice, qontoId: null }, client));
            if (!number) throw new Error(`Facture Qonto sans numéro, facture ${key.id}`);
            const recorded = recordIssue(this.#db, key, { number, day: issue_date }, categoryId, author);
            this.#catchUpLater();
            return recorded;
        });
    }

    /** Annule une facture émise, par un avoir du même montant. */
    cancel(key: InvoiceKey): Promise<void> {
        return this.#alone(key, async () => {
            const invoice = getInvoice(this.#db, key);
            requireCancellable(this.#db, invoice);
            // Émise par la version 1 : Qonto ne la connaît pas
            if (!invoice.qontoId) return recordCancellation(this.#db, key, null);

            const current = await this.#read(invoice.qontoId);
            if (current.status === 'paid') throw new UserError(409, 'Qonto indique que cette facture est payée.');
            const creditNoteId =
                current.status === 'canceled'
                    ? (current.credit_notes_ids?.[0] ?? null)
                    : await this.#createCreditNote(invoice.qontoId, invoice);
            recordCancellation(this.#db, key, creditNoteId);
            this.#catchUpLater();
        });
    }

    /** Nom, dans le dossier des documents, du PDF de la facture ou de son avoir. */
    async file(key: InvoiceKey, which: 'pdfName' | 'creditNotePdfName'): Promise<string> {
        const invoice = getInvoice(this.#db, key);
        const existing = invoice[which];
        if (existing) return existing;
        const { attachment_id, finalized_at } =
            which === 'pdfName' ? await this.#read(invoice.qontoId!) : await this.#readCreditNote(invoice.creditNoteId!);
        const attachment = attachment_id
            ? (await this.#qonto.get<{ attachment: { url: string; created_at: string } }>(`/v2/attachments/${attachment_id}`)).attachment
            : null;
        // Un brouillon a aussi son PDF, marqué « pro forma » : ne pas le prendre pour celui de la facture
        const finalizedAt = finalized_at ? Date.parse(finalized_at) : 0;
        const isDraftFile =
            attachment && Date.parse(attachment.created_at) < finalizedAt && Date.now() < finalizedAt + PDF_SETTLED_MS;
        if (!attachment || isDraftFile) throw new UserError(503, 'Qonto prépare ce PDF. Réessaie dans une minute.');
        const content = await this.#qonto.download(attachment.url);
        if (!content.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
            throw new UserError(502, "Le fichier donné par Qonto n'est pas un PDF.");
        }
        return setFile(this.#db, this.#documents, key, which, content);
    }

    /**
     * Rattrape en arrière-plan ce qui n'a pas à faire attendre la personne :
     * signaler les paiements à Qonto et copier les PDF. Ne lève jamais d'erreur,
     * et ce qui échoue sera retenté à l'appel suivant.
     */
    catchUp(): Promise<void> {
        this.#again = true;
        this.#catchingUp ??= this.#catchUp()
            .catch((error: unknown) => console.error('Rattrapage des factures Qonto interrompu :', error))
            .finally(() => {
                this.#catchingUp = null;
            });
        return this.#catchingUp;
    }

    #catchUpLater(): void {
        for (const delay of PDF_DELAYS_MS) setTimeout(() => this.catchUp(), delay).unref();
    }

    async #catchUp(): Promise<void> {
        while (this.#again) {
            this.#again = false;
            if (!this.#qonto.configured) return;
            for (const { paid, qontoPaid, ...key } of listUnfinished(this.#db)) {
                try {
                    if (paid !== qontoPaid) await this.#reportPayment(key, paid);
                    const invoice = getInvoice(this.#db, key);
                    if (!invoice.pdfName) await this.file(key, 'pdfName');
                    if (invoice.creditNoteId && !invoice.creditNotePdfName) await this.file(key, 'creditNotePdfName');
                } catch (error) {
                    console.error(`Facture ${key.id} : ${(error as Error).message}`);
                }
            }
        }
    }

    async #reportPayment(key: InvoiceKey, paid: boolean): Promise<void> {
        const { qontoId, movementId } = getInvoice(this.#db, key);
        const { status } = await this.#read(qontoId!);
        if (paid && status === 'unpaid') {
            const day = movementId ? findMovement(this.#db, movementId).day : null;
            // Qonto refuse une date future
            const paidAt = day && day < today() ? day : today();
            await this.#qonto.post(`/v2/client_invoices/${qontoId}/mark_as_paid`, { paid_at: paidAt });
        } else if (!paid && status === 'paid') {
            await this.#qonto.post(`/v2/client_invoices/${qontoId}/unmark_as_paid`);
        }
        setQontoPaid(this.#db, key.id, paid);
    }

    /**
     * Après une émission interrompue, renvoie la facture si Qonto l'a bien émise.
     * Sinon, efface son brouillon pour repartir d'un contenu et d'une date à jour.
     */
    async #resume({ id, qontoId }: Invoice): Promise<QontoInvoice | null> {
        if (!qontoId) return null;
        const existing = await unlessMissing(this.#read(qontoId));
        if (existing && existing.status !== 'draft') return existing;
        if (existing) await unlessMissing(this.#qonto.delete(`/v2/client_invoices/${qontoId}`));
        setQontoId(this.#db, id, null);
        return null;
    }

    async #create(invoice: Invoice, client: Client): Promise<QontoInvoice> {
        const clientId = await this.#findOrCreateClient(client);
        const account = (await this.#qonto.listAccounts()).find(({ main }) => main);
        if (!account) throw new UserError(502, "Qonto n'indique aucun compte principal.");

        const settings = getInvoiceSettings(this.#db);
        const { client_invoice: draft } = await this.#qonto.post<{ client_invoice: QontoInvoice }>('/v2/client_invoices', {
            client_id: clientId,
            status: 'draft',
            issue_date: today(),
            due_date: addDays(today(), invoice.paymentDays),
            ...(invoice.serviceDay && { performance_start_date: invoice.serviceDay, performance_end_date: invoice.serviceDay }),
            currency: 'EUR',
            payment_methods: { iban: account.iban },
            header: `Groupe : ${findBand(this.#db, invoice.bandId)!.name}`,
            ...(settings.vatMention && { terms_and_conditions: settings.vatMention }),
            items: invoice.lines.map((line) => this.#item(line))
        });
        if (!isDeepStrictEqual(getInvoice(this.#db, invoice), invoice)) {
            await this.#discard(invoice.id, draft.id);
            throw new UserError(409, "Cette facture vient d'être modifiée. Vérifie-la avant de l'émettre.");
        }
        setQontoId(this.#db, invoice.id, draft.id);

        if (centsFromEuros(Number(draft.total_amount.value)) !== invoice.cents) {
            await this.#discard(invoice.id, draft.id);
            throw new UserError(409, 'Qonto arrondit le total autrement. Utilise une quantité entière sur chaque ligne.');
        }
        try {
            const result = await this.#qonto.post<{ client_invoice: QontoInvoice }>(`/v2/client_invoices/${draft.id}/finalize`);
            return result.client_invoice;
        } catch (error) {
            // Un refus est certain : la facture redevient modifiable. Sinon, on ne sait pas, voir #resume
            if (error instanceof QontoRefusal) await this.#discard(invoice.id, draft.id);
            throw error;
        }
    }

    async #createCreditNote(qontoId: string, invoice: Invoice): Promise<string> {
        const { credit_note } = await this.#qonto.post<{ credit_note: { id: string } }>('/v2/credit_notes', {
            invoice_id: qontoId,
            issue_date: today(),
            currency: 'EUR',
            reason: `Annulation de la facture ${invoice.number}`,
            // Une seule ligne, pour que l'arrondi ne puisse pas différer du total de la facture
            items: [this.#item({ title: 'Annulation de la facture', details: invoice.number, quantity: -1000, unitCents: invoice.cents })]
        });
        return credit_note.id;
    }

    #item({ title, details, quantity, unitCents }: InvoiceLine) {
        const { vatExemption } = getInvoiceSettings(this.#db);
        return {
            title,
            ...(details && { description: details }),
            quantity: String(quantity / 1000),
            unit_price: { value: eurosFromCents(unitCents).toFixed(2), currency: 'EUR' },
            vat_rate: '0',
            ...(vatExemption && { vat_exemption_reason: vatExemption })
        };
    }

    /**
     * Ne modifie jamais un client existant : une adresse différente en crée un
     * autre, ce que Qonto accepte.
     */
    async #findOrCreateClient(client: Client): Promise<string> {
        const wanted = {
            ...(client.firstName
                ? { kind: 'individual', first_name: client.firstName, last_name: client.name }
                : { kind: 'company', name: client.name }),
            ...(client.siret && { tax_identification_number: client.siret }),
            ...(client.email && { email: client.email }),
            currency: 'EUR',
            locale: 'fr',
            billing_address: {
                street_address: client.street,
                zip_code: client.zip,
                city: client.city,
                country_code: client.country
            }
        };
        const name = client.firstName ? `${client.firstName} ${client.name}` : client.name;
        let page: number | null = 1;
        while (page !== null) {
            const query = new URLSearchParams({ 'filter[name]': name, per_page: '100', page: String(page) });
            const result: { clients: QontoCustomer[]; meta: { next_page: number | null } } = await this.#qonto.get('/v2/clients', query);
            const same = result.clients.find((each) => identity(each) === identity(wanted));
            if (same) return same.id;
            page = result.meta.next_page;
        }
        return (await this.#qonto.post<{ client: { id: string } }>('/v2/clients', wanted)).client.id;
    }

    async #read(qontoId: string): Promise<QontoInvoice> {
        return (await this.#qonto.get<{ client_invoice: QontoInvoice }>(`/v2/client_invoices/${qontoId}`)).client_invoice;
    }

    async #readCreditNote(id: string): Promise<QontoFile> {
        return (await this.#qonto.get<{ credit_note: QontoFile }>(`/v2/credit_notes/${id}`)).credit_note;
    }

    /** Efface un brouillon chez Qonto. S'il y reste, il est sans numéro et sans effet. */
    async #discard(id: number, qontoId: string): Promise<void> {
        setQontoId(this.#db, id, null);
        try {
            await this.#qonto.delete(`/v2/client_invoices/${qontoId}`);
        } catch {
            console.error(`Le brouillon Qonto ${qontoId} n'a pas pu être supprimé`);
        }
    }

    /** Deux clics rapprochés ne doivent pas émettre deux factures. */
    async #alone<Result>({ id }: InvoiceKey, work: () => Promise<Result>): Promise<Result> {
        if (this.#busy.has(id)) throw new UserError(409, 'Cette facture est déjà en cours de traitement.');
        this.#busy.add(id);
        try {
            return await work();
        } finally {
            this.#busy.delete(id);
        }
    }
}

function identity(client: Omit<QontoCustomer, 'id'>): string {
    const { kind, name, first_name, last_name, email, currency, tax_identification_number, billing_address: address } = client;
    return JSON.stringify(
        [
            kind,
            ...(kind === 'individual' ? [first_name, last_name] : [name]),
            email,
            currency,
            tax_identification_number,
            address?.street_address,
            address?.zip_code,
            address?.city,
            address?.country_code
        ].map((value) => value ?? '')
    );
}

async function unlessMissing<Result>(request: Promise<Result>): Promise<Result | null> {
    try {
        return await request;
    } catch (error) {
        if (error instanceof QontoRefusal && error.code === 404) return null;
        throw error;
    }
}
