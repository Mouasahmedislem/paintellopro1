// MongoDB connection config — credentials MUST come from the environment.
// SECURITY: never hardcode a database URI/password in source control.
// Set MONGODB_URI in your .env file (see server.js, which is the
// entry point that actually connects — this module is kept for
// backwards compatibility with older seed scripts).
require('dotenv').config();

const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/paintello';

module.exports = { uri, uriString: uri, default: uri };
