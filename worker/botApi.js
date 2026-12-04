// The signed API the Discord bot calls (the Worker never calls the bot).
// Every request is HMAC-signed, fresh (timestamp window) and one-time (nonce stored in D1).

import { BOT_DISCORD_STATES } from '../shared/botStatus.js';
import { NONCE_TTL_MS, POLL_ACTIVE_MS, POLL_IDLE_MS, SIGNATURE_HEADERS, TASK_POLICY, TASK_TYPES } from '../shared/constants.js';
import { createDefaultConfig, validateEventPayload, validateSnapshotPayload, validateTaskPayload, validateTransactionPayload, WEBHOOK_TOKEN_RE } from '../shared/validation.js';
import { ITEM_ID_RE, REFERENCE_ID_RE, SNOWFLAKE_RE, TASK_ID_RE } from '../shared/ids.js';
import { verifyRequest } from '../shared/signing.js';
import { ArchiveError } from '../database/index.js';
import { HttpError, jsonResponse } from './http.js';

const SIGNED = Object.values(SIGNATURE_HEADERS);

export function createBotApi({ db, config, vault, notifier, logger, now = () => Date.now() }) {
  /** Verify signature + freshness + one-time nonce. Throws HttpError(401) on any problem. */
  async function authenticate(request, rawBody) {
    const url = new URL(request.url);
    const headers = {};
    for (const h of SIGNED) headers[h] = request.headers.get(h) ?? undefined;
    const check = verifyRequest({ secret: config.botToDashboardSecret, method: request.method, pathWithQuery: url.pathname + url.search, headers, body: rawBody, now: now() });
    if (!check.ok) { logger.warn('bot request rejected', { reason: check.reason }); throw new HttpError(401, 'unauthorized'); }
    if (!(await db.sessions.useNonce(headers[SIGNATURE_HEADERS.nonce], now() + NONCE_TTL_MS))) {
      logger.warn('bot request rejected', { reason: 'replayed' });
      throw new HttpError(401, 'unauthorized');
    }
  }

    // ---------------------------------------------------------------- shops and transactions
  const asJson = (body, status = 200) => jsonResponse(status, body);

  async function recordTransaction(body, ctx) {
    const parsed = validateTransactionPayload(body ?? {});
    if (!parsed.ok) return asJson({ error: 'invalid_payload', fields: parsed.errors }, 400);
    const { status } = await db.recordTransaction(parsed.value);
    if (status === 'recorded' || status === 'already_recorded') {
      if (status === 'recorded') {
        // Archive preparation and the notification run in the background and can never fail the recording.
        ctx.waitUntil(db.prepareArchive(parsed.value.guildId).catch((e) => logger.warn('archive preparation failed', { error: e })));
        ctx.waitUntil(notifier.notify(parsed.value.guildId, { type: 'transaction_resolved', referenceId: parsed.value.referenceId, outcome: parsed.value.outcome }).catch(() => {}));
      }
      return asJson({ status });
    }
    if (status === 'unknown_shop') return asJson({ status, error: 'unknown_shop' }, 404);
    return asJson({ status, error: status }, 409);
  }

  // Saved Shop Templates are dashboard-only drafts: the bot never receives them.
  const forBot = ({ shopTemplates, ...config }) => config;
  const listShops = async () => asJson({ shops: (await db.listShops()).map((s) => ({ guildId: s.guildId, config: forBot(s.config) })) });

  async function getShop(guildId) {
    if (!SNOWFLAKE_RE.test(guildId)) throw new HttpError(400, 'bad_guild');
    const shop = await db.getShop(guildId);
    if (!shop) throw new HttpError(404, 'not_setup');
    return asJson({ guildId: shop.guildId, config: forBot(shop.config) });
  }

  async function savePaymentQr(body) {
    const { guildId, methodId, channelId, messageId } = body ?? {};
    if (![guildId, channelId, messageId].every((v) => SNOWFLAKE_RE.test(v ?? '')) || typeof methodId !== 'string') throw new HttpError(400, 'invalid_payload');
    const shop = await db.getShop(guildId);
    if (!shop) throw new HttpError(404, 'not_setup');
    if (channelId !== shop.config.ticket.paymentChannelId) throw new HttpError(400, 'wrong_channel', 'QR codes must live in the payment configuration channel.');
    const method = shop.config.paymentMethods.find((m) => m.id === methodId);
    if (!method) throw new HttpError(404, 'unknown_method');
    method.qr = { channelId, messageId };
    if (!(await db.updateShopConfig(guildId, shop.config))) throw new HttpError(404, 'not_setup');
    return asJson({ ok: true });
  }

  // ---------------------------------------------------------------- queue
  async function claim(body) {
    const limit = Math.min(Math.max(Number(body?.limit) || 3, 1), 5);
    await db.snapshots.touchHeartbeat({ discordState: typeof body?.discordState === 'string' ? body.discordState.slice(0, 20) : null, botVersion: typeof body?.botVersion === 'string' ? body.botVersion.slice(0, 40) : null });
    const tasks = await db.tasks.claim({ limit });
    const busy = tasks.length > 0 || (await db.tasks.isBusy());
    return jsonResponse(200, { tasks, nextPollMs: busy ? POLL_ACTIVE_MS : POLL_IDLE_MS });
  }

  /**
   * The bot's periodic sign of life, sent whether or not Discord is connected. The Worker stamps it with ITS OWN clock (UTC) and
   * overwrites the single heartbeat row: nothing accumulates. No Discord call is made here.
   */
  async function heartbeat(body) {
    const discordState = BOT_DISCORD_STATES.includes(body?.discordState) ? body.discordState : null;
    await db.snapshots.touchHeartbeat({ discordState, botVersion: typeof body?.botVersion === 'string' ? body.botVersion.slice(0, 40) : null });
    return jsonResponse(200, { ok: true });
  }

  async function extend(taskId, body) {
    if (!TASK_ID_RE.test(taskId) || typeof body?.leaseId !== 'string') throw new HttpError(400, 'invalid_request');
    return jsonResponse(200, { ok: await db.tasks.extendLease(taskId, body.leaseId) });
  }

  /** Whitelisted, secret-free result stored with a finished task. */
  const safeResult = (type, result) => {
    const r = result && typeof result === 'object' ? result : {};
    const pick = (keys) => Object.fromEntries(keys.filter((k) => r[k] !== undefined && r[k] !== null && ['string', 'boolean', 'number'].includes(typeof r[k])).map((k) => [k, typeof r[k] === 'string' ? r[k].slice(0, 120) : r[k]]));
    if (type === 'setup_guild') return pick(['categoryId', 'paymentChannelId']);
    if (type === 'publish_panel') return pick(['channelId', 'messageId']);
    if (type === 'ensure_webhook') return pick(['channelId', 'reused', 'warning']);
    if (type === 'remove_webhook') return pick(['alreadyGone']);
    return null;
  };

  /** Apply the Worker-side effect of a successful task. Idempotent, and run BEFORE the task is marked done. */
  async function applyEffect(row, payload, body) {
    const result = body.result ?? {};
    if (row.type === 'setup_guild') {
      if (!SNOWFLAKE_RE.test(result.categoryId ?? '') || !SNOWFLAKE_RE.test(result.paymentChannelId ?? '')) throw new HttpError(400, 'invalid_result');
      await db.createShop(payload.guildId, createDefaultConfig({ shopName: payload.shopName, description: payload.description, categoryId: result.categoryId, paymentChannelId: result.paymentChannelId }));
      // The bot needs the new shop's configuration. This is a system task: it carries only the guild id.
      await db.tasks.enqueue({ guildId: payload.guildId, type: 'sync_shop', payload: { guildId: payload.guildId } });
    } else if (row.type === 'publish_panel') {
      if (!SNOWFLAKE_RE.test(result.channelId ?? '') || !SNOWFLAKE_RE.test(result.messageId ?? '')) throw new HttpError(400, 'invalid_result');
      const shop = await db.getShop(payload.guildId);
      if (shop) { shop.config.panel = { channelId: result.channelId, messageId: result.messageId }; await db.updateShopConfig(payload.guildId, shop.config); }
    } else if (row.type === 'ensure_webhook') {
      const s = body.secret;
      if (!s || !SNOWFLAKE_RE.test(s.webhookId ?? '') || !WEBHOOK_TOKEN_RE.test(s.token ?? '') || s.channelId !== payload.channelId) throw new HttpError(400, 'invalid_secret');
      const previous = await db.webhooks.getInternal(payload.guildId);
      const sealed = await vault.encrypt('webhook', s.token, `${payload.guildId}:${s.webhookId}`);
      await db.webhooks.upsert({ guildId: payload.guildId, channelId: payload.channelId, webhookId: s.webhookId, secret: { ciphertext: sealed.ciphertext, iv: sealed.iv, keyVersion: sealed.keyVersion } });
      // Switching to a different webhook: queue removal of the old RoShop webhook (by its exact id). It runs after
      // this task because a guild's tasks run in order. A repeat of this ack queues nothing new (same dedupe key).
      if (previous && previous.webhookId !== s.webhookId) {
        await db.tasks.enqueue({ guildId: payload.guildId, type: 'remove_webhook', dedupeKey: `webhook:${payload.guildId}:cleanup:${previous.webhookId}`, payload: { guildId: payload.guildId, channelId: previous.channelId, webhookId: previous.webhookId, requestedBy: payload.requestedBy } });
      }
    } else if (row.type === 'remove_webhook') {
      await db.webhooks.remove(payload.guildId, payload.webhookId);
    }
  }

  async function ack(taskId, body) {
    if (!TASK_ID_RE.test(taskId) || typeof body?.leaseId !== 'string' || !['success', 'fail', 'retry'].includes(body.outcome)) throw new HttpError(400, 'invalid_request');
    const row = await db.tasks.getRaw(taskId);
    if (!row) throw new HttpError(404, 'task_not_found');
    const owned = row.status === 'leased' && row.lease_id === body.leaseId;
    if (body.outcome === 'success' && owned) await applyEffect(row, JSON.parse(row.payload), body); // a stale holder never applies effects
    const r = await db.tasks.finish({
      taskId, leaseId: body.leaseId, outcome: body.outcome, result: body.outcome === 'success' ? safeResult(row.type, body.result) : null,
      errorCode: typeof body.errorCode === 'string' ? body.errorCode.slice(0, 40) : null, errorMessage: typeof body.errorMessage === 'string' ? body.errorMessage : null,
      retryAfterMs: Number(body.retryAfterMs) || null,
    });
    if (!r.ok) throw new HttpError(409, r.reason);
    return jsonResponse(200, { ok: true, status: r.status, duplicate: r.duplicate === true });
  }

  async function snapshot(body) {
    const v = validateSnapshotPayload(body);
    if (!v.ok) throw new HttpError(400, 'invalid_request');
    await db.snapshots.upsert(v.value);
    return jsonResponse(200, { ok: true });
  }

  async function event(body, ctx) {
    const v = validateEventPayload(body);
    if (!v.ok) throw new HttpError(400, 'invalid_request');
    ctx.waitUntil(notifier.notify(v.value.guildId, v.value).catch(() => {}));
    return jsonResponse(202, { ok: true }); // accepted; delivery is best effort and never reported back as an error
  }

  return { authenticate, recordTransaction, listShops, getShop, savePaymentQr, claim, heartbeat, extend, ack, snapshot, event, TASK_TYPES, TASK_POLICY, validateTaskPayload, ArchiveError };
}
