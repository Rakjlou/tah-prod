import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { createAdmin } from '../auth/accounts.ts';
import { hashPassword, MIN_PASSWORD_LENGTH } from '../auth/passwords.ts';
import { resolveDataDir } from '../config.ts';
import { openDatabase } from '../db/open.ts';

// Ne réaffiche pas ce qui est tapé pendant la saisie du mot de passe
let hidden = false;
const output = new Writable({
    write(chunk, _encoding, done) {
        if (!hidden) process.stdout.write(chunk);
        done();
    }
});
const terminal = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
const lines = terminal[Symbol.asyncIterator]();

async function ask(prompt: string): Promise<string> {
    process.stdout.write(prompt);
    const { value, done } = await lines.next();
    if (done) throw new Error('Saisie interrompue');
    return value;
}

try {
    const username = (await ask('Identifiant : ')).trim();
    if (!username) throw new Error("L'identifiant est vide");

    hidden = true;
    const password = await ask(`Mot de passe (${MIN_PASSWORD_LENGTH} caractères au moins) : `);
    hidden = false;
    process.stdout.write('\n');
    if (password.length < MIN_PASSWORD_LENGTH) throw new Error('Mot de passe trop court');

    const dataDir = resolveDataDir(process.env);
    fs.mkdirSync(dataDir, { recursive: true });
    const db = openDatabase(dataDir);
    createAdmin(db, username, await hashPassword(password));
    db.close();
    console.log(`Compte admin « ${username} » créé`);
} catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
} finally {
    terminal.close();
}
