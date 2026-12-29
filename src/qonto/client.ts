import type { Database } from '../db/database.ts';
import { getSetting, setSetting } from '../settings/settings.ts';
import { UserError } from '../user-error.ts';

export const QONTO_URL = 'https://thirdparty.qonto.com';

export interface QontoKey {
    login: string;
    secret: string;
}

export interface QontoAccount {
    id: string;
    iban: string;
    main: boolean;
}

/** Qonto a répondu non : la demande n'a rien changé chez lui. Toute autre erreur laisse un doute. */
export class QontoRefusal extends UserError {
    /** Code HTTP renvoyé par Qonto. */
    readonly code: number;

    constructor(code: number, message: string) {
        super(502, message);
        this.code = code;
    }
}

/** Accès à l'API de Qonto, avec la clé des réglages ou à défaut celle du serveur. */
export class QontoClient {
    readonly #db: Database;
    readonly #envKey: QontoKey | null;
    readonly #url: string;

    constructor(db: Database, envKey: QontoKey | null, url = QONTO_URL) {
        this.#db = db;
        this.#envKey = envKey;
        this.#url = url;
    }

    get configured(): boolean {
        return this.#key() !== null;
    }

    /** Identifiant de la clé actuelle. La clé secrète, elle, n'est jamais montrée. */
    get login(): string | null {
        return this.#key()?.login ?? null;
    }

    /** N'enregistre la clé que si Qonto l'accepte. */
    async changeKey(key: QontoKey): Promise<void> {
        await this.#request(key, 'GET', '/v2/organization');
        this.#db.transaction(() => {
            setSetting(this.#db, 'qonto_api_login', key.login);
            setSetting(this.#db, 'qonto_api_secret', key.secret);
        });
    }

    get<Body>(path: string, query?: URLSearchParams): Promise<Body> {
        return this.#request(this.#requireKey(), 'GET', path, query);
    }

    post<Body>(path: string, body?: unknown): Promise<Body> {
        return this.#request(this.#requireKey(), 'POST', path, undefined, body);
    }

    patch<Body>(path: string, body: unknown): Promise<Body> {
        return this.#request(this.#requireKey(), 'PATCH', path, undefined, body);
    }

    async delete(path: string): Promise<void> {
        await this.#request(this.#requireKey(), 'DELETE', path);
    }

    async listAccounts(): Promise<QontoAccount[]> {
        const { organization } = await this.get<{ organization: { bank_accounts: QontoAccount[] } }>('/v2/organization');
        return organization.bank_accounts;
    }

    /** Télécharge un fichier depuis l'adresse temporaire que Qonto en donne, qui se passe de la clé. */
    async download(url: string): Promise<Buffer> {
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
            if (!response.ok) throw new Error(`Réponse ${response.status}`);
            return Buffer.from(await response.arrayBuffer());
        } catch (error) {
            console.error('Pièce jointe Qonto illisible :', error);
            throw new UserError(502, "Qonto n'a pas donné le fichier. Réessaie dans quelques minutes.");
        }
    }

    #key(): QontoKey | null {
        const login = getSetting(this.#db, 'qonto_api_login') ?? this.#envKey?.login;
        const secret = getSetting(this.#db, 'qonto_api_secret') ?? this.#envKey?.secret;
        return login && secret ? { login, secret } : null;
    }

    #requireKey(): QontoKey {
        const key = this.#key();
        if (!key) throw new UserError(409, "La clé API Qonto n'est pas renseignée : un admin peut l'ajouter dans les réglages.");
        return key;
    }

    async #request<Body>(key: QontoKey, method: string, path: string, query?: URLSearchParams, body?: unknown): Promise<Body> {
        const url = new URL(path, this.#url);
        if (query) url.search = query.toString();
        const doubt =
            method === 'GET' ? "Rien n'a été modifié, réessaie dans quelques minutes." : 'Réessaie dans quelques minutes : Tah Prod reprendra où il en était.';
        let response: Response;
        let text: string;
        try {
            response = await fetch(url, {
                method,
                headers: {
                    Authorization: `${key.login}:${key.secret}`,
                    Accept: 'application/json',
                    ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
                },
                body: body === undefined ? null : JSON.stringify(body),
                signal: AbortSignal.timeout(30_000)
            });
            text = await response.text();
            if (response.ok) return (text ? JSON.parse(text) : null) as Body;
        } catch (error) {
            console.error(`Qonto injoignable (${method} ${path}) :`, error);
            throw new UserError(502, `Qonto ne répond pas. ${doubt}`);
        }
        const { status } = response;
        console.error(`Qonto a répondu ${status} à ${method} ${path} : ${text.slice(0, 500)}`);
        if (status === 429) throw new QontoRefusal(status, 'Qonto limite le nombre de demandes. Réessaie dans quelques minutes.');
        if (status >= 500) throw new UserError(502, `Qonto a répondu par une erreur (${status}). ${doubt}`);
        if (status === 401 || (status === 403 && method === 'GET')) {
            throw new QontoRefusal(status, 'Qonto refuse la clé API. Vérifie-la dans les réglages.');
        }
        if (status === 403) throw new QontoRefusal(status, "Qonto n'autorise pas cette clé API à le faire.");
        throw new QontoRefusal(status, `Qonto refuse la demande : ${refusalDetail(text) ?? `erreur ${status}`}`);
    }
}

function refusalDetail(text: string): string | null {
    try {
        const { errors } = JSON.parse(text) as { errors?: { detail?: string; source?: { pointer?: string } }[] };
        const details = (errors ?? []).map(({ detail, source }) => [source?.pointer, detail].filter(Boolean).join(' : '));
        return details.filter(Boolean).join(', ').slice(0, 300) || null;
    } catch {
        return null;
    }
}
