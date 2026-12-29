import { audit } from '../bank/audit.ts';
import { Database } from '../db/database.ts';

const file = process.argv[2];
if (!file) {
    console.error('Usage : npm run next:audit -- chemin/vers/une-copie-de-tahprod.db');
    process.exit(2);
}

const db = new Database(file, { readOnly: true });
const findings = audit(db);
const count = (table: string) => db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`)!.count;
console.log(`${count('qonto_transaction_links')} liens entre virements et mouvements vérifiés.`);
db.close();

if (findings.length === 0) console.log('Aucune incohérence.');
else console.log(`${findings.length} point(s) à vérifier :\n${findings.map(({ message }) => `- ${message}`).join('\n')}`);
