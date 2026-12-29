import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { createAdmin, findAccountByUsername } from '../auth/accounts.ts';
import { hashPassword } from '../auth/passwords.ts';
import { addAdmin, addBand, addCredential, createTestApp, logInAs, PASSWORD, type TestApp } from './support.ts';

let test: TestApp;
beforeEach(() => {
    test = createTestApp();
});
afterEach(() => test.close());

const logIn = (fields: Record<string, string>) => request(test.app).post('/connexion').type('form').send(fields);

describe('Connexion', () => {
    it('ouvre une session pour un admin, un groupe et un accès supplémentaire', async () => {
        addAdmin(test.db);
        const band = addBand(test.db, 'Orage');
        addCredential(test.db, band.id, 'batteur');

        for (const [username, heading] of [
            ['admin', 'Virements'],
            ['orage@example.org', 'Orage'],
            ['batteur', 'Orage']
        ] as const) {
            const agent = await logInAs(test.app, username);
            const page = await agent.get('/').redirects(1).expect(200);
            assert.match(page.text, new RegExp(`<h1>${heading}</h1>`));
            const account = await agent.get('/compte').expect(200);
            assert.match(account.text, new RegExp(`<strong>${username}</strong>`));
        }
    });

    it('ne donne jamais de droits admin à un accès supplémentaire', () => {
        const band = addBand(test.db, 'Orage');
        test.db.run('UPDATE users SET role = 3 WHERE id = ?', band.userId);
        addCredential(test.db, band.id, 'batteur');

        assert.equal(findAccountByUsername(test.db, 'orage@example.org')!.isAdmin, true);
        const credential = findAccountByUsername(test.db, 'batteur')!;
        assert.equal(credential.isAdmin, false);
        assert.equal(credential.userId, band.userId);
        assert.equal(credential.band!.id, band.id);
    });

    it('répond la même chose pour un mauvais mot de passe et un identifiant inconnu', async () => {
        addAdmin(test.db);
        for (const username of ['admin', 'personne']) {
            const page = await logIn({ username, password: 'faux' }).expect(401);
            assert.match(page.text, /Identifiant ou mot de passe incorrect/);
            assert.equal(page.headers['set-cookie'], undefined);
        }
        await logIn({}).expect(401);
    });

    it('accepte les mots de passe enregistrés par la version 1', async () => {
        // Empreinte produite par la librairie bcrypt, préfixe $2b$ et 10 tours
        const { default: legacy } = await import('bcrypt' as string);
        test.db.run("INSERT INTO users (username, password, role) VALUES ('ancien', ?, 1)", await legacy.hash('été-2025', 10));
        await logIn({ username: 'ancien', password: 'été-2025' }).expect(303);
        await logIn({ username: 'ancien', password: 'ete-2025' }).expect(401);
    });

    it('renvoie vers la page demandée, mais jamais vers un autre site', async () => {
        addAdmin(test.db);
        const redirect = await request(test.app).get('/groupes?page=2').expect(302);
        assert.equal(redirect.headers.location, '/connexion?suite=%2Fgroupes%3Fpage%3D2');

        for (const [suite, expected] of [
            ['/groupes?page=2', '/groupes?page=2'],
            ['//pirate.example', '/'],
            ['/\\pirate.example', '/'],
            ['/\t/pirate.example', '/'],
            ['https://pirate.example', '/']
        ] as const) {
            const response = await logIn({ username: 'admin', password: PASSWORD, suite }).expect(303);
            assert.equal(response.headers.location, expected, suite);
        }
    });

    it('échappe les données affichées', async () => {
        const page = await logIn({ username: '"><script>', password: 'x' }).expect(401);
        assert.ok(!page.text.includes('"><script>'));
    });
});

describe('Session', () => {
    it('se ferme à la déconnexion', async () => {
        addAdmin(test.db);
        const agent = await logInAs(test.app, 'admin');
        await agent.post('/deconnexion').expect(303);
        await agent.get('/compte').expect(302);
        assert.equal(test.sessionDb.all('SELECT 1 FROM web_sessions').length, 0);
    });

    it('se ferme partout quand le mot de passe change ou que le compte est supprimé', async () => {
        const id = addAdmin(test.db);
        const other = addAdmin(test.db, 'autre');
        const first = await logInAs(test.app, 'admin');
        const second = await logInAs(test.app, 'autre');

        test.db.run('UPDATE users SET password = ? WHERE id = ?', await hashPassword('nouveau'), id);
        test.db.run('DELETE FROM users WHERE id = ?', other);
        await first.get('/compte').expect(302);
        await second.get('/compte').expect(302);
    });

    it('expire', async () => {
        addAdmin(test.db);
        const agent = await logInAs(test.app, 'admin');
        test.sessionDb.run('UPDATE web_sessions SET expires_at = ?', Date.now() - 1);
        await agent.get('/compte').expect(302);
    });

    it('protège le cookie, et le limite à HTTPS derrière nginx', async () => {
        addAdmin(test.db);
        const send = () => logIn({ username: 'admin', password: PASSWORD });
        const http = String((await send().expect(303)).headers['set-cookie']);
        assert.match(http, /HttpOnly/);
        assert.match(http, /SameSite=Lax/);
        assert.doesNotMatch(http, /Secure/);
        const https = String((await send().set('X-Forwarded-Proto', 'https').expect(303)).headers['set-cookie']);
        assert.match(https, /Secure/);
    });
});

describe('Requêtes venues d\'un autre site', () => {
    const post = (headers: Record<string, string>) =>
        request(test.app).post('/connexion').set(headers).type('form').send({ username: 'admin', password: PASSWORD });

    beforeEach(() => {
        addAdmin(test.db);
    });

    it('sont refusées', async () => {
        await post({ 'Sec-Fetch-Site': 'cross-site' }).expect(403);
        await post({ 'Sec-Fetch-Site': 'same-site' }).expect(403);
        await post({ Origin: 'https://pirate.example' }).expect(403);
        const page = await post({ Origin: 'null' }).expect(403);
        assert.match(page.text, /depuis Tah Prod/);
    });

    it('sont acceptées depuis le site lui-même', async () => {
        await post({ 'Sec-Fetch-Site': 'same-origin' }).expect(303);
        await post({ Host: 'tahprod.example', Origin: 'https://tahprod.example' }).expect(303);
    });
});

describe('Pages communes', () => {
    it('répond au contrôle de santé sans session', async () => {
        const response = await request(test.app).get('/health').expect(200, { status: 'ok' });
        assert.equal(response.headers['set-cookie'], undefined);
        test.db.exec('ALTER TABLE users RENAME TO absente');
        const error = console.error;
        console.error = () => {};
        try {
            await request(test.app).get('/health').expect(503);
        } finally {
            console.error = error;
        }
    });

    it('affiche une page 404 une fois connecté', async () => {
        addAdmin(test.db);
        const page = await (await logInAs(test.app, 'admin')).get('/inconnue').expect(404);
        assert.match(page.text, /Cette page n&#39;existe pas/);
    });

    it('sert la feuille de style et interdit les scripts extérieurs', async () => {
        const response = await request(test.app).get('/static/style.css').expect(200);
        assert.match(response.headers['content-security-policy']!, /default-src 'self'/);
    });
});

describe('Création du premier admin', () => {
    it('refuse un identifiant déjà pris, même par un accès de groupe', () => {
        addCredential(test.db, addBand(test.db, 'Orage').id, 'batteur');
        createAdmin(test.db, 'noe', 'empreinte');
        for (const username of ['noe', 'batteur']) {
            assert.throws(() => createAdmin(test.db, username, 'empreinte'), /déjà pris/);
        }
    });
});
