import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateBotStatus, BOT_DISCORD_STATES } from '../shared/botStatus.js';
import { BOT_HEARTBEAT_MS, BOT_STALE_MS } from '../shared/constants.js';
import { ADMIN, G, G2, OWNER, ROLE_STAFF, STAFF, STRANGER, makeWorker, seedShop } from './helpers/workerHarness.js';

const STATUS = `/api/guilds/${G}/bot-status`;
const rows = (w) => w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM heartbeat').get().n;
const grantView = { grants: [{ roleId: ROLE_STAFF, scopes: ['view'] }] };
const T = Date.parse('2026-11-30T12:00:00.000Z');
const hb = (agoMs, discordState) => ({ lastSeenAt: new Date(T - agoMs).toISOString(), discordState });

// ------------------------------------------------------------------ the rules

test('state rules: a fresh heartbeat is online only when the gateway is connected', () => {
  const online = evaluateBotStatus(hb(5_000, 'ready'), T);
  assert.deepEqual([online.state, online.gateway], ['online', 'connected']);
  for (const [raw, gateway] of [['reconnecting', 'reconnecting'], ['starting', 'reconnecting'], ['disconnected', 'disconnected'], ['error', 'disconnected'], ['fatal', 'disconnected']]) {
    const r = evaluateBotStatus(hb(5_000, raw), T);
    assert.deepEqual([r.state, r.gateway], ['degraded', gateway], raw);
  }
});

test('state rules: a stale heartbeat is offline and its gateway state is never shown as current', () => {
  for (const raw of ['ready', 'reconnecting', 'disconnected', null]) {
    const r = evaluateBotStatus(hb(BOT_STALE_MS + 1, raw), T);
    assert.deepEqual([r.state, r.gateway], ['offline', 'unknown'], String(raw));
    assert.equal(r.lastHeartbeatAt, new Date(T - BOT_STALE_MS - 1).toISOString(), 'the time is still reported');
  }
});

test('state rules: the threshold is explicit and exact, and no heartbeat at all is offline', () => {
  assert.equal(evaluateBotStatus(hb(BOT_STALE_MS, 'ready'), T).state, 'online', 'exactly at the limit is still fresh');
  assert.equal(evaluateBotStatus(hb(BOT_STALE_MS + 1, 'ready'), T).state, 'offline');
  assert.equal(evaluateBotStatus(hb(60_000, 'ready'), T, { staleMs: 30_000 }).state, 'offline', 'the limit can be passed in');
  const none = evaluateBotStatus(null, T);
  assert.deepEqual([none.state, none.gateway, none.lastHeartbeatAt], ['offline', 'unknown', null]);
  assert.deepEqual(['offline', 'unknown'], [evaluateBotStatus({ lastSeenAt: 'garbage', discordState: 'ready' }, T).state, evaluateBotStatus({ lastSeenAt: 'garbage' }, T).gateway]);
  assert.ok(BOT_HEARTBEAT_MS * 2 < BOT_STALE_MS, 'at least two beats can be missed before the bot is called offline');
});

test('state rules: an unrecognised or missing gateway state on a fresh heartbeat is never called online', () => {
  for (const raw of [undefined, null, 'who-knows', '']) {
    const r = evaluateBotStatus(hb(1_000, raw), T);
    assert.deepEqual([r.state, r.gateway], ['degraded', 'unknown'], String(raw));
  }
});

test('the answer carries the Worker clock and the threshold, so the page can show elapsed time without trusting its own clock', () => {
  const r = evaluateBotStatus(hb(1_000, 'ready'), T);
  assert.equal(r.serverTime, new Date(T).toISOString());
  assert.equal(r.staleAfterMs, BOT_STALE_MS);
  assert.equal(r.lastHeartbeatAt, new Date(T - 1_000).toISOString());
});

// ------------------------------------------------------------------ heartbeat ingest (the bot signs it)

test('a signed heartbeat is stamped with the Worker clock and kept in one row', async () => {
  const w = await makeWorker();
  const before = w.clock.t;
  const r = await w.bot('POST', '/internal/heartbeat', { discordState: 'ready', botVersion: '1.2.3', lastSeenAt: '2001-01-01T00:00:00.000Z' });
  assert.equal(r.status, 200);
  const row = await w.db.snapshots.getHeartbeat();
  assert.equal(row.lastSeenAt, new Date(before).toISOString(), 'the time comes from the Worker, never from the caller');
  assert.equal(row.discordState, 'ready');
  assert.equal(row.botVersion, '1.2.3');
});

test('heartbeats overwrite the same row: nothing piles up however many arrive', async () => {
  const w = await makeWorker();
  for (let i = 0; i < 40; i += 1) { w.clock.t += BOT_HEARTBEAT_MS; assert.equal((await w.bot('POST', '/internal/heartbeat', { discordState: i % 2 ? 'ready' : 'reconnecting' })).status, 200); }
  assert.equal(rows(w), 1);
  assert.equal((await w.db.snapshots.getHeartbeat()).lastSeenAt, new Date(w.clock.t).toISOString());
});

test('only recognised gateway states are stored; anything else is stored as unknown (null)', async () => {
  const w = await makeWorker();
  for (const state of BOT_DISCORD_STATES) { await w.bot('POST', '/internal/heartbeat', { discordState: state }); assert.equal((await w.db.snapshots.getHeartbeat()).discordState, state); }
  for (const bad of ['<script>', 'x'.repeat(500), 42, { a: 1 }, null]) { await w.bot('POST', '/internal/heartbeat', { discordState: bad }); assert.equal((await w.db.snapshots.getHeartbeat()).discordState, null); }
  await w.bot('POST', '/internal/heartbeat', { botVersion: 'v'.repeat(500) });
  assert.equal((await w.db.snapshots.getHeartbeat()).botVersion.length, 40);
});

test('nobody else can send a heartbeat: unsigned, wrongly signed, stale and replayed requests are all refused and change nothing', async () => {
  const w = await makeWorker();
  const session = await w.login(OWNER);
  assert.equal((await w.send('POST', '/internal/heartbeat', { discordState: 'ready' })).status, 401, 'no signature');
  assert.equal((await w.bot('POST', '/internal/heartbeat', { discordState: 'ready' }, { secret: 'x'.repeat(40) })).status, 401, 'wrong secret');
  assert.equal((await w.bot('POST', '/internal/heartbeat', { discordState: 'ready' }, { signAt: w.clock.t - 10 * 60_000 })).status, 401, 'old signature');
  const r = await w.api('POST', '/internal/heartbeat', { session, body: { discordState: 'ready' } });
  assert.equal(r.status, 401, 'a signed-in dashboard user is not the bot');
  assert.equal(rows(w), 0, 'a refused request writes nothing');
  const nonce = 'ef'.repeat(16);
  assert.equal((await w.bot('POST', '/internal/heartbeat', { discordState: 'ready' }, { nonce })).status, 200);
  assert.equal((await w.bot('POST', '/internal/heartbeat', { discordState: 'ready' }, { nonce })).status, 401, 'replay');
  assert.equal(rows(w), 1);
});

test('receiving a heartbeat makes no Discord call at all', async () => {
  const w = await makeWorker();
  w.fake.calls.length = 0;
  await w.bot('POST', '/internal/heartbeat', { discordState: 'ready' });
  assert.deepEqual(w.fake.calls, []);
});

test('the existing queue heartbeat keeps working and feeds the same status', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grantView });
  const owner = await w.login(OWNER);
  await w.bot('POST', '/internal/queue/claim', { limit: 1, discordState: 'ready', botVersion: 't' });
  const r = await w.api('GET', STATUS, { session: owner });
  assert.deepEqual([r.json.state, r.json.gateway], ['online', 'connected']);
  assert.equal(rows(w), 1);
});

// ------------------------------------------------------------------ reading the status

test('the status endpoint gives each state exactly as the rules say', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grantView });
  const owner = await w.login(OWNER);
  const read = async () => (await w.api('GET', STATUS, { session: owner })).json;

  let s = await read();
  assert.deepEqual([s.state, s.gateway, s.lastHeartbeatAt], ['offline', 'unknown', null], 'before any heartbeat');

  await w.bot('POST', '/internal/heartbeat', { discordState: 'ready' });
  const sentAt = new Date(w.clock.t).toISOString();
  s = await read();
  assert.deepEqual([s.state, s.gateway, s.lastHeartbeatAt], ['online', 'connected', sentAt]);
  assert.equal(s.serverTime, sentAt);

  w.clock.t += 20_000;
  await w.bot('POST', '/internal/heartbeat', { discordState: 'reconnecting' });
  s = await read();
  assert.deepEqual([s.state, s.gateway], ['degraded', 'reconnecting']);
  await w.bot('POST', '/internal/heartbeat', { discordState: 'disconnected' });
  s = await read();
  assert.deepEqual([s.state, s.gateway], ['degraded', 'disconnected']);

  w.clock.t += BOT_STALE_MS + 1;
  s = await read();
  assert.deepEqual([s.state, s.gateway], ['offline', 'unknown'], 'stale: the old disconnected state is not shown as current');
  assert.ok(s.lastHeartbeatAt, 'the elapsed time still has something to count from');
});

test('the status answer holds nothing but the bot status', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grantView });
  await w.bot('POST', '/internal/heartbeat', { discordState: 'ready', botVersion: 'secret-build-7' });
  const r = await w.api('GET', STATUS, { session: await w.login(OWNER) });
  assert.deepEqual(Object.keys(r.json).sort(), ['gateway', 'lastHeartbeatAt', 'serverTime', 'staleAfterMs', 'state']);
  assert.equal(r.res.headers.get('cache-control'), 'no-store');
});

test('the status endpoint needs a login and the same access to the server as the rest of the dashboard', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grantView });
  await w.bot('POST', '/internal/heartbeat', { discordState: 'ready' });
  assert.equal((await w.send('GET', STATUS)).status, 401, 'no session');
  assert.equal((await w.api('GET', STATUS, { session: await w.login(STAFF) })).status, 200, 'a role granted view');
  assert.equal((await w.api('GET', STATUS, { session: await w.login(OWNER) })).status, 200, 'the owner');
  for (const [who, name] of [[STRANGER, 'someone not in the server'], [ADMIN, 'an administrator the owner has not granted anything']]) {
    assert.equal((await w.api('GET', STATUS, { session: await w.login(who) })).status, 403, name);
  }
});

test('nobody can read the status through a server they have no access to', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grantView });
  await w.bot('POST', '/internal/heartbeat', { discordState: 'ready' });
  const staff = await w.login(STAFF);
  const other = await w.api('GET', `/api/guilds/${G2}/bot-status`, { session: staff });
  assert.ok([403, 404].includes(other.status), `got ${other.status}`);
  assert.equal(other.json?.state, undefined, 'no status for a server you cannot use');
  assert.equal((await w.api('GET', '/api/guilds/not-a-guild/bot-status', { session: staff })).status >= 400, true);
});

test('reading the status adds no Discord call of its own: only the usual access check runs', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grantView });
  const staff = await w.login(STAFF);
  w.fake.calls.length = 0;
  assert.equal((await w.api('GET', STATUS, { session: staff })).status, 200);
  assert.ok(w.fake.calls.length > 0, 'the existing access check still asks Discord who this person is');
  assert.ok(w.fake.calls.every((c) => /^GET \/users\/@me\/guilds\//.test(c)), `unexpected Discord calls: ${w.fake.calls.join(' | ')}`);
});
