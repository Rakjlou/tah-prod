/** Envoi au client par Qonto, par e-mail ou en facture électronique. */
import { today } from '../dates.ts';
import type { Database } from '../db/database.ts';
import { QontoRefusal, type QontoClient } from '../qonto/client.ts';
import { UserError } from '../user-error.ts';
import { getInvoice, recordSending, setEinvoiceStatus, type Invoice, type InvoiceKey } from './invoices.ts';

export interface Email {
    recipients: string[];
    body: string;
}

/** Étapes d'une facture électronique, avec les codes de la réforme que Qonto renvoie. */
const EINVOICE_STEPS: Record<number, string> = {
    200: 'déposée',
    201: 'émise par Qonto',
    202: 'reçue par la plateforme du client',
    203: 'mise à disposition du client',
    204: 'prise en charge',
    205: 'approuvée',
    206: 'approuvée en partie',
    207: 'en litige',
    208: 'suspendue',
    209: 'complétée',
    210: 'refusée par le client',
    211: 'paiement transmis',
    212: 'encaissée',
    213: 'rejetée',
    214: 'visée'
};

interface EinvoiceEvent {
    status_code: number;
    reason?: string | null;
    timestamp: string;
}

/** Une facture annulée s'envoie sous la forme de son avoir. */
export async function sendByEmail(db: Database, qonto: QontoClient, key: InvoiceKey, { recipients, body }: Email): Promise<void> {
    const invoice = getInvoice(db, key);
    const isCreditNote = invoice.status === 'cancelled' && invoice.creditNoteId !== null;
    if (!isCreditNote) requireSendable(invoice);
    const path = isCreditNote ? `/v2/credit_notes/${invoice.creditNoteId}` : `/v2/client_invoices/${invoice.qontoId}`;
    try {
        await qonto.post(`${path}/send`, {
            send_to: recipients,
            email_title: isCreditNote ? `Avoir pour la facture ${invoice.number}` : `Facture ${invoice.number}`,
            email_body: body
        });
    } catch (error) {
        if (error instanceof QontoRefusal || (error as UserError).status === 409) throw error;
        throw new UserError(502, "Qonto n'a pas confirmé l'envoi : l'e-mail est peut-être parti. Vérifie avant de recommencer.");
    }
    recordSending(db, key.id, isCreditNote ? 'creditNote' : 'email', today());
}

/** Qonto accepte l'envoi à un client injoignable sans le dire : on vérifie donc avant. */
export async function sendEinvoice(db: Database, qonto: QontoClient, key: InvoiceKey): Promise<void> {
    const invoice = getInvoice(db, key);
    requireSendable(invoice);
    if (!invoice.client?.siret || invoice.client.country !== 'FR') {
        throw new UserError(409, 'La facture électronique ne concerne que les structures françaises. Envoie-la par e-mail.');
    }
    const { sending_status } = await qonto.get<{ sending_status: string }>('/v2/einvoicing/settings');
    if (sending_status !== 'enabled') {
        throw new UserError(409, "L'envoi de factures électroniques n'est pas activé dans Qonto. Envoie-la par e-mail.");
    }
    const { client_invoice } = await qonto.get<{ client_invoice: { client: { id: string } } }>(
        `/v2/client_invoices/${invoice.qontoId}`
    );
    if (!(await isReachable(qonto, client_invoice.client.id, invoice.client.siret))) {
        throw new UserError(409, "Ce client n'est pas inscrit à l'annuaire des factures électroniques. Envoie-la par e-mail.");
    }
    try {
        // Relancer cet appel est sans effet si Qonto a déjà pris la facture
        await qonto.post(`/v2/client_invoices/${invoice.qontoId}/send_by_einvoice`);
    } catch (error) {
        if (!(error instanceof QontoRefusal) || error.code !== 403) throw error;
        throw new UserError(409, "Qonto n'autorise pas l'association à envoyer des factures électroniques. Envoie-la par e-mail.");
    }
    recordSending(db, key.id, 'einvoice', today());
}

/** Relit chez Qonto où en est une facture électronique. */
export async function refreshEinvoice(db: Database, qonto: QontoClient, key: InvoiceKey): Promise<string> {
    const { sentVia, qontoId } = getInvoice(db, key);
    if (sentVia !== 'einvoice') throw new UserError(409, "Cette facture n'est pas partie en facture électronique.");
    const { client_invoice } = await qonto.get<{ client_invoice: { einvoicing_lifecycle_events?: EinvoiceEvent[] | null } }>(
        `/v2/client_invoices/${qontoId}`
    );
    const last = (client_invoice.einvoicing_lifecycle_events ?? [])
        .toSorted((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
        .at(-1);
    const step = last ? (EINVOICE_STEPS[last.status_code] ?? `étape ${last.status_code}`) : 'pas encore transmise';
    const status = last?.reason ? `${step} (${last.reason})` : step;
    setEinvoiceStatus(db, key.id, status);
    return status;
}

/** Renseigne l'adresse électronique du client, son SIREN, si Qonto ne l'a pas encore. */
async function isReachable(qonto: QontoClient, clientId: string, siret: string): Promise<boolean> {
    interface Reachability {
        client: { e_invoicing_address?: string | null; e_invoicing_reachable?: boolean };
    }
    const { client } = await qonto.get<Reachability>(`/v2/clients/${clientId}`);
    if (client.e_invoicing_address) return client.e_invoicing_reachable === true;
    try {
        const updated = await qonto.patch<Reachability>(`/v2/clients/${clientId}`, { e_invoicing_address: siret.slice(0, 9) });
        return updated.client.e_invoicing_reachable === true;
    } catch (error) {
        // Qonto refuse une adresse absente de l'annuaire
        if (error instanceof QontoRefusal && (error.code === 400 || error.code === 422)) return false;
        throw error;
    }
}

function requireSendable({ status, qontoId }: Invoice): void {
    if (!qontoId) throw new UserError(409, 'Seule une facture émise par Qonto peut être envoyée depuis Tah Prod.');
    if (status !== 'sent' && status !== 'paid') throw new UserError(409, "Cette facture n'est pas émise, ou elle est annulée.");
}
