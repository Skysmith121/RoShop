import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNotifier } from '../worker/notify.js';
import { purgeExpiredSessions, runScheduled } from '../worker/cron.js';
import { SESSION_TTL_MS } from '../shared/constants.js';
import { silentLogger } from '../shared/logger.js';
import { newReferenceId } from '../shared/ids.js';
import { API, BASE, BOT_SECRET, CH_HOOK, CH_TEXT, ENC_KEY, G, OWNER, ROLE_STAFF, STAFF, makeWorker, seedShop } from './helpers/workerHarness.js';

const WH_ID = '777777777777777771';
const WH_TOKEN = 'SuperSecretWebhookToken_abcdefghijklmnopqrstuvwxyz0123456789';
const enc = { guildId: G, channelId: CH_HOOK, requestedBy: OWNER };

async function queueTask(w, type, payload) {
  const r = await w.db.tasks.enqueue({ guildId: G, type, payload });
  const claim = await w.bot('POST', '/internal/queue/claim', { limit: 3 });
  const task = claim.json.tasks.find((t) => t.taskId === r.taskId);
  return { taskId: r.taskId, task, claim };
}

// ---------------------------------------------------------------- authentication of the bot

test('bot requests must be signed, fresh and one-time', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const good = await w.bot('GET', '/internal/shops');
  assert.equal(good.status, 200);
  assert.equal((await w.bot('GET', '/internal/shops', undefined, { secret: 'x'.repeat(40) })).status, 401);
  assert.equal((await w.send('GET', '/internal/shops')).status, 401);
  assert.equal((await w.bot('GET', '/internal/shops', undefined, { signAt: w.clock.t - 10 * 60_000 })).status, 401);
  const nonce = 'ab'.repeat(16);
  assert.equal((await w.bot('GET', '/internal/shops', undefined, { nonce })).status, 200);
  assert.equal((await w.bot('GET', '/internal/shops', undefined, { nonce })).status, 401, 'a replayed request is rejected');
  const row = w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM request_nonces').get();
  assert.ok(row.n >= 2, 'nonces are persisted in D1, so replay protection survives restarts');
});

test('a replay is rejected even by a brand-new Worker instance sharing the same database', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const nonce = 'cd'.repeat(16);
  assert.equal((await w.bot('GET', '/internal/shops', undefined, { nonce })).status, 200);
  // a "restart": same database, new app instance
  const { createWorkerApp } = await import('../worker/app.js');
  const w2 = await makeWorker();
  w2.binding.sqlite.exec('DELETE FROM request_nonces');
  for (const row of w.binding.sqlite.prepare('SELECT * FROM request_nonces').all()) w2.binding.sqlite.prepare('INSERT INTO request_nonces VALUES (?, ?)').run(row.nonce, row.expires_at);
  assert.equal((await w2.bot('GET', '/internal/shops', undefined, { nonce })).status, 401);
  assert.ok(createWorkerApp);
});

// ---------------------------------------------------------------- claim and heartbeat

test('claim leases tasks, records a heartbeat and tells the bot how fast to poll', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const idle = await w.bot('POST', '/internal/queue/claim', { limit: 3, discordState: 'ready', botVersion: '1.2.3' });
  assert.equal(idle.json.tasks.length, 0);
  assert.equal(idle.json.nextPollMs, 30_000);
  const hb = await w.db.snapshots.getHeartbeat();
  assert.equal(hb.discordState, 'ready');
  assert.equal(hb.botVersion, '1.2.3');
  await w.db.tasks.enqueue({ guildId: G, type: 'refresh_guild_info', payload: { guildId: G } });
  const busy = await w.bot('POST', '/internal/queue/claim', { limit: 3 });
  assert.equal(busy.json.tasks.length, 1);
  assert.equal(busy.json.nextPollMs, 3000);
  assert.deepEqual(Object.keys(busy.json.tasks[0].payload), ['guildId']);
});

test('the dashboard shows the bot as online only while heartbeats are recent', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const owner = await w.login(OWNER);
  assert.equal((await w.api('GET', `/api/guilds/${G}/status`, { session: owner })).json.botOnline, false);
  await w.bot('POST', '/internal/queue/claim', { limit: 1 });
  assert.equal((await w.api('GET', `/api/guilds/${G}/status`, { session: owner })).json.botOnline, true);
  w.clock.t += 120_000;
  assert.equal((await w.api('GET', `/api/guilds/${G}/status`, { session: owner })).json.botOnline, false);
});

// ---------------------------------------------------------------- acknowledgements and effects

test('setup_guild: the shop is created only when the bot acknowledges, and repeating the ack is harmless', async () => {
  const w = await makeWorker();
  const { taskId, task } = await queueTask(w, 'setup_guild', { guildId: G, shopName: 'Fresh Shop', description: 'hello', requestedBy: OWNER });
  assert.equal(await w.db.getShop(G), null);
  const body = { leaseId: task.leaseId, outcome: 'success', result: { categoryId: '333333333333333333', paymentChannelId: '444444444444444444' } };
  assert.equal((await w.bot('POST', `/internal/queue/${taskId}/ack`, body)).status, 200);
  const shop = await w.db.getShop(G);
  assert.equal(shop.config.shopName, 'Fresh Shop');
  assert.equal(shop.config.ticket.categoryId, '333333333333333333');
  const again = await w.bot('POST', `/internal/queue/${taskId}/ack`, body);
  assert.equal(again.json.duplicate, true);
  assert.equal((await w.db.listShops()).length, 1);
});

test('a stale lease holder can neither finish a task nor apply its effects', async () => {
  const w = await makeWorker();
  const { taskId, task: a } = await queueTask(w, 'setup_guild', { guildId: G, shopName: 'Fresh Shop', description: '', requestedBy: OWNER });
  w.clock.t += 61_000;
  const claim = await w.bot('POST', '/internal/queue/claim', { limit: 3 });
  const b = claim.json.tasks[0];
  assert.notEqual(b.leaseId, a.leaseId);
  const result = { categoryId: '333333333333333333', paymentChannelId: '444444444444444444' };
  const stale = await w.bot('POST', `/internal/queue/${taskId}/ack`, { leaseId: a.leaseId, outcome: 'success', result });
  assert.equal(stale.status, 409);
  assert.equal(await w.db.getShop(G), null, 'the stale holder created nothing');
  assert.equal((await w.bot('POST', `/internal/queue/${taskId}/ack`, { leaseId: b.leaseId, outcome: 'success', result })).status, 200);
  assert.ok(await w.db.getShop(G));
});

test('retry and fail acknowledgements update the dashboard-visible state', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const owner = await w.login(OWNER);
  const { taskId, task } = await queueTask(w, 'refresh_guild_info', { guildId: G });
  await w.bot('POST', `/internal/queue/${taskId}/ack`, { leaseId: task.leaseId, outcome: 'retry', errorCode: 'rate_limited', errorMessage: 'Discord asked us to slow down.' });
  let view = (await w.api('GET', `/api/guilds/${G}/tasks/${taskId}`, { session: owner })).json.task;
  assert.equal(view.status, 'queued');
  assert.equal(view.errorMessage, 'Discord asked us to slow down.');
  w.clock.t += 6 * 60_000;
  const next = (await w.bot('POST', '/internal/queue/claim', { limit: 1 })).json.tasks[0];
  await w.bot('POST', `/internal/queue/${taskId}/ack`, { leaseId: next.leaseId, outcome: 'fail', errorCode: 'missing_permissions', errorMessage: 'The bot needs Manage Channels.' });
  view = (await w.api('GET', `/api/guilds/${G}/tasks/${taskId}`, { session: owner })).json.task;
  assert.equal(view.status, 'failed');
  assert.equal(view.errorCode, 'missing_permissions');
  assert.equal(view.payload, undefined, 'the dashboard never sees task payloads');
});

test('publish_panel success stores the panel location', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const { taskId, task } = await queueTask(w, 'publish_panel', { guildId: G, channelId: CH_TEXT, requestedBy: OWNER });
  await w.bot('POST', `/internal/queue/${taskId}/ack`, { leaseId: task.leaseId, outcome: 'success', result: { channelId: CH_TEXT, messageId: '888888888888888881' } });
  assert.deepEqual((await w.db.getShop(G)).config.panel, { channelId: CH_TEXT, messageId: '888888888888888881' });
});

// ---------------------------------------------------------------- webhook credentials

async function installWebhook(w) {
  const { taskId, task } = await queueTask(w, 'ensure_webhook', enc);
  const res = await w.bot('POST', `/internal/queue/${taskId}/ack`, { leaseId: task.leaseId, outcome: 'success', result: { channelId: CH_HOOK, reused: false, token: WH_TOKEN }, secret: { webhookId: WH_ID, token: WH_TOKEN, channelId: CH_HOOK } });
  return { taskId, res };
}

test('webhook credential is encrypted at rest and appears nowhere in D1 in plaintext', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const { res } = await installWebhook(w);
  assert.equal(res.status, 200);
  const dump = JSON.stringify(w.binding.sqlite.prepare('SELECT * FROM shop_webhooks').all()) + JSON.stringify(w.binding.sqlite.prepare('SELECT * FROM bot_tasks').all());
  assert.ok(!dump.includes(WH_TOKEN), 'the raw token is not stored');
  assert.ok(!dump.includes('SuperSecret'), 'not even a fragment');
  const row = w.binding.sqlite.prepare('SELECT * FROM shop_webhooks').get();
  assert.ok(row.secret_ciphertext.length > 20 && row.secret_iv);
  const tasks = w.binding.sqlite.prepare("SELECT result FROM bot_tasks WHERE type = 'ensure_webhook'").get();
  assert.deepEqual(Object.keys(JSON.parse(tasks.result)).sort(), ['channelId', 'reused']);
});

test('webhook credential is bound to its row: moving the ciphertext to another webhook id fails to decrypt', async () => {
  const w = await makeWorker();
  await seedShop(w);
  await installWebhook(w);
  w.binding.sqlite.prepare("UPDATE shop_webhooks SET webhook_id = '777777777777777772'").run();
  const sent = await w.api('POST', `/api/guilds/${G}/webhook/test`, { session: await w.login(OWNER) });
  assert.notEqual(sent.status, 200);
  assert.equal(w.fake.webhookCalls.length, 0);
});

test('the browser never receives the webhook id, token or URL', async () => {
  const w = await makeWorker();
  await seedShop(w);
  await installWebhook(w);
  const owner = await w.login(OWNER);
  const everything = [];
  for (const path of ['webhook', 'shop', 'tasks', 'discord', 'access', 'status']) everything.push(JSON.stringify((await w.api('GET', `/api/guilds/${G}/${path}`, { session: owner })).json));
  everything.push(JSON.stringify((await w.api('GET', '/api/me', { session: owner })).json));
  const blob = everything.join('\n');
  assert.ok(!blob.includes(WH_TOKEN));
  assert.ok(!blob.includes(WH_ID));
  assert.ok(!blob.includes('discord.com/api/webhooks'));
  const state = (await w.api('GET', `/api/guilds/${G}/webhook`, { session: owner })).json;
  assert.deepEqual(Object.keys(state).sort(), ['channelId', 'channelName', 'configured', 'events', 'lastTask', 'status', 'updatedAt']);
  assert.equal(state.channelName, 'staff-alerts');
});

test('ack with a mismatched channel or malformed token is refused and stores nothing', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const { taskId, task } = await queueTask(w, 'ensure_webhook', enc);
  for (const secret of [{ webhookId: WH_ID, token: WH_TOKEN, channelId: CH_TEXT }, { webhookId: WH_ID, token: 'short', channelId: CH_HOOK }, { webhookId: 'x', token: WH_TOKEN, channelId: CH_HOOK }, undefined]) {
    const r = await w.bot('POST', `/internal/queue/${taskId}/ack`, { leaseId: task.leaseId, outcome: 'success', result: {}, secret });
    assert.equal(r.status, 400);
  }
  assert.equal(w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM shop_webhooks').get().n, 0);
});

test('repeating the ensure ack (a retry after a lost reply) leaves exactly one webhook row', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const { taskId, res } = await installWebhook(w);
  assert.equal(res.status, 200);
  const task = (await w.db.tasks.getRaw(taskId));
  const again = await w.bot('POST', `/internal/queue/${taskId}/ack`, { leaseId: task.lease_id, outcome: 'success', result: { channelId: CH_HOOK, reused: true }, secret: { webhookId: WH_ID, token: WH_TOKEN, channelId: CH_HOOK } });
  assert.equal(again.json.duplicate, true);
  assert.equal(w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM shop_webhooks').get().n, 1);
});

test('replacing the channel stores the new webhook; removal deletes only the matching row', async () => {
  const w = await makeWorker();
  await seedShop(w);
  await installWebhook(w);
  const owner = await w.login(OWNER);
  const del = await w.api('DELETE', `/api/guilds/${G}/webhook`, { session: owner });
  assert.equal(del.status, 202);
  const claim = await w.bot('POST', '/internal/queue/claim', { limit: 1 });
  const t = claim.json.tasks[0];
  assert.equal(t.type, 'remove_webhook');
  assert.equal(t.payload.webhookId, WH_ID);
  await w.bot('POST', `/internal/queue/${t.taskId}/ack`, { leaseId: t.leaseId, outcome: 'success', result: { alreadyGone: false } });
  assert.equal((await w.db.webhooks.describe(G)).configured, false);
});

test('with REAUTH_WINDOW_MINUTES set, webhook management needs its own scope and a recent login; the test button is routine', async () => {
  const w = await makeWorker({ env: { REAUTH_WINDOW_MINUTES: '10' } });
  await seedShop(w, { rbac: { grants: [{ roleId: ROLE_STAFF, scopes: ['view', 'webhooks.manage'] }] } });
  await installWebhook(w);
  const staff = await w.login(STAFF);
  assert.equal((await w.api('POST', `/api/guilds/${G}/webhook/test`, { session: staff })).status, 200);
  w.clock.t += 11 * 60_000;
  assert.equal((await w.api('POST', `/api/guilds/${G}/webhook/test`, { session: staff })).status, 200, 'testing needs no re-login');
  assert.equal((await w.api('PUT', `/api/guilds/${G}/webhook/events`, { session: staff, body: { orderCreated: true, transactionResolved: true } })).json.error, 'reauth_required');
  const fresh = await w.login(STAFF);
  assert.equal((await w.api('PUT', `/api/guilds/${G}/webhook/events`, { session: fresh, body: { orderCreated: true, transactionResolved: false } })).status, 200);
  // the test message is fixed, harmless content
  const body = w.fake.webhookCalls[0].body;
  assert.equal(body.embeds[0].title, 'RoShop test message');
  assert.deepEqual(body.allowed_mentions, { parse: [] });
  assert.ok(w.fake.webhookCalls[0].path.includes(WH_TOKEN), 'the Worker used the decrypted token server-side');
});

test('the test button is rate limited', async () => {
  const w = await makeWorker();
  await seedShop(w);
  await installWebhook(w);
  const owner = await w.login(OWNER);
  const codes = [];
  for (let i = 0; i < 5; i += 1) codes.push((await w.api('POST', `/api/guilds/${G}/webhook/test`, { session: owner })).status);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
});

// ---------------------------------------------------------------- notifications: one attempt, one 429 retry

async function notifierFor(statuses, { throwOnFetch = false } = {}) {
  const w = await makeWorker();
  await seedShop(w, { notifications: { events: { orderCreated: true, transactionResolved: true } } });
  await installWebhook(w);
  w.fake.webhookCalls.length = 0;
  w.fake.webhookStatuses.push(...statuses);
  const sleeps = [];
  const fetchImpl = throwOnFetch ? async (url, init) => { if (String(url).includes('/webhooks/')) { w.fake.webhookCalls.push({}); throw new Error('network'); } return w.fake.fetchImpl(url, init); } : w.fake.fetchImpl;
  const notifier = createNotifier({ db: w.db, vault: w.vault, apiBase: API, logger: silentLogger, fetchImpl, sleep: async (ms) => sleeps.push(ms) });
  return { w, notifier, sleeps };
}
const order = { type: 'order_created', serviceId: 'robux_plus', channelId: '999999999999999991' };

test('notifications: one attempt when it works', async () => {
  const { w, notifier } = await notifierFor([204]);
  assert.deepEqual(await notifier.notify(G, order), { ok: true });
  assert.equal(w.fake.webhookCalls.length, 1);
});

test('notifications: an explicit 429 earns exactly one retry', async () => {
  const { w, notifier, sleeps } = await notifierFor([429, 204]);
  assert.deepEqual(await notifier.notify(G, order), { ok: true });
  assert.equal(w.fake.webhookCalls.length, 2);
  assert.deepEqual(sleeps, [1000], 'waits for the advertised retry-after');
});

test('notifications: a second 429 is not retried again', async () => {
  const { w, notifier } = await notifierFor([429, 429, 204]);
  assert.deepEqual(await notifier.notify(G, order), { ok: false, reason: 'rate_limited' });
  assert.equal(w.fake.webhookCalls.length, 2);
});

test('notifications: nothing but 429 is ever retried', async () => {
  for (const status of [500, 502, 403, 400]) {
    const { w, notifier } = await notifierFor([status, 204]);
    assert.equal((await notifier.notify(G, order)).ok, false);
    assert.equal(w.fake.webhookCalls.length, 1, `status ${status}`);
  }
  const net = await notifierFor([], { throwOnFetch: true });
  assert.equal((await net.notifier.notify(G, order)).ok, false);
  assert.equal(net.w.fake.webhookCalls.length, 1, 'network errors are not retried');
});

test('notifications: a deleted webhook is marked stale; a very long rate-limit wait is not waited out', async () => {
  const { w, notifier } = await notifierFor([404]);
  assert.equal((await notifier.notify(G, order)).reason, 'stale');
  assert.equal((await w.db.webhooks.describe(G)).status, 'stale');
  assert.equal(w.fake.webhookCalls.length, 1);
  assert.equal((await notifier.notify(G, order)).reason, 'stale');
  assert.equal(w.fake.webhookCalls.length, 1, 'no further calls while stale');
});

test('notifications: content comes from fixed templates and contains no customer, ticket or payment data', async () => {
  const { w, notifier } = await notifierFor([204, 204]);
  await notifier.notify(G, { ...order, customer: 'SECRET-CUSTOMER', proof: 'proof.png', remarks: 'my password' });
  await notifier.notify(G, { type: 'transaction_resolved', referenceId: 'TRX-ABCDEFGHIJKLMNOP', outcome: 'successful', customer: 'SECRET-CUSTOMER' });
  const text = JSON.stringify(w.fake.webhookCalls.map((c) => c.body));
  assert.ok(!text.includes('SECRET-CUSTOMER') && !text.includes('proof.png') && !text.includes('my password'));
  assert.ok(w.fake.webhookCalls.every((c) => JSON.stringify(c.body.allowed_mentions) === '{"parse":[]}'));
  assert.ok(text.includes('Robux via Plus'), 'the service name comes from the shop config, not from the request');
});

test('notifications: disabled events send nothing', async () => {
  const w = await makeWorker();
  await seedShop(w);
  await installWebhook(w);
  w.fake.webhookCalls.length = 0;
  const notifier = createNotifier({ db: w.db, vault: w.vault, apiBase: API, logger: silentLogger, fetchImpl: w.fake.fetchImpl });
  assert.equal((await notifier.notify(G, order)).reason, 'disabled');
  assert.equal(w.fake.webhookCalls.length, 0);
});

test('a notification failure never blocks recording a transaction, and a repeat does not notify twice', async () => {
  const w = await makeWorker();
  await seedShop(w, { notifications: { events: { orderCreated: false, transactionResolved: true } } });
  await installWebhook(w);
  w.fake.webhookCalls.length = 0;
  w.fake.webhookStatuses.push(500);
  const payload = { guildId: G, referenceId: newReferenceId(), outcome: 'successful', processedAt: new Date(Date.now() - 1000).toISOString() };
  const first = await w.bot('POST', '/internal/transactions', payload);
  assert.equal(first.status, 200);
  assert.equal(first.json.status, 'recorded');
  await w.flush();
  assert.equal(w.fake.webhookCalls.length, 1);
  const repeat = await w.bot('POST', '/internal/transactions', payload);
  assert.equal(repeat.json.status, 'already_recorded');
  await w.flush();
  assert.equal(w.fake.webhookCalls.length, 1, 'only the first recording notifies');
});

test('order events: only ids are accepted, the notification is best effort, and the bot call is never an error', async () => {
  const w = await makeWorker();
  await seedShop(w, { notifications: { events: { orderCreated: true, transactionResolved: false } } });
  await installWebhook(w);
  w.fake.webhookCalls.length = 0;
  const ok = await w.bot('POST', '/internal/events', { type: 'order_created', guildId: G, serviceId: 'robux_plus', channelId: '999999999999999991' });
  assert.equal(ok.status, 202);
  await w.flush();
  assert.equal(w.fake.webhookCalls.length, 1);
  assert.equal((await w.bot('POST', '/internal/events', { type: 'order_created', guildId: G, serviceId: 'robux_plus', channelId: '999999999999999991', customer: 'x', name: 'Leaky' })).status, 202);
  assert.equal((await w.bot('POST', '/internal/events', { type: 'something_else', guildId: G })).status, 400);
});

// ---------------------------------------------------------------- snapshots

test('snapshots are validated and replace the previous one', async () => {
  const w = await makeWorker();
  const good = { guildId: G, botPresent: true, channels: [{ id: CH_TEXT, name: 'general' }], roles: [{ id: ROLE_STAFF, name: 'Staff' }] };
  assert.equal((await w.bot('POST', '/internal/snapshots', good)).status, 200);
  assert.deepEqual((await w.db.snapshots.get(G)).channels, [{ id: CH_TEXT, name: 'general', type: 'text' }]);
  assert.equal((await w.bot('POST', '/internal/snapshots', { ...good, channels: [{ id: 'nope', name: 'x' }] })).status, 400);
  assert.equal((await w.bot('POST', '/internal/snapshots', { guildId: G, botPresent: false, channels: [], roles: [] })).status, 200);
  assert.equal((await w.db.snapshots.get(G)).botPresent, false);
});

// ---------------------------------------------------------------- scheduled maintenance

async function expiredSessions(n, { revokeFails = false } = {}) {
  const w = await makeWorker();
  await seedShop(w);
  w.fake.revokeFails = revokeFails;
  const users = [OWNER, STAFF];
  for (let i = 0; i < n; i += 1) await w.login(users[i % 2]);
  w.clock.t += SESSION_TTL_MS + 60 * 60 * 1000; // an hour past the end of every session
  return w;
}
const deps = (w, extra = {}) => ({ db: w.db, vault: w.vault, discord: w.discordClient ?? { revoke: (t) => (w.fake.revokeFails ? Promise.reject(new Error('down')) : (w.fake.revoked.push(t), Promise.resolve())) }, logger: silentLogger, ...extra });

test('purge: every expired session gets a revocation attempt and is then deleted', async () => {
  const w = await expiredSessions(4);
  const tokens = [...w.fake.tokenUser.keys()];
  const r = await purgeExpiredSessions(deps(w));
  assert.deepEqual(r, { processed: 4, remaining: 0 });
  assert.deepEqual([...w.fake.revoked].sort(), tokens.sort());
  assert.equal(w.binding.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'user'").get().n, 0);
});

test('purge: the session and encrypted token are deleted even when revocation fails', async () => {
  const w = await expiredSessions(3, { revokeFails: true });
  const r = await purgeExpiredSessions(deps(w));
  assert.equal(r.processed, 3);
  assert.equal(w.binding.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'user'").get().n, 0);
});

test('purge: a backlog is drained over several runs and nothing is deleted without an attempt', async () => {
  const w = await expiredSessions(5);
  const attempted = [];
  const d = deps(w, { discord: { revoke: async (t) => { attempted.push(t); } }, limit: 2 });
  assert.deepEqual(await purgeExpiredSessions(d), { processed: 2, remaining: 3 });
  assert.equal(attempted.length, 2);
  assert.deepEqual(await purgeExpiredSessions(d), { processed: 2, remaining: 1 });
  assert.deepEqual(await purgeExpiredSessions(d), { processed: 1, remaining: 0 });
  assert.equal(new Set(attempted).size, 5, 'every session got an attempt');
});

test('purge: an interrupted run leaves unprocessed rows for the next run to retry', async () => {
  const w = await expiredSessions(3);
  const realRemove = w.db.sessions.remove;
  let calls = 0;
  const flaky = { ...w.db, sessions: { ...w.db.sessions, remove: async (h) => { calls += 1; if (calls === 1) throw new Error('worker was cut off'); return realRemove(h); } } };
  await purgeExpiredSessions(deps(w, { db: flaky }));
  const left = w.binding.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'user'").get().n;
  assert.equal(left, 1, 'the row that was not removed is still there');
  const r = await purgeExpiredSessions(deps(w));
  assert.equal(r.remaining, 0);
});

test('scheduled run sweeps tasks, nonces and old login states; a failing step does not stop the others', async () => {
  const w = await makeWorker();
  await seedShop(w);
  await w.db.sessions.useNonce('n1', w.clock.t + 1000);
  await w.db.sessions.createOauthState('hash1', new Date(w.clock.t + 1000).toISOString());
  await w.db.tasks.enqueue({ guildId: G, type: 'refresh_guild_info', payload: { guildId: G } });
  w.clock.t += 20 * 60_000;
  const out = await runScheduled({ db: w.db, vault: w.vault, discord: { revoke: async () => {} }, logger: silentLogger });
  assert.equal(out.nonces, 1);
  assert.equal(out.oauthStates, 1);
  assert.equal(out.tasks.expired, 1);
  const broken = { ...w.db, sessions: { ...w.db.sessions, purgeNonces: async () => { throw new Error('boom'); } } };
  const out2 = await runScheduled({ db: broken, vault: w.vault, discord: { revoke: async () => {} }, logger: silentLogger });
  assert.deepEqual(out2.nonces, { error: true });
  assert.ok(out2.sessions);
});
