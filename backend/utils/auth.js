'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ---- Password hashing (Node's built-in scrypt, no external deps) ----
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const check = crypto.scryptSync(password, salt, 64).toString('hex');
  // timing-safe comparison
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(check, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ---- Session tokens ----
// Sessions are kept in memory AND mirrored to data/sessions.json, so a server restart no longer
// logs every user out. Only a SHA-256 hash of each token is written to disk (never the raw token),
// so a leaked sessions file cannot be replayed as a valid login.
const SESSIONS_FILE = path.join(__dirname, '..', 'data', 'sessions.json');
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const sessions = new Map(); // sha256(token) -> { userId, createdAt, expiresAt }

function hashToken(token) { return crypto.createHash('sha256').update(String(token)).digest('hex'); }

function loadSessions() {
  try {
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf-8'));
    const now = Date.now();
    for (const [k, v] of Object.entries(raw)) if (v && v.expiresAt > now) sessions.set(k, v);
  } catch (e) { /* first run or unreadable file: start with no sessions */ }
}
function persistSessions() {
  try { fs.writeFileSync(SESSIONS_FILE, JSON.stringify(Object.fromEntries(sessions))); }
  catch (e) { console.warn('[auth] could not persist sessions:', e.message); }
}
loadSessions();

function createToken(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  sessions.set(hashToken(token), { userId, createdAt: now, expiresAt: now + TOKEN_TTL_MS });
  persistSessions();
  return token;
}

function getUserIdFromToken(token) {
  const key = hashToken(token);
  const s = sessions.get(key);
  if (!s) return null;
  if (Date.now() > s.expiresAt) { sessions.delete(key); persistSessions(); return null; }
  return s.userId;
}

function destroyToken(token) {
  if (sessions.delete(hashToken(token))) persistSessions();
}

function getBearerToken(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1] : null;
}

module.exports = {
  hashPassword, verifyPassword,
  createToken, getUserIdFromToken, destroyToken, getBearerToken,
};
