import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { test } from 'node:test';
import { byClass, findAll, installFakeDom, textOf } from './helpers/fakeDom.js';

const dom = installFakeDom();
const { renderHome } = await import('../dashboard/src/pages/home.js');
const { ApiError } = await import('../dashboard/src/services/api.js');
const { describeBotStatus, formatElapsed, UNAVAILABLE } = await import('../dashboard/src/services/botStatus.js');

const T = Date.parse('2026-11-30T12:00:00.000Z');
const OWNER_GUILD = { id: '111111111111111111', name: 'Kai Shop', registered: true, owner: true, scopes: ['view', 'transactions.history', 'panel.publish', 'settings.edit', 'webhooks.manage'] };
const ctxFor = () => ({ me: { user: { id: '1', name: 'Kai' }, guilds: [OWNER_GUILD] } });
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, headers: { get: () => null } });
const answer = (state, gateway, agoMs) => ({ state, gateway, lastHeartbeatAt: agoMs === null ? null : new Date(T - agoMs).toISOString(), serverTime: new Date(T).toISOString(), staleAfterMs: 90_000 });

/** Runs one Home render with a scripted network, a controllable clock and capturable timers. */
async function home({ respond, guild = OWNER_GUILD, deviceSkewMs = 0, settle = true } = {}) {
  const real = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, now: Date.now };
  const calls = []; const timers = [];
  let clock = T + deviceSkewMs;
  Date.now = () => clock;
  globalThis.setInterval = (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; };
  globalThis.clearInterval = (i) => { if (timers[i]) timers[i].cleared = true; };
  let release;
  const gate = new Promise((r) => { release = r; });
  globalThis.fetch = async (path, init) => { calls.push({ path, init }); await gate; return respond(); };
  const root = new (dom.constructor)('page');
  const ctx = { me: { user: { id: '1', name: 'Kai' }, guilds: [guild] } };
  const done = renderHome(ctx, root, guild);
  const api = {
    root, calls, timers, ctx,
    strip: () => byClass(root, 'bot-strip')[0],
    values: () => byClass(root, 'bs-value').map(textOf),
    cards: () => byClass(root, 'home-card'),
    advance(ms) { clock += ms; },
    release: () => release(),
    done,
    restore() { Object.assign(globalThis, { fetch: real.fetch, setInterval: real.setInterval, clearInterval: real.clearInterval }); Date.now = real.now; },
  };
  await new Promise((r) => setImmediate(r)); // let the page build and the request start
  if (settle) { release(); await done.catch(() => {}); }
  return api;
}
const withHome = async (opts, fn) => { const h = await home(opts); try { await fn(h); } finally { h.release(); await h.done.catch(() => {}); h.restore(); } };

// ------------------------------------------------------------------ the page itself

test('Home is on screen, complete, before the status request has answered, and asks for nothing but the bot status', () => withHome({ settle: false, respond: () => reply(200, answer('online', 'connected', 5_000)) }, async (h) => {
  assert.match(textOf(byClass(h.root, 'home-welcome')[0]), /Welcome back, Kai/);
  assert.match(textOf(byClass(h.root, 'home-welcome')[0]), /Kai Shop/);
  assert.equal(h.strip().dataset.tone, 'pending');
  assert.equal(h.cards().length, 5, 'a card for every page this person can use');
  assert.deepEqual(h.calls.map((c) => c.path), ['/api/guilds/111111111111111111/bot-status'], 'no Discord server, member, shop or other data is fetched for the page');
  assert.equal(h.calls[0].init.method, 'GET');
}));

test('the strip sits directly below the welcome banner and shows exactly three items', () => withHome({ respond: () => reply(200, answer('online', 'connected', 5_000)) }, async (h) => {
  const stack = byClass(h.root, 'home')[0];
  assert.deepEqual(stack.children.map((c) => c.className.split(' ')[0]), ['home-welcome', 'bot-strip', 'home-cards']);
  assert.deepEqual(byClass(h.strip(), 'bs-label').map(textOf), ['Bot status', 'Discord Gateway', 'Last heartbeat']);
  assert.equal(h.values().length, 3);
  assert.doesNotMatch(textOf(h.strip()), /API|health/i, 'no Worker API or overall health indicator');
}));

test('the sidebar says Home and keeps every other page', () => withHome({ respond: () => reply(200, answer('online', 'connected', 1_000)) }, async (h) => {
  const nav = byClass(h.root, 'sidebar')[0] ?? h.root;
  const t = textOf(nav);
  assert.match(t, /Home/); assert.doesNotMatch(t, /Overview/);
  for (const label of ['Transactions', 'Shop panel', 'Settings', 'Notifications', 'Access']) assert.match(t, new RegExp(label));
}));

test('cards follow the person\'s permissions (and the server still re-checks every page)', () => withHome({ guild: { ...OWNER_GUILD, owner: false, scopes: ['view', 'transactions.history'] }, respond: () => reply(200, answer('online', 'connected', 1_000)) }, async (h) => {
  assert.deepEqual(h.cards().map((c) => textOf(c).split(/Recorded|What|Shop|Private|Choose/)[0]), ['Transactions']);
  assert.ok(h.strip(), 'the status strip is for everyone who can see the server');
}));

// ------------------------------------------------------------------ the strip

test('fresh heartbeat + connected gateway: Online / Connected, with the time since the Worker received it', () => withHome({ respond: () => reply(200, answer('online', 'connected', 12_000)) }, async (h) => {
  assert.deepEqual(h.values(), ['Online', 'Connected', '12s ago']);
  assert.equal(h.strip().dataset.tone, 'online');
}));

test('elapsed time is measured on the Worker\'s clock: a device clock that is an hour wrong does not matter', () => withHome({ deviceSkewMs: 3_600_000, respond: () => reply(200, answer('online', 'connected', 12_000)) }, async (h) => {
  assert.deepEqual(h.values(), ['Online', 'Connected', '12s ago']);
}));

test('fresh heartbeat + reconnecting or disconnected gateway: Degraded', async () => {
  for (const gw of ['reconnecting', 'disconnected']) {
    await withHome({ respond: () => reply(200, answer('degraded', gw, 8_000)) }, async (h) => {
      assert.deepEqual(h.values(), ['Degraded', gw[0].toUpperCase() + gw.slice(1), '8s ago']);
      assert.equal(h.strip().dataset.tone, 'degraded');
    });
  }
});

test('stale heartbeat: Offline with an Unknown gateway, whatever gateway state was last reported', async () => {
  await withHome({ respond: () => reply(200, answer('offline', 'unknown', 200_000)) }, async (h) => {
    assert.deepEqual(h.values(), ['Offline', 'Unknown', '3 min ago']);
    assert.equal(h.strip().dataset.tone, 'offline');
  });
  await withHome({ respond: () => reply(200, answer('offline', 'unknown', null)) }, async (h) => assert.deepEqual(h.values(), ['Offline', 'Unknown', 'Never']));
});

test('a status that contradicts the staleness limit is never shown as current (the page applies the same limit)', () => withHome({ respond: () => reply(200, answer('online', 'connected', 100_000)) }, async (h) => {
  assert.deepEqual(h.values().slice(0, 2), ['Offline', 'Unknown']);
}));

test('as time passes the elapsed time ticks, and an old heartbeat turns Offline without any new request', () => withHome({ respond: () => reply(200, answer('online', 'connected', 12_000)) }, async (h) => {
  assert.equal(h.timers.length, 1);
  assert.ok(h.timers[0].ms >= 10_000, 'a gentle tick, nothing like a poll');
  h.advance(30_000); h.timers[0].fn();
  assert.deepEqual(h.values(), ['Online', 'Connected', '42s ago']);
  h.advance(60_000); h.timers[0].fn();
  assert.deepEqual(h.values(), ['Offline', 'Unknown', '1 min ago']);
  assert.equal(h.calls.length, 1, 'ticking never re-asks the Worker');
}));

test('the tick stops by itself once the page has been left', () => withHome({ respond: () => reply(200, answer('online', 'connected', 1_000)) }, async (h) => {
  Object.defineProperty(h.strip(), 'isConnected', { value: false });
  h.timers[0].fn();
  assert.equal(h.timers[0].cleared, true);
}));

// ------------------------------------------------------------------ when the status request goes wrong

test('a failed, timed-out or broken status request only changes the strip: the rest of Home stays whole', async () => {
  const failures = {
    'server error': () => reply(503, { error: 'authorization_unavailable' }),
    'forbidden': () => reply(403, { error: 'forbidden' }),
    'network down': () => { throw new Error('offline'); },
    'timeout': () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); },
    'nonsense answer': () => reply(200, { hello: 'world' }),
    'unknown state': () => reply(200, { ...answer('online', 'connected', 1_000), state: 'great' }),
  };
  for (const [name, respond] of Object.entries(failures)) {
    await withHome({ respond }, async (h) => {
      assert.deepEqual(h.values(), ['Status unavailable', 'Unknown', '—'], name);
      assert.equal(h.strip().dataset.tone, 'unavailable', name);
      assert.equal(h.cards().length, 5, `${name}: the cards are still there`);
      assert.match(textOf(byClass(h.root, 'home-welcome')[0]), /Welcome back, Kai/);
      assert.equal(h.timers.length, 0, `${name}: nothing keeps ticking`);
      assert.equal(h.calls.length, 1, `${name}: no retry loop`);
    });
  }
});

test('if the session has ended the app is told, as on every other page, and the page was still built first', async () => {
  const h = await home({ settle: false, respond: () => reply(401, { error: 'unauthenticated' }) });
  try {
    assert.equal(h.cards().length, 5);
    h.release();
    await assert.rejects(h.done, (e) => e instanceof ApiError && e.status === 401);
  } finally { h.restore(); }
});

// ------------------------------------------------------------------ the pure helper and the wiring

test('formatElapsed reads naturally and never goes negative', () => {
  assert.deepEqual([0, 12_000, 59_999, 60_000, 3_599_000, 3_600_000, 86_400_000, -5_000].map(formatElapsed), ['0s ago', '12s ago', '59s ago', '1 min ago', '59 min ago', '1 h ago', '1 d ago', '0s ago']);
});

test('describeBotStatus shows "Status unavailable" for anything it does not understand', () => {
  for (const bad of [null, undefined, {}, { state: 'online' }, { state: 'online', gateway: 'connected', staleAfterMs: 'x', lastHeartbeatAt: null }]) assert.deepEqual(describeBotStatus(bad, T), UNAVAILABLE);
});

test('Overview is replaced by Home in the app wiring, and nothing else is rerouted', () => {
  const main = readFileSync(new URL('../dashboard/src/main.js', import.meta.url), 'utf8');
  assert.match(main, /'': renderHome/);
  assert.doesNotMatch(main, /renderOverview|overview\.js/);
  assert.equal(existsSync(new URL('../dashboard/src/pages/overview.js', import.meta.url)), false);
  for (const page of ['setup: renderSetup', 'transactions: renderTransactions', 'panel: renderPanel', 'settings: renderSettings', 'webhooks: renderWebhooks', 'access: renderAccess']) assert.ok(main.includes(page), page);
});

test('Home never touches Discord or browser storage', () => {
  for (const f of ['pages/home.js', 'services/botStatus.js']) {
    const src = readFileSync(new URL(`../dashboard/src/${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /discord(app)?\.com|localStorage|sessionStorage|indexedDB/i, f);
  }
});
