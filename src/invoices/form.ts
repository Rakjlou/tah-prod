import type { Request } from 'express';
import { isDay } from '../dates.ts';
import { eurosFromCents, parseEuros } from '../money.ts';
import type { Category } from '../movements/movements.ts';
import { isSiret, type InvoiceSettings } from '../settings/settings.ts';
import { field, fieldList } from '../web/forms.ts';
import type { Client, Invoice, InvoiceInput, InvoiceLine } from './invoices.ts';

export function isEmail(value: string): boolean {
    return /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(value);
}

/** Longueurs maximales, celles de l'API de Qonto. */
const TEXTS = {
    kind: 20,
    firstName: 60,
    name: 250,
    siret: 20,
    email: 250,
    street: 250,
    zip: 20,
    city: 50,
    country: 2,
    category: 20,
    serviceDay: 10,
    paymentDays: 2,
    notes: 1000
};
type TextName = keyof typeof TEXTS;
const TEXT_NAMES = Object.keys(TEXTS) as TextName[];
const MAX_TITLE = 40;
const MAX_DETAILS = 1800;

export const COUNTRIES = {
    FR: 'France',
    BE: 'Belgique',
    CH: 'Suisse',
    LU: 'Luxembourg',
    DE: 'Allemagne',
    ES: 'Espagne',
    IT: 'Italie',
    NL: 'Pays-Bas',
    GB: 'Royaume-Uni'
};

export interface LineForm {
    title: string;
    details: string;
    quantity: string;
    unitPrice: string;
}

/** Valeurs du formulaire, telles que saisies. */
export type InvoiceForm = Record<TextName, string> & { lines: LineForm[] };

export const EMPTY_LINE: LineForm = { title: '', details: '', quantity: '1', unitPrice: '' };
export const MAX_LINES = 50;

export function emptyForm({ paymentDays }: InvoiceSettings): InvoiceForm {
    return {
        kind: 'structure',
        firstName: '',
        name: '',
        siret: '',
        email: '',
        street: '',
        zip: '',
        city: '',
        country: 'FR',
        category: '',
        serviceDay: '',
        paymentDays,
        notes: '',
        lines: [EMPTY_LINE]
    };
}

export function formFrom(invoice: Invoice): InvoiceForm {
    const client = invoice.client ?? guessClient(invoice);
    return {
        ...client,
        kind: client.firstName ? 'personne' : 'structure',
        firstName: client.firstName ?? '',
        siret: client.siret ?? '',
        email: client.email ?? '',
        category: String(invoice.categoryId ?? ''),
        serviceDay: invoice.serviceDay ?? '',
        paymentDays: String(invoice.paymentDays),
        notes: invoice.notes ?? '',
        lines: invoice.lines.map((line) => {
            const isLong = line.title.length > MAX_TITLE;
            return {
                title: line.title.slice(0, MAX_TITLE),
                details: line.details ?? (isLong ? line.title : ''),
                quantity: formatQuantity(line.quantity),
                unitPrice: eurosFromCents(line.unitCents).toFixed(2).replace('.', ',')
            };
        })
    };
}

/** Copie d'une facture, à dater et à vérifier avant de l'enregistrer. */
export function duplicateForm(invoice: Invoice, { paymentDays }: InvoiceSettings): InvoiceForm {
    return { ...formFrom(invoice), serviceDay: '', notes: '', ...(!invoice.client && { paymentDays }) };
}

/** La version 1 gardait l'adresse d'un seul tenant. */
function guessClient({ clientName, clientAddress, clientSiret }: Invoice): Client {
    const lines = clientAddress.split('\n').map((line) => line.trim()).filter(Boolean);
    const town = /^(\d{5})\s+(.+)$/.exec(lines.at(-1) ?? '');
    return {
        firstName: null,
        name: clientName,
        siret: clientSiret,
        email: null,
        street: (town ? lines.slice(0, -1) : lines).join(', '),
        zip: town?.[1] ?? '',
        city: town?.[2] ?? '',
        country: 'FR'
    };
}

export function readForm(req: Request): InvoiceForm {
    const texts = Object.fromEntries(TEXT_NAMES.map((name) => [name, field(req, name)])) as Record<TextName, string>;
    const [details, quantities, prices] = ['details', 'quantity', 'unitPrice'].map((name) => fieldList(req, name)) as [
        string[],
        string[],
        string[]
    ];
    const lines = fieldList(req, 'title')
        .slice(0, MAX_LINES)
        .map((title, index) => ({
            title,
            details: (details[index] ?? '').replace(/\r\n/g, '\n'),
            quantity: quantities[index] ?? '',
            unitPrice: prices[index] ?? ''
        }));
    return { ...texts, lines: lines.length > 0 ? lines : [EMPTY_LINE] };
}

/** Renvoie le contenu à enregistrer, ou le message à afficher si la saisie est incorrecte. */
export function parseForm(form: InvoiceForm, incomeCategories: readonly Category[]): InvoiceInput | string {
    const isPerson = form.kind === 'personne';
    if (form.name.length < 2 || (isPerson && !form.firstName)) return 'Indique le nom du client, et son prénom si c\'est une personne.';
    if (!form.street || !form.zip || !form.city) return "Indique l'adresse complète du client.";
    if (!Object.hasOwn(COUNTRIES, form.country)) return 'Choisis un pays de la liste.';
    // Qonto refuse d'émettre la facture d'une structure sans numéro
    if (!isPerson && !form.siret) return "Indique le SIRET de la structure. Si elle n'en a pas, facture une personne.";
    if (!isPerson && form.country === 'FR' && !isSiret(form.siret)) return 'Un SIRET compte 14 chiffres.';
    if (form.email && !isEmail(form.email)) return "L'adresse e-mail n'est pas valide.";
    const category = incomeCategories.find(({ id }) => String(id) === form.category);
    if (!category) return 'Choisis une catégorie.';
    if (form.serviceDay && !isDay(form.serviceDay)) return "La date de la prestation n'est pas valide.";
    if (!/^\d{1,2}$/.test(form.paymentDays)) return 'Le délai de paiement doit être un nombre de jours, 99 au plus.';
    if (TEXT_NAMES.some((name) => form[name].length > TEXTS[name])) return 'Un des textes est trop long.';

    const lines: InvoiceLine[] = [];
    // Une ligne laissée vide est ignorée
    for (const { title, details, quantity, unitPrice } of form.lines.filter((line) => line.title || line.details || line.unitPrice)) {
        if (!title || title.length > MAX_TITLE) return `Chaque ligne doit avoir un titre, de ${MAX_TITLE} caractères au plus.`;
        if (details.length > MAX_DETAILS) return `Les détails d'une ligne ne peuvent pas dépasser ${MAX_DETAILS} caractères.`;
        const parsedQuantity = parseQuantity(quantity);
        if (!parsedQuantity) return 'Chaque quantité doit être supérieure à zéro, avec trois décimales au plus.';
        const unitCents = parseEuros(unitPrice);
        if (unitCents === null) return 'Chaque prix doit être un montant positif, avec deux décimales au plus. Exemple : 1234,50.';
        lines.push({ title, details: details || null, quantity: parsedQuantity, unitCents });
    }
    if (lines.length === 0) return 'Ajoute au moins une ligne.';

    return {
        client: {
            firstName: isPerson ? form.firstName : null,
            name: form.name,
            siret: isPerson ? null : form.siret.replace(/\s/g, '') || null,
            email: form.email || null,
            street: form.street,
            zip: form.zip,
            city: form.city,
            country: form.country
        },
        categoryId: category.id,
        serviceDay: form.serviceDay || null,
        paymentDays: Number(form.paymentDays),
        notes: form.notes || null,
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
