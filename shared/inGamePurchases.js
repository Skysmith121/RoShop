// In-game purchases: the seller's settings for the Gamepass Price Calculator, and the pure maths the bot uses for a ticket's
// price ESTIMATE. Nothing here touches Discord, storage or the clock. The estimate is information for the buyer and staff only:
// it is never stored with a transaction (records hold IDs and times only) and staff always confirm the real price.

export const IN_GAME_PURCHASES_DEFAULTS = Object.freeze({
  enabled: false,
  pricePerRobux: 0, // pesos per 1 Robux; any non-negative number the seller sets
  showRegionalPricingDisclaimer: true,
  requireStaffPriceConfirmation: true,
  allowCustomGame: false, // may buyers type a game that is not on the list?
  games: Object.freeze([]), // preset games, see normalizeGame
});

// ---------------------------------------------------------------- In-Game Gifting: games and Roblox place IDs
export const MAX_GAMES = 25; // a Discord select menu holds 25 options
export const GAME_NAME_MAX = 80;
export const GAME_ICON_URL_MAX = 500;
export const GAME_SOURCES = Object.freeze(['auto', 'manual']);
export const GIFTING_SERVICE_ID = 'ingame_gifting';
export const CUSTOM_GAME_ID = 'custom';
const GAME_ID_RE = /^[a-z0-9_]{1,24}$/;
const PLACE_ID_RE = /^[1-9]\d{0,15}$/;
const CTRL = /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const cleanLine = (v) => (typeof v === 'string' ? v.normalize('NFC').replace(CTRL, '').trim() : null);

/** A Roblox place ID from a number, digits, or a roblox.com/games/<id>/... link. Returns the digits as a string, or null. */
export function parsePlaceId(input) {
  if (typeof input === 'number') return Number.isSafeInteger(input) && PLACE_ID_RE.test(String(input)) ? String(input) : null;
  if (typeof input !== 'string') return null;
  const text = input.trim();
  if (PLACE_ID_RE.test(text)) return text;
  if (!text || text.length > 300 || /\s/.test(text)) return null;
  let url;
  try { url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  const host = url.hostname.toLowerCase();
  if (host !== 'roblox.com' && !host.endsWith('.roblox.com')) return null;
  const m = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?games\/(\d+)(?:\/|$)/i.exec(url.pathname);
  return m && PLACE_ID_RE.test(m[1]) ? m[1] : null;
}

export const gameLink = (placeId) => `https://www.roblox.com/games/${placeId}`;

/**
 * One game, whether it was fetched automatically or typed by hand: the same stored shape
 *   { id, name, placeId?, iconUrl?, source: 'auto' | 'manual' }
 * Returns { ok: true, value } or { ok: false, errors: [{ field, message }] }. `makeId` supplies an ID when none is given.
 */
export function normalizeGame(raw, { makeId = null } = {}) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: [{ field: '', message: 'Invalid game.' }] };
  let id = raw.id;
  if (id === undefined || id === null || id === '') id = makeId ? makeId() : null;
  if (typeof id !== 'string' || !GAME_ID_RE.test(id) || id === CUSTOM_GAME_ID) { errors.push({ field: 'id', message: 'Invalid game ID.' }); id = null; }
  const name = cleanLine(raw.name);
  if (!name || name.length > GAME_NAME_MAX) errors.push({ field: 'name', message: `Game name is required (max ${GAME_NAME_MAX} characters).` });
  let placeId;
  if (raw.placeId !== undefined && raw.placeId !== null && raw.placeId !== '') {
    placeId = typeof raw.placeId === 'string' && !PLACE_ID_RE.test(raw.placeId.trim()) ? null : parsePlaceId(raw.placeId);
    if (!placeId) { errors.push({ field: 'placeId', message: 'Place ID must be a whole number.' }); placeId = undefined; }
  }
  let iconUrl;
  if (raw.iconUrl !== undefined && raw.iconUrl !== null && raw.iconUrl !== '') {
    const text = cleanLine(raw.iconUrl);
    let ok = false;
    if (text && text.length <= GAME_ICON_URL_MAX) { try { ok = ['http:', 'https:'].includes(new URL(text).protocol); } catch { ok = false; } }
    if (ok) iconUrl = text; else errors.push({ field: 'iconUrl', message: 'Icon URL must be a valid http or https link.' });
  }
  const source = raw.source === undefined ? 'manual' : raw.source;
  if (!GAME_SOURCES.includes(source)) errors.push({ field: 'source', message: 'Source must be \"auto\" or \"manual\".' });
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { id, name, ...(placeId ? { placeId } : {}), ...(iconUrl ? { iconUrl } : {}), source } };
}

/** The valid games of a stored list (invalid and duplicate entries are dropped, the list is capped). Never throws. */
export function normalizeGames(list) {
  if (!Array.isArray(list)) return [];
  const out = []; const ids = new Set();
  for (const raw of list) {
    const r = normalizeGame(raw);
    if (!r.ok || ids.has(r.value.id)) continue;
    ids.add(r.value.id); out.push(r.value);
    if (out.length >= MAX_GAMES) break;
  }
  return out;
}

export const REGIONAL_PRICING_DISCLAIMER = 'Roblox uses Dynamic Regional Pricing, so prices may vary based on your region. This price is an estimate only; staff will confirm the final price.';
export const STAFF_CONFIRMATION_NOTICE = 'Staff must confirm the final price before processing this order.';
export const CONFIRM_BY_STAFF = 'Price to be confirmed by staff';
export const ESTIMATE_UNAVAILABLE = 'Estimate unavailable — staff will confirm price';

const isNonNegativeNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Settings from any stored config, with defaults for whatever is missing or invalid. Never throws. */
export function normalizeInGamePurchases(value) {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const d = IN_GAME_PURCHASES_DEFAULTS;
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : d.enabled,
    pricePerRobux: isNonNegativeNumber(v.pricePerRobux) ? (v.pricePerRobux === 0 ? 0 : v.pricePerRobux) : d.pricePerRobux, // -0 becomes 0
    showRegionalPricingDisclaimer: typeof v.showRegionalPricingDisclaimer === 'boolean' ? v.showRegionalPricingDisclaimer : d.showRegionalPricingDisclaimer,
    requireStaffPriceConfirmation: typeof v.requireStaffPriceConfirmation === 'boolean' ? v.requireStaffPriceConfirmation : d.requireStaffPriceConfirmation,
    allowCustomGame: typeof v.allowCustomGame === 'boolean' ? v.allowCustomGame : d.allowCustomGame,
    games: normalizeGames(v.games),
  };
}

/** Deep value comparison of the settings (not identity): identical content is "no change". */
export function sameInGamePurchases(a, b) {
  const x = normalizeInGamePurchases(a); const y = normalizeInGamePurchases(b);
  return x.enabled === y.enabled && x.pricePerRobux === y.pricePerRobux
    && x.showRegionalPricingDisclaimer === y.showRegionalPricingDisclaimer && x.requireStaffPriceConfirmation === y.requireStaffPriceConfirmation
    && x.allowCustomGame === y.allowCustomGame && JSON.stringify(x.games) === JSON.stringify(y.games);
}

/**
 * The buyer's Robux amount as a positive safe integer, or null. Commas, spaces and a leading or trailing "R$" / "robux" label are
 * ignored; anything else (decimals, letters, zero, negatives, numbers too big to be exact) is refused.
 */
export function parseRobuxAmount(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const text = String(raw).trim().replace(/^r\$\s*/i, '').replace(/\s*(?:r\$|robux)$/i, '').replace(/[,\s]/g, '');
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/**
 * Whole-number price estimate. Scaling the rate to 4 decimals before rounding avoids binary floating-point drift.
 *   { status: 'ok', price }  an estimate of at least 1
 *   { status: 'confirm' }    no usable rate, or the estimate rounds to 0: staff confirm the price (never "~₱0")
 *   { status: 'unavailable' } the numbers are too large to be exact, or the amount is not a usable Robux amount
 */
export function calculateEstimate(robuxAmount, pricePerRobux) {
  if (!Number.isSafeInteger(robuxAmount) || robuxAmount < 1) return { status: 'unavailable' };
  if (typeof pricePerRobux !== 'number' || !Number.isFinite(pricePerRobux) || pricePerRobux <= 0) return { status: 'confirm' };
  const scaledRate = Math.round(pricePerRobux * 10000);
  if (scaledRate === 0) return { status: 'confirm' }; // a rate below 0.00005 rounds to nothing
  if (!Number.isSafeInteger(scaledRate)) return { status: 'unavailable' };
  const product = robuxAmount * scaledRate;
  if (!Number.isSafeInteger(product)) return { status: 'unavailable' };
  const price = Math.round(product / 10000);
  if (!Number.isSafeInteger(price)) return { status: 'unavailable' };
  return price >= 1 ? { status: 'ok', price } : { status: 'confirm' };
}

const withCommas = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
export const formatPeso = (whole) => `₱${withCommas(String(whole))}`;
/** 0.45 -> "₱0.45", 0.4567 -> "₱0.4567", 12 -> "₱12.00" (at most 4 decimals, at least 2). */
export function formatRate(rate) {
  const [whole, frac] = rate.toFixed(4).replace(/0{1,2}$/, '').split('.');
  return `₱${withCommas(whole)}.${frac}`;
}

/** The order field the Robux amount is read from: an integer field labelled like Robux, else the first integer field. */
export function robuxFieldOf(service) {
  const ints = (service?.fields ?? []).filter((f) => f.type === 'integer');
  return (ints.find((f) => /robux|r\$/i.test(f.label)) ?? ints[0])?.id ?? null;
}

/**
 * What goes into the ticket for an order. [] when the feature is off. `ready` is false while the bot is still loading its
 * settings (right after a start): the ticket then says the estimate is unavailable instead of guessing.
 */
export function ticketPricingFields({ settings, ready, amountText }) {
  const s = normalizeInGamePurchases(settings);
  if (!s.enabled) return [];
  let line;
  if (!ready) line = ESTIMATE_UNAVAILABLE;
  else if (!(s.pricePerRobux > 0)) line = CONFIRM_BY_STAFF;
  else {
    const robux = parseRobuxAmount(amountText);
    const est = robux === null ? { status: 'unavailable' } : calculateEstimate(robux, s.pricePerRobux);
    if (est.status === 'ok') line = `~${formatPeso(est.price)} (Estimate) at ${formatRate(s.pricePerRobux)} / R$`;
    else line = est.status === 'confirm' ? CONFIRM_BY_STAFF : ESTIMATE_UNAVAILABLE;
  }
  return [
    { name: 'Estimated Price', value: line, inline: false },
    ...(s.showRegionalPricingDisclaimer ? [{ name: 'Regional Pricing', value: REGIONAL_PRICING_DISCLAIMER, inline: false }] : []),
    ...(s.requireStaffPriceConfirmation ? [{ name: 'Price Confirmation', value: STAFF_CONFIRMATION_NOTICE, inline: false }] : []),
  ];
}

// ---------------------------------------------------------------- In-Game Gifting as an orderable service
/**
 * The built-in service buyers order from while In-Game Gifting is on. It is never stored with the shop's own services: it is built
 * from the settings. With `custom`, the order form also asks for the game's name (a game that is not on the list).
 */
export function giftingService(settings, { custom = false } = {}) {
  const s = normalizeInGamePurchases(settings);
  return {
    id: GIFTING_SERVICE_ID, name: 'In-Game Gifting', enabled: true, builtIn: true,
    description: 'Gift an item or gamepass inside a Roblox game.',
    priceText: s.pricePerRobux > 0 ? `${formatRate(s.pricePerRobux)} / R$` : '',
    fields: [
      { id: 'roblox_username', label: 'Roblox Username', type: 'roblox_username', required: true, style: 'short', placeholder: 'YourUsername' },
      ...(custom ? [{ id: 'game_name', label: 'Game Name', type: 'text', required: true, style: 'short', max: GAME_NAME_MAX, placeholder: '' }] : []),
      { id: 'item_name', label: 'Item / Gamepass Name', type: 'text', required: true, style: 'short', max: 100, placeholder: '' },
      { id: 'amount', label: 'Amount of Robux', type: 'integer', required: true, style: 'short', min: 1, max: 10000000, placeholder: '1000' },
      { id: 'remarks', label: 'Additional Remarks', type: 'text', required: false, style: 'paragraph', max: 500, placeholder: '' },
    ],
  };
}

/** The shop's own services plus In-Game Gifting when it is on (a shop service with the same ID wins). */
export function effectiveServices(config) {
  const own = Array.isArray(config?.services) ? config.services : [];
  const s = normalizeInGamePurchases(config?.inGamePurchases);
  if (!s.enabled || own.some((x) => x.id === GIFTING_SERVICE_ID)) return own;
  return [...own, giftingService(s)];
}

/** The enabled service with this ID, with the custom-game form when asked for (and allowed). null when unavailable. */
export function findOrderService(config, serviceId, { custom = false } = {}) {
  const found = effectiveServices(config).find((x) => x.id === serviceId && x.enabled);
  if (!found) return null;
  if (found.builtIn && custom) return normalizeInGamePurchases(config.inGamePurchases).allowCustomGame ? giftingService(config.inGamePurchases, { custom: true }) : null;
  return found;
}

/**
 * The game for an order. gameKey is a preset game's ID or CUSTOM_GAME_ID; for custom the buyer's typed name is used.
 * Returns { name, placeId } or null.
 */
export function resolveGame(settings, gameKey, typedName = '') {
  const s = normalizeInGamePurchases(settings);
  if (gameKey === CUSTOM_GAME_ID) { const name = cleanLine(typedName); return s.allowCustomGame && name ? { name, placeId: null } : null; }
  const g = s.games.find((x) => x.id === gameKey);
  return g ? { name: g.name, placeId: g.placeId ?? null } : null;
}

/** The order lines that describe the chosen game, placed first in the order. */
export function gameOrderValues(game) {
  return [
    { id: 'game', label: 'Game', value: game.name },
    ...(game.placeId ? [{ id: 'game_place', label: 'Place ID', value: `${game.placeId} · ${gameLink(game.placeId)}` }] : []),
  ];
}
