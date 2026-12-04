// Small helpers for the In-Game Gifting game list. The dashboard's files are served on their own (they cannot import the
// shared/ folder), so the place-ID rules are repeated here exactly as shared/inGamePurchases.js has them; the server checks again.
const PLACE_ID_RE = /^[1-9]\d{0,15}$/;

/** A Roblox place ID (digits as text) from digits or a roblox.com/games/<id>/… link, else null. */
export function parsePlaceId(input) {
  if (typeof input !== 'string') return null;
  const text = input.trim();
  if (PLACE_ID_RE.test(text)) return text;
  if (!text || text.length > 300 || /\s/.test(text)) return null;
  let url;
  try { url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (!['http:', 'https:'].includes(url.protocol) || (host !== 'roblox.com' && !host.endsWith('.roblox.com'))) return null;
  const m = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?games\/(\d+)(?:\/|$)/i.exec(url.pathname);
  return m && PLACE_ID_RE.test(m[1]) ? m[1] : null;
}

/** An http(s) link for an <img>, else null (blocks javascript: and anything malformed). */
export function safeIconUrl(value) {
  if (typeof value !== 'string' || value.length > 500) return null;
  try { return ['http:', 'https:'].includes(new URL(value).protocol) ? value : null; } catch { return null; }
}

export const newGameId = () => `game_${Math.random().toString(36).slice(2, 10).padEnd(8, '0')}`;
