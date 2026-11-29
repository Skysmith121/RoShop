import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { randomBytes } from './ids.js';
import { MAX_CLOCK_SKEW_MS, SIGNATURE_HEADERS } from './constants.js';

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

function canonical(timestamp, nonce, method, pathWithQuery, body) {
  return `${timestamp}.${nonce}.${method.toUpperCase()}.${pathWithQuery}.${sha256Hex(body)}`;
}

/** Returns the three headers to attach to an internal request. */
export function signRequest({ secret, method, pathWithQuery, body = '', now = Date.now(), nonce = Buffer.from(randomBytes(16)).toString('hex') }) {
  const timestamp = String(now);
  const signature = createHmac('sha256', secret).update(canonical(timestamp, nonce, method, pathWithQuery, body)).digest('hex');
  return {
    [SIGNATURE_HEADERS.timestamp]: timestamp,
    [SIGNATURE_HEADERS.nonce]: nonce,
    [SIGNATURE_HEADERS.signature]: signature,
  };
}

/** In-memory replay cache. Operations are ALSO idempotent, so losing this on restart is safe. */
export function createReplayGuard({ ttlMs = MAX_CLOCK_SKEW_MS * 2, maxEntries = 50_000 } = {}) {
  const seen = new Map();
  return {
    /** true if the nonce is new (and now remembered), false if it was already used. */
    remember(nonce, now = Date.now()) {
      for (const [n, exp] of seen) {
        if (exp > now) break; // Map preserves insertion order, so older entries come first
        seen.delete(n);
      }
      if (seen.has(nonce)) return false;
      if (seen.size >= maxEntries) seen.delete(seen.keys().next().value);
      seen.set(nonce, now + ttlMs);
      return true;
    },
    size: () => seen.size,
  };
}

/**
 * Verify an incoming signed request.
 * headers: lower-cased header object. body: the exact raw body string the caller signed.
 */
export function verifyRequest({ secret, method, pathWithQuery, headers, body = '', now = Date.now(), replayGuard }) {
  const timestamp = headers[SIGNATURE_HEADERS.timestamp];
  const nonce = headers[SIGNATURE_HEADERS.nonce];
  const signature = headers[SIGNATURE_HEADERS.signature];
  if (!timestamp || !nonce || !signature) return { ok: false, reason: 'missing_headers' };
  if (!/^\d{10,16}$/.test(timestamp) || !/^[0-9a-f]{32}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)) {
    return { ok: false, reason: 'malformed_headers' };
  }
  if (Math.abs(now - Number(timestamp)) > MAX_CLOCK_SKEW_MS) return { ok: false, reason: 'stale_timestamp' };
  const expected = createHmac('sha256', secret).update(canonical(timestamp, nonce, method, pathWithQuery, body)).digest();
  const given = Buffer.from(signature, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'bad_signature' };
  if (replayGuard && !replayGuard.remember(nonce, now)) return { ok: false, reason: 'replayed' };
  return { ok: true };
}
