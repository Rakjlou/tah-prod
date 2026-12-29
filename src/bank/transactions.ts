import type { QontoClient } from '../qonto/client.ts';

/** Champs utilisés d'une transaction, tels que Qonto les nomme. Le montant est toujours positif. */
export interface QontoTransaction {
    id: string;
    transaction_id: string;
    amount: number;
    currency: string;
    side: 'credit' | 'debit';
    status: string;
    label: string;
    settled_at: string | null;
    emitted_at: string;
    reference: string | null;
    note: string | null;
    operation_type: string;
}

const PER_PAGE = 100;

/**
 * Lit les transactions de tous les comptes, page par page. `updatedSince` limite
 * la lecture à celles créées ou modifiées depuis cet instant.
 */
export async function fetchTransactions(qonto: QontoClient, updatedSince: string | null): Promise<QontoTransaction[]> {
    const transactions: QontoTransaction[] = [];
    for (const account of await qonto.listAccounts()) {
        let page: number | null = 1;
        while (page !== null) {
            const query = new URLSearchParams({
                bank_account_id: account.id,
                // Cet ordre ne change pas si une transaction est modifiée pendant la lecture :
                // les pages ne se décalent pas et rien n'est sauté
                sort_by: 'created_at:asc',
                per_page: String(PER_PAGE),
                page: String(page)
            });
            // Une transaction annulée après coup doit cesser d'être proposée
            for (const status of ['completed', 'reversed']) query.append('status[]', status);
            if (updatedSince) query.set('updated_at_from', updatedSince);

            const result: { transactions: QontoTransaction[]; meta: { next_page: number | null } } = await qonto.get(
                '/v2/transactions',
                query
            );
            transactions.push(...result.transactions);
            const next: number | null = result.meta.next_page;
            if (next !== null && next <= page) throw new Error(`Pagination Qonto incohérente : ${next} après ${page}`);
            page = next;
        }
    }
    return transactions;
}
