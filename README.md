# Tah Prod

Keeps the accounts of a few bands: income and expenses, receipts, invoices, and matching with the transfers of a Qonto bank account.

- **Bands** log in to record their movements, attach receipts and prepare invoices. They only see their own data.
- **Admins** do the same for any band without changing account, assign Qonto transfers to bands, and manage accounts and settings.

A movement stays pending, and out of the balance, until bank transfers cover its full amount or an admin validates it by hand.

## Quick start

Requires Node.js 26 or later. There is no build step.

```bash
npm ci
cp .env.example .env     # then set SESSION_SECRET
npm run create-admin
npm start
```

Then open `http://localhost:3000`.

| Command | Purpose |
| --- | --- |
| `npm start` | Start the server |
| `npm run create-admin` | Create an admin account |
| `npm run audit -- copy-of-tahprod.db` | Look for inconsistent bank links, without changing anything |
| `npm run import-drive -- folder` | Bring back receipts from Google Drive (see below) |
| `npm run check` | Check the types |
| `npm test` | Run the tests |

## Code

| Directory of `src/` | Content |
| --- | --- |
| `bank/` | Qonto client, synchronisation, matching of transfers and movements, audit |
| `movements/`, `invoices/`, `bands/`, `settings/`, `auth/` | One directory per subject: rules, then pages (`routes.ts`) |
| `db/` | SQLite access, initial schema, migrations |
| `web/`, `views/`, `public/` | Sessions, access control, templates, style sheet |
| `cli/`, `tests/` | Command-line tools, tests |

Amounts are integers in cents in the code, and euros in the database. Only `bank/matching.ts` writes links between transfers and movements.

## Data and backups

Everything lives in the data directory (`DATA_DIR`, default `./data`):

- `tahprod.db`: all the data. Copy it with its `-wal` file, with the application stopped.
- `documents/`: receipts and PDF of issued invoices. **Back it up along with the database.**
- `backups/`: copy of the database made before each schema update.
- `sessions.db`: open sessions, can be lost.

`GET /health` returns 200 when the server and its database respond.

`rak.toml` and `deploy/build.sh` are a draft for [rak](https://github.com/Rakjlou/nginx-site/pull/2). The build script installs its own Node.js in `.node/`.

## Moving from version 1

Version 1 (Node.js 22, Google Drive) is the code up to commit `5f6bf2a`.

1. Rehearse on a copy of the data directory: `npm run audit -- path/to/copy/tahprod.db`, then start with `DATA_DIR=path/to/copy`.
2. Stop version 1 and copy its data directory.
3. Install Node.js 26 and this version, and keep the same `.env`. `ENCRYPTION_KEY` and `GOOGLE_*` are no longer used.
4. Start. The database is updated, and the PDF of invoices already issued is generated once with the current settings, then kept.
5. In Google Drive, download the root folder of Tah Prod and unzip every archive into one folder. Run `npm run import-drive -- folder` to see what would be imported, then again with `--appliquer`. Nothing is deleted, in Drive or on the server, and it can be run again.
6. In "Virements", assign the transfers that matter and set the older ones aside.

Everyone has to log in again. To go back, stop this version and start version 1 on the copy made at step 2: anything entered in between is lost.
