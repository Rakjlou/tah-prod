/**
 * Tous les calculs se font en centimes entiers. La base garde des montants en
 * euros (colonnes REAL) : on convertit à la lecture et à l'écriture, nulle part
 * ailleurs.
 */
export type Cents = number;

export function centsFromEuros(euros: number): Cents {
    const cents = Math.round(euros * 100);
    if (!Number.isSafeInteger(cents)) {
        throw new RangeError(`Montant invalide : ${euros}`);
    }
    return cents;
}

export function eurosFromCents(cents: Cents): number {
    if (!Number.isSafeInteger(cents)) {
        throw new RangeError(`Nombre de centimes invalide : ${cents}`);
    }
    return cents / 100;
}

/**
 * Lit un montant saisi dans un formulaire : « 1 234,56 », « 1234.5 », « 12 € ».
 * Renvoie null si la saisie n'est pas un montant positif avec 2 décimales au
 * plus, plutôt que d'arrondir ou de deviner.
 */
export function parseEuros(input: string): Cents | null {
    const compact = input.replace(/[\s\u00a0\u202f]/g, '').replace(/€$/, '');
    const match = /^(\d{1,12})(?:[.,](\d{1,2}))?$/.exec(compact);
    if (!match) return null;
    return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

const euros = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' });
const signedEuros = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', signDisplay: 'exceptZero' });

export function formatEuros(cents: Cents, withSign = false): string {
    return (withSign ? signedEuros : euros).format(eurosFromCents(cents));
}
