// Single-row status of the Discord HTTP interactions endpoint, shown on the dashboard in place of the old "bot online" dot.

export function createEndpointStatusStore(q, { now }) {
  /** kind: 'interaction' | 'ping' | 'error'. One small upsert; the row never grows. */
  async function stamp(kind, errorCode = null) {
    const at = now();
    if (kind === 'error') {
      await q(
        `INSERT INTO endpoint_status (id, last_error_at, last_error_code, updated_at) VALUES (1, ?1, ?2, ?1)
         ON CONFLICT (id) DO UPDATE SET last_error_at = ?1, last_error_code = ?2, updated_at = ?1`,
        [at, String(errorCode ?? 'error').slice(0, 40)],
      );
      return;
    }
    const col = kind === 'ping' ? 'last_ping_at' : 'last_interaction_at';
    await q(
      `INSERT INTO endpoint_status (id, ${col}, updated_at) VALUES (1, ?1, ?1)
       ON CONFLICT (id) DO UPDATE SET ${col} = ?1, updated_at = ?1`,
      [at],
    );
  }

  async function get() {
    const { rows } = await q('SELECT last_interaction_at, last_ping_at, last_error_at, last_error_code FROM endpoint_status WHERE id = 1', []);
    const r = rows[0];
    return r ? { lastInteractionAt: r.last_interaction_at, lastPingAt: r.last_ping_at, lastErrorAt: r.last_error_at, lastErrorCode: r.last_error_code } : null;
  }

  return { stamp, get };
}
