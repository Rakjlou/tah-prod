import { findBand } from '../bands/bands.ts';
import type { Database } from '../db/database.ts';
import type { DocumentStore } from '../movements/documents.ts';
import { getAssociation } from '../settings/settings.ts';
import { getInvoice, listAllInvoices, setPdfName, type Invoice, type InvoiceKey } from './invoices.ts';
import { renderInvoice } from './pdf.ts';

export function renderPdf(db: Database, invoice: Invoice): Promise<Buffer> {
    return renderInvoice(invoice, getAssociation(db), findBand(db, invoice.bandId)!.name);
}

/**
 * PDF d'une facture émise, fabriqué une seule fois puis gardé : il ne change
 * plus, même si l'adresse ou l'IBAN de l'association changent. Renvoie son nom
 * dans le dossier des documents.
 */
export async function archivePdf(db: Database, documents: DocumentStore, key: InvoiceKey): Promise<string> {
    const invoice = getInvoice(db, key);
    if (invoice.pdfName) return invoice.pdfName;
    const name = documents.store(await renderPdf(db, invoice));
    if (!setPdfName(db, invoice.id, name)) documents.discard([name]);
    return getInvoice(db, key).pdfName!;
}

/** Fige les factures de la version 1, et celles dont l'émission a été interrompue. */
export async function archiveIssued(db: Database, documents: DocumentStore): Promise<void> {
    for (const { bandId, id, number, status } of listAllInvoices(db)) {
        if (!number || status === 'draft') continue;
        try {
            await archivePdf(db, documents, { bandId, id });
        } catch (error) {
            // Une facture illisible n'empêche pas l'application de démarrer
            console.error(`Le PDF de la facture ${number} n'a pas pu être fabriqué :`, error);
        }
    }
}
