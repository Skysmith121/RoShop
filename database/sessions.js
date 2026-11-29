// OAuth login states, dashboard sessions and one-time request nonces.
// Only SHA-256 hashes of identifiers are stored. The Discord access token is stored encrypted.

const iso = (ms) => new Date(ms).toISOString();

export function createSessionStore(q, { now = () => new Date().toISOString() } = {}) {
  // ---- login state (one-time use)
  async function createOauthState(hash, expiresAt) {
    await q("INSERT INTO sessions (session_hash, kind, created_at, expires_at) VALUES (?1, 'oauth', ?2, ?3)", [hash, now(), expiresAt]);
  }

  /** Atomically consume a state. Returns true exactly once per state. */
  async function consumeOauthState(hash) {
    const { changes } = await q("DELETE FROM sessions WHERE session_hash = ?1 AND kind = 'oauth' AND expires_at > ?2", [hash, now()]);
    return changes === 1;
  }

  // ---- sessions
  async function create({ hash, csrf, userId, userName, avatar, tokenCiphertext, tokenIv, keyVersion, expiresAt }) {
    await q(
      `INSERT INTO sessions (session_hash, kind, csrf, user_id, user_name, avatar, token_ciphertext, token_iv, key_version, created_at, expires_at)
       VALUES (?1, 'user', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      [hash, csrf, userId, userName, avatar, tokenCiphertext, tokenIv, keyVersion, now(), expiresAt],
    );
  }

  async function get(hash) {
    const { rows } = await q("SELECT * FROM sessions WHERE session_hash = ?1 AND kind = 'user' AND expires_at > ?2", [hash, now()]);
    const r = rows[0];
    return r && {
      hash: r.session_hash, csrf: r.csrf, user: { id: r.user_id, name: r.user_name, avatar: r.avatar ?? null },
      createdAt: r.created_at, expiresAt: r.expires_at,
      token: r.token_ciphertext ? { ciphertext: r.token_ciphertext, iv: r.token_iv, keyVersion: Number(r.key_version) } : null,
    };
  }

  async function remove(hash) {
    const { changes } = await q('DELETE FROM sessions WHERE session_hash = ?1', [hash]);
    return changes === 1;
  }

  /** Expired user sessions that still hold a token, oldest first (the purge job revokes each one). */
  async function listExpiredWithTokens(limit) {
    const { rows } = await q("SELECT session_hash, token_ciphertext, token_iv, key_version FROM sessions WHERE kind = 'user' AND expires_at <= ?1 ORDER BY expires_at LIMIT ?2", [now(), limit]);
    return rows.map((r) => ({ hash: r.session_hash, token: r.token_ciphertext ? { ciphertext: r.token_ciphertext, iv: r.token_iv, keyVersion: Number(r.key_version) } : null }));
  }

  /** Expired login states hold no token, so they are simply deleted. */
  async function purgeExpiredOauthStates() {
    const { changes } = await q("DELETE FROM sessions WHERE kind = 'oauth' AND expires_at <= ?1", [now()]);
    return changes;
  }

  async function countExpiredUserSessions() {
    const { rows } = await q("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'user' AND expires_at <= ?1", [now()]);
    return Number(rows[0]?.n ?? 0);
  }

  // ---- request nonces
  /** true if the nonce is new (and now remembered), false if it was already used. */
  async function useNonce(nonce, expiresAtMs) {
    const { changes } = await q('INSERT INTO request_nonces (nonce, expires_at) VALUES (?1, ?2) ON CONFLICT (nonce) DO NOTHING', [nonce, iso(expiresAtMs)]);
    return changes === 1;
  }

  async function purgeNonces() {
    const { changes } = await q('DELETE FROM request_nonces WHERE expires_at <= ?1', [now()]);
    return changes;
  }

  return { createOauthState, consumeOauthState, create, get, remove, listExpiredWithTokens, purgeExpiredOauthStates, countExpiredUserSessions, useNonce, purgeNonces };
}
