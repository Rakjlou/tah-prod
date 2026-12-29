/**
 * Récupère les justificatifs de la version 1, restés dans Google Drive, depuis
 * un dossier téléchargé à la main. Aucune connexion à Google n'est nécessaire.
 *
 * Dans Drive, chaque mouvement a son dossier, nommé « 42_premiers_mots » d'après
 * son identifiant.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Database } from '../db/database.ts';
import type { DocumentStore } from './documents.ts';

interface Missing {
    id: number;
    filename: string;
    movementId: number;
    movement: string;
    band: string;
}

export interface ImportPlan {
    found: (Missing & { file: string })[];
    /** Justificatifs cités dans la base, mais absents du dossier. */
    missing: Missing[];
    /** Fichiers rangés avec un mouvement connu, mais que la base ne cite pas. */
    unknown: string[];
}

export function planImport(db: Database, root: string): ImportPlan {
    const files = filesByMovement(root);
    const documents = db.all<Missing>(
        `SELECT d.id, d.filename, d.transaction_id AS movementId, t.description AS movement, b.name AS band
         FROM transaction_documents d JOIN transactions t ON t.id = d.transaction_id JOIN bands b ON b.id = t.band_id
         WHERE d.stored_name IS NULL ORDER BY d.id`
    );
    const found: ImportPlan['found'] = [];
    let missing = documents;
    // D'abord les noms identiques, puis ceux que le téléchargement a modifiés
    for (const simplify of [exactName, looseName]) {
        missing = missing.filter((document) => {
            const candidates = files.get(document.movementId) ?? [];
            const index = candidates.findIndex((file) => simplify(path.basename(file)) === simplify(document.filename));
            if (index === -1) return true;
            found.push({ ...document, file: candidates.splice(index, 1)[0]! });
            return false;
        });
    }
    const known = new Set(db.all<{ id: number }>('SELECT id FROM transactions').map(({ id }) => id));
    const imported = new Set(
        db
            .all<{ movement: number; filename: string }>(
                'SELECT transaction_id AS movement, filename FROM transaction_documents WHERE stored_name IS NOT NULL'
            )
            .map(({ movement, filename }) => `${movement}/${looseName(filename)}`)
    );
    const unknown = [...files]
        .filter(([movement]) => known.has(movement))
        .flatMap(([movement, rest]) =>
            rest.filter((file) => !imported.has(`${movement}/${looseName(repairName(path.basename(file)))}`))
        );
    return { found, missing, unknown };
}

/** Copie les fichiers trouvés. Peut être relancé : ce qui est déjà rangé n'est pas repris. */
export function applyImport(db: Database, store: DocumentStore, { found }: ImportPlan): void {
    for (const { id, filename, file } of found) {
        const storedName = store.store(fs.readFileSync(file));
        const { changes } = db.run(
            'UPDATE transaction_documents SET stored_name = ?, filename = ? WHERE id = ? AND stored_name IS NULL',
            storedName,
            repairName(filename),
            id
        );
        if (changes === 0) store.discard([storedName]);
    }
}

function filesByMovement(root: string): Map<number, string[]> {
    const files = new Map<number, string[]>();
    for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const movement = /^(\d{1,15})_/.exec(path.basename(entry.parentPath));
        if (!movement) continue;
        const id = Number(movement[1]);
        files.set(id, [...(files.get(id) ?? []), path.join(entry.parentPath, entry.name)].sort());
    }
    return files;
}

function exactName(name: string): string {
    return name.normalize('NFC');
}

/** Le téléchargement remplace certains caractères et numérote les noms en double : « reçu (1).pdf ». */
function looseName(name: string): string {
    return name
        .normalize('NFC')
        .toLowerCase()
        .replace(/\s?\(\d+\)(?=(\.[^.]*)?$)/, '')
        .replace(/[^\p{L}\p{N}.]+/gu, '_');
}

/** La version 1 enregistrait « reÃ§u.pdf » pour « reçu.pdf ». */
export function repairName(name: string): string {
    if (![...name].every((character) => character.codePointAt(0)! <= 0xff)) return name;
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(name, 'latin1')).normalize('NFC');
    } catch {
        return name;
    }
}
