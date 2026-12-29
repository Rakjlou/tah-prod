import { audit } from '../bank/audit.ts';
import { Database } from '../db/database.ts';
import { formatEuros } from '../money.ts';

const file = process.argv[2];
if (!file) {
    console.error('Usage : npm run audit -- chemin/vers/une-copie-de-tahprod.db');
    process.exit(2);
}

const db = new Database(file, { readOnly: true });
const findings = audit(db);
const count = (table: string) => db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`)!.count;

// De quoi comparer une base avant et après sa mise à jour
const balances = db.all<{ name: string; movements: number; cents: number }>(
    `SELECT b.name, COUNT(t.id) AS movements,
            COALESCE(SUM(CASE t.type WHEN 'income' THEN 1 ELSE -1 END * CAST(ROUND(t.amount * 100) AS INTEGER))
                     FILTER (WHERE t.status = 'validated'), 0) AS cents
     FROM bands b LEFT JOIN transactions t ON t.band_id = b.id GROUP BY b.id ORDER BY b.id`
);
for (const { name, movements, cents } of balances) {
    console.log(`${name} : ${movements} mouvement(s), solde ${formatEuros(cents)}`);
}
console.log(
    `Au total : ${count('transactions')} mouvement(s), ${count('transaction_documents')} justificatif(s), ` +
        `${count('invoices')} facture(s), ${count('qonto_transactions')} virement(s), ${count('qonto_transaction_links')} lien(s).\n`
);
db.close();

if (findings.length === 0) console.log('Aucune incohérence.');
else console.log(`${findings.length} point(s) à vérifier :\n${findings.map(({ message }) => `- ${message}`).join('\n')}`);
