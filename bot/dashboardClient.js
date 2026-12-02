// Signed HTTPS calls from the bot to the dashboard backend. The bot never talks to D1 directly.
import { signRequest } from '../shared/signing.js';

export function createDashboardClient({ baseUrl, secret, fetchImpl = globalThis.fetch, logger, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  async function call(method, pathWithQuery, body, timeoutMs) {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const headers = { ...signRequest({ secret, method, pathWithQuery, body: raw }), ...(raw ? { 'content-type': 'application/json' } : {}) };
    const res = await fetchImpl(`${baseUrl}${pathWithQuery}`, { method, headers, body: raw || undefined, signal: AbortSignal.timeout(timeoutMs) });
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON */ }
    return { httpStatus: res.status, json };
  }

  return {
    /**
     * Submit one resolved transaction. Never throws.
     * status: recorded | already_recorded | possibly_archived | conflict | unknown_shop | unauthorized | invalid | unavailable
     */
    async recordTransaction(payload) {
      let r;
      try {
        r = await call('POST', '/internal/transactions', payload, 30_000);
      } catch (e) {
        logger?.warn('dashboard unreachable', { error: e });
        return { status: 'unavailable' };
      }
      const { httpStatus: s, json } = r;
      if (s === 200 && (json?.status === 'recorded' || json?.status === 'already_recorded')) return { status: json.status };
      if (s === 409 && ['possibly_archived', 'conflict'].includes(json?.status)) return { status: json.status };
      if (s === 404 && json?.error === 'unknown_shop') return { status: 'unknown_shop' };
      if (s === 401) return { status: 'unauthorized' };
      if (s === 400) return { status: 'invalid' };
      return { status: 'unavailable' };
    },

    /** All registered shops, used at startup. Throws on failure so the caller can retry. */
    async fetchShops() {
      const { httpStatus, json } = await call('GET', '/internal/shops', undefined, 60_000);
      if (httpStatus !== 200 || !Array.isArray(json?.shops)) throw new Error(`dashboard returned HTTP ${httpStatus}`);
      return json.shops;
    },

    /** One shop, or null when the guild has not been set up. Throws on other failures. */
    async fetchShop(guildId) {
      const { httpStatus, json } = await call('GET', `/internal/shops/${guildId}`, undefined, 30_000);
      if (httpStatus === 404) return null;
      if (httpStatus !== 200 || !json?.config) throw new Error(`dashboard returned HTTP ${httpStatus}`);
      return json.config;
    },

    // ---------------------------------------------------------------- task queue (the bot always calls out)
    /** Lease queued tasks. Throws on failure so the worker can back off. */
    async claim({ limit = 3, discordState = null, botVersion = null } = {}) {
      const { httpStatus, json } = await call('POST', '/internal/queue/claim', { limit, discordState, botVersion }, 30_000);
      if (httpStatus !== 200 || !Array.isArray(json?.tasks)) throw new Error(`dashboard returned HTTP ${httpStatus}`);
      return { tasks: json.tasks, nextPollMs: Number(json.nextPollMs) || 30_000 };
    },

    /** The bot's periodic sign of life. Never throws; true when the dashboard recorded it. */
    async heartbeat({ discordState = null, botVersion = null } = {}) {
      try {
        const { httpStatus } = await call('POST', '/internal/heartbeat', { discordState, botVersion }, 10_000);
        return httpStatus === 200;
      } catch { return false; }
    },

    /** Report a task outcome. Retries transient failures; { lost: true } means another holder owns the task now. */
    async ack(taskId, body) {
      let last;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const { httpStatus, json } = await call('POST', `/internal/queue/${taskId}/ack`, body, 30_000);
          if (httpStatus === 200) return { ok: true, duplicate: json?.duplicate === true };
          if (httpStatus === 409) return { ok: false, lost: true };
          if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 429) return { ok: false, rejected: json?.error ?? String(httpStatus) };
          last = new Error(`dashboard returned HTTP ${httpStatus}`);
        } catch (e) { last = e; }
        await sleep(attempt === 0 ? 500 : 1500);
      }
      throw last;
    },

    async extend(taskId, leaseId) {
      try { const { httpStatus, json } = await call('POST', `/internal/queue/${taskId}/extend`, { leaseId }, 15_000); return httpStatus === 200 && json?.ok === true; } catch { return false; }
    },

    async publishSnapshot(snapshot) {
      const { httpStatus } = await call('POST', '/internal/snapshots', snapshot, 30_000);
      if (httpStatus !== 200) throw new Error(`dashboard returned HTTP ${httpStatus}`);
    },

    /** A shop event for notifications. ONE attempt, never throws: a notification must never affect an order. */
    async sendEvent(event) {
      try { await call('POST', '/internal/events', event, 5_000); } catch { /* best effort */ }
    },

    async savePaymentQr(payload) {
      const { httpStatus, json } = await call('POST', '/internal/payment-qr', payload, 30_000);
      if (httpStatus !== 200) throw new Error(json?.message ?? json?.error ?? `dashboard returned HTTP ${httpStatus}`);
    },
  };
}
