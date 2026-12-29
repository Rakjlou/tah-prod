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

/** Ce qui figure sur toutes les factures. */
export interface Association {
    name: string;
    address: string;
    siret: string;
    vatMention: string;
    iban: string;
    bic: string;
    bankName: string;
    footer: string;
    invoicePrefix: string;
    paymentDelayDays: string;
    latePenaltyRate: string;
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
    footer: ['custom_footer', ''],
    invoicePrefix: ['invoice_prefix', 'FAC'],
    paymentDelayDays: ['payment_delay_days', '30'],
    latePenaltyRate: ['late_penalty_rate', "3 fois le taux d'intérêt légal"]
};

export function getAssociation(db: Database): Association {
    return Object.fromEntries(
        Object.entries(ASSOCIATION).map(([name, [key, fallback]]) => [name, getSetting(db, key) ?? fallback])
    ) as unknown as Association;
}

export function saveAssociation(db: Database, association: Association): void {
    db.transaction(() => {
        for (const [name, [key]] of Object.entries(ASSOCIATION)) {
            setSetting(db, key, association[name as keyof Association]);
        }
    });
}

/** Vérifie la clé de contrôle d'un IBAN, qui repère les fautes de frappe. */
export function isIban(value: string): boolean {
    const compact = value.replace(/\s/g, '').toUpperCase();
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
    const digits = [...compact.slice(4), ...compact.slice(0, 4)].map((character) => parseInt(character, 36)).join('');
    return BigInt(digits) % 97n === 1n;
}

/** 14 chiffres, espaces ignorés. */
export function isSiret(value: string): boolean {
    return /^\d{14}$/.test(value.replace(/\s/g, ''));
}
