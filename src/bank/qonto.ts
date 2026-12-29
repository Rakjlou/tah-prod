import { UserError } from '../user-error.ts';

export const QONTO_URL = 'https://thirdparty.qonto.com';

export interface QontoKey {
    login: string;
    secret: string;
}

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
export async function fetchTransactions(
    key: QontoKey,
    updatedSince: string | null,
    baseUrl = QONTO_URL
): Promise<QontoTransaction[]> {
    const transactions: QontoTransaction[] = [];
    for (const account of await listAccounts(key, baseUrl)) {
        let page: number | null = 1;
        while (page !== null) {
            const url = new URL('/v2/transactions', baseUrl);
            url.searchParams.set('bank_account_id', account.id);
            // Une transaction annulée après coup doit cesser d'être proposée
            for (const status of ['completed', 'reversed']) url.searchParams.append('status[]', status);
            // Cet ordre ne change pas si une transaction est modifiée pendant la lecture :
            // les pages ne se décalent pas et rien n'est sauté
            url.searchParams.set('sort_by', 'created_at:asc');
            url.searchParams.set('per_page', String(PER_PAGE));
            url.searchParams.set('page', String(page));
            if (updatedSince) url.searchParams.set('updated_at_from', updatedSince);

            const result: { transactions: QontoTransaction[]; meta: { next_page: number | null } } = await get(key, url);
            transactions.push(...result.transactions);
            const next: number | null = result.meta.next_page;
            if (next !== null && next <= page) throw new Error(`Pagination Qonto incohérente : ${next} après ${page}`);
            page = next;
        }
    }
    return transactions;
}

export async function listAccounts(key: QontoKey, baseUrl = QONTO_URL): Promise<{ id: string }[]> {
    const url = new URL('/v2/organization', baseUrl);
    const { organization } = await get<{ organization: { bank_accounts: { id: string }[] } }>(key, url);
    return organization.bank_accounts;
}

async function get<Body>({ login, secret }: QontoKey, url: URL): Promise<Body> {
    let response: Response;
    try {
        response = await fetch(url, {
            headers: { Authorization: `${login}:${secret}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(30_000)
        });
        if (response.ok) return (await response.json()) as Body;
    } catch (error) {
        console.error('Qonto injoignable :', error);
        throw new UserError(502, 'Qonto ne répond pas. Rien n\'a été modifié, réessaie dans quelques minutes.');
    }
    console.error(`Qonto a répondu ${response.status} à ${url.pathname} : ${(await response.text()).slice(0, 500)}`);
    if (response.status === 401 || response.status === 403) {
        throw new UserError(502, 'Qonto refuse la clé API. Vérifie-la dans les réglages.');
    }
    if (response.status === 429) {
        throw new UserError(502, 'Qonto limite le nombre de demandes. Réessaie dans quelques minutes.');
    }
    throw new UserError(502, `Qonto a répondu par une erreur (${response.status}). Rien n'a été modifié.`);
}
