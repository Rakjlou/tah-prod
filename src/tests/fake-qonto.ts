import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Faux Qonto, d'après sa documentation : 100 lignes par page, un compte à la fois,
 * PDF fabriqués en différé, facture émise impossible à supprimer.
 */
export class FakeQonto {
    accounts: Record<string, Record<string, unknown>[]> = { principal: [], epargne: [] };
    requests: URL[] = [];
    failOnPage = 0;
    failure = 500;
    clients: Record<string, any>[] = [];
    invoices: Record<string, any>[] = [];
    creditNotes: Record<string, any>[] = [];
    emails: Record<string, any>[] = [];
    /** SIREN inscrits à l'annuaire des factures électroniques. */
    directory: string[] = [];
    einvoicing = 'enabled';
    /** Les PDF ne sont disponibles qu'une fois ce champ à vrai. */
    pdfReady = true;
    /** Sinon, montre encore celui du brouillon. */
    draftPdf = false;
    /**
     * Panne au prochain appel dont « MÉTHODE /chemin » correspond : `before` ne
     * fait rien, `after` fait le travail puis perd la réponse, un nombre est un refus.
     */
    fault: { on: RegExp; kind: 'before' | 'after' | number } | null = null;
    /** Appels reçus, sauf les lectures. */
    writes: string[] = [];
    readonly #server = http.createServer(async (req, res) => {
        const url = new URL(req.url!, 'http://localhost');
        this.requests.push(url);
        const call = `${req.method} ${url.pathname}`;
        if (req.method !== 'GET') this.writes.push(call);
        const fault = this.fault?.on.test(call) ? this.fault.kind : null;
        if (fault !== null) this.fault = null;
        const reply = (status: number, body: unknown) => {
            if (fault === 'after') return void res.destroy();
            res.writeHead(status, { 'content-type': 'application/json' }).end(status === 204 ? undefined : JSON.stringify(body));
        };
        if (fault === 'before') return void res.destroy();
        if (typeof fault === 'number') return reply(fault, { errors: [{ code: 'invalid', detail: 'champ refusé' }] });
        if (url.pathname.startsWith('/fichiers/')) {
            assert.equal(req.headers.authorization, undefined, "la clé ne doit pas partir vers le stockage des fichiers");
            return void res.end(`%PDF-${url.pathname}`);
        }
        if (req.headers.authorization !== 'asso:cle') return reply(401, { message: 'Invalid credentials' });
        if (url.pathname === '/v2/organization') {
            return reply(200, { organization: { bank_accounts: Object.keys(this.accounts).map((id) => ({ id, iban: `IBAN-${id}`, main: id === 'principal' })) } });
        }
        if (url.pathname !== '/v2/transactions') {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString()) : null;
            return this.#invoicing(req.method!, url, body, reply);
        }
        const page = Number(url.searchParams.get('page') ?? 1);
        if (page === this.failOnPage) return reply(this.failure, {});
        const since = url.searchParams.get('updated_at_from') ?? '';
        const statuses = url.searchParams.getAll('status[]');
        const matching = this.accounts[url.searchParams.get('bank_account_id')!]!.filter(
            (each) => statuses.includes(String(each.status)) && String(each.updated_at) >= since
        );
        const size = Math.min(100, Number(url.searchParams.get('per_page') ?? 100));
        reply(200, {
            transactions: matching.slice((page - 1) * size, page * size),
            meta: { next_page: matching.length > page * size ? page + 1 : null }
        });
    });

    #invoicing(method: string, url: URL, body: any, reply: (status: number, body: unknown) => void): void {
        const [, , collection, id, action] = url.pathname.split('/');
        const total = (items: any[]) => items.reduce((sum, item) => sum + Math.round(Number(item.quantity) * Number(item.unit_price.value) * 100), 0) as number;
        const attachment = (each: Record<string, any>) => ({ ...each, attachment_id: this.pdfReady ? each.id : this.draftPdf ? 'proforma' : undefined });
        if (collection === 'attachments') return reply(200, { attachment: { created_at: id === 'proforma' ? '2026-01-01T00:00:00Z' : new Date().toISOString(), url: `http://127.0.0.1:${this.#port}/fichiers/${id}` } });
        if (action === 'send') {
            this.emails.push({ about: id, ...body });
            return reply(204, null);
        }
        if (collection === 'einvoicing') return reply(200, { sending_status: this.einvoicing, receiving_status: 'disabled' });
        if (collection === 'clients' && id) {
            const client = this.clients.find((each) => each.id === id)!;
            if (body && !this.directory.includes(body.e_invoicing_address)) return reply(422, { errors: [{ detail: 'not in annuaire' }] });
            Object.assign(client, body);
            return reply(200, { client: { ...client, e_invoicing_reachable: this.directory.includes(client.e_invoicing_address) } });
        }
        if (collection === 'clients') {
            if (method === 'POST') {
                this.clients.push({ id: `client-${this.clients.length + 1}`, ...body });
                return reply(201, { client: this.clients.at(-1) });
            }
            const name = url.searchParams.get('filter[name]')!.toLowerCase();
            const clients = this.clients.filter((each) => (each.name ?? `${each.first_name} ${each.last_name}`).toLowerCase().includes(name));
            return reply(200, { clients, meta: { next_page: null } });
        }
        if (collection === 'credit_notes') {
            if (method === 'GET') return reply(200, { credit_note: attachment(this.creditNotes.find((each) => each.id === id)!) });
            const invoice = this.invoices.find((each) => each.id === body.invoice_id)!;
            if (invoice.status !== 'unpaid') return reply(422, { errors: [{ detail: 'invoice is not unpaid' }] });
            if (total(body.items) !== -total(invoice.items)) return reply(422, { errors: [{ detail: 'wrong amount' }] });
            const note = { id: `avoir-${this.creditNotes.length + 1}`, number: 'AV-1', ...body };
            this.creditNotes.push(note);
            Object.assign(invoice, { status: 'canceled', credit_notes_ids: [note.id] });
            return reply(201, { credit_note: attachment(note) });
        }
        if (method === 'POST' && !id) {
            const client = this.clients.find((each) => each.id === body.client_id)!;
            if (client.kind === 'company' && !client.tax_identification_number) {
                return reply(422, { errors: [{ detail: 'tin_number must have a value' }] });
            }
            const invoice = { id: `facture-${(this.#lastId += 1)}`, number: 'F-1-PROFORMA', ...body, total_amount: { value: (total(body.items) / 100).toFixed(2) } };
            this.invoices.push(invoice);
            return reply(201, { client_invoice: invoice });
        }
        const invoice = this.invoices.find((each) => each.id === id);
        if (!invoice) return reply(404, {});
        if (method === 'DELETE') {
            if (invoice.status !== 'draft') return reply(412, {});
            this.invoices = this.invoices.filter((each) => each !== invoice);
            return reply(204, null);
        }
        if (action === 'finalize') {
            if (invoice.status !== 'draft') return reply(422, {});
            this.#lastNumber += 1;
            Object.assign(invoice, { status: 'unpaid', number: `F-${this.#lastNumber}`, finalized_at: new Date().toISOString() });
        }
        if (action === 'send_by_einvoice') {
            invoice.einvoicing_lifecycle_events = [{ status_code: 200, timestamp: '2026-12-29T10:00:00Z' }];
            return reply(204, null);
        }
        if (action === 'mark_as_paid') Object.assign(invoice, { status: 'paid', paid_at: body.paid_at });
        if (action === 'unmark_as_paid') Object.assign(invoice, { status: 'unpaid', paid_at: null });
        reply(200, { client_invoice: { ...attachment(invoice), client: { id: invoice.client_id } } });
    }

    #lastId = 0;
    #lastNumber = 0;

    get #port(): number {
        return (this.#server.address() as AddressInfo).port;
    }

    async start(): Promise<string> {
        await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
        return `http://127.0.0.1:${this.#port}`;
    }

    stop(): void {
        this.#server.closeAllConnections();
        this.#server.close();
    }

    add(account: string, id: string, changes: Record<string, unknown> = {}): Record<string, unknown> {
        const transaction = {
            id,
            transaction_id: `asso-${id}`,
            amount: 10,
            currency: 'EUR',
            side: 'credit',
            status: 'completed',
            label: `Virement ${id}`,
            settled_at: '2026-12-01T10:00:00.000Z',
            emitted_at: '2026-12-01T09:00:00.000Z',
            updated_at: '2026-12-01T10:00:00.000Z',
            reference: null,
            note: null,
            operation_type: 'income',
            ...changes
        };
        this.accounts[account]!.push(transaction);
        return transaction;
    }
}
