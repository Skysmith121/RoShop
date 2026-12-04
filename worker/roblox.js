// Roblox game lookup for the dashboard's In-Game Gifting settings. Public Roblox web APIs, fixed hosts only (the person's input
// is reduced to a numeric place ID first, so nothing they type ever becomes part of a host or path). Every call has a short
// timeout. Any problem becomes a clean structured error so the dashboard can fall back to manual entry.
import { parsePlaceId } from '../shared/inGamePurchases.js';
import { HttpError } from './http.js';

const TIMEOUT_MS = 5000;

export function createRobloxGameLookup({ fetchImpl = (...args) => globalThis.fetch(...args) } = {}) {
  async function getJson(url) {
    let res;
    try { res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) }); } catch { throw new HttpError(502, 'roblox_unavailable', 'Roblox could not be reached. Enter the game details by hand.'); }
    if (res.status === 404) return { missing: true };
    if (!res.ok) throw new HttpError(502, 'roblox_unavailable', res.status === 429 ? 'Roblox is rate limiting lookups. Enter the game details by hand.' : 'Roblox could not be reached. Enter the game details by hand.');
    try { return { json: await res.json() }; } catch { throw new HttpError(502, 'roblox_unavailable', 'Roblox sent an unreadable answer. Enter the game details by hand.'); }
  }

  /** query: a numeric place ID or a roblox.com/games/<id> link. Returns { placeId, universeId, name, iconUrl|null }. Throws HttpError 400 / 404 / 502. */
  async function lookup(query) {
    const placeId = parsePlaceId(typeof query === 'string' ? query : '');
    if (!placeId) throw new HttpError(400, 'invalid_place', 'Enter a numeric Place ID or a link like https://www.roblox.com/games/<id>/…');
    const notFound = () => new HttpError(404, 'game_not_found', 'No Roblox game was found for that Place ID. Enter the game details by hand.');

    const uni = await getJson(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`);
    const universeId = uni.json?.universeId;
    if (uni.missing || !Number.isSafeInteger(Number(universeId)) || Number(universeId) < 1) throw notFound();

    const [meta, thumb] = await Promise.all([
      getJson(`https://games.roblox.com/v1/games?universeIds=${universeId}`),
      getJson(`https://thumbnails.roblox.com/v1/games/icons?universeIds=${universeId}&returnPolicy=PlaceHolder&size=150x150&format=Png&isCircular=false`).catch(() => ({ missing: true })), // the picture is a courtesy
    ]);
    const game = Array.isArray(meta.json?.data) ? meta.json.data[0] : null;
    const name = typeof game?.name === 'string' ? game.name.normalize('NFC').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 80) : '';
    if (meta.missing || !name) throw notFound();
    const url = thumb.json?.data?.[0]?.imageUrl;
    return { placeId, universeId: String(universeId), name, iconUrl: typeof url === 'string' && /^https:\/\//.test(url) ? url : null };
  }

  return { lookup };
}
