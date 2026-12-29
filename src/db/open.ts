import path from 'node:path';
import { Database } from './database.ts';
import { migrate, missingColumns } from './migrations.ts';

/** Ouvre la base de Tah Prod et la met à jour si besoin. */
export function openDatabase(dataDir: string): Database {
    const db = new Database(path.join(dataDir, 'tahprod.db'));
    try {
        const backup = migrate(db, path.join(dataDir, 'backups'));
        if (backup) console.log(`Base mise à jour, copie d'origine : ${backup}`);

        const missing = missingColumns(db);
        if (missing.length > 0) {
            throw new Error(`Colonnes absentes de la base : ${missing.join(', ')}`);
        }
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}
