// In-Game Gifting: Roblox place-ID parsing, the Worker's game lookup (success and safe failure), validateShopConfig for the
// game list, the buyer's order flow, and the December theme's date logic. Simulation on fakes: nothing here calls Roblox.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createUi } from '../bot/discord/ui.js';
import { christmasState } from '../dashboard/src/components/christmas.js';
import { normalizeGame, normalizeInGamePurchases, parsePlaceId } from '../shared/inGamePurchases.js';
import { createDefaultConfig, validateShopConfig } from '../shared/validation.js';
import { createRobloxGameLookup } from '../worker/roblox.js';
import { createFakeDjs } from './helpers/fakeDiscord.js';
import { CUSTOMER, OWNED_GUILD, startFullStack } from './helpers/fullStack.js';
import { OWNER, makeWorker, seedShop } from './helpers/workerHarness.js';

// ------------------------------------------------------------------ place ID parsing
test('a place ID is read from digits or a roblox.com games link; anything else is refused', () => {
  for (const [raw, want] of [['920587237', '920587237'], [' 920587237 ', '920587237'], [920587237, '920587237'], ['https://www.roblox.com/games/920587237/Adopt-Me', '920587237'],
    ['https://www.roblox.com/games/920587237', '920587237'], ['roblox.com/games/920587237/x?privateServerLinkCode=1', '920587237'], ['https://www.roblox.com/es/games/920587237/x', '920587237']]) assert.equal(parsePlaceId(raw), want, String(raw));
  for (const bad of ['', 'abc', '0', '-5', '1.5', '12 34', null, undefined, {}, 1.5, '0123', '99999999999999999', 'https://evil.com/games/123', 'https://roblox.com.evil.com/games/123',
    'https://www.roblox.com/users/123/profile', 'javascript:alert(1)', 'https://www.roblox.com/games/abc']) assert.equal(parsePlaceId(bad), null, String(bad));
});

// ------------------------------------------------------------------ the Worker's game lookup
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function fakeRoblox(overrides = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), signal: init?.signal });
    for (const [prefix, answer] of Object.entries(overrides)) if (String(url).startsWith(prefix)) return typeof answer === 'function' ? answer() : answer;
    if (url.startsWith('https://apis.roblox.com/universes/v1/places/920587237/universe')) return json(200, { universeId: 383310974 });
    if (url.startsWith('https://games.roblox.com/v1/games?universeIds=383310974')) return json(200, { data: [{ id: 383310974, name: 'Adopt Me!', rootPlaceId: 920587237 }] });
    if (url.startsWith('https://thumbnails.roblox.com/v1/games/icons?universeIds=383310974')) return json(200, { data: [{ targetId: 383310974, state: 'Completed', imageUrl: 'https://tr.rbxcdn.com/abc/150/150/Image/Png' }] });
    return json(404, {});
  };
  return { calls, lookup: createRobloxGameLookup({ fetchImpl }).lookup };
}
const failure = async (p) => p.then(() => assert.fail('expected an error'), (e) => ({ status: e.status, code: e.code }));

test('a place ID or link is looked up and comes back as { placeId, universeId, name, iconUrl }, using the three Roblox endpoints and a timeout', async () => {
  const r = fakeRoblox();
  const want = { placeId: '920587237', universeId: '383310974', name: 'Adopt Me!', iconUrl: 'https://tr.rbxcdn.com/abc/150/150/Image/Png' };
  assert.deepEqual(await r.lookup('920587237'), want);
  assert.deepEqual(await r.lookup('https://www.roblox.com/games/920587237/Adopt-Me'), want);
  assert.deepEqual(r.calls.slice(0, 3).map((c) => new URL(c.url).host).sort(), ['apis.roblox.com', 'games.roblox.com', 'thumbnails.roblox.com']);
  assert.match(r.calls[2].url, /returnPolicy=PlaceHolder&size=150x150&format=Png&isCircular=false/);
  assert.ok(r.calls.every((c) => c.signal instanceof AbortSignal), 'every call has a timeout signal');
});

test('malformed input is a 400 and never reaches Roblox', async () => {
  const r = fakeRoblox();
  for (const bad of ['', 'abc', '-1', 'https://evil.com/games/1', undefined]) assert.deepEqual(await failure(r.lookup(bad)), { status: 400, code: 'invalid_place' });
  assert.equal(r.calls.length, 0);
});

test('an unknown game is a 404; Roblox being down, slow or rate limiting is a 502; a missing picture is not an error', async () => {
  assert.deepEqual(await failure(fakeRoblox().lookup('1234')), { status: 404, code: 'game_not_found' });
  assert.deepEqual(await failure(fakeRoblox({ 'https://games.roblox.com': json(200, { data: [] }) }).lookup('920587237')), { status: 404, code: 'game_not_found' });
  assert.deepEqual(await failure(fakeRoblox({ 'https://apis.roblox.com': json(200, {}) }).lookup('920587237')), { status: 404, code: 'game_not_found' });
  assert.deepEqual(await failure(fakeRoblox({ 'https://apis.roblox.com': json(500, {}) }).lookup('920587237')), { status: 502, code: 'roblox_unavailable' });
  assert.deepEqual(await failure(fakeRoblox({ 'https://apis.roblox.com': json(429, {}) }).lookup('920587237')), { status: 502, code: 'roblox_unavailable' });
  assert.deepEqual(await failure(fakeRoblox({ 'https://apis.roblox.com': () => { throw new DOMException('timed out', 'TimeoutError'); } }).lookup('920587237')), { status: 502, code: 'roblox_unavailable' });
  assert.deepEqual(await failure(fakeRoblox({ 'https://games.roblox.com': new Response('<html>', { status: 200 }) }).lookup('920587237')), { status: 502, code: 'roblox_unavailable' });
  assert.equal((await fakeRoblox({ 'https://thumbnails.roblox.com': json(500, {}) }).lookup('920587237')).iconUrl, null, 'thumbnail trouble leaves the icon empty');
  assert.equal((await fakeRoblox({ 'https://thumbnails.roblox.com': json(200, { data: [{ imageUrl: 'javascript:alert(1)' }] }) }).lookup('920587237')).iconUrl, null);
});

test('the dashboard endpoint needs a login, answers with the normalized game, and fails with structured errors', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const real = globalThis.fetch;
  const r = fakeRoblox();
  globalThis.fetch = (url, init) => (/roblox\.com/.test(String(url)) ? Promise.resolve(r.calls.push({}) && fakeRobloxFetch(url)) : real(url, init));
  function fakeRobloxFetch(url) {
    if (String(url).includes('/universe')) return json(200, { universeId: 5 });
    if (String(url).startsWith('https://games.roblox.com')) return json(200, { data: [{ name: 'Blox Fruits' }] });
    return json(200, { data: [{ imageUrl: 'https://tr.rbxcdn.com/x.png' }] });
  }
  try {
    const anon = await w.send('GET', '/api/roblox/game?query=1');
    assert.equal(anon.status, 401);
    const session = await w.login(OWNER);
    const ok = await w.api('GET', '/api/roblox/game?query=https%3A%2F%2Fwww.roblox.com%2Fgames%2F2753915549%2FBlox-Fruits', { session });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { placeId: '2753915549', universeId: '5', name: 'Blox Fruits', iconUrl: 'https://tr.rbxcdn.com/x.png' });
    const bad = await w.api('GET', '/api/roblox/game?query=nope', { session });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'invalid_place');
    globalThis.fetch = (url) => (/roblox\.com/.test(String(url)) ? Promise.reject(new Error('offline')) : real(url));
    const down = await w.api('GET', '/api/roblox/game?query=123', { session });
    assert.equal(down.status, 502);
    assert.equal(down.json.error, 'roblox_unavailable');
  } finally { globalThis.fetch = real; }
});

// ------------------------------------------------------------------ validateShopConfig: inGamePurchases games
const base = () => structuredClone(createDefaultConfig({ shopName: 'Kuya Jun Robux', description: 'x' }));
const check = (ig, previous = null) => { const c = base(); c.inGamePurchases = ig; return validateShopConfig(c, previous ?? c); };
const paths = (r) => r.errors.map((e) => e.path);
const AUTO = { id: 'game_auto1', name: 'Adopt Me!', placeId: '920587237', iconUrl: 'https://tr.rbxcdn.com/a.png', source: 'auto' };
const MANUAL = { id: 'game_man1', name: 'My Game', source: 'manual' };

test('new shops start with no games and custom games off', () => {
  const d = createDefaultConfig({ shopName: 'A' }).inGamePurchases;
  assert.deepEqual([d.allowCustomGame, d.games], [false, []]);
  assert.notEqual(d.games, createDefaultConfig({ shopName: 'A' }).inGamePurchases.games, 'each shop gets its own list');
});

test('automatic and manual games are stored in exactly the same shape; optional parts are simply absent', () => {
  const r = check({ enabled: true, pricePerRobux: 0.45, allowCustomGame: true, games: [AUTO, MANUAL, { name: '  Spaced   ', placeId: 123456, source: 'manual' }] });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const [a, m, n] = r.value.inGamePurchases.games;
  assert.deepEqual(a, AUTO);
  assert.deepEqual(m, MANUAL);
  assert.deepEqual(Object.keys(a), ['id', 'name', 'placeId', 'iconUrl', 'source']);
  assert.deepEqual(Object.keys(m), ['id', 'name', 'source']);
  assert.match(n.id, /^game_[a-z2-7]{8}$/, 'an ID is made when missing');
  assert.deepEqual([n.name, n.placeId], ['Spaced', '123456'], 'name trimmed, numeric place ID stored as text');
  assert.equal(r.value.inGamePurchases.allowCustomGame, true);
});

test('bad games are refused with a path for each problem: empty name, bad place ID, javascript: or invalid icon links, unknown source, duplicates', () => {
  const bad = (g) => paths(check({ games: [g] }));
  assert.deepEqual(bad({ id: 'g1', name: '   ' }), ['inGamePurchases.games[0].name']);
  assert.deepEqual(bad({ id: 'g1', name: 'x'.repeat(81) }), ['inGamePurchases.games[0].name']);
  for (const placeId of ['abc', '12.5', '-3', '0', true, 1.5]) assert.deepEqual(bad({ id: 'g1', name: 'A', placeId }), ['inGamePurchases.games[0].placeId'], String(placeId));
  for (const iconUrl of ['javascript:alert(1)', 'data:image/png;base64,AAAA', 'ftp://x/y.png', 'not a url', 'https://']) assert.deepEqual(bad({ id: 'g1', name: 'A', iconUrl }), ['inGamePurchases.games[0].iconUrl'], iconUrl);
  assert.deepEqual(bad({ id: 'g1', name: 'A', source: 'robot' }), ['inGamePurchases.games[0].source']);
  assert.deepEqual(bad({ id: 'custom', name: 'A' }), ['inGamePurchases.games[0].id'], '"custom" is reserved for the buyer-typed game');
  assert.deepEqual(paths(check({ games: [AUTO, { ...MANUAL, id: AUTO.id }] })), ['inGamePurchases.games[1].id']);
  assert.deepEqual(paths(check({ games: [AUTO, { ...MANUAL, placeId: AUTO.placeId }] })), ['inGamePurchases.games[1].placeId']);
  assert.deepEqual(paths(check({ games: 'nope' })), ['inGamePurchases.games']);
  assert.deepEqual(paths(check({ allowCustomGame: 'yes' })), ['inGamePurchases.allowCustomGame']);
  assert.equal(normalizeGame({ id: 'g1', name: 'A', iconUrl: 'http://example.com/a.png' }).ok, true, 'plain http is allowed');
});

test('at most 25 games; a request without a games key keeps the saved games and custom setting', () => {
  const many = (n) => Array.from({ length: n }, (_, i) => ({ id: `game_${i}`, name: `G${i}`, placeId: String(1000 + i), source: 'manual' }));
  assert.equal(check({ games: many(25) }).ok, true);
  assert.deepEqual(paths(check({ games: many(26) })), ['inGamePurchases.games']);
  const prev = base(); prev.inGamePurchases = { ...prev.inGamePurchases, enabled: true, allowCustomGame: true, games: [AUTO] };
  const keep = validateShopConfig({ ...base(), inGamePurchases: { pricePerRobux: 0.75 } }, prev);
  assert.equal(keep.ok, true);
  assert.deepEqual(keep.value.inGamePurchases.games, [AUTO]);
  assert.equal(keep.value.inGamePurchases.allowCustomGame, true);
  assert.deepEqual(validateShopConfig({ ...base(), inGamePurchases: { games: [] } }, prev).value.inGamePurchases.games, [], 'an empty list clears them');
  assert.deepEqual(normalizeInGamePurchases({ games: [AUTO, { name: '' }, { id: 'javascript', name: 'x', iconUrl: 'javascript:1' }] }).games, [AUTO], 'stored junk is dropped, never thrown on');
});

// ------------------------------------------------------------------ the buyer's order flow, through the real Worker and bot
const GAMES = [AUTO, { id: 'game_man1', name: 'Blox Fruits', source: 'manual' }];
const draftIdOf = (i) => i.calls.filter(([k]) => k === 'editReply').map(([, p]) => p).findLast((p) => p.components?.length)?.components?.[0]?.toJSON?.().components[0].custom_id.split(':').pop();
const embedOf = (s, ticket) => s.discord.world.channels.get(ticket.channelId).msgs.get(ticket.messageId).embeds[0];
const fieldMap = (embed) => Object.fromEntries((embed.fields ?? []).map((f) => [f.name, f.value]));
const say = (i) => i.calls.map(([, p]) => p?.content ?? '').join(' | ');

async function withShop(settings, fn) {
  const s = await startFullStack();
  try {
    const { api, panel } = await s.provision();
    const cfg = await s.currentConfig(api);
    cfg.inGamePurchases = settings;
    const r = await api('PUT', `/api/guilds/${OWNED_GUILD}/shop`, { config: cfg });
    assert.equal(r.status, 200, r.text);
    await s.drain();
    await fn(s, { api, panel, config: r.json.config });
  } finally { await s.stop(); }
}
const SETTINGS = { enabled: true, pricePerRobux: 0.45, allowCustomGame: true, games: GAMES };
const press = (s, panel, customId, kind, extra = {}) => { const i = s.discord.interaction({ kind, userId: CUSTOMER, customId, channelId: panel.channelId, ...extra }); return s.bot.onInteraction(i).then(() => i); };

test('the panel offers In-Game Gifting only while it is on', async () => {
  const ui = createUi(createFakeDjs());
  const cfg = { ...base(), inGamePurchases: { ...SETTINGS } };
  const options = (config) => ui.panelMessage(config).components[0].toJSON().components[0].options?.map((o) => o.value) ?? [];
  assert.deepEqual(options(cfg), ['robux_plus', 'ingame_gifting']);
  assert.deepEqual(ui.panelMessage({ ...cfg, inGamePurchases: { ...SETTINGS, enabled: false } }).components[0].toJSON().components[0].custom_id, 'rs:order:robux_plus', 'one service: just the button');
});

test('buyer picks a configured game, fills in the item and Robux amount, sees the whole-number price, and the ticket shows game, Place ID and item', () => withShop(SETTINGS, async (s, { panel }) => {
  const start = await press(s, panel, 'rs:svc', 'select', { values: ['ingame_gifting'] });
  const picker = start.calls.find(([k]) => k === 'reply')[1];
  const menu = picker.components[0].toJSON().components[0];
  assert.equal(menu.custom_id, 'rs:game');
  assert.deepEqual(menu.options.map((o) => o.value), ['game_auto1', 'game_man1', 'custom']);

  const pick = await press(s, panel, 'rs:game', 'select', { values: ['game_auto1'] });
  const modal = pick.calls.find(([k]) => k === 'showModal')[1];
  assert.equal(modal.custom_id, 'rs:modal:ingame_gifting:game_auto1');
  assert.deepEqual(modal.components.map((c) => c.components[0].custom_id), ['roblox_username', 'item_name', 'amount', 'remarks']);

  const submit = s.discord.interaction({ kind: 'modal', userId: CUSTOMER, customId: modal.custom_id, channelId: panel.channelId, fields: { roblox_username: 'Kuya_Jun', item_name: 'VIP Gamepass', amount: '150', remarks: '' } });
  await s.bot.onInteraction(submit);
  const card = submit.calls.filter(([k]) => k === 'editReply').map(([, p]) => p).at(-1).embeds[0].toJSON();
  assert.equal(fieldMap(card)['Estimated Price'], '~₱68 (Estimate) at ₱0.45 / R$', 'the whole-number price is shown before the order exists');
  assert.equal(s.bot.runtime.tickets.size, 0, 'nothing is ordered until the buyer confirms');

  await s.bot.onInteraction(s.discord.interaction({ kind: 'button', userId: CUSTOMER, customId: `rs:c:ok:${draftIdOf(submit)}` }));
  const ticket = [...s.bot.runtime.tickets.values()].find((t) => t.customerId === CUSTOMER);
  assert.ok(ticket, 'the ticket was created');
  assert.equal(ticket.serviceId, 'ingame_gifting');
  const f = fieldMap(embedOf(s, ticket));
  assert.equal(embedOf(s, ticket).title, 'Order · In-Game Gifting');
  assert.equal(f.Game, 'Adopt Me!');
  assert.equal(f['Place ID'], '920587237 · https://www.roblox.com/games/920587237');
  assert.equal(f['Item / Gamepass Name'], 'VIP Gamepass');
  assert.equal(f['Amount of Robux'], '150');
  assert.equal(f['Estimated Price'], '~₱68 (Estimate) at ₱0.45 / R$');
}));

test('a game without a Place ID shows just its name; a typed custom game works only when allowed', () => withShop(SETTINGS, async (s, { panel }) => {
  const order = async (gameKey, fields) => {
    const submit = s.discord.interaction({ kind: 'modal', userId: CUSTOMER, customId: `rs:modal:ingame_gifting:${gameKey}`, channelId: panel.channelId, fields });
    await s.bot.onInteraction(submit);
    const id = draftIdOf(submit);
    if (id) await s.bot.onInteraction(s.discord.interaction({ kind: 'button', userId: CUSTOMER, customId: `rs:c:ok:${id}` }));
    return { submit, ticket: [...s.bot.runtime.tickets.values()].find((t) => t.customerId === CUSTOMER) };
  };
  const pick = await press(s, panel, 'rs:game', 'select', { values: ['custom'] });
  const modal = pick.calls.find(([k]) => k === 'showModal')[1];
  assert.deepEqual(modal.components.map((c) => c.components[0].custom_id), ['roblox_username', 'game_name', 'item_name', 'amount', 'remarks'], 'five inputs, the most a Discord form holds');
  const { ticket } = await order('custom', { roblox_username: 'Kuya_Jun', game_name: 'Some Obby', item_name: 'Speed Coil', amount: '1,000', remarks: '' });
  const f = fieldMap(embedOf(s, ticket));
  assert.equal(f.Game, 'Some Obby');
  assert.ok(!('Place ID' in f));
  assert.equal(f['Estimated Price'], '~₱450 (Estimate) at ₱0.45 / R$');
}));

test('refusals: unknown game, custom game not allowed, no games configured, feature off, bad amount', async () => {
  await withShop({ ...SETTINGS, allowCustomGame: false }, async (s, { panel }) => {
    assert.match(say(await press(s, panel, 'rs:game', 'select', { values: ['custom'] })), /not available/);
    assert.match(say(await press(s, panel, 'rs:game', 'select', { values: ['game_nope'] })), /not available/);
    const menu = (await press(s, panel, 'rs:svc', 'select', { values: ['ingame_gifting'] })).calls.find(([k]) => k === 'reply')[1].components[0].toJSON().components[0];
    assert.ok(!menu.options.some((o) => o.value === 'custom'));
    const bad = s.discord.interaction({ kind: 'modal', userId: CUSTOMER, customId: 'rs:modal:ingame_gifting:game_auto1', channelId: panel.channelId, fields: { roblox_username: 'Kuya_Jun', item_name: 'X', amount: '1.5', remarks: '' } });
    await s.bot.onInteraction(bad);
    assert.match(say(bad), /Amount of Robux must be a whole number/);
    const forged = s.discord.interaction({ kind: 'modal', userId: CUSTOMER, customId: 'rs:modal:ingame_gifting:custom', channelId: panel.channelId, fields: { roblox_username: 'Kuya_Jun', game_name: 'X', item_name: 'X', amount: '5', remarks: '' } });
    await s.bot.onInteraction(forged);
    assert.match(say(forged), /not available/, 'a forged custom-game form is refused');
    assert.equal(s.bot.runtime.tickets.size, 0);
  });
  await withShop({ ...SETTINGS, games: [], allowCustomGame: false }, async (s, { panel }) => {
    assert.match(say(await press(s, panel, 'rs:svc', 'select', { values: ['ingame_gifting'] })), /No games are set up/);
  });
  await withShop({ ...SETTINGS, enabled: false }, async (s, { panel }) => {
    assert.match(say(await press(s, panel, 'rs:order', 'button', { customId: 'rs:order:ingame_gifting' })), /not available/);
  });
});

test('with no preset games but custom games allowed, the buyer goes straight to the form', () => withShop({ ...SETTINGS, games: [] }, async (s, { panel }) => {
  const start = await press(s, panel, 'rs:svc', 'select', { values: ['ingame_gifting'] });
  const modal = start.calls.find(([k]) => k === 'showModal')[1];
  assert.equal(modal.custom_id, 'rs:modal:ingame_gifting:custom');
}));

// ------------------------------------------------------------------ the December theme's date window
test('the theme counts down on Dec 1-24, celebrates on Dec 25-31, and is off the rest of the year', () => {
  assert.deepEqual(christmasState(new Date(2026, 10, 30, 23, 59, 59)), { active: false });
  assert.deepEqual(christmasState(new Date(2026, 11, 1, 0, 0, 0)), { active: true, phase: 'countdown', days: 24, hours: 0, minutes: 0, seconds: 0 });
  assert.deepEqual(christmasState(new Date(2026, 11, 24, 23, 59, 58)), { active: true, phase: 'countdown', days: 0, hours: 0, minutes: 0, seconds: 2 });
  assert.deepEqual(christmasState(new Date(2026, 11, 25, 0, 0, 0)), { active: true, phase: 'celebrate' });
  assert.deepEqual(christmasState(new Date(2026, 11, 31, 23, 59, 59)), { active: true, phase: 'celebrate' });
  assert.deepEqual(christmasState(new Date(2027, 0, 1, 0, 0, 0)), { active: false });
});
