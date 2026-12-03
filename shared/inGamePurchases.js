// In-game purchases: the seller's settings for the Gamepass Price Calculator, and the pure maths the bot uses for a ticket's
// price ESTIMATE. Nothing here touches Discord, storage or the clock. The estimate is information for the buyer and staff only:
// it is never stored with a transaction (records hold IDs and times only) and staff always confirm the real price.

export const IN_GAME_PURCHASES_DEFAULTS = Object.freeze({
  enabled: false,
  pricePerRobux: 0, // pesos per 1 Robux; any non-negative number the seller sets
  showRegionalPricingDisclaimer: true,
  requireStaffPriceConfirmation: true,
});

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
  };
}

/** Deep value comparison of the four settings (not identity): identical content is "no change". */
export function sameInGamePurchases(a, b) {
  const x = normalizeInGamePurchases(a); const y = normalizeInGamePurchases(b);
  return x.enabled === y.enabled && x.pricePerRobux === y.pricePerRobux
    && x.showRegionalPricingDisclaimer === y.showRegionalPricingDisclaimer && x.requireStaffPriceConfirmation === y.requireStaffPriceConfirmation;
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
