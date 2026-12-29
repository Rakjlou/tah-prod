const path = require('path');

// Directory of the SQLite databases. The app writes nowhere else.
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));

module.exports = { DATA_DIR };
