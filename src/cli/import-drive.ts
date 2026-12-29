import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from '../config.ts';
import { Database } from '../db/database.ts';
import { MIGRATIONS, schemaVersion } from '../db/migrations.ts';
import { DocumentStore } from '../movements/documents.ts';
import { applyImport, planImport } from '../movements/import-drive.ts';

const args = process.argv.slice(2);
const apply = args.includes('--appliquer');
const root = args.find((arg) => !arg.startsWith('--'));
const dataDir = resolveDataDir(process.env);
const file = path.join(dataDir, 'tahprod.db');

function stop(message: string): never {
    console.error(message);
    process.exit(2);
}
if (!root || !fs.existsSync(root)) stop('Usage : npm run import-drive -- dossier-téléchargé [--appliquer]');
if (!fs.existsSync(file)) stop(`Base introuvable : ${file}`);

const db = new Database(file, { readOnly: !apply });
if (schemaVersion(db) !== MIGRATIONS.length) stop("Démarre d'abord l'application une fois, pour mettre la base à jour.");

const plan = planImport(db, root);
const list = (lines: string[]) => lines.map((line) => `- ${line}`).join('\n');
if (plan.missing.length > 0) {
    const names = plan.missing.map(({ band, movement, movementId, filename }) => `${band}, ${movement} (n° ${movementId}) : ${filename}`);
    console.log(`${names.length} justificatif(s) absents de ce dossier :\n${list(names)}\n`);
}
if (plan.unknown.length > 0) {
    console.log(`${plan.unknown.length} fichier(s) non repris, car Tah Prod ne les cite pas :\n${list(plan.unknown)}\n`);
}
if (apply) {
    applyImport(db, new DocumentStore(db, path.join(dataDir, 'documents')), plan);
    console.log(`${plan.found.length} justificatif(s) rangés sur le serveur.`);
} else {
    console.log(`${plan.found.length} justificatif(s) trouvés. Rien n'a été copié : ajoute --appliquer pour les ranger.`);
}
db.close();
