// What the Bot Status strip shows. Pure (no DOM, no network), so it can be tested on its own.
// The Worker decides the state; the page only keeps the elapsed time ticking and applies the same staleness limit as time passes,
// so an old heartbeat can never go on looking current without asking the Worker again.

const BOT = { online: 'Online', degraded: 'Degraded', offline: 'Offline' };
const GATEWAY = { connected: 'Connected', reconnecting: 'Reconnecting', disconnected: 'Disconnected', unknown: 'Unknown' };

export const UNAVAILABLE = Object.freeze({ tone: 'unavailable', bot: 'Status unavailable', gateway: 'Unknown', heartbeat: '—' });
export const PENDING = Object.freeze({ tone: 'pending', bot: 'Checking…', gateway: '…', heartbeat: '…' });

/** "12s ago", "3 min ago", "2 h ago", "4 d ago". */
export function formatElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.floor(m / 60);
  return hr < 24 ? `${hr} h ago` : `${Math.floor(hr / 24)} d ago`;
}

/**
 * status: the answer from GET /api/guilds/:id/bot-status, or null when it could not be fetched.
 * serverNowMs: the Worker's idea of "now" (its clock, advanced by the time passed since the answer arrived).
 */
export function describeBotStatus(status, serverNowMs) {
  if (!status || !BOT[status.state] || !GATEWAY[status.gateway] || !Number.isFinite(status.staleAfterMs)) return UNAVAILABLE;
  const seen = status.lastHeartbeatAt ? Date.parse(status.lastHeartbeatAt) : NaN;
  if (!Number.isFinite(seen)) return { tone: 'offline', bot: BOT.offline, gateway: GATEWAY.unknown, heartbeat: 'Never' };
  const elapsed = serverNowMs - seen;
  const heartbeat = formatElapsed(elapsed);
  if (status.state === 'offline' || elapsed > status.staleAfterMs) return { tone: 'offline', bot: BOT.offline, gateway: GATEWAY.unknown, heartbeat };
  return { tone: status.state, bot: BOT[status.state], gateway: GATEWAY[status.gateway], heartbeat };
}
