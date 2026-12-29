import type { Request } from 'express';
import { isDay } from '../dates.ts';
import { eurosFromCents, parseEuros } from '../money.ts';
import { isSiret, type Association } from '../settings/settings.ts';
import { field, fieldList } from '../web/forms.ts';
import type { Invoice, InvoiceInput, InvoiceLine } from './invoices.ts';

const TEXTS = ['serviceDay', 'clientName', 'clientAddress', 'clientSiret', 'notes', 'paymentDelay', 'latePenalty', 'recoveryFee'] as const;

export interface LineForm {
    description: string;
    quantity: string;
    unitPrice: string;
}

/** Valeurs du formulaire, telles que saisies. */
export type InvoiceForm = Record<(typeof TEXTS)[number], string> & { lines: LineForm[] };

export const EMPTY_LINE: LineForm = { description: '', quantity: '1', unitPrice: '' };
export const MAX_LINES = 50;

export function emptyForm({ paymentDelayDays, latePenaltyRate }: Association): InvoiceForm {
    return {
        serviceDay: '',
        clientName: '',
        clientAddress: '',
        clientSiret: '',
        notes: '',
        paymentDelay: `Paiement à ${paymentDelayDays} jours. Escompte pour paiement anticipé : néant.`,
        latePenalty: `Pénalités de retard : ${latePenaltyRate}, exigibles sans rappel.`,
        recoveryFee: 'Indemnité forfaitaire pour frais de recouvrement due par un client professionnel : 40 €.',
        lines: [EMPTY_LINE]
    };
}

export function formFrom(invoice: Invoice): InvoiceForm {
    const texts = Object.fromEntries(TEXTS.map((name) => [name, invoice[name] ?? ''])) as Record<(typeof TEXTS)[number], string>;
    return {
        ...texts,
        lines: invoice.lines.map((line) => ({
            description: line.description,
            quantity: formatQuantity(line.quantity),
            unitPrice: eurosFromCents(line.unitCents).toFixed(2).replace('.', ',')
        }))
    };
}

export function readForm(req: Request): InvoiceForm {
    const texts = Object.fromEntries(TEXTS.map((name) => [name, field(req, name)])) as Record<(typeof TEXTS)[number], string>;
    const quantities = fieldList(req, 'quantity');
    const prices = fieldList(req, 'unitPrice');
    const lines = fieldList(req, 'description')
        .slice(0, MAX_LINES)
        .map((description, index) => ({
            description,
            quantity: quantities[index] ?? '',
            unitPrice: prices[index] ?? ''
        }));
    return { ...texts, lines: lines.length > 0 ? lines : [EMPTY_LINE] };
}

/** Renvoie le contenu à enregistrer, ou le message à afficher si la saisie est incorrecte. */
export function parseForm(form: InvoiceForm): InvoiceInput | string {
    if (!form.clientName || !form.clientAddress) return "Indique le nom et l'adresse du client.";
    if (form.clientSiret && !isSiret(form.clientSiret)) return 'Un SIRET compte 14 chiffres.';
    if (form.serviceDay && !isDay(form.serviceDay)) return "La date de la prestation n'est pas valide.";
    if (TEXTS.some((name) => form[name].length > 1000)) return 'Un des textes est trop long (1000 caractères au plus).';

    const lines: InvoiceLine[] = [];
    // Une ligne laissée vide est ignorée
    for (const { description, quantity, unitPrice } of form.lines.filter((line) => line.description || line.unitPrice)) {
        if (!description || description.length > 500) return 'Chaque ligne doit avoir une description, de 500 caractères au plus.';
        const parsedQuantity = parseQuantity(quantity);
        if (!parsedQuantity) return 'Chaque quantité doit être supérieure à zéro, avec trois décimales au plus.';
        const unitCents = parseEuros(unitPrice);
        if (unitCents === null) return 'Chaque prix doit être un montant positif, avec deux décimales au plus. Exemple : 1234,50.';
        lines.push({ description, quantity: parsedQuantity, unitCents });
    }
    if (lines.length === 0) return 'Ajoute au moins une ligne.';

    return {
        serviceDay: form.serviceDay || null,
        clientName: form.clientName,
        clientAddress: form.clientAddress,
        clientSiret: form.clientSiret.replace(/\s/g, '') || null,
        notes: form.notes || null,
        paymentDelay: form.paymentDelay || null,
        latePenalty: form.latePenalty || null,
        recoveryFee: form.recoveryFee || null,
        lines
    };
}

/** Renvoie des millièmes, ou null. */
export function parseQuantity(input: string): number | null {
    const match = /^(\d{1,6})(?:[.,](\d{1,3}))?$/.exec(input.replace(/\s/g, ''));
    return match && Number(match[1]) * 1000 + Number((match[2] ?? '').padEnd(3, '0'));
}

export function formatQuantity(thousandths: number): string {
    return String(thousandths / 1000).replace('.', ',');
}
