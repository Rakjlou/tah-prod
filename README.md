# TAH PROD

A web-based accounting management system designed for managing band finances with role-based access control.

## Features

### For Bands
- **Transaction Management**: Record income and expense transactions with detailed categorization
- **Document Upload**: Attach receipts and invoices directly to transactions via Google Drive
- **Real-time Tracking**: View all financial activity in a centralized dashboard
- **Google Sheets Integration**: Automatic synchronization of transactions to dedicated spreadsheets

### For Administrators
- **Multi-band Management**: Oversee multiple bands from a single interface
- **Transaction Validation**: Review and approve pending transactions
- **Access Control**: Create and manage band accounts with secure authentication
- **Centralized Configuration**: Configure Google Drive and OAuth settings via web interface

### Security & Access
- **Role-based Permissions**: Bands can only view and edit their own transactions
- **Status-based Controls**: Bands can edit pending transactions; validated transactions are locked
- **Session Management**: Secure authentication with encrypted session storage
- **Google OAuth**: Authenticated access to Google Drive and Sheets APIs

## Technology Stack

- Node.js with Express framework
- SQLite for data persistence
- Google Drive & Sheets API integration
- Session-based authentication with bcrypt password hashing
- EJS templating with terminal-inspired UI design

## Quick Start

```bash
# Install dependencies and initialize database
npm install

# Start the server
npm start
```

Visit `http://localhost:3000` and login with the admin account created during installation.

## Deployment

- `PORT`: port to listen on (default: 3000).
- `LISTEN_HOST`: address to listen on (default: all interfaces). Use `127.0.0.1` behind a reverse proxy.
- `DATA_DIR`: directory of the SQLite databases, the only place the app writes to (default: `./data`). It must exist.
- `GET /health`: returns 200 when the server and its database respond, 503 otherwise. No login required.
- Keep `ENCRYPTION_KEY` when moving the app: it encrypts the stored Google token. With another key, an admin has to authenticate with Google again.
- To copy the database, stop the app and copy `tahprod.db` with its `-wal` file.

`rak.toml` and `deploy/build.sh` are a draft for [rak](https://github.com/Rakjlou/nginx-site/pull/2), whose deployment step does not exist yet. The build script installs its own Node.js in `.node/`.

## Next version

The rewrite lives in `src/` and needs Node.js 26. `npm start` still runs the current version.

```bash
npm run next         # start the new version
npm run next:admin   # create an admin account
npm run next:check   # check the types
npm run next:test    # run its tests
```

It uses the same `.env` and the same `tahprod.db`. The first start copies the database to `backups/` in the data directory, then updates it. The current version can still use the updated database.

To look for inconsistent bank links without changing anything, run the audit on a copy of the database, including one from the current version:

```bash
npm run next:audit -- path/to/copy-of-tahprod.db
```

Copy `tahprod.db` and `tahprod.db-wal` together, with the application stopped.

Receipts and the PDF of issued invoices are stored in `documents/` in the data directory: include it in the backups along with the database. Receipts added in the current version stay in Google Drive and appear as links. Those added in the new version are not visible in Drive.

## First-time Setup

1. Configure Google OAuth credentials in the Config section
2. Authenticate with Google to enable Drive/Sheets integration
3. Create band accounts from the Bands section
4. Start tracking transactions

For detailed setup instructions including Google Cloud Console configuration, see the inline documentation in the codebase.
