import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RequestHandler } from 'express';
import multer from 'multer';
import type { Database } from '../db/database.ts';
import { UserError } from '../user-error.ts';

export interface MovementDocument {
    id: number;
    filename: string;
    /** Null pour un fichier de la version 1, encore dans Google Drive. */
    storedName: string | null;
    driveUrl: string | null;
}

// Le total reste sous la limite du serveur web, 100 Mo par envoi
const MAX_FILES = 5;
const MAX_BYTES = 15 * 1024 * 1024;

/** Types ouverts dans le navigateur. Tout le reste est téléchargé, sans être interprété. */
const INLINE_TYPES: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp'
};

/** Fichiers joints aux mouvements, dans un dossier à côté de la base. */
export class DocumentStore {
    readonly #db: Database;
    readonly #dir: string;
    /** Range les fichiers envoyés dans le champ `documents` et les met dans req.files. */
    readonly receive: RequestHandler;

    constructor(db: Database, dir: string) {
        this.#db = db;
        this.#dir = dir;
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        this.receive = multer({
            storage: multer.diskStorage({
                destination: dir,
                // Le nom d'origine n'est gardé que dans la base
                filename: (_req, _file, done) => done(null, randomUUID())
            }),
            // Les navigateurs envoient les noms de fichier en UTF-8
            defParamCharset: 'utf8',
            limits: { files: MAX_FILES, fileSize: MAX_BYTES }
        }).array('documents');
    }

    list(movementId: number): MovementDocument[] {
        return this.#db
            .all<{ id: number; filename: string; stored_name: string | null; drive_file_id: string }>(
                'SELECT id, filename, stored_name, drive_file_id FROM transaction_documents WHERE transaction_id = ? ORDER BY id',
                movementId
            )
            .map((row) => ({
                id: row.id,
                filename: row.filename,
                storedName: row.stored_name,
                driveUrl: row.stored_name
                    ? null
                    : `https://drive.google.com/file/d/${encodeURIComponent(row.drive_file_id)}/view`
            }));
    }

    get(movementId: number, id: number): MovementDocument {
        const found = this.list(movementId).find((each) => each.id === id);
        if (!found) throw new UserError(404, "Ce justificatif n'existe pas.");
        return found;
    }

    attach(movementId: number, files: readonly Express.Multer.File[]): void {
        for (const file of files) {
            this.#db.run(
                // drive_file_id est obligatoire dans le schéma de la version 1
                "INSERT INTO transaction_documents (transaction_id, drive_file_id, filename, stored_name) VALUES (?, '', ?, ?)",
                movementId,
                originalName(file),
                file.filename
            );
        }
    }

    remove(movementId: number, id: number): void {
        const { storedName } = this.get(movementId, id);
        if (!storedName) throw new UserError(409, 'Ce fichier est dans Google Drive : supprime-le depuis Drive.');
        this.#db.run('DELETE FROM transaction_documents WHERE id = ?', id);
        this.discard([storedName]);
    }

    /** Efface des fichiers que la base ne cite pas, ou ne cite plus. */
    discard(names: readonly string[]): void {
        for (const name of names) fs.rmSync(this.#path(name), { force: true });
    }

    /** Écrit un fichier fabriqué ici et renvoie son nom. */
    store(content: Buffer): string {
        const name = randomUUID();
        fs.writeFileSync(this.#path(name), content, { mode: 0o600, flag: 'wx' });
        return name;
    }

    send(document: Pick<MovementDocument, 'filename' | 'storedName'>): RequestHandler {
        return (_req, res, next) => {
            if (!document.storedName) throw new UserError(404, 'Ce fichier est resté dans Google Drive.');
            const type = INLINE_TYPES[path.extname(document.filename).toLowerCase()];
            res.attachment(document.filename);
            if (type) {
                res.set('Content-Disposition', String(res.get('Content-Disposition')).replace(/^attachment/, 'inline'));
            }
            res.set('Content-Type', type ?? 'application/octet-stream');
            res.set('Cache-Control', 'private, no-store');
            res.sendFile(document.storedName, { root: this.#dir, dotfiles: 'deny' }, (error) => {
                if (error) next(error);
            });
        };
    }

    #path(name: string): string {
        return path.join(this.#dir, path.basename(name));
    }
}

function originalName(file: Express.Multer.File): string {
    return path.basename(file.originalname).slice(0, 200) || 'justificatif';
}
