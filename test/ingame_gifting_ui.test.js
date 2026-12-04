// Settings page: the In-Game Gifting game manager (automatic fetch with manual fallback, manual add/edit/remove, dirty tracking).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findAll, installFakeDom, textOf } from './helpers/fakeDom.js';

const dom = installFakeDom();
const { renderSettings } = await import('../dashboard/src/pages/settings.js');

const GUILD = { id: '111111111111111111', name: 'Kai Shop', registered: true, owner: true, scopes: ['view', 'settings.edit'] };
const baseConfig = () => ({ version: 1, shopName: 'Kuya Jun Robux', description: '', ticket: { maxOpenPerUser: 1, closeAction: 'delete', closeDelaySeconds: 30, staffRoleIds: [] }, paymentMethods: [], services: [], panel: null });
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, headers: { get: () => null } });
const fire = (el, type, event = {}) => { for (const fn of el.listeners[type] ?? []) fn({ target: el, ...event }); };
const all = (root, pred) => findAll(root, pred);
const byId = (root, id) => all(root, (n) => n.attrs?.id === id)[0];
const rows = (root) => all(root, (n) => n.attrs?.['data-game']);
const type = (root, id, value) => { const el = byId(root, id); el.value = value; fire(el, 'input', { target: { value } }); };
const flush = () => new Promise((r) => setImmediate(r));

async function open({ config = baseConfig(), lookup = () => reply(404, { error: 'game_not_found', message: 'No Roblox game was found for that Place ID. Enter the game details by hand.' }) } = {}) {
  const real = globalThis.fetch; const puts = []; const lookups = [];
  globalThis.fetch = async (path, init) => {
    if (init.method === 'GET' && path.startsWith('/api/roblox/game')) { lookups.push(path); return lookup(path); }
    if (init.method === 'GET' && path.endsWith('/shop')) return reply(200, { config: structuredClone(config) });
    if (init.method === 'PUT') { const body = JSON.parse(init.body); puts.push(body); return reply(200, { config: body.config }); }
    return reply(200, { tasks: [] });
  };
  const root = new (dom.constructor)('page');
  await renderSettings({ me: { user: { id: '1', name: 'Kai' }, guilds: [GUILD] } }, root, GUILD);
  return { root, puts, lookups, close: () => { globalThis.fetch = real; }, click: async (id) => { fire(byId(root, id), 'click'); await flush(); await flush(); } };
}
const run = async (opts, fn) => { const p = await open(opts); try { await fn(p); } finally { p.close(); } };

test('a failed automatic fetch shows a clear notice, keeps what was typed, fills the Place ID, and manual entry still works', () => run({}, async (p) => {
  type(p.root, 'gift-fetch-query', 'https://www.roblox.com/games/920587237/Adopt-Me');
  await p.click('gift-fetch');
  assert.match(textOf(p.root), /No Roblox game was found.*add it by hand below/);
  assert.equal(byId(p.root, 'gift-fetch-query').value, 'https://www.roblox.com/games/920587237/Adopt-Me', 'the link stays');
  assert.equal(byId(p.root, 'gift-place').value, '920587237', 'handed over to the manual fields');
  assert.equal(rows(p.root).length, 0);
  type(p.root, 'gift-name', 'Adopt Me!');
  await p.click('gift-add');
  assert.equal(rows(p.root).length, 1);
  const row = rows(p.root)[0];
  assert.match(textOf(row), /Adopt Me!/);
  assert.match(textOf(row), /Place 920587237/);
  assert.match(textOf(row), /Manual/);
}));

test('a successful fetch adds the game with its name, Place ID and picture, tagged Auto, and saving sends it', () => run({ lookup: () => reply(200, { placeId: '920587237', universeId: '1', name: 'Adopt Me!', iconUrl: 'https://tr.rbxcdn.com/a.png' }) }, async (p) => {
  type(p.root, 'gift-fetch-query', '920587237');
  await p.click('gift-fetch');
  assert.match(p.lookups[0], /^\/api\/roblox\/game\?query=920587237$/);
  const row = rows(p.root)[0];
  assert.match(textOf(row), /Auto/);
  assert.equal(all(row, (n) => n.tag === 'img')[0].attrs.src, 'https://tr.rbxcdn.com/a.png');
  assert.equal(Boolean(byId(p.root, 'discard-settings').disabled), false, 'the page knows there are unsaved changes');
  await p.click('save-settings');
  const [g] = p.puts[0].config.inGamePurchases.games;
  assert.deepEqual([g.name, g.placeId, g.iconUrl, g.source], ['Adopt Me!', '920587237', 'https://tr.rbxcdn.com/a.png', 'auto']);
  assert.match(g.id, /^game_[a-z0-9]{8}$/);
}));

test('manual entry checks its fields, and games can be edited and removed', () => run({}, async (p) => {
  await p.click('gift-add');
  assert.match(textOf(p.root), /Game name is required/);
  type(p.root, 'gift-name', 'My Game'); type(p.root, 'gift-icon', 'javascript:alert(1)');
  await p.click('gift-add');
  assert.match(textOf(p.root), /Icon URL must be a valid http or https link/);
  type(p.root, 'gift-icon', '');
  await p.click('gift-add');
  assert.equal(rows(p.root).length, 1);
  fire(all(rows(p.root)[0], (n) => n.attrs?.['data-action'] === 'edit-game')[0], 'click');
  assert.equal(byId(p.root, 'gift-name').value, 'My Game');
  type(p.root, 'gift-name', 'Renamed'); type(p.root, 'gift-place', 'https://www.roblox.com/games/555/x');
  await p.click('gift-add');
  assert.match(textOf(rows(p.root)[0]), /Renamed/);
  assert.match(textOf(rows(p.root)[0]), /Place 555/);
  fire(all(rows(p.root)[0], (n) => n.attrs?.['data-action'] === 'remove-game')[0], 'click');
  assert.equal(rows(p.root).length, 0);
}));

test('saved games load into the list, and Discard Changes puts back exactly what was saved', () => run({ config: { ...baseConfig(), inGamePurchases: { enabled: true, pricePerRobux: 0.45, allowCustomGame: true, games: [{ id: 'game_aaa', name: 'Blox Fruits', source: 'manual' }] } } }, async (p) => {
  assert.equal(rows(p.root).length, 1);
  fire(all(rows(p.root)[0], (n) => n.attrs?.['data-action'] === 'remove-game')[0], 'click');
  assert.equal(Boolean(byId(p.root, 'discard-settings').disabled), false);
  fire(byId(p.root, 'discard-settings'), 'click');
  assert.equal(rows(p.root).length, 1);
}));
