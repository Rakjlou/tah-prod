import type { Database } from '../db/database.ts';

/** Réglages gardés dans la table `config`, commune aux deux versions. */
export function getSetting(db: Database, key: string): string | null {
    return db.get<{ value: string | null }>('SELECT value FROM config WHERE key = ?', key)?.value || null;
}

export function setSetting(db: Database, key: string, value: string): void {
    db.run(
        `INSERT INTO config (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
        key,
        value
    );
}

/** Motifs d'absence de TVA que Qonto sait imprimer. */
export const VAT_EXEMPTIONS = {
    S293B: 'Franchise en base, art. 293 B du CGI',
    S261: 'Exonération, art. 261 du CGI',
    '': 'Autre, avec la mention ci-dessous'
};

/** Ce que Tah Prod demande à Qonto d'écrire sur les factures. Le reste se règle dans Qonto. */
export interface InvoiceSettings {
    vatExemption: string;
    vatMention: string;
    paymentDays: string;
}

/** Clé de chaque réglage dans la base, et sa valeur tant qu'il n'est pas renseigné. */
const INVOICE_SETTINGS: Record<keyof InvoiceSettings, [key: string, fallback: string]> = {
    vatExemption: ['invoice_vat_exemption', 'S293B'],
    vatMention: ['invoice_vat_mention', ''],
    paymentDays: ['payment_delay_days', '30']
};

export function getInvoiceSettings(db: Database): InvoiceSettings {
    // Un réglage vidé exprès reste vide
    const read = (key: string) => db.get<{ value: string | null }>('SELECT value FROM config WHERE key = ?', key)?.value;
    return Object.fromEntries(
        Object.entries(INVOICE_SETTINGS).map(([name, [key, fallback]]) => [name, read(key) ?? fallback])
    ) as unknown as InvoiceSettings;
}

export function saveInvoiceSettings(db: Database, settings: InvoiceSettings): void {
    db.transaction(() => {
        for (const [name, [key]] of Object.entries(INVOICE_SETTINGS)) {
            setSetting(db, key, settings[name as keyof InvoiceSettings]);
        }
    });
}

/** 14 chiffres, espaces ignorés. */
export function isSiret(value: string): boolean {
    return /^\d{14}$/.test(value.replace(/\s/g, ''));
}
