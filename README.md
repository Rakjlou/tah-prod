# Tah Prod

Keeps the accounts of a few bands: income and expenses, receipts, invoices, and matching with the transfers of a Qonto bank account.

Qonto issues the invoices (number, PDF, credit notes) and sends them, by email or as e-invoices. Tah Prod keeps the drafts, the band, the pending movement and a copy of every PDF.

- **Bands** log in to record their movements, attach receipts and prepare invoices. They only see their own data, and nothing they do ever reaches Qonto: they ask an admin to issue an invoice.
- **Admins** start from an overview of all bands, and do the same for any band without changing account, issue and send invoices, assign Qonto transfers to bands, and manage accounts and settings.

An invoice and the movement awaiting its payment are one line, on one page, from the draft to the payment. What comes from the Qonto account (its section, transfers) has its own colour everywhere.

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
| `npm run audit -- copy-of-tahprod.db` | Show balances and counts, and look for inconsistent bank links, without changing anything |
| `npm run import-drive -- folder` | Bring back receipts from Google Drive (see below) |
| `npm run check` | Check the types |
| `npm test` | Run the tests |

## Code

| Directory of `src/` | Content |
| --- | --- |
| `qonto/` | Access to the Qonto API |
| `bank/` | Synchronisation of transfers, matching of transfers and movements, audit |
| `movements/`, `invoices/`, `bands/`, `settings/`, `auth/` | One directory per subject: rules, then pages (`routes.ts`) |
| `db/` | SQLite access, initial schema, migrations |
| `web/`, `views/`, `public/` | Sessions, access control, templates, style sheet |
| `cli/`, `tests/` | Command-line tools, tests |

Amounts are integers in cents in the code, and euros in the database. Only `bank/matching.ts` writes links between transfers and movements. Only `invoices/qonto-invoices.ts` issues or cancels invoices in Qonto; an interrupted request is resumed, never repeated blindly.

## Data and backups

Everything lives in the data directory (`DATA_DIR`, default `./data`):

- `tahprod.db`: all the data. Copy it with its `-wal` file, with the application stopped.
- `documents/`: receipts and PDF of issued invoices. **Back it up along with the database.**
- `backups/`: copy of the database made before each schema update.
- `sessions.db`: open sessions, can be lost.

`GET /health` returns 200 when the server and its database respond.

## Deployment with rak

`rak.toml` and `deploy/build.sh` follow the manifest of [rak](https://github.com/Rakjlou/nginx-site/blob/main/rak/README.md). The build installs its own Node.js in `.node/`. It never touches the data: the database is updated when the application starts, after a copy to `backups/`.

- Secrets file: `SESSION_SECRET` is required. `QONTO_API_LOGIN` and `QONTO_API_SECRET` are optional, since the key can be saved in the settings page. Nothing else is needed: rak provides `PORT` and `DATA_DIR`, and `rak.toml` sets `LISTEN_HOST`.
- One request can carry 5 files of 15 MB, below the 100 MB limit of rak.
- `rak rollback` restores the code, not the data.

## Releases

Versions follow [semver](https://semver.org): major for a breaking change, minor for a feature, patch for a fix. To release, merge a pull request that sets the version with `npm version X.Y.Z --no-git-tag-version`, then tag that commit of `main` as `vX.Y.Z`. The tag always equals the version in `package.json`, and is never moved: a mistake gets a new version. A tag goes to production at once, so only create one when it is time to go live.

## Moving from version 1

Version 1 (Node.js 22, Google Drive) is the code up to commit `5f6bf2a`.

1. Rehearse on a copy of the data directory: run `npm run audit -- path/to/copy/tahprod.db`, start with `DATA_DIR=path/to/copy`, then run the audit again. The balances and the counts must be the same.
2. Stop version 1 and copy its data directory.
3. Install Node.js 26 and this version, and keep the same `.env`. `ENCRYPTION_KEY` and `GOOGLE_*` are no longer used.
4. Start. The database is updated by itself, there is no command to run, and the PDF of invoices already issued is generated once with the current settings, then kept.
5. In Google Drive, download the root folder of Tah Prod and unzip every archive into one folder. Run `npm run import-drive -- folder` to see what would be imported, then again with `--appliquer`. Nothing is deleted, in Drive or on the server, and it can be run again.

   With rak, the command only sees the data directory, so put the folder there and remove it afterwards:

   ```bash
   sudo cp -R drive /srv/apps/tah-prod/data/drive-import
   sudo chown -R app-tah-prod:app-tah-prod /srv/apps/tah-prod/data/drive-import
   sudo rak run tah-prod -- .node/bin/node src/cli/import-drive.ts /srv/apps/tah-prod/data/drive-import
   ```

6. New invoices follow the numbering of Qonto (`F-2027-001`), a series separate from the one of version 1. The API key needs write access to clients and invoices.
7. In "Compte Qonto", assign the transfers that matter and set the older ones aside.

Everyone has to log in again. To go back, stop this version and start version 1 on the copy made at step 2: anything entered in between is lost.
