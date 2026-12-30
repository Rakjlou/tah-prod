import fs from 'node:fs';
import path from 'node:path';
import { Database } from './database.ts';
import { BASELINE } from './baseline.ts';

export interface Migration {
    name: string;
    up: (db: Database) => void;
}

/**
 * Le numéro d'une migration est sa position dans la liste, gardé par SQLite dans
 * PRAGMA user_version. Ne jamais modifier ni réordonner une migration publiée :
 * en ajouter une à la fin.
 *
 * Tant que l'ancienne version peut être relancée, les migrations ne font
 * qu'ajouter : l'ancien code doit continuer à lire et écrire la base.
 */
export const MIGRATIONS: readonly Migration[] = [
    { name: 'schema-initial', up: createBaseline },
    {
        name: 'groupes-et-mouvements',
        up: (db) =>
            db.exec(`
                ALTER TABLE bands ADD COLUMN archived_at TEXT;
                -- Identifiant de la personne qui a saisi le mouvement, gardé même si son compte disparaît
                ALTER TABLE transactions ADD COLUMN author TEXT;
                -- Nom du fichier dans le dossier documents/ ; vide pour un fichier resté dans Google Drive
                ALTER TABLE transaction_documents ADD COLUMN stored_name TEXT;
            `)
    },
    {
        name: 'virements-mis-de-cote',
        // Virements qui ne concernent aucun groupe : frais bancaires, passages d'un compte à l'autre...
        up: (db) => db.exec('ALTER TABLE qonto_transactions ADD COLUMN set_aside_at TEXT')
    },
    {
        name: 'factures',
        up: (db) =>
            db.exec(`
                -- PDF gardé tel qu'il a été émis, dans le dossier documents/
                ALTER TABLE invoices ADD COLUMN pdf_name TEXT;
                -- Facture que celle-ci annule et remplace
                ALTER TABLE invoices ADD COLUMN replaces_id INTEGER REFERENCES invoices(id);
            `)
    },
    {
        name: 'factures-qonto',
        up: (db) =>
            db.exec(`
                -- Une facture émise s'annule maintenant par un avoir
                ALTER TABLE invoices DROP COLUMN replaces_id;
                -- Vide pour une structure
                ALTER TABLE invoices ADD COLUMN client_first_name TEXT;
                ALTER TABLE invoices ADD COLUMN client_email TEXT;
                ALTER TABLE invoices ADD COLUMN client_street TEXT;
                ALTER TABLE invoices ADD COLUMN client_zip TEXT;
                ALTER TABLE invoices ADD COLUMN client_city TEXT;
                ALTER TABLE invoices ADD COLUMN client_country TEXT;
                ALTER TABLE invoices ADD COLUMN payment_days INTEGER;
                ALTER TABLE invoice_items ADD COLUMN details TEXT;
                -- Identifiants chez Qonto. Absents pour une facture de la version 1
                ALTER TABLE invoices ADD COLUMN qonto_id TEXT;
                ALTER TABLE invoices ADD COLUMN credit_note_id TEXT;
                -- Vaut 1 si Qonto sait que la facture est payée
                ALTER TABLE invoices ADD COLUMN qonto_paid INTEGER NOT NULL DEFAULT 0;
                -- PDF de l'avoir, dans le dossier documents/
                ALTER TABLE invoices ADD COLUMN credit_note_pdf_name TEXT;
                CREATE UNIQUE INDEX idx_invoices_qonto_id ON invoices(qonto_id);
            `)
    },
    {
        name: 'envoi-des-factures',
        up: (db) =>
            db.exec(`
                ALTER TABLE invoices ADD COLUMN sent_day TEXT;
                -- email ou einvoice
                ALTER TABLE invoices ADD COLUMN sent_via TEXT;
                ALTER TABLE invoices ADD COLUMN credit_note_sent_day TEXT;
                -- Dernière étape connue d'une facture électronique
                ALTER TABLE invoices ADD COLUMN einvoice_status TEXT;
            `)
    },
    {
        // Seul un admin émet : le groupe lui signale que son brouillon est prêt
        name: 'demande-emission',
        up: (db) => db.exec('ALTER TABLE invoices ADD COLUMN requested_day TEXT')
    },
    {
        // Choisie avec le brouillon, pour le mouvement que l'émission crée
        name: 'categorie-des-factures',
        up: (db) =>
            db.exec(
                'ALTER TABLE invoices ADD COLUMN category_id INTEGER REFERENCES transaction_categories(id) ON DELETE SET NULL'
            )
    }
];

const DEFAULT_CATEGORIES = [
    ['Gear', 'expense'],
    ['Travel', 'expense'],
    ['Marketing', 'expense'],
    ['Studio', 'expense'],
    ['Music revenue', 'income'],
    ['Merchandising', 'both'],
    ['Gig', 'both'],
    ['Other', 'both']
] as const;

function createBaseline(db: Database): void {
    const isNew = !hasTables(db);
    db.exec(BASELINE);
    if (isNew) {
        for (const [name, type] of DEFAULT_CATEGORIES) {
            db.run('INSERT INTO transaction_categories (name, type) VALUES (?, ?)', name, type);
        }
    }
}

function hasTables(db: Database): boolean {
    return db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'") !== undefined;
}

export function schemaVersion(db: Database): number {
    return db.get<{ user_version: number }>('PRAGMA user_version')!.user_version;
}

/**
 * Met la base à jour. Une base qui contient déjà des données est d'abord copiée
 * dans `backupDir`. Renvoie le chemin de la copie, ou null si aucune n'était
 * nécessaire.
 */
export function migrate(
    db: Database,
    backupDir: string | null,
    migrations: readonly Migration[] = MIGRATIONS
): string | null {
    const current = schemaVersion(db);
    if (current > migrations.length) {
        throw new Error(
            `La base est en version ${current}, plus récente que ce code (version ${migrations.length})`
        );
    }
    if (current === migrations.length) return null;

    const backup = backupDir && hasTables(db) ? backUp(db, backupDir, current) : null;

    for (const [index, migration] of migrations.entries()) {
        if (index < current) continue;
        try {
            db.transaction(() => {
                migration.up(db);
                db.exec(`PRAGMA user_version = ${index + 1}`);
            });
        } catch (error) {
            throw new Error(`Échec de la migration ${index + 1} (${migration.name})`, { cause: error });
        }
    }
    return backup;
}

function backUp(db: Database, dir: string, version: number): string {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const date = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `tahprod-v${version}-${date}.db`);
    db.copyTo(file);
    fs.chmodSync(file, 0o600);
    return file;
}

/**
 * Compare la base à une base neuve. L'ancien code créait ses tables sans jamais
 * les modifier : une base ancienne peut donc avoir des colonnes manquantes, et
 * mieux vaut refuser de démarrer que d'échouer au milieu d'une opération.
 */
export function missingColumns(db: Database, migrations: readonly Migration[] = MIGRATIONS): string[] {
    const reference = new Database(':memory:');
    try {
        migrate(reference, null, migrations);
        const existing = new Set(columns(db));
        return columns(reference).filter((column) => !existing.has(column));
    } finally {
        reference.close();
    }
}

function columns(db: Database): string[] {
    return db
        .all<{ name: string }>(
            `SELECT t.name || '.' || c.name AS name
             FROM sqlite_schema t JOIN pragma_table_info(t.name) c
             WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%'
             ORDER BY 1`
        )
        .map((row) => row.name);
}
