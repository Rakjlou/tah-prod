/**
 * Factures de la version 1, émises avant le passage à Qonto. Leur PDF est
 * fabriqué une seule fois, au premier démarrage, puis gardé.
 */
import { findBand } from '../bands/bands.ts';
import type { Database } from '../db/database.ts';
import type { DocumentStore } from '../movements/documents.ts';
import { getSetting } from '../settings/settings.ts';
import { getInvoice, listAllInvoices, setFile, type InvoiceKey } from './invoices.ts';
import { renderInvoice } from './pdf.ts';

/** Réglages de la version 1, imprimés sur ses factures. */
export interface Association {
    name: string;
    address: string;
    siret: string;
    vatMention: string;
    iban: string;
    bic: string;
    bankName: string;
    footer: string;
}

/** Clé de chaque réglage dans la base, et sa valeur tant qu'il n'est pas renseigné. */
const ASSOCIATION: Record<keyof Association, [key: string, fallback: string]> = {
    name: ['association_name', ''],
    address: ['association_address', ''],
    siret: ['association_siret', ''],
    vatMention: ['tva_mention', 'TVA non applicable, art. 293 B du CGI'],
    iban: ['iban', ''],
    bic: ['bic', ''],
    bankName: ['bank_name', ''],
    footer: ['custom_footer', '']
};

function getAssociation(db: Database): Association {
    return Object.fromEntries(
        Object.entries(ASSOCIATION).map(([name, [key, fallback]]) => [name, getSetting(db, key) ?? fallback])
    ) as unknown as Association;
}

/** Renvoie le nom du PDF dans le dossier des documents. */
export async function archivePdf(db: Database, documents: DocumentStore, key: InvoiceKey): Promise<string> {
    const invoice = getInvoice(db, key);
    if (invoice.pdfName) return invoice.pdfName;
    const pdf = await renderInvoice(invoice, getAssociation(db), findBand(db, invoice.bandId)!.name);
    return setFile(db, documents, key, 'pdfName', pdf);
}

export async function archiveIssued(db: Database, documents: DocumentStore): Promise<void> {
    for (const { bandId, id, number, status, qontoId } of listAllInvoices(db)) {
        if (!number || status === 'draft' || qontoId) continue;
        try {
            await archivePdf(db, documents, { bandId, id });
        } catch (error) {
            // Une facture illisible n'empêche pas l'application de démarrer
            console.error(`Le PDF de la facture ${number} n'a pas pu être fabriqué :`, error);
        }
    }
}
