// Targeted checks for the shop-creation fix: nothing may stay "in progress" forever, and failures say why.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGuildService } from '../bot/discord/guilds.js';
import { createQueueWorker } from '../bot/queueWorker.js';
import { silentLogger } from '../shared/logger.js';
import { api, onSessionEnded, setCsrf, waitForTask } from '../dashboard/src/services/api.js';
import { OWNED_GUILD, OWNER, startFullStack } from './helpers/fullStack.js';
import { GUILD, makeDb } from './helpers/factory.js';

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);
const setupPayload = { guildId: GUILD, shopName: 'Shop', description: '', requestedBy: '700000000000000001' };

test('task store: a hung bot that keeps renewing its lease cannot hold a task past its deadline', async () => {
  let t = T0;
  const { db } = await makeDb({ now: () => new Date(t).toISOString() });
  const { taskId } = await db.tasks.enqueue({ guildId: GUILD, type: 'setup_guild', payload: setupPayload });
  const [leased] = await db.tasks.claim();
  t += 5 * 60_000;
  assert.equal(await db.tasks.extendLease(taskId, leased.leaseId), true, 'still inside the 10 minute deadline');
  t += 6 * 60_000; // past the deadline
  assert.equal(await db.tasks.extendLease(taskId, leased.leaseId), false, 'no renewal after the deadline');
  const seen = await db.tasks.getTask(GUILD, taskId); // the dashboard poll alone settles it
  assert.equal(seen.status, 'expired');
  assert.match(seen.errorMessage, /did not finish/);
  // the dedupe slot is free again, so "Create my shop" can be retried instead of returning the stuck task
  const retry = await db.tasks.enqueue({ guildId: GUILD, type: 'setup_guild', payload: setupPayload });
  assert.equal(retry.deduped, false);
});

test('queue worker: a handler that never settles is abandoned and reported as a retry with a reason', async () => {
  const acks = [];
  const worker = createQueueWorker({
    dashboard: { claim: async () => ({ tasks: [{ taskId: 'task_x', guildId: GUILD, type: 'setup_guild', payload: setupPayload, leaseId: 'l1' }], nextPollMs: 3000 }), ack: async (id, body) => { acks.push(body); return { ok: true }; }, extend: async () => true },
    runtime: { discord: { connected: true, state: 'ready' } }, handlers: { setup_guild: () => new Promise(() => {}) },
    authz: { authorize: async () => ({}) }, logger: silentLogger, config: { botVersion: 't' }, executionLimitMs: 40,
  });
  await worker.pollOnce();
  assert.equal(acks.length, 1);
  assert.equal(acks[0].outcome, 'retry');
  assert.equal(acks[0].errorCode, 'timeout');
  assert.match(acks[0].errorMessage, /waited too long for Discord/);
});

test('setup: Discord refusing the request fails at once and shows Discord\'s own reason', async () => {
  const s = await startFullStack();
  try {
    s.discord.guild.channels.create = async () => { throw Object.assign(new Error('Invalid Form Body'), { code: 50035, status: 400 }); };
    const api = await s.login();
    const r = await api('POST', `/api/guilds/${OWNED_GUILD}/setup`, { shopName: 'My Shop' });
    await s.drain();
    const task = (await api('GET', `/api/guilds/${OWNED_GUILD}/tasks/${r.json.taskId}`)).json.task;
    assert.equal(task.status, 'failed');
    assert.match(task.errorMessage, /creating the "RoShop Orders" category.*Invalid Form Body.*50035/);
    assert.equal(s.fake.count('shops'), 0);
  } finally { await s.stop(); }
});

test('setup: a stalled Discord request times out with a clear, retryable error naming the step', async () => {
  const s = await startFullStack();
  try {
    const guilds = createGuildService({ client: s.discord.client, djs: s.discord.djs, runtime: { shops: new Map() }, ui: {}, logger: silentLogger, stepTimeoutMs: 25 });
    s.discord.guild.channels.create = () => new Promise(() => {});
    await assert.rejects(() => guilds.setupGuild(OWNED_GUILD), (e) => e.status === 504 && e.code === 'discord_timeout' && /creating the "RoShop Orders" category/.test(e.message));
  } finally { await s.stop(); }
});

const jsonRes = (status, body) => ({ ok: status < 400, status, json: async () => body });
const withFetch = async (impl, fn) => { const real = globalThis.fetch; globalThis.fetch = impl; try { return await fn(); } finally { globalThis.fetch = real; } };

test('dashboard poller: brief outages are tolerated, shown as trouble, and the real result still arrives', async () => {
  let n = 0; const trouble = [];
  const task = await withFetch(async () => (++n <= 2 ? jsonRes(503, { error: 'authorization_unavailable', message: 'Could not confirm access' }) : jsonRes(200, { task: { taskId: 't', status: 'succeeded' } })),
    () => waitForTask('1', 't', () => {}, { intervalMs: 1, maxIntervalMs: 2, onTrouble: (x) => trouble.push(x) }));
  assert.equal(task.status, 'succeeded');
  assert.equal(trouble.filter(Boolean).length, 2);
  assert.equal(trouble.at(-1), null, 'trouble is cleared once contact returns');
});

test('dashboard poller: a permanent outage ends with an explanation instead of an endless spinner', async () => {
  const task = await withFetch(async () => jsonRes(503, { error: 'authorization_unavailable' }), () => waitForTask('1', 't', () => {}, { intervalMs: 1, maxIntervalMs: 2, maxTroubleMs: 30 }));
  assert.equal(task.status, 'unreachable');
  assert.match(task.errorMessage, /Lost contact/);
});

test('dashboard poller: stops when the person leaves the page, and reports a missing task id', async () => {
  const gone = await withFetch(async () => jsonRes(200, { task: { status: 'queued' } }), () => waitForTask('1', 't', () => {}, { intervalMs: 1, shouldStop: () => true }));
  assert.equal(gone.status, 'abandoned');
  assert.equal((await waitForTask('1', null)).status, 'failed');
});

test('setup end to end: the owner sees the task succeed and the shop is registered', async () => {
  const s = await startFullStack();
  try {
    const api = await s.login();
    const r = await api('POST', `/api/guilds/${OWNED_GUILD}/setup`, { shopName: 'My Shop' });
    assert.equal(r.status, 202);
    await s.drain();
    assert.equal((await api('GET', `/api/guilds/${OWNED_GUILD}/tasks/${r.json.taskId}`)).json.task.status, 'succeeded');
    const me = (await api('GET', '/api/me')).json.guilds.find((g) => g.id === OWNED_GUILD);
    assert.equal(me.registered, true);
    assert.ok(me.scopes.includes('view'), 'the refreshed identity carries the owner\'s permissions');
    assert.ok(OWNER);
  } finally { await s.stop(); }
});

test('dashboard: an ended session is reported once, centrally; a missing login or a re-auth request is not an ended session', async () => {
  let ended = 0;
  const off = onSessionEnded(() => { ended += 1; });
  const unauth = () => jsonRes(401, { error: 'unauthenticated', message: 'Please log in.' });
  await withFetch(async () => unauth(), async () => {
    setCsrf(null); // never signed in: the sign-in page is simply shown, no "session ended" notice
    await assert.rejects(() => api('GET', '/api/me', undefined, { quiet: true }), (e) => e.status === 401);
    assert.equal(ended, 0);
    setCsrf('csrf-token'); // signed in, then the server says the session is gone (expired, revoked, signed out elsewhere)
    await assert.rejects(() => api('GET', '/api/guilds/1/shop', undefined, { quiet: true }), (e) => e.status === 401);
    await assert.rejects(() => api('GET', '/api/guilds/1/status', undefined, { quiet: true }), (e) => e.status === 401);
    assert.equal(ended, 1, 'every page learns it from the same place, and only once');
  });
  setCsrf('csrf-token');
  await withFetch(async () => jsonRes(401, { error: 'reauth_required', message: 'Please confirm it is you.' }), async () => {
    await assert.rejects(() => api('PUT', '/api/guilds/1/shop', {}, { quiet: true }), (e) => e.code === 'reauth_required');
    assert.equal(ended, 1, 'asking for a recent login does not end the session');
  });
  off(); setCsrf(null);
});
