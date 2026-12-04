import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPricingCache } from '../bot/inGamePurchases.js';
import {
  CONFIRM_BY_STAFF, ESTIMATE_UNAVAILABLE, REGIONAL_PRICING_DISCLAIMER, STAFF_CONFIRMATION_NOTICE,
  calculateEstimate, formatRate, parseRobuxAmount, robuxFieldOf, ticketPricingFields,
} from '../shared/inGamePurchases.js';
import { silentLogger } from '../shared/logger.js';
import { CUSTOMER, OWNED_GUILD, OWNER, ROLE_OK, STAFF, startFullStack } from './helpers/fullStack.js';
import { advance, cancelOrder, placeConfirmedOrder } from './helpers/orderSteps.js';

// ------------------------------------------------------------------ the calculator

test('buyer input is cleaned: commas, spaces and R$ / robux labels go; anything that is not a positive whole number is refused', () => {
  for (const [raw, want] of [['1000', 1000], ['1,000', 1000], [' 1 000 ', 1000], ['1,000 R$', 1000], ['R$ 1,000', 1000], ['1000robux', 1000], ['1000 Robux', 1000], ['007', 7], [150, 150]]) assert.equal(parseRobuxAmount(raw), want, String(raw));
  for (const bad of ['0', '-5', '1.5', '1e3', 'abc', '', '  ', null, undefined, {}, NaN, 1.5, '12 34x', '9007199254740993', '99999999999999999999']) assert.equal(parseRobuxAmount(bad), null, String(bad));
  assert.equal(parseRobuxAmount('9007199254740991'), 9007199254740991, 'the largest exact integer still works');
});

test('the estimate is a whole number, rounded half up, and free of floating-point drift', () => {
  const price = (robux, rate) => calculateEstimate(robux, rate);
  assert.deepEqual(price(150, 0.45), { status: 'ok', price: 68 }, '67.5 rounds up to 68');
  assert.deepEqual(price(1000, 0.35), { status: 'ok', price: 350 });
  assert.deepEqual(price(100, 0.07), { status: 'ok', price: 7 }, '0.07 * 100 is not 7.000000000000001');
  assert.deepEqual(price(3, 0.1), { status: 'confirm' }, 'rounds to 0, so staff confirm instead of "~₱0"');
  assert.deepEqual(price(1, 0.45), { status: 'confirm' });
  assert.deepEqual(price(10, 1.15), { status: 'ok', price: 12 });
  assert.deepEqual(price(1_000_000_000, 0.45), { status: 'ok', price: 450_000_000 });
});

test('zero, negative, missing and absurd rates and amounts fall back safely instead of showing ~₱0, Infinity or scientific notation', () => {
  for (const rate of [0, -1, NaN, Infinity, null, undefined, '0.45']) assert.deepEqual(calculateEstimate(100, rate), { status: 'confirm' }, String(rate));
  assert.deepEqual(calculateEstimate(100, 0.00001), { status: 'confirm' });
  for (const rate of [1e300, Number.MAX_VALUE, 1e12]) assert.deepEqual(calculateEstimate(100, rate), { status: 'unavailable' }, String(rate));
  assert.deepEqual(calculateEstimate(Number.MAX_SAFE_INTEGER, 1), { status: 'unavailable' }, 'the multiplication would overflow exactness');
  for (const robux of [0, -1, 1.5, NaN, Infinity, 2 ** 53]) assert.deepEqual(calculateEstimate(robux, 0.45), { status: 'unavailable' }, String(robux));
});

test('rates are shown with at least 2 and at most 4 decimals', () => {
  assert.deepEqual([0.45, 1, 0.4567, 0.456, 12, 1234.5].map(formatRate), ['₱0.45', '₱1.00', '₱0.4567', '₱0.456', '₱12.00', '₱1,234.50']);
});

test('the Robux amount comes from the integer field labelled like Robux, else the first integer field', () => {
  const f = (id, type, label) => ({ id, type, label });
  assert.equal(robuxFieldOf({ fields: [f('a', 'text', 'Name'), f('b', 'integer', 'Quantity'), f('c', 'integer', 'Amount of Robux')] }), 'c');
  assert.equal(robuxFieldOf({ fields: [f('a', 'text', 'Name'), f('b', 'integer', 'Quantity')] }), 'b');
  assert.equal(robuxFieldOf({ fields: [f('a', 'text', 'Name'), f('p', 'decimal', 'Price')] }), null);
});

// ------------------------------------------------------------------ what goes into a ticket

const ON = { enabled: true, pricePerRobux: 0.45, showRegionalPricingDisclaimer: true, requireStaffPriceConfirmation: true };
const fields = (settings, extra = {}) => ticketPricingFields({ settings, ready: true, amountText: '150', ...extra });
const byName = (list) => Object.fromEntries(list.map((x) => [x.name, x.value]));

test('the ticket shows the whole-number estimate with the rate it used, the disclaimer and the staff-confirmation notice', () => {
  const f = byName(fields(ON));
  assert.equal(f['Estimated Price'], '~₱68 (Estimate) at ₱0.45 / R$');
  assert.equal(f['Regional Pricing'], REGIONAL_PRICING_DISCLAIMER);
  assert.equal(f['Price Confirmation'], STAFF_CONFIRMATION_NOTICE);
  assert.equal(byName(fields(ON, { amountText: '1,000,000' }))['Estimated Price'], '~₱450,000 (Estimate) at ₱0.45 / R$');
});

test('each notice follows its own toggle, and nothing is added at all while the feature is off', () => {
  assert.deepEqual(Object.keys(byName(fields({ ...ON, showRegionalPricingDisclaimer: false }))), ['Estimated Price', 'Price Confirmation']);
  assert.deepEqual(Object.keys(byName(fields({ ...ON, requireStaffPriceConfirmation: false }))), ['Estimated Price', 'Regional Pricing']);
  assert.deepEqual(Object.keys(byName(fields({ ...ON, showRegionalPricingDisclaimer: false, requireStaffPriceConfirmation: false }))), ['Estimated Price']);
  assert.deepEqual(fields({ ...ON, enabled: false }), []);
  assert.deepEqual(fields(null), []);
});

test('fallback wording: zero rate, cold start, and an amount that cannot be used', () => {
  assert.equal(byName(fields({ ...ON, pricePerRobux: 0 }))['Estimated Price'], CONFIRM_BY_STAFF);
  assert.equal(byName(fields(ON, { ready: false }))['Estimated Price'], ESTIMATE_UNAVAILABLE);
  assert.equal(ESTIMATE_UNAVAILABLE, 'Estimate unavailable — staff will confirm price');
  assert.equal(byName(fields(ON, { amountText: 'lots' }))['Estimated Price'], ESTIMATE_UNAVAILABLE);
  assert.equal(byName(fields({ ...ON, pricePerRobux: 1e300 }))['Estimated Price'], ESTIMATE_UNAVAILABLE);
});

// ------------------------------------------------------------------ the bot's cache and its no-op guard

const loggerWith = () => { const seen = []; return { seen, logger: { ...silentLogger, info: (m, x) => seen.push([m, x]) } }; };

test('identical settings arriving again (a Worker restart, a rescan, a second sync) are a silent no-op; only a real difference is noted', () => {
  const { seen, logger } = loggerWith();
  const cache = createPricingCache({ logger });
  assert.deepEqual(cache.observe('g1', { inGamePurchases: ON }), { changed: false, initial: true });
  for (let i = 0; i < 3; i += 1) assert.deepEqual(cache.observe('g1', { inGamePurchases: structuredClone(ON) }), { changed: false, initial: false });
  assert.deepEqual(cache.observe('g1', { inGamePurchases: { ...ON, pricePerRobux: 0.45 } }), { changed: false, initial: false }, 'the same value is the same, however it was built');
  assert.deepEqual(seen, [], 'nothing logged for loading or for identical payloads');
  assert.equal(cache.observe('g1', { inGamePurchases: { ...ON, pricePerRobux: 0.5 } }).changed, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], 'in-game purchase settings changed');
});

test('every one of the four values counts as a difference, and a missing block means the defaults', () => {
  for (const patch of [{ enabled: false }, { pricePerRobux: 1 }, { showRegionalPricingDisclaimer: false }, { requireStaffPriceConfirmation: false }]) {
    const cache = createPricingCache({ logger: silentLogger });
    cache.observe('g', { inGamePurchases: ON });
    assert.equal(cache.observe('g', { inGamePurchases: { ...ON, ...patch } }).changed, true, JSON.stringify(patch));
  }
  const cache = createPricingCache({ logger: silentLogger });
  cache.observe('g', {});
  cache.hydrate([]);
  assert.deepEqual(cache.get('g'), { enabled: false, pricePerRobux: 0, showRegionalPricingDisclaimer: true, requireStaffPriceConfirmation: true, allowCustomGame: false, games: [] });
});

test('until the first full load finishes there are no cached settings to trust; afterwards reloading changes nothing', () => {
  const { seen, logger } = loggerWith();
  const cache = createPricingCache({ logger });
  assert.equal(cache.isReady(), false);
  assert.equal(cache.get('g1'), null);
  cache.hydrate([{ guildId: 'g1', config: { inGamePurchases: ON } }]);
  assert.equal(cache.isReady(), true);
  assert.deepEqual(cache.get('g1'), { ...ON, allowCustomGame: false, games: [] });
  cache.hydrate([{ guildId: 'g1', config: { inGamePurchases: ON } }]); // e.g. the bot reconnects and loads everything again
  assert.deepEqual(seen, []);
});

// ------------------------------------------------------------------ in a real ticket, through the real Worker

const ORDER = { roblox_username: 'Kuya_Jun', display_name: 'Jun', amount: '150', price: '68', remarks: 'thanks!' };
const OTHER = '600000000000000009';
const embedOf = (s, ticket) => s.discord.world.channels.get(ticket.channelId).msgs.get(ticket.messageId).embeds[0];
const fieldsOf = (s, ticket) => byName(embedOf(s, ticket).fields ?? []);

async function saveSettings(s, api, settings) {
  const cfg = await s.currentConfig(api);
  cfg.inGamePurchases = settings;
  const r = await api('PUT', `/api/guilds/${OWNED_GUILD}/shop`, { config: cfg });
  assert.equal(r.status, 200, r.text);
  await s.drain(); // the bot picks the change up through the normal sync
}
async function withShop(settings, fn) {
  const s = await startFullStack();
  try {
    const { api, panel } = await s.provision();
    if (settings) await saveSettings(s, api, settings);
    await fn(s, { api, panel });
  } finally { await s.stop(); }
}

test('a new ticket shows the frozen estimate, the rate used, the disclaimer and the confirmation notice; payment details are untouched', () => withShop(ON, async (s, { panel }) => {
  const { ticket } = await placeConfirmedOrder(s, { userId: CUSTOMER, fields: ORDER, channelId: panel.channelId });
  const f = fieldsOf(s, ticket);
  assert.equal(f['Estimated Price'], '~₱68 (Estimate) at ₱0.45 / R$');
  assert.equal(f['Regional Pricing'], REGIONAL_PRICING_DISCLAIMER);
  assert.equal(f['Price Confirmation'], STAFF_CONFIRMATION_NOTICE);
  assert.equal(f['Amount of Robux'], '150', 'the order details are still there');
}));

test('with the feature off (the default) tickets look exactly as before', () => withShop(null, async (s, { panel }) => {
  const { ticket } = await placeConfirmedOrder(s, { userId: CUSTOMER, fields: ORDER, channelId: panel.channelId });
  const names = Object.keys(fieldsOf(s, ticket));
  assert.ok(!names.some((n) => /Estimated Price|Regional Pricing|Price Confirmation/.test(n)), names.join(', '));
}));

test('a later rate change never alters a ticket that is already open, even after the ticket is updated; new tickets use the new rate', () => withShop(ON, async (s, { api, panel }) => {
  const { ticket } = await placeConfirmedOrder(s, { userId: CUSTOMER, fields: ORDER, channelId: panel.channelId });
  await saveSettings(s, api, { ...ON, pricePerRobux: 1 });
  await advance(s, ticket, 'proof'); // the control message is rewritten at every step
  assert.equal(fieldsOf(s, ticket)['Estimated Price'], '~₱68 (Estimate) at ₱0.45 / R$');
  const second = await placeConfirmedOrder(s, { userId: OTHER, fields: ORDER, channelId: panel.channelId });
  assert.equal(fieldsOf(s, second.ticket)['Estimated Price'], '~₱150 (Estimate) at ₱1.00 / R$');
}));

test('the frozen estimate survives a bot restart', () => withShop(ON, async (s, { panel }) => {
  const { ticket } = await placeConfirmedOrder(s, { userId: CUSTOMER, fields: ORDER, channelId: panel.channelId });
  const { bot } = await s.restartBot();
  await bot.loadShops();
  await bot.tickets.recover();
  const back = [...bot.runtime.tickets.values()].find((t) => t.channelId === ticket.channelId);
  assert.ok(back, 'the ticket was recovered');
  assert.ok(back.embedBase.fields.some((x) => x.name === 'Estimated Price' && x.value === '~₱68 (Estimate) at ₱0.45 / R$'));
}));

test('a ticket opened before the bot has finished loading says the estimate is unavailable, and the notices still follow the settings', () => withShop(ON, async (s, { panel }) => {
  const { bot } = await s.restartBot(); // a fresh bot that has not loaded its shops yet
  assert.equal(bot.tickets.pricing.isReady(), false);
  const { ticket } = await placeConfirmedOrder(s, { userId: CUSTOMER, fields: ORDER, channelId: panel.channelId });
  const f = fieldsOf(s, ticket);
  assert.equal(f['Estimated Price'], ESTIMATE_UNAVAILABLE);
  assert.equal(f['Price Confirmation'], STAFF_CONFIRMATION_NOTICE);
}));

test('syncs with unchanged settings are no-ops at the app level; a real change is seen exactly once', () => withShop(ON, async (s, { api }) => {
  const seen = [];
  const real = s.bot.tickets.pricing.observe;
  s.bot.tickets.pricing.observe = (g, c) => { const r = real(g, c); seen.push(r); return r; };
  await saveSettings(s, api, ON);
  await saveSettings(s, api, structuredClone(ON));
  assert.ok(seen.length >= 2, 'the bot did receive the syncs');
  assert.ok(seen.every((r) => r.changed === false), JSON.stringify(seen));
  await saveSettings(s, api, { ...ON, pricePerRobux: 0.5 });
  assert.equal(seen.filter((r) => r.changed).length, 1);
}));

test('transaction records stay IDs and times only: no price, estimate or rate is ever stored', () => withShop(ON, async (s, { panel }) => {
  const { ticket } = await placeConfirmedOrder(s, { userId: CUSTOMER, fields: ORDER, channelId: panel.channelId });
  await cancelOrder(s, ticket, { userId: STAFF, roleIds: [ROLE_OK] });
  const cols = s.fake.db.prepare('PRAGMA table_info(transactions)').all().map((c) => c.name);
  assert.ok(!cols.some((c) => /price|estimate|rate|robux|amount/i.test(c)), cols.join(', '));
  const rows = JSON.stringify(s.fake.db.prepare('SELECT * FROM transactions').all());
  assert.ok(!/68|0\.45|Estimate/.test(rows.replace(/TRX-[A-Z2-7]+|\d{4}-\d\d-\d\dT[\d:.]+Z|\d{17,19}/g, '')), rows);
}));
