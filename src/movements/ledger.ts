/**
 * Ce que voit un groupe : une facture et le mouvement qui attend son paiement
 * n'y font qu'une ligne, du brouillon jusqu'à l'encaissement.
 */
import type { Database } from '../db/database.ts';
import { listInvoices, type InvoiceSummary } from '../invoices/invoices.ts';
import type { Cents } from '../money.ts';
import { listMovements, signedCents, type Movement } from './movements.ts';

export interface Entry {
    bandId: number;
    movement: Movement | null;
    invoice: InvoiceSummary | null;
    title: string;
    /** Signé : négatif pour une dépense. */
    cents: Cents;
    /** Jour affiché. Null pour ce qui n'est pas encore daté. */
    day: string | null;
    state: 'draft' | 'requested' | 'unpaid' | 'pending' | 'done' | 'cancelled';
    /** Vrai tant qu'il reste quelque chose à attendre ou à faire. */
    open: boolean;
}

/** Lignes d'un groupe, ou de tous, de la plus récente à la plus ancienne. */
export function listEntries(db: Database, bandId?: number): Entry[] {
    const movements = listMovements(db, bandId);
    const invoices = listInvoices(db, bandId);
    const byId = new Map(movements.map((movement) => [movement.id, movement]));
    const entries = [
        ...movements.filter(({ invoiceId }) => invoiceId === null).map(fromMovement),
        ...invoices.map((invoice) => fromInvoice(invoice, byId.get(invoice.movementId ?? 0) ?? null))
    ];
    const order = ({ day, movement, invoice }: Entry) => day ?? (invoice ?? movement)!.createdDay;
    return entries.sort((a, b) => order(b).localeCompare(order(a)) || idOf(b) - idOf(a));
}

const idOf = ({ movement, invoice }: Entry) => (movement ?? invoice)!.id;

function fromMovement(movement: Movement): Entry {
    return {
        bandId: movement.bandId,
        movement,
        invoice: null,
        title: movement.description,
        cents: signedCents(movement),
        day: movement.day,
        state: movement.validated ? 'done' : 'pending',
        open: !movement.validated
    };
}

function fromInvoice(invoice: InvoiceSummary, movement: Movement | null): Entry {
    const state = stateOf(invoice, movement);
    return {
        bandId: invoice.bandId,
        movement,
        invoice,
        title: invoice.clientName,
        cents: invoice.cents,
        day: movement?.day ?? invoice.issueDay,
        state,
        open: state !== 'done' && state !== 'cancelled'
    };
}

function stateOf({ status, requestedDay }: InvoiceSummary, movement: Movement | null): Entry['state'] {
    if (status === 'draft') return requestedDay ? 'requested' : 'draft';
    if (status === 'cancelled') return 'cancelled';
    if (movement) return movement.validated ? 'done' : 'unpaid';
    return status === 'paid' ? 'done' : 'unpaid';
}
