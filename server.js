const express = require('express');
const session = require('express-session');
const SQLiteStore = require('connect-sqlite3')(session);
const path = require('path');
const { DATA_DIR } = require('./lib/data-dir');
const { getOne } = require('./lib/db-wrapper');
const { setLocals } = require('./lib/middleware');
const { flashMiddleware, notFoundHandler, errorHandler } = require('./lib/error-handler');

// Import route modules
const authRoutes = require('./routes/auth');
const configRoutes = require('./routes/config');
const usersRoutes = require('./routes/users');
const bandsRoutes = require('./routes/bands');
const accountRoutes = require('./routes/account');
const transactionsRoutes = require('./routes/transactions');
const adminTransactionsRoutes = require('./routes/admin-transactions');
const qontoRoutes = require('./routes/qonto');
const toolsRoutes = require('./routes/tools');
const invoicesRoutes = require('./routes/invoices');
const adminInvoicesRoutes = require('./routes/admin-invoices');

const app = express();
const PORT = process.env.PORT || 3000;
const LISTEN_HOST = process.env.LISTEN_HOST || undefined; // undefined: all interfaces
if (!process.env.SESSION_SECRET && process.env.NODE_ENV !== 'test') {
    throw new Error('SESSION_SECRET environment variable is required');
}
const SESSION_SECRET = process.env.SESSION_SECRET || 'test-only-session-secret';
const SESSION_MAX_AGE = parseInt(process.env.SESSION_MAX_AGE || '604800000', 10);

// View engine setup
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Static files and body parsing
app.use(express.static(path.join(__dirname, 'public')));

// Serve vendor libraries from node_modules
app.use('/vendor/jspdf', express.static(path.join(__dirname, 'node_modules/jspdf/dist')));
app.use('/vendor/jspdf-autotable', express.static(path.join(__dirname, 'node_modules/jspdf-autotable/dist')));
app.use('/css/rakui.css', express.static(path.join(__dirname, 'node_modules/rakui-css/dist/rakui.css')));

// Health check for the deployment tool: before the session middleware, so that
// it needs no login and creates no session
app.get('/health', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        await getOne('SELECT 1 FROM users LIMIT 1');
        res.json({ status: 'ok' });
    } catch (error) {
        console.error('Health check failed:', error);
        res.status(503).json({ status: 'error' });
    }
});

app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// Session configuration
const SESSIONS_DB_NAME = 'sessions.db';

const sessionStore = new SQLiteStore({
    db: SESSIONS_DB_NAME,
    dir: DATA_DIR
});

app.use(session({
    store: sessionStore,
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        maxAge: SESSION_MAX_AGE
    }
}));

// Make sessionStore available to routes that need it (e.g., for destroyUserSessions)
app.use((req, res, next) => {
    req.sessionStore = sessionStore;
    next();
});

// Set common locals for all views
app.use(setLocals);

// Flash messages middleware
app.use(flashMiddleware);

// Home route
app.get('/', (req, res) => {
    res.render('index');
});

// Mount route modules
app.use('/', authRoutes);
app.use('/', configRoutes);
app.use('/', usersRoutes);
app.use('/', bandsRoutes);
app.use('/', accountRoutes);
app.use('/', transactionsRoutes);
app.use('/', adminTransactionsRoutes);
app.use('/', qontoRoutes);
app.use('/', toolsRoutes);
app.use('/', invoicesRoutes);
app.use('/', adminInvoicesRoutes);

// 404 handler
app.use(notFoundHandler);

// Global error handler (must be last)
app.use(errorHandler);

// Only start server if this file is run directly (not imported for testing)
if (require.main === module) {
    const { initializeDatabase } = require('./lib/db');
    const { enableWAL } = require('./lib/db-wrapper');
    initializeDatabase()
        .then(() => enableWAL())
        .then(() => {
            // Express 5 also calls this back when the port cannot be opened
            app.listen(PORT, LISTEN_HOST, (err) => {
                if (err) {
                    console.error('Failed to start server:', err);
                    process.exit(1);
                }
                console.log(`Server running on http://localhost:${PORT}`);
            });
        }).catch(err => {
            console.error('Failed to initialize database:', err);
            process.exit(1);
        });
}

module.exports = app;
