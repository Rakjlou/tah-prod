const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const SERVER = path.join(__dirname, '..', 'server.js');

function start(port, dataDir) {
    const child = spawn(process.execPath, [SERVER], {
        env: {
            PATH: process.env.PATH,
            PORT: String(port),
            LISTEN_HOST: '127.0.0.1',
            DATA_DIR: dataDir,
            SESSION_SECRET: 'deployment-test',
            ENCRYPTION_KEY: 'deployment-test'
        }
    });
    child.output = '';
    child.stdout.on('data', data => { child.output += data; });
    child.stderr.on('data', data => { child.output += data; });
    child.exited = new Promise(resolve => child.on('exit', resolve));
    return child;
}

function listen() {
    return new Promise(resolve => {
        const server = net.createServer().listen(0, '127.0.0.1', () => resolve(server));
    });
}

async function waitForHealth(url, child) {
    for (let i = 0; i < 100; i++) {
        if (child.exitCode !== null) break;
        try {
            return await fetch(`${url}/health`);
        } catch {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }
    throw new Error(`The server did not start:\n${child.output}`);
}

describe('Deployment', () => {
    let dataDir, child, url;

    before(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tahprod-'));
        const probe = await listen();
        const { port } = probe.address();
        await new Promise(resolve => probe.close(resolve));
        url = `http://127.0.0.1:${port}`;
        child = start(port, dataDir);
    });

    after(async () => {
        child.kill();
        await child.exited;
        fs.rmSync(dataDir, { recursive: true });
    });

    it('should answer /health without login or session', async () => {
        const res = await waitForHealth(url, child);
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(await res.json(), { status: 'ok' });
        assert.strictEqual(res.headers.get('set-cookie'), null);
    });

    it('should store its databases in DATA_DIR', async () => {
        await waitForHealth(url, child);
        const files = fs.readdirSync(dataDir);
        assert.ok(files.includes('tahprod.db'), files.join());
        assert.ok(files.includes('sessions.db'), files.join());
    });

    it('should exit with an error when the port is taken', async () => {
        const blocker = await listen();
        const second = start(blocker.address().port, dataDir);
        const timer = setTimeout(() => second.kill(), 10000);
        const code = await second.exited;
        clearTimeout(timer);
        await new Promise(resolve => blocker.close(resolve));
        assert.strictEqual(code, 1, second.output);
        assert.match(second.output, /EADDRINUSE/);
    });
});
