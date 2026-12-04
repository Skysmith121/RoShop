import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byClass, findAll, installFakeDom, textOf } from './helpers/fakeDom.js';

const dom = installFakeDom();
const { renderSettings } = await import('../dashboard/src/pages/settings.js');

const GUILD = { id: '111111111111111111', name: 'Kai Shop', registered: true, owner: true, scopes: ['view', 'settings.edit'] };
const baseConfig = () => ({
  version: 1, shopName: 'Kuya Jun Robux', description: 'Fast and trusted',
  ticket: { maxOpenPerUser: 1, closeAction: 'delete', closeDelaySeconds: 30, staffRoleIds: [] },
  paymentMethods: [{ id: 'gcash', label: 'GCash', instructions: 'Send to 0917', enabled: true }], services: [], panel: null,
});
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, headers: { get: () => null } });
const fire = (el, type, event = {}) => { for (const fn of el.listeners[type] ?? []) fn({ target: el, ...event }); };
const all = (root, pred) => findAll(root, pred);
const byId = (root, id) => all(root, (n) => n.attrs?.id === id)[0];
const card = (root, key) => all(root, (n) => n.attrs?.['data-card'] === key)[0];
const labelled = (root, text) => all(root, (n) => n.tag === 'label' && n.textContent.includes(text))[0];
const inputOf = (label) => all(label, (n) => n.tag === 'input')[0];
const flush = () => new Promise((r) => setImmediate(r));

/** Opens the Settings page against a scripted dashboard server and returns handles to drive it. */
async function open({ config = baseConfig(), putReply = null, guild = GUILD } = {}) {
  const real = globalThis.fetch; const puts = [];
  globalThis.fetch = async (path, init) => {
    if (init.method === 'GET' && path.endsWith('/shop')) return reply(200, { config: structuredClone(config) });
    if (init.method === 'PUT') { const body = JSON.parse(init.body); puts.push(body); return putReply ? putReply(body) : reply(200, { config: body.config, panelUpdateQueued: false }); }
    return reply(200, { tasks: [] }); // the sync tracker's lookup
  };
  const root = new (dom.constructor)('page');
  await renderSettings({ me: { user: { id: '1', name: 'Kai' }, guilds: [guild] } }, root, guild);
  return { root, puts, close: () => { globalThis.fetch = real; }, save: async () => { fire(byId(root, 'save-settings'), 'click'); await flush(); await flush(); } };
}
const run = async (opts, fn) => { const p = await open(opts); try { await fn(p); } finally { p.close(); } };

// ------------------------------------------------------------------ the remake

test('five collapsible category cards, in order; Shop starts open and the rest closed', () => run({}, async ({ root }) => {
  const cards = byClass(root, 'set-card');
  assert.deepEqual(cards.map((c) => textOf(byClass(c, 'set-title')[0])), ['Shop', 'Staff', 'Tickets', 'In-Game Purchases', 'Payment Methods']);
  assert.deepEqual(cards.map((c) => c.tag), Array(5).fill('details'));
  assert.deepEqual(cards.map((c) => 'open' in c.attrs || c.open === true), [true, false, false, false, false]);
  for (const c of cards) assert.equal(all(c, (n) => n.tag === 'summary').length, 1, 'every card has a header that stays visible');
}));

test('one action bar at the bottom holds Discard Changes and Save Settings, and there are no other save buttons', () => run({}, async ({ root }) => {
  const bars = byClass(root, 'action-bar');
  assert.equal(bars.length, 1);
  const page = byClass(root, 'stack')[0];
  assert.equal(page.children.at(-1), bars[0], 'it is the last thing on the page');
  assert.deepEqual(all(bars[0], (n) => n.tag === 'button').map(textOf), ['Discard Changes', 'Save Settings']);
  assert.equal(all(root, (n) => n.tag === 'button' && /^Save/.test(textOf(n))).length, 1);
  assert.equal(Boolean(byId(root, 'discard-settings').disabled), true, 'nothing to discard yet');
}));

test('everything the old page had is still there: shop, staff, tickets and payment methods', () => run({}, async ({ root }) => {
  assert.equal(byId(root, 'cfg-name').value, 'Kuya Jun Robux');
  assert.equal(all(card(root, 'shop'), (n) => n.tag === 'textarea').length, 1);
  assert.match(textOf(card(root, 'staff')), /chosen by the server owner on the Access page/);
  assert.ok(all(card(root, 'staff'), (n) => n.tag === 'a' && n.attrs.href.endsWith('/access')).length === 1, 'Open Access for the owner');
  assert.equal(all(card(root, 'tickets'), (n) => n.tag === 'select').length, 2);
  assert.equal(all(card(root, 'tickets'), (n) => n.tag === 'input').length, 1);
  assert.match(textOf(card(root, 'payments')), /GCash|Payment instructions/);
  assert.ok(!byId(root, 'add-method').disabled);
}));

test('Open Access is only for the owner', () => run({ guild: { ...GUILD, owner: false } }, async ({ root }) => {
  assert.equal(all(card(root, 'staff'), (n) => n.tag === 'a').length, 0);
}));

test('payment methods can still be added (up to 10), and adding one counts as an unsaved change', () => run({}, async ({ root }) => {
  fire(byId(root, 'add-method'), 'click');
  assert.match(textOf(card(root, 'payments')), /2 of 10/);
  assert.equal(Boolean(byId(root, 'discard-settings').disabled), false);
  assert.match(textOf(byClass(root, 'bar-hint')[0]), /unsaved changes/);
}));

test('which cards are open is remembered while the page redraws', () => run({}, async ({ root }) => {
  fire(card(root, 'tickets'), 'toggle', { target: { open: true } });
  fire(labelled(root, 'Enable in-game purchases').children[0], 'change', { target: { checked: true } }); // redraws the page
  assert.ok(card(root, 'tickets').open === true || 'open' in card(root, 'tickets').attrs, 'Tickets stays open');
}));

// ------------------------------------------------------------------ In-Game Purchases

test('older shops start with in-game purchases off, the disclaimer on and staff confirmation on', () => run({}, async ({ root }) => {
  const c = card(root, 'in-game');
  assert.equal(Boolean(inputOf(labelled(c, 'Enable in-game purchases')).checked), false);
  assert.equal(Boolean(inputOf(labelled(c, 'Show Regional Pricing Disclaimer')).checked), true);
  assert.equal(Boolean(inputOf(labelled(c, 'Require Staff Price Confirmation')).checked), true);
  assert.equal(byId(root, 'cfg-rate').value, 0);
  assert.match(textOf(byClass(c, 'pill')[0]), /Off/);
}));

test('the card has the calculator, both toggles with their descriptions, and the Dynamic Regional Pricing note', () => run({}, async ({ root }) => {
  const t = textOf(card(root, 'in-game'));
  for (const s of ['Gamepass Price Calculator', 'Price per Robux', '₱', '/ R$', 'Inform customers that prices may vary based on their region.',
    'Staff must confirm the final price before processing the order.', 'Dynamic Regional Pricing', 'estimate', 'Staff confirm the final price']) assert.ok(t.includes(s), s);
  const rate = byId(root, 'cfg-rate');
  assert.equal(rate.attrs.min, '0');
  assert.equal(rate.attrs.step, 'any');
  assert.equal(rate.attrs.max, undefined, 'no upper limit on the rate');
}));

test('turning the master switch on or off updates the card and counts as a change', () => run({}, async ({ root }) => {
  fire(inputOf(labelled(root, 'Enable in-game purchases')), 'change', { target: { checked: true } });
  assert.match(textOf(byClass(card(root, 'in-game'), 'pill')[0]), /On/);
  assert.equal(Boolean(byId(root, 'discard-settings').disabled), false);
}));

test('saving sends the whole configuration, with the rate as a number, through the existing shop save', () => run({}, async (p) => {
  fire(inputOf(labelled(p.root, 'Enable in-game purchases')), 'change', { target: { checked: true } });
  fire(byId(p.root, 'cfg-rate'), 'input', { target: { value: '0.45' } });
  fire(inputOf(labelled(p.root, 'Show Regional Pricing Disclaimer')), 'change', { target: { checked: false } });
  fire(byId(p.root, 'cfg-name'), 'input', { target: { value: 'Renamed' } });
  await p.save();
  assert.equal(p.puts.length, 1);
  const sent = p.puts[0].config;
  assert.deepEqual(sent.inGamePurchases, { enabled: true, pricePerRobux: 0.45, showRegionalPricingDisclaimer: false, requireStaffPriceConfirmation: true, allowCustomGame: false, games: [] });
  assert.equal(sent.shopName, 'Renamed');
  assert.equal(sent.paymentMethods.length, 1, 'the rest of the settings travel with it');
  assert.match(textOf(byClass(p.root, 'bar-hint')[0]), /All changes saved/);
  assert.equal(Boolean(byId(p.root, 'discard-settings').disabled), true);
}));

test('any rate is accepted by the form: empty means 0, huge values are sent as they are', () => run({}, async (p) => {
  fire(byId(p.root, 'cfg-rate'), 'input', { target: { value: '1e300' } });
  await p.save();
  assert.equal(p.puts[0].config.inGamePurchases.pricePerRobux, 1e300);
  fire(byId(p.root, 'cfg-rate'), 'input', { target: { value: '' } });
  await p.save();
  assert.equal(p.puts[1].config.inGamePurchases.pricePerRobux, 0);
}));

// ------------------------------------------------------------------ Discard and failed saves

test('Discard Changes puts back exactly what was last saved, including the in-game settings', () => run({}, async (p) => {
  fire(inputOf(labelled(p.root, 'Enable in-game purchases')), 'change', { target: { checked: true } });
  fire(byId(p.root, 'cfg-rate'), 'input', { target: { value: '9' } });
  fire(byId(p.root, 'cfg-name'), 'input', { target: { value: 'Oops' } });
  fire(byId(p.root, 'discard-settings'), 'click');
  assert.equal(byId(p.root, 'cfg-name').value, 'Kuya Jun Robux');
  assert.equal(byId(p.root, 'cfg-rate').value, 0);
  assert.equal(Boolean(inputOf(labelled(p.root, 'Enable in-game purchases')).checked), false);
  assert.equal(Boolean(byId(p.root, 'discard-settings').disabled), true);
  assert.equal(p.puts.length, 0, 'nothing was sent');
}));

test('a refused save explains why, keeps the edits, and does not pretend they were saved', () => run({ putReply: () => reply(400, { error: 'invalid_config', message: 'Please fix the highlighted fields.', details: [{ path: 'inGamePurchases.pricePerRobux', message: 'Price per Robux must be a number that is 0 or more.' }] }) }, async (p) => {
  fire(byId(p.root, 'cfg-rate'), 'input', { target: { value: '-5' } });
  await p.save();
  assert.equal(p.puts[0].config.inGamePurchases.pricePerRobux, -5);
  assert.ok(textOf(p.root).includes('0 or more') || textOf(p.root).includes('fix the highlighted'), 'the reason is shown');
  await p.save();
  assert.equal(p.puts[1].config.inGamePurchases.pricePerRobux, -5, 'the edit is still there to fix, not lost');
  assert.equal(Boolean(byId(p.root, 'discard-settings').disabled), false);
}));
