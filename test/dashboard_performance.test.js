// Dashboard speed and reliability: GET retried once, page loads run in parallel with clean partial failures, and background
// tickers and task polling that go quiet while the tab is hidden and catch up once when it is shown again.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findAll, installFakeDom, textOf } from './helpers/fakeDom.js';

const dom = installFakeDom();
// A page-visibility stand-in: `hidden` plus listeners that can be fired like the browser does.
const doc = globalThis.document;
const listeners = new Set();
doc.hidden = false;
doc.addEventListener = (type, fn) => { if (type === 'visibilitychange') listeners.add(fn); };
doc.removeEventListener = (type, fn) => { if (type === 'visibilitychange') listeners.delete(fn); };
const setHidden = (hidden) => { doc.hidden = hidden; for (const fn of [...listeners]) fn(); };
globalThis.location = { hash: '' };

const { api, ApiError, waitForTask } = await import('../dashboard/src/services/api.js');
const { tickWhileVisible } = await import('../dashboard/src/services/visibility.js');
const { renderPanel } = await import('../dashboard/src/pages/panel.js');
const { renderWebhooks } = await import('../dashboard/src/pages/webhooks.js');

const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, headers: { get: () => null } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };
async function withFetch(handler, fn) {
  const real = globalThis.fetch; const calls = [];
  globalThis.fetch = async (path, init) => { calls.push({ method: init?.method ?? 'GET', path, at: Date.now() }); return handler(path, init, calls.length); };
  try { await fn(calls); } finally { globalThis.fetch = real; }
}
const fails = async (p) => p.then(() => assert.fail('expected an error'), (e) => e);

// ------------------------------------------------------------------ 5. retry a GET once
test('a GET that fails because the connection blinked is tried once more, after a short pause', () => withFetch((p, i, n) => { if (n === 1) throw new TypeError('network down'); return reply(200, { ok: true }); }, async (calls) => {
  assert.deepEqual(await api('GET', '/api/x'), { ok: true });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].at - calls[0].at >= 300, 'a brief delay before the retry');
  assert.ok(calls[1].at - calls[0].at < 2000, 'but only brief');
}));

test('a GET gets exactly one retry, not more', () => withFetch(() => { throw new TypeError('down'); }, async (calls) => {
  const e = await fails(api('GET', '/api/x'));
  assert.deepEqual([e instanceof ApiError, e.code], [true, 'network']);
  assert.equal(calls.length, 2);
}));

test('502, 503 and 504 answers are retried once', async () => {
  for (const status of [502, 503, 504]) {
    await withFetch((p, i, n) => (n === 1 ? reply(status, { error: 'unavailable' }) : reply(200, { fine: status })), async (calls) => {
      assert.deepEqual(await api('GET', '/api/x'), { fine: status });
      assert.equal(calls.length, 2, String(status));
    });
  }
});

test('nothing else is retried: rate limits, refusals, missing pages and timeouts fail at once', async () => {
  for (const status of [400, 401, 403, 404, 409, 429, 500]) {
    await withFetch(() => reply(status, { error: 'nope' }), async (calls) => { await fails(api('GET', '/api/x')); assert.equal(calls.length, 1, String(status)); });
  }
  await withFetch(() => { throw new DOMException('timed out', 'TimeoutError'); }, async (calls) => {
    assert.equal((await fails(api('GET', '/api/x'))).code, 'timeout');
    assert.equal(calls.length, 1, 'a timeout already waited long enough');
  });
});

test('requests that change data are never retried, whatever fails', async () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    await withFetch(() => { throw new TypeError('down'); }, async (calls) => { await fails(api(method, '/api/x', {})); assert.equal(calls.length, 1, `${method} after a network error`); });
    await withFetch(() => reply(503, { error: 'unavailable' }), async (calls) => { await fails(api(method, '/api/x', {})); assert.equal(calls.length, 1, `${method} after a 503`); });
  }
});

test('background polls (quiet requests) are not retried: their callers already back off', () => withFetch(() => reply(503, { error: 'unavailable' }), async (calls) => {
  await fails(api('GET', '/api/x', undefined, { quiet: true }));
  assert.equal(calls.length, 1);
}));

// ------------------------------------------------------------------ 2. parallel loads, partial failures
const G = '111111111111111111';
const GUILD = { id: G, name: 'Kai Shop', registered: true, owner: true, scopes: ['view', 'settings.edit', 'panel.publish'] };
const CFG = { version: 1, shopName: 'Kuya Jun', description: '', services: [], panel: null, inGamePurchases: { enabled: false, games: [] } };
const ctx = { me: { user: { id: '1', name: 'Kai' }, guilds: [GUILD] } };
const newRoot = () => new (dom.constructor)('page');
const unhandled = []; process.on('unhandledRejection', (e) => unhandled.push(e));

test('the Shop panel page asks for the settings and the channel list at the same time', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  await withFetch(async (path) => { if (path.endsWith('/shop')) { await gate; return reply(200, { config: CFG }); } if (path.endsWith('/discord')) return reply(200, { channels: [{ id: '5', name: 'orders' }] }); return reply(200, {}); }, async (calls) => {
    const rendering = renderPanel(ctx, newRoot(), GUILD);
    await flush();
    assert.deepEqual(calls.map((c) => c.path.split('/').pop()).sort(), ['discord', 'shop'], 'both requests are in flight before the first has answered');
    release(); await rendering;
  });
});

test('Shop panel: if only the channel list fails, the page still opens (publishing just stays off)', () => withFetch((path) => (path.endsWith('/discord') ? reply(403, { error: 'forbidden', message: 'No access to channels.' }) : reply(200, { config: CFG })), async () => {
  const root = newRoot();
  await renderPanel(ctx, root, GUILD);
  assert.ok(findAll(root, (n) => n.attrs?.id === 'save-services').length === 1, 'the services editor is there');
  assert.equal(Boolean(findAll(root, (n) => n.attrs?.id === 'publish-panel')[0].disabled), true);
  assert.match(textOf(root), /channels|Discord/i);
}));

test('Shop panel: if the settings fail, the error is shown and the channel list outcome causes no stray error', () => withFetch((path) => (path.endsWith('/shop') ? reply(403, { error: 'forbidden', message: 'You cannot open the panel.' }) : reply(503, { error: 'x' })), async () => {
  const before = unhandled.length; const root = newRoot();
  await renderPanel(ctx, root, GUILD);
  assert.match(textOf(root), /You cannot open the panel/);
  await sleep(50); await flush();
  assert.equal(unhandled.length, before, 'no unhandled rejection from the second request');
}));

test('Webhooks page: both requests start together; either one failing is handled on its own', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  await withFetch(async (path) => { if (path.endsWith('/webhook')) { await gate; return reply(200, { configured: false, channelId: null }); } return reply(200, { channels: [{ id: '5', name: 'staff' }] }); }, async (calls) => {
    const rendering = renderWebhooks(ctx, newRoot(), GUILD);
    await flush();
    assert.deepEqual(calls.map((c) => c.path.split('/').pop()).sort(), ['discord', 'webhook']);
    release(); await rendering;
  });
  await withFetch((path) => (path.endsWith('/discord') ? reply(403, { error: 'forbidden' }) : reply(200, { configured: false, channelId: null })), async () => {
    const root = newRoot(); await renderWebhooks(ctx, root, GUILD);
    assert.ok(findAll(root, (n) => n.attrs?.id === 'save-events').length === 1, 'the page opens without the channel list');
    assert.match(textOf(root), /The channel list is unavailable/);
    assert.equal(findAll(root, (n) => n.attrs?.id === 'setup-webhook').length, 0, 'choosing a channel is simply not offered');
  });
  const before = unhandled.length;
  await withFetch((path) => (path.endsWith('/webhook') ? reply(403, { error: 'forbidden', message: 'No access to the webhook.' }) : reply(503, { error: 'x' })), async () => {
    const root = newRoot(); await renderWebhooks(ctx, root, GUILD);
    assert.match(textOf(root), /No access to the webhook/);
    await sleep(50); await flush();
  });
  assert.equal(unhandled.length, before);
});

// ------------------------------------------------------------------ 6. hidden tabs
test('a ticker is silent while the tab is hidden, and runs once at once when it is shown again', async () => {
  let runs = 0; const resumed = [];
  const stop = tickWhileVisible(() => { runs += 1; }, 25, { onResume: (away) => resumed.push(away) });
  try {
    await sleep(120);
    assert.ok(runs >= 3, `ticking while visible (${runs})`);
    setHidden(true); const atHide = runs;
    await sleep(150);
    assert.equal(runs, atHide, 'nothing runs in the background');
    setHidden(false);
    assert.equal(runs, atHide + 1, 'exactly one immediate refresh on return');
    assert.equal(resumed.length, 1);
    assert.ok(resumed[0] >= 120, `told how long it was away (${resumed[0]})`);
    await sleep(80);
    assert.ok(runs > atHide + 1, 'and it carries on');
  } finally { stop(); }
});

test('a ticker whose page was left stops for good, even if that happens while hidden', async () => {
  let runs = 0; let alive = true;
  tickWhileVisible(() => { runs += 1; }, 20, { alive: () => alive });
  await sleep(70);
  setHidden(true); alive = false; await sleep(30);
  setHidden(false);
  assert.equal(listeners.size, 0, 'its listener is gone');
  const after = runs; await sleep(80);
  assert.equal(runs, after, 'and it never runs again');
});

test('task polling asks nothing while the tab is hidden, then polls at once when it is shown', async () => {
  const seen = [];
  let step = 0;
  await withFetch(() => reply(200, { task: { taskId: 't1', status: ++step < 3 ? 'running' : 'succeeded' } }), async (calls) => {
    const done = waitForTask(G, 't1', (t) => { seen.push(t.status); if (seen.length === 1) setHidden(true); }, { intervalMs: 20 });
    await sleep(250);
    assert.equal(calls.length, 1, 'one poll, then silence while hidden');
    setHidden(false);
    const task = await done;
    assert.equal(task.status, 'succeeded');
    assert.ok(calls.length >= 2 && calls.length <= 3);
  });
});

test('time spent in a hidden tab does not use up the task deadline', async () => {
  let step = 0;
  await withFetch(() => reply(200, { task: { taskId: 't1', status: ++step < 3 ? 'running' : 'succeeded' } }), async () => {
    const done = waitForTask(G, 't1', (t) => { if (step === 1) setHidden(true); }, { intervalMs: 20, timeoutMs: 150 });
    await sleep(400); // longer than the whole deadline
    setHidden(false);
    assert.equal((await done).status, 'succeeded', 'not "expired": the hidden time was not counted');
  });
});
