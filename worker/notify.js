// Shop notifications sent through the RoShop-managed webhook.
//
// Delivery is best effort and at-most-once: ONE attempt, plus at most ONE retry, and only when Discord
// answers with an explicit 429. A failure never blocks (or even reaches) the operation that triggered it.
// Messages come from fixed templates. They never contain customer details, ticket conversations,
// payment proofs or payment credentials, and mentions are disabled.

const COLORS = { info: 0x5865f2, success: 0x2ecc71, failed: 0xe74c3c };
export const MAX_429_WAIT_MS = 10_000;

const clean = (text, max = 100) => String(text ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

export function createNotifier({ db, vault, fetchImpl = globalThis.fetch, apiBase, logger, sleep = sleepDefault, timeoutMs = 5000 }) {
  /** Decrypt the stored credential. Only this function ever sees the token. */
  async function credentialFor(guildId) {
    const row = await db.webhooks.getInternal(guildId);
    if (!row || row.status !== 'active') return { row, token: null };
    const token = await vault.decrypt('webhook', row.secret, `${row.guildId}:${row.webhookId}`);
    return { row, token };
  }

  async function post(row, token, message) {
    return fetchImpl(`${apiBase}/webhooks/${row.webhookId}/${token}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ allowed_mentions: { parse: [] }, ...message }),
    });
  }

  /** Returns { ok, reason }. Never throws and never logs the message or the webhook URL. */
  async function deliver(guildId, message) {
    let row; let token;
    try { ({ row, token } = await credentialFor(guildId)); } catch { return { ok: false, reason: 'credential_unavailable' }; }
    if (!row) return { ok: false, reason: 'not_configured' };
    if (!token) return { ok: false, reason: 'stale' };
    try {
      let res = await post(row, token, message);
      if (res.status === 429) {
        let wait = Number(res.headers?.get?.('retry-after') ?? NaN);
        if (!Number.isFinite(wait)) { try { wait = Number((await res.json()).retry_after); } catch { wait = NaN; } }
        const ms = Math.ceil((Number.isFinite(wait) ? wait : 1) * 1000);
        if (ms > MAX_429_WAIT_MS) return { ok: false, reason: 'rate_limited' }; // too long to wait in the background
        await sleep(ms);
        res = await post(row, token, message); // the one and only retry
      }
      if (res.status === 404 || res.status === 401) { await db.webhooks.markStale(guildId, row.webhookId).catch(() => {}); return { ok: false, reason: 'stale' }; }
      if (res.status === 429) return { ok: false, reason: 'rate_limited' };
      if (!res.ok) return { ok: false, reason: 'discord_error' };
      return { ok: true };
    } catch {
      return { ok: false, reason: 'discord_error' }; // timeouts and network errors are not retried
    }
  }

  const embed = (title, color, fields) => ({ embeds: [{ title, color, fields, timestamp: new Date().toISOString() }] });

  async function notify(guildId, event) {
    try {
      const shop = await db.getShop(guildId);
      const events = shop?.config.notifications?.events ?? {};
      if (event.type === 'order_created') {
        if (!events.orderCreated) return { ok: false, reason: 'disabled' };
        const service = shop.config.services.find((s) => s.id === event.serviceId) ?? (event.serviceId === 'ingame_gifting' && shop.config.inGamePurchases?.enabled ? { name: 'In-Game Gifting' } : null);
        if (!service) return { ok: false, reason: 'unknown_service' };
        return await deliver(guildId, embed('New order', COLORS.info, [
          { name: 'Service', value: clean(service.name) || 'Service', inline: true },
          { name: 'Ticket', value: `<#${event.channelId}>`, inline: true },
        ]));
      }
      if (event.type === 'transaction_resolved') {
        if (!events.transactionResolved) return { ok: false, reason: 'disabled' };
        const ok = event.outcome === 'successful';
        return await deliver(guildId, embed('Transaction resolved', ok ? COLORS.success : COLORS.failed, [
          { name: 'Reference', value: clean(event.referenceId, 40), inline: true },
          { name: 'Outcome', value: ok ? 'Successful' : 'Failed', inline: true },
        ]));
      }
      return { ok: false, reason: 'unknown_event' };
    } catch (e) {
      logger?.warn('notification skipped', { type: event?.type, error: e });
      return { ok: false, reason: 'error' };
    }
  }

  /** Fixed, harmless content for the dashboard's "send test message" button. */
  const sendTest = (guildId) => deliver(guildId, embed('RoShop test message', COLORS.info, [{ name: 'Status', value: 'This webhook is working.' }]));

  return { notify, sendTest };
}
