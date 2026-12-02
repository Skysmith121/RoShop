import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDashboardClient } from '../bot/dashboardClient.js';
import { createHeartbeat } from '../bot/heartbeat.js';
import { SIGNATURE_HEADERS, BOT_HEARTBEAT_MS } from '../shared/constants.js';
import { silentLogger } from '../shared/logger.js';
import { CUSTOMER, startFullStack } from './helpers/fullStack.js';
import { placeConfirmedOrder } from './helpers/orderSteps.js';

const ORDER = { roblox_username: 'Kuya_Jun', display_name: 'Jun', amount: '1,000', price: '350', remarks: 'thanks!' };

const logs = () => { const l = { warn: [], info: [] }; return { logger: { ...silentLogger, warn: (m) => l.warn.push(m), info: (m) => l.info.push(m) }, l }; };
const fakeTimers = () => { const t = { fns: [], cleared: 0, setInterval(fn, ms) { t.fns.push({ fn, ms }); return { unref() {} }; }, clearInterval() { t.cleared += 1; } }; return t; };
const runtimeOf = (state) => ({ discord: { state } });

// ------------------------------------------------------------------ the sender, on its own

test('the sender reports the current Discord state, right away and then on its timer, and stops cleanly', async () => {
  const sent = [];
  const timers = fakeTimers();
  const runtime = runtimeOf('starting');
  const hb = createHeartbeat({ dashboard: { heartbeat: async (b) => { sent.push(b); return true; } }, runtime, logger: silentLogger, config: { botVersion: 'v9' }, timers });
  hb.start(); hb.start(); // starting twice does not double up
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, [{ discordState: 'starting', botVersion: 'v9' }]);
  assert.equal(timers.fns.length, 1);
  assert.equal(timers.fns[0].ms, BOT_HEARTBEAT_MS);
  runtime.discord.state = 'reconnecting';
  timers.fns[0].fn(); await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent.at(-1), { discordState: 'reconnecting', botVersion: 'v9' }, 'it keeps reporting while Discord is down');
  hb.stop(); hb.stop();
  assert.equal(timers.cleared, 1);
});

test('failures of every kind never escape the sender, and are reported once, not on every beat', async () => {
  const { logger, l } = logs();
  let mode = 'reject';
  const dashboard = { heartbeat: async () => { if (mode === 'reject') throw new Error('dashboard down'); return mode === 'ok'; } };
  const hb = createHeartbeat({ dashboard, runtime: runtimeOf('ready'), logger, config: {}, timers: fakeTimers() });
  for (const m of ['reject', 'reject', 'false', 'false']) { mode = m; assert.equal(await hb.beat(), false); }
  assert.equal(l.warn.length, 1, 'one warning for a whole streak of failures');
  mode = 'ok';
  assert.equal(await hb.beat(), true);
  assert.equal(l.info.length, 1, 'and one note when it recovers');
});

test('a heartbeat that hangs never piles up and never blocks the next work', async () => {
  let calls = 0;
  const hb = createHeartbeat({ dashboard: { heartbeat: () => { calls += 1; return new Promise(() => {}); } }, runtime: runtimeOf('ready'), logger: silentLogger, config: {}, timers: fakeTimers() });
  hb.beat(); // hangs forever; deliberately not awaited
  assert.equal(await hb.beat(), false);
  assert.equal(await hb.beat(), false);
  assert.equal(calls, 1, 'no second request while one is still waiting');
});

test('the sender only needs the dashboard client and the in-memory state: it has no way to call Discord', () => {
  const hb = createHeartbeat({ dashboard: { heartbeat: async () => true }, runtime: runtimeOf('ready'), logger: silentLogger, config: {} });
  assert.deepEqual(Object.keys(hb).sort(), ['beat', 'start', 'stop']);
});

// ------------------------------------------------------------------ the signed call

test('the client signs the heartbeat, never throws, and says whether it was recorded', async () => {
  const seen = [];
  const mk = (impl) => createDashboardClient({ baseUrl: 'https://dash.test', secret: 's'.repeat(40), fetchImpl: async (url, init) => { seen.push({ url, init }); return impl(); }, logger: silentLogger });
  assert.equal(await mk(() => ({ status: 200, json: async () => ({ ok: true }) })).heartbeat({ discordState: 'ready', botVersion: 'x' }), true);
  assert.equal(seen[0].url, 'https://dash.test/internal/heartbeat');
  assert.equal(seen[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(seen[0].init.body), { discordState: 'ready', botVersion: 'x' });
  for (const h of Object.values(SIGNATURE_HEADERS)) assert.ok(seen[0].init.headers[h], `signed with ${h}`);
  assert.equal(await mk(() => ({ status: 401, json: async () => ({}) })).heartbeat({}), false);
  assert.equal(await mk(() => ({ status: 503, json: async () => { throw new Error('html'); } })).heartbeat({}), false);
  assert.equal(await mk(() => { throw new Error('offline'); }).heartbeat({}), false);
  assert.equal(await mk(() => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); }).heartbeat({}), false);
});

// ------------------------------------------------------------------ the real bot, through the real Worker

test('the real bot app sends a signed heartbeat that the Worker records, in every Discord state', async () => {
  const s = await startFullStack();
  try {
    for (const [state, expected] of [['ready', 'ready'], ['reconnecting', 'reconnecting'], ['disconnected', 'disconnected']]) {
      s.bot.runtime.setDiscordState(state);
      assert.equal(await s.bot.heartbeat.beat(), true);
      const row = await s.db.snapshots.getHeartbeat();
      assert.equal(row.discordState, expected);
      assert.equal(row.botVersion, 'test');
    }
    assert.equal(s.fake.count('heartbeat'), 1, 'still one row');
    assert.ok(s.net.calls.some((c) => c.includes('/internal/heartbeat')));
  } finally { await s.stop(); }
});

test('a dashboard outage cannot disturb the bot: heartbeats fail quietly while a customer can still place an order', async () => {
  const s = await startFullStack();
  try {
    const { panel } = await s.provision();
    s.setDown(true);
    assert.equal(await s.bot.heartbeat.beat(), false);
    assert.equal(await s.bot.heartbeat.beat(), false);
    const { ticket } = await placeConfirmedOrder(s, { userId: CUSTOMER, fields: ORDER, channelId: panel.channelId });
    assert.ok(ticket?.channelId, 'the ticket was created while heartbeats were failing');
    s.setDown(false);
    assert.equal(await s.bot.heartbeat.beat(), true, 'and heartbeats resume on their own');
  } finally { await s.stop(); }
});

test('the heartbeat timer is started at login only in the real bot, and is stopped with the bot', async () => {
  const quiet = await startFullStack();
  try {
    await quiet.bot.login();
    assert.ok(!quiet.intervals.some((i) => i.ms === BOT_HEARTBEAT_MS), 'tests that drive the bot by hand get no background timer');
  } finally { await quiet.stop(); }
  const s = await startFullStack({ background: true });
  try {
    await s.bot.login();
    assert.equal(s.intervals.filter((i) => i.ms === BOT_HEARTBEAT_MS).length, 1);
    await s.bot.stop();
    assert.equal(s.intervals.filter((i) => i.ms === BOT_HEARTBEAT_MS).length, 0, 'stopping the bot stops the heartbeat');
  } finally { await s.stop(); }
});
