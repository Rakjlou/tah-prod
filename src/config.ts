import path from 'node:path';

export interface Config {
    port: number;
    host: string | undefined;
    dataDir: string;
    sessionSecret: string;
    sessionMaxAge: number;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function integer(name: string, value: string | undefined, fallback: number): number {
    if (!value) return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`${name} doit être un nombre entier positif (valeur reçue : ${value})`);
    }
    return parsed;
}

export function resolveDataDir(env: NodeJS.ProcessEnv): string {
    return path.resolve(env.DATA_DIR || path.join(import.meta.dirname, '..', 'data'));
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
    if (!env.SESSION_SECRET) {
        throw new Error('La variable SESSION_SECRET est obligatoire');
    }
    return {
        port: integer('PORT', env.PORT, 3000),
        host: env.LISTEN_HOST || undefined,
        dataDir: resolveDataDir(env),
        sessionSecret: env.SESSION_SECRET,
        sessionMaxAge: integer('SESSION_MAX_AGE', env.SESSION_MAX_AGE, WEEK_MS)
    };
}
