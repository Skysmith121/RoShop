// Turns the bot's last heartbeat into what the dashboard shows. Pure: no clock, no storage, no Discord.
import { BOT_STALE_MS } from './constants.js';

// What the bot may report as its Discord connection state (runtime.discord.state in the bot).
export const BOT_DISCORD_STATES = Object.freeze(['starting', 'ready', 'reconnecting', 'disconnected', 'error', 'fatal']);

const GATEWAY = { ready: 'connected', starting: 'reconnecting', reconnecting: 'reconnecting', disconnected: 'disconnected', error: 'disconnected', fatal: 'disconnected' };

/**
 * heartbeat: { lastSeenAt (UTC ISO, set by the Worker when the heartbeat arrived), discordState } or null.
 *   fresh + connected                    -> online,   gateway connected
 *   fresh + reconnecting / disconnected  -> degraded, gateway reconnecting / disconnected
 *   stale (older than staleMs) or none   -> offline,  gateway unknown (an old gateway state is never shown as current)
 * A fresh heartbeat with a state we do not recognise is degraded with an unknown gateway: it cannot be called online.
 */
export function evaluateBotStatus(heartbeat, nowMs, { staleMs = BOT_STALE_MS } = {}) {
  const base = { serverTime: new Date(nowMs).toISOString(), staleAfterMs: staleMs };
  const seen = heartbeat ? Date.parse(heartbeat.lastSeenAt) : NaN;
  if (!Number.isFinite(seen)) return { ...base, state: 'offline', gateway: 'unknown', lastHeartbeatAt: null };
  const lastHeartbeatAt = new Date(seen).toISOString();
  if (nowMs - seen > staleMs) return { ...base, state: 'offline', gateway: 'unknown', lastHeartbeatAt };
  const gateway = GATEWAY[heartbeat.discordState] ?? 'unknown';
  return { ...base, state: gateway === 'connected' ? 'online' : 'degraded', gateway, lastHeartbeatAt };
}

/**
 * Status when RoShop runs on Discord HTTP Interactions (no Gateway, no bot process). Same shape as evaluateBotStatus, so the
 * dashboard needs no change: 'connected' means the endpoint is set up and not failing.
 *   not configured, or Discord never contacted it yet   -> offline
 *   a handler failure newer than the last good request  -> degraded (within errorWindowMs)
 *   otherwise                                           -> online
 * Rejected signatures are NOT counted: anyone on the internet can send those, and they say nothing about RoShop's health.
 * row: { lastInteractionAt, lastPingAt, lastErrorAt, lastErrorCode } or null.
 */
export function evaluateEndpointStatus(row, { configured }, nowMs, { errorWindowMs = 24 * 60 * 60_000 } = {}) {
  const t = (v) => { const n = Date.parse(v ?? ''); return Number.isFinite(n) ? n : NaN; };
  const base = { serverTime: new Date(nowMs).toISOString(), mode: 'http', configured: Boolean(configured), lastInteractionAt: row?.lastInteractionAt ?? null, lastPingAt: row?.lastPingAt ?? null, lastErrorAt: row?.lastErrorAt ?? null };
  const lastGood = Math.max(t(row?.lastInteractionAt) || 0, t(row?.lastPingAt) || 0);
  const lastHeartbeatAt = lastGood ? new Date(lastGood).toISOString() : null;
  if (!configured || !lastGood) return { ...base, state: 'offline', gateway: 'unknown', lastHeartbeatAt }; // not set up, or Discord has not contacted the endpoint yet
  const err = row?.lastErrorCode === 'handler_failed' ? t(row.lastErrorAt) : NaN;
  if (Number.isFinite(err) && err > lastGood && nowMs - err < errorWindowMs) return { ...base, state: 'degraded', gateway: 'disconnected', lastHeartbeatAt };
  return { ...base, state: 'online', gateway: 'connected', lastHeartbeatAt };
}
