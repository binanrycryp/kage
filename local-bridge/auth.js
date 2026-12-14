'use strict';

/**
 * Token handling. The token is generated once, stored under
 * `local-bridge/.kage/token`, and reused. It is required on every
 * browser-to-bridge API call and on both WebSocket upgrades.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const STATE_DIR = path.join(__dirname, '.kage');
const TOKEN_FILE = path.join(STATE_DIR, 'token');
const CONFIG_FILE = path.join(STATE_DIR, 'config.json');

function ensureStateDir() {
  if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeConfig(patch) {
  ensureStateDir();
  const next = { ...readConfig(), ...patch };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

function loadToken() {
  const fromEnv = process.env.KAGE_TOKEN;
  if (fromEnv && fromEnv.trim().length >= 16) return fromEnv.trim();

  try {
    const stored = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (stored.length >= 16) return stored;
  } catch {
    /* first run */
  }

  const token = crypto.randomBytes(32).toString('base64url');
  ensureStateDir();
  fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 });
  return token;
}

function rotateToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  ensureStateDir();
  fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 });
  return token;
}

/** Constant-time comparison that tolerates unequal lengths. */
function tokenMatches(expected, given) {
  if (typeof given !== 'string' || given.length === 0) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  if (a.length !== b.length) {
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/** Pull a token from the `x-kage-token` header, bearer auth, or `?token=`. */
function extractToken(req, url) {
  const header = req.headers['x-kage-token'];
  if (typeof header === 'string' && header) return header;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const q = url && url.searchParams.get('token');
  return q || '';
}

module.exports = {
  STATE_DIR,
  TOKEN_FILE,
  CONFIG_FILE,
  loadToken,
  rotateToken,
  tokenMatches,
  extractToken,
  readConfig,
  writeConfig,
};
