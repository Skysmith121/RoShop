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
