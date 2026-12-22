'use strict';
// Simple in-memory rate limiter, keyed by string (e.g. "ip:email").
// Good enough for a single-process demo server; a real deployment behind
// multiple instances should use a shared store (Redis) instead.

const attempts = new Map(); // key -> { count, firstAttempt, lockedUntil }
const WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_ATTEMPTS = 5;

function checkRateLimit(key) {
  const rec = attempts.get(key);
  const now = Date.now();
  if (rec && rec.lockedUntil && now < rec.lockedUntil) {
    return { allowed: false, retryAfterMs: rec.lockedUntil - now };
  }
  return { allowed: true };
}

function recordFailure(key) {
  const now = Date.now();
  let rec = attempts.get(key);
  if (!rec || now - rec.firstAttempt > WINDOW_MS) rec = { count: 0, firstAttempt: now };
  rec.count += 1;
  if (rec.count >= MAX_ATTEMPTS) rec.lockedUntil = now + WINDOW_MS;
  attempts.set(key, rec);
}

function recordSuccess(key) {
  attempts.delete(key);
}

function clientIp(req) {
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

module.exports = { checkRateLimit, recordFailure, recordSuccess, clientIp };
