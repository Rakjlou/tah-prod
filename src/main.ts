import path from 'node:path';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { Database } from './db/database.ts';
import { openDatabase } from './db/open.ts';
import { archiveIssued } from './invoices/archive.ts';
import { DocumentStore } from './movements/documents.ts';

const config = loadConfig(process.env);
const db = openDatabase(config.dataDir);
const sessionDb = new Database(path.join(config.dataDir, 'sessions.db'));
const documentsDir = path.join(config.dataDir, 'documents');
await archiveIssued(db, new DocumentStore(db, documentsDir));
const { app, qontoInvoices } = createApp({ db, sessionDb, documentsDir, ...config });

const onListen = (error?: Error) => {
    if (error) throw error;
    console.log(`Tah Prod écoute sur le port ${config.port}`);
};
const server = config.host ? app.listen(config.port, config.host, onListen) : app.listen(config.port, onListen);

void qontoInvoices.catchUp();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
        server.close(() => {
            sessionDb.close();
            db.close();
        });
        server.closeIdleConnections();
    });
}
