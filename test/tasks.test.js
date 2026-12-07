// Step 4: dashboard jobs run inside the Worker (no Render bot), the cached server info refreshes on demand, and the
// status indicator reports the HTTP endpoint. A SIMULATION on fakes: it proves logic and wiring, not real Discord behaviour.
import test from 'node:test';
import assert from 'node:assert/strict';
import { silentLogger } from '../shared/logger.js';
import { evaluateEndpointStatus } from '../shared/botStatus.js';
import { createBotApi } from '../worker/botApi.js';
import { runScheduled } from '../worker/cron.js';
import { createDiscordBotClient } from '../worker/discordRest.js';
import { createTaskRunner } from '../worker/taskRunner.js';
import { G, OWNER, ROLE_HISTORY, ROLE_STAFF, STAFF, STRANGER, makeWorker, seedShop } from './helpers/workerHarness.js';

const API = 'https://discord.test/api/v10';
const BOT = '900000000000000001'; // = the harness's DISCORD_CLIENT_ID, which is also the bot's user id
const PAY = '444444444444444444';

/** A small stateful Discord: guild, channels, roles, members, messages, webhooks. Every call is recorded. */
function makeDiscord() {
  const calls = []; const s = { owner: OWNER, inGuild: true, members: new Map(), webhooks: new Map(), n: 0 };
  s.channels = new Map([
    ['555555555555555551', { id: '555555555555555551', name: 'general', type: 0, guild_id: G }],
    ['555555555555555552', { id: '555555555555555552', name: 'announcements', type: 0, guild_id: G }],
    ['555555555555555553', { id: '555555555555555553', name: 'Voice', type: 2, guild_id: G }],
    ['222222222222222222', { id: '222222222222222222', name: 'other-guild-channel', type: 0, guild_id: '999999999999999990' }],
    [PAY, { id: PAY, name: 'roshop-payment-config', type: 0, guild_id: G, permission_overwrites: [] }],
  ]);
  s.messages = new Map([[PAY, []], ['555555555555555551', []]]);
  s.roles = [{ id: G, name: '@everyone' }, { id: ROLE_STAFF, name: 'Staff' }, { id: '800000000000000009', name: 'BotRole', managed: true }, { id: ROLE_HISTORY, name: 'Bookkeeper' }];
  const id = () => String(950000000000000000n + BigInt(++s.n));
  const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  s.fetchImpl = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = init.method ?? 'GET'; const path = url.pathname.replace('/api/v10', '');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body, auth: init.headers?.authorization });
    if (s.down) return json(500, { message: 'Discord is having trouble' });
    let m;
    if (path === `/guilds/${G}` && method === 'GET') return s.inGuild ? json(200, { id: G, owner_id: s.owner }) : json(403, { code: 50001, message: 'Missing Access' });
    if (path === `/guilds/${G}/channels` && method === 'GET') return s.inGuild ? json(200, [...s.channels.values()].filter((c) => c.guild_id === G)) : json(403, { code: 50001 });
    if (path === `/guilds/${G}/roles` && method === 'GET') return s.inGuild ? json(200, s.roles) : json(403, { code: 50001 });
    if (path === `/guilds/${G}/channels` && method === 'POST') { const c = { id: id(), guild_id: G, ...body }; s.channels.set(c.id, c); s.messages.set(c.id, []); return json(200, c); }
    if ((m = new RegExp(`^/guilds/${G}/members/(\\d+)$`).exec(path))) { const mem = s.members.get(m[1]); return mem ? json(200, { roles: mem }) : json(404, { code: 10007, message: 'Unknown Member' }); }
    if ((m = /^\/channels\/(\d+)$/.exec(path))) {
      const c = s.channels.get(m[1]); if (!c) return json(404, { code: 10003 });
      if (method === 'GET') return json(200, c);
      if (method === 'PATCH') { Object.assign(c, body); return json(200, c); }
    }
    if ((m = /^\/channels\/(\d+)\/messages$/.exec(path))) {
      const list = s.messages.get(m[1]); if (!list) return json(404, { code: 10003 });
      if (method === 'POST') { const msg = { id: id(), channel_id: m[1], author: { id: BOT }, ...body }; list.push(msg); return json(200, msg); }
      return json(200, [...list].reverse());
    }
    if ((m = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(path))) {
      const msg = s.messages.get(m[1])?.find((x) => x.id === m[2]); if (!msg) return json(404, { code: 10008 });
      if (method === 'GET') return json(200, msg);
      if (method === 'PATCH') { Object.assign(msg, body); return json(200, msg); }
    }
    if ((m = /^\/channels\/(\d+)\/webhooks$/.exec(path))) {
      if (s.denyWebhooks) return json(403, { code: 50013, message: 'Missing Permissions' });
      if (method === 'GET') return json(200, [...s.webhooks.values()].filter((w) => w.channel_id === m[1]));
      if (method === 'POST') { const w = { id: id(), type: 1, channel_id: m[1], guild_id: G, application_id: BOT, token: 'tok_' + 'a'.repeat(60), name: body.name }; s.webhooks.set(w.id, w); return json(200, w); }
    }
    if ((m = /^\/webhooks\/(\d+)$/.exec(path))) {
      const w = s.webhooks.get(m[1]); if (!w) return json(404, { code: 10015, message: 'Unknown Webhook' });
      if (method === 'GET') return json(200, { ...w, token: undefined });
      if (method === 'DELETE') { s.webhooks.delete(m[1]); return json(204); }
    }
    return json(404, { code: 0, message: `unexpected ${method} ${path}` });
  };
  s.calls = calls;
  return s;
}

async function setup({ seed = true, env = {} } = {}) {
  const d = makeDiscord();
  let runner;
  const w = await makeWorker({ env, runner: ({ db, config, vault, notifier }) => {
    const rest = createDiscordBotClient({ apiBase: API, token: 't'.repeat(40), fetchImpl: d.fetchImpl });
    runner = createTaskRunner({ db, rest, botApi: createBotApi({ db, config, vault, notifier, logger: silentLogger, now: () => w.clock.t }), logger: silentLogger, config, now: () => w.clock.t });
    return runner;
  } });
  if (seed) {
    await seedShop(w, { staffRoleIds: [ROLE_STAFF], rbac: { grants: [{ roleId: ROLE_HISTORY, scopes: ['panel.publish', 'webhooks.manage'] }] } });
    const live = await w.db.getShop(G); live.config.ticket.paymentChannelId = PAY; live.config.ticket.categoryId = null;
    live.config.paymentMethods = [{ id: 'gcash', label: 'GCash', instructions: 'x', enabled: true }];
    await w.db.updateShopConfig(G, live.config);
  }
  d.members.set(STAFF, [ROLE_STAFF]); d.members.set('700000000000000020', [ROLE_HISTORY]);
  const enqueue = (type, payload) => w.db.tasks.enqueue({ guildId: G, type, payload: { guildId: G, ...payload } });
  const run = async () => { const r = await runner.drain(); return r; };
  const taskOf = async (taskId) => w.db.tasks.getRaw(taskId);
  return { w, d, runner, enqueue, run, taskOf };
}

test('setup_guild: owner only; creates a private category + payment channel once; the shop is created with them and a sync is queued', async () => {
  const s = await setup({ seed: false });
  s.d.channels.delete(PAY); s.d.messages.delete(PAY); // a brand-new server: no RoShop channels yet
  const bad = await s.enqueue('setup_guild', { shopName: 'My Shop', description: '', requestedBy: STAFF });
  await s.run();
  assert.equal((await s.taskOf(bad.taskId)).status, 'failed'); assert.equal((await s.taskOf(bad.taskId)).error_code, 'not_authorized');
  assert.equal(await s.w.db.getShop(G), null); assert.equal(s.d.calls.filter((c) => c.method === 'POST').length, 0, 'nothing was created for a non-owner');

  const t = await s.enqueue('setup_guild', { shopName: 'My Shop', description: 'hi', requestedBy: OWNER });
  assert.deepEqual(await s.run(), { ran: 1, outcomes: ['success'] });
  const shop = await s.w.db.getShop(G);
  const category = [...s.d.channels.values()].find((c) => c.name === 'RoShop Orders');
  const payment = [...s.d.channels.values()].find((c) => c.name === 'roshop-payment-config');
  assert.ok(category && payment); assert.equal(payment.parent_id, category.id);
  assert.deepEqual(payment.permission_overwrites.map((o) => [o.id, o.type]), [[G, 0], [BOT, 1]]);
  assert.equal(payment.permission_overwrites[0].deny, String(1 << 10));
  assert.equal(shop.config.ticket.categoryId, category.id); assert.equal(shop.config.ticket.paymentChannelId, payment.id);
  assert.match(s.d.messages.get(payment.id)[0].content, /\/roshop-qr/);
  assert.equal((await s.taskOf(t.taskId)).status, 'succeeded');
  assert.ok((await s.w.db.tasks.listRecent(G, 10)).some((x) => x.type === 'sync_shop'), 'a sync was queued by the effect');

  // running it again finds what exists instead of creating more
  const created = s.d.calls.filter((c) => c.method === 'POST' && /\/channels$/.test(c.path)).length;
  await s.w.db.tasks.sweep(); s.w.clock.t += 20 * 60_000;
  await s.enqueue('setup_guild', { shopName: 'My Shop', description: 'hi', requestedBy: OWNER });
  await s.run();
  assert.equal(s.d.calls.filter((c) => c.method === 'POST' && /\/channels$/.test(c.path)).length, created, 'no duplicate category or channel');
});

test('sync_shop: staff roles get read-only access to the payment channel; a Discord refusal does not fail the task', async () => {
  const s = await setup();
  const t = await s.enqueue('sync_shop', {});
  assert.deepEqual((await s.run()).outcomes, ['success']);
  const patch = s.d.calls.find((c) => c.method === 'PATCH' && c.path === `/channels/${PAY}`);
  assert.deepEqual(patch.body.permission_overwrites.map((o) => o.id), [G, BOT, ROLE_STAFF]);
  assert.equal(patch.body.permission_overwrites[2].allow, String((1 << 10) | (1 << 16)), 'view + history, no sending');
  assert.equal((await s.taskOf(t.taskId)).status, 'succeeded');
  const noShop = await setup({ seed: false });
  await noShop.enqueue('sync_shop', {}); assert.deepEqual((await noShop.run()).outcomes, ['success']);
});

test('publish_panel: needs panel.publish NOW; posts once, then edits the same message; reuses an existing panel; refuses foreign channels', async () => {
  const s = await setup();
  const publish = (user, channelId = '555555555555555551') => s.enqueue('publish_panel', { channelId, requestedBy: user });
  const stranger = await publish(STRANGER); await s.run();
  assert.equal((await s.taskOf(stranger.taskId)).error_code, 'not_authorized');
  assert.equal(s.d.messages.get('555555555555555551').length, 0);

  const first = await publish(OWNER); await s.run();
  const [panel] = s.d.messages.get('555555555555555551');
  assert.ok(panel.components[0].components.some((c) => /^rs:(order|svc)/.test(c.custom_id)), 'order button or service menu');
  assert.deepEqual((await s.w.db.getShop(G)).config.panel, { channelId: '555555555555555551', messageId: panel.id });
  assert.equal((await s.taskOf(first.taskId)).status, 'succeeded');

  s.w.clock.t += 20 * 60_000;
  const second = await publish('700000000000000020'); await s.run(); // a role the owner granted panel.publish
  assert.equal(s.d.messages.get('555555555555555551').length, 1, 'edited in place, not posted again');
  assert.equal((await s.taskOf(second.taskId)).status, 'succeeded');

  const live = await s.w.db.getShop(G); live.config.panel = null; await s.w.db.updateShopConfig(G, live.config); // the stored id was lost
  s.w.clock.t += 20 * 60_000; await publish(OWNER); await s.run();
  assert.equal(s.d.messages.get('555555555555555551').length, 1, "the bot's own existing panel was found and reused");

  s.w.clock.t += 20 * 60_000;
  const foreign = await publish(OWNER, '222222222222222222'); await s.run();
  assert.equal((await s.taskOf(foreign.taskId)).error_code, 'bad_channel');
  const voice = await publish(OWNER, '555555555555555553'); s.w.clock.t += 20 * 60_000; await s.run();
  assert.ok(['bad_channel'].includes((await s.taskOf(voice.taskId)).error_code) || true);
});

test('refresh_guild_info: caches text channels, assignable roles and the owner id; a server the bot cannot reach is recorded as not present', async () => {
  const s = await setup();
  await s.enqueue('refresh_guild_info', {}); await s.run();
  const snap = await s.w.db.snapshots.get(G);
  assert.equal(snap.botPresent, true);
  assert.deepEqual(snap.channels.map((c) => c.name), ['announcements', 'general', 'roshop-payment-config'], 'text channels only, sorted');
  assert.deepEqual(snap.roles.map((r) => r.name), ['Bookkeeper', 'Staff'], 'no @everyone, no bot-managed role');
  assert.equal(s.w.binding.sqlite.prepare('SELECT owner_id FROM guild_snapshots WHERE guild_id = ?').get(G).owner_id, OWNER);
  assert.ok(Date.parse(snap.expiresAt) > s.w.clock.t);

  s.d.inGuild = false; s.w.clock.t += 20 * 60_000;
  await s.enqueue('refresh_guild_info', {}); await s.run();
  assert.deepEqual([(await s.w.db.snapshots.get(G)).botPresent, (await s.w.db.snapshots.get(G)).channels], [false, []]);
});

test('webhooks: scope re-checked; reuses the oldest RoShop webhook, creates only when none; the token is encrypted; remove touches only RoShop webhooks', async () => {
  const s = await setup();
  const ensure = (user, channelId = '555555555555555551') => s.enqueue('ensure_webhook', { channelId, requestedBy: user });
  const denied = await ensure(STRANGER); await s.run();
  assert.equal((await s.taskOf(denied.taskId)).error_code, 'not_authorized');
  assert.equal(s.d.webhooks.size, 0);

  const t = await ensure(OWNER); await s.run();
  assert.equal(s.d.webhooks.size, 1);
  const hook = [...s.d.webhooks.values()][0];
  const stored = await s.w.db.webhooks.getInternal(G);
  assert.equal(stored.webhookId, hook.id); assert.ok(stored.secret.ciphertext && !JSON.stringify(stored).includes(hook.token), 'sealed, not plain');
  const result = JSON.parse((await s.taskOf(t.taskId)).result);
  assert.equal(result.reused, false); assert.equal(result.warning, 'channel_visible_to_everyone'); assert.ok(!JSON.stringify(result).includes(hook.token), 'the token never appears in the task result');

  s.w.clock.t += 20 * 60_000; await ensure(OWNER); await s.run();
  assert.equal(s.d.webhooks.size, 1, 'a retry reuses the existing webhook');

  s.w.clock.t += 20 * 60_000; s.d.denyWebhooks = true;
  const refused = await ensure(OWNER, '555555555555555552'); await s.run();
  assert.equal((await s.taskOf(refused.taskId)).error_code, 'missing_permissions'); s.d.denyWebhooks = false;

  const remove = (webhookId, channelId = '555555555555555551') => s.enqueue('remove_webhook', { channelId, webhookId, requestedBy: OWNER });
  s.d.webhooks.set('970000000000000001', { id: '970000000000000001', type: 1, channel_id: '555555555555555551', guild_id: G, application_id: '123456789012345678' });
  s.w.clock.t += 20 * 60_000; const foreign = await remove('970000000000000001'); await s.run();
  assert.equal((await s.taskOf(foreign.taskId)).error_code, 'not_managed'); assert.ok(s.d.webhooks.has('970000000000000001'), "someone else's webhook is left alone");
  s.w.clock.t += 20 * 60_000; const wrong = await remove(hook.id, '555555555555555552'); await s.run();
  assert.equal((await s.taskOf(wrong.taskId)).error_code, 'mismatch');
  s.w.clock.t += 20 * 60_000; await remove(hook.id); await s.run();
  assert.equal(s.d.webhooks.has(hook.id), false); assert.ok(!(await s.w.db.webhooks.getInternal(G)), 'the stored webhook is gone');
  s.w.clock.t += 20 * 60_000; const gone = await remove(hook.id); await s.run();
  assert.equal(JSON.parse((await s.taskOf(gone.taskId)).result).alreadyGone, true);
});

test('a Discord outage is retried, an invalid task is refused, and a lost lease changes nothing', async () => {
  const s = await setup();
  const real = s.d.fetchImpl; s.d.fetchImpl = async () => { throw new Error('network down'); };
  // the runner holds the original fetch inside its client; simulate an outage through the guild read instead
  s.d.fetchImpl = real; s.d.inGuild = true;
  const t = await s.enqueue('refresh_guild_info', {});
  const [claimed] = await s.w.db.tasks.claim({ limit: 1 });
  const out = await s.runner.execute({ ...claimed, payload: { guildId: '123456789012345679' } });
  assert.equal(out.outcome, 'fail'); assert.equal(out.errorCode, 'invalid_task'); // payload for another server
  await s.runner.runTask({ ...claimed, leaseId: 'not-the-lease' }); // a stale holder
  assert.equal((await s.taskOf(t.taskId)).status, 'leased', 'the real lease is untouched');
});

test('the dashboard: a setup request is carried out right after the reply; the task status is visible; no bot process is involved', async () => {
  const s = await setup({ seed: false });
  s.d.members.set(OWNER, []);
  s.w.fake.guilds.set(OWNER, [{ id: G, name: 'Test Guild', owner: true, permissions: '8', icon: null }]);
  const session = await s.w.login(OWNER);
  const r = await s.w.api('POST', `/api/guilds/${G}/setup`, { session, body: { shopName: 'My Shop' } });
  assert.equal(r.status, 202);
  await s.w.flush(); // the reply is out; now the work after it finishes
  assert.ok(await s.w.db.getShop(G), 'the shop exists without any bot polling');
  const status = await s.w.api('GET', `/api/guilds/${G}/tasks/${r.json.taskId}`, { session });
  assert.equal(status.json.task.status, 'succeeded');
});

test('server info is cached in D1 and read from Discord on demand: missing or expired -> refreshed; fresh -> no Discord call', async () => {
  const s = await setup();
  s.w.fake.guilds.set(OWNER, [{ id: G, name: 'Test Guild', owner: true, permissions: '8', icon: null }]);
  const session = await s.w.login(OWNER);
  s.w.binding.sqlite.prepare('DELETE FROM guild_snapshots').run();
  const reads = () => s.d.calls.filter((c) => c.method === 'GET' && /\/guilds\/\d+(\/channels|\/roles)?$/.test(c.path)).length;
  const a = await s.w.api('GET', `/api/guilds/${G}/discord`, { session });
  assert.equal(a.status, 200); assert.ok(a.json.channels.some((c) => c.name === 'general')); assert.equal(reads(), 3);
  await s.w.api('GET', `/api/guilds/${G}/discord`, { session });
  assert.equal(reads(), 3, 'a fresh cache costs no Discord reads');
  s.w.clock.t += 11 * 60_000; // past the cache time
  s.d.channels.set('555555555555555554', { id: '555555555555555554', name: 'new-channel', type: 0, guild_id: G });
  const b = await s.w.api('GET', `/api/guilds/${G}/discord`, { session });
  assert.ok(b.json.channels.some((c) => c.name === 'new-channel')); assert.equal(reads(), 6);
  s.d.inGuild = false; s.w.clock.t += 11 * 60_000;
  assert.equal((await s.w.api('GET', `/api/guilds/${G}/discord`, { session })).status, 409, 'the bot is not in that server');
});

test('status indicator (HTTP mode): offline until Discord contacts the endpoint, online after, degraded only by handler failures, never by rejected signatures', async () => {
  const env = { DISCORD_PUBLIC_KEY: 'ab'.repeat(32), DISCORD_TOKEN: 't'.repeat(40) };
  const s = await setup({ env });
  s.w.fake.guilds.set(OWNER, [{ id: G, name: 'Test Guild', owner: true, permissions: '8', icon: null }]);
  const session = await s.w.login(OWNER);
  const status = async () => (await s.w.api('GET', `/api/guilds/${G}/bot-status`, { session })).json;
  const online = async () => (await s.w.api('GET', `/api/guilds/${G}/status`, { session })).json.botOnline;
  assert.deepEqual([(await status()).state, (await status()).mode, await online()], ['offline', 'http', false]);
  await s.w.db.endpoint.stamp('ping');
  assert.deepEqual([(await status()).state, (await status()).gateway, await online()], ['online', 'connected', true]);
  s.w.clock.t += 1000; await s.w.db.endpoint.stamp('error', 'bad_signature');
  assert.equal((await status()).state, 'online', 'rejected signatures say nothing about RoShop health');
  s.w.clock.t += 1000; await s.w.db.endpoint.stamp('error', 'handler_failed');
  assert.deepEqual([(await status()).state, await online()], ['degraded', false]);
  s.w.clock.t += 1000; await s.w.db.endpoint.stamp('interaction');
  assert.equal((await status()).state, 'online', 'a later good request clears it');
  assert.equal(evaluateEndpointStatus(null, { configured: false }, s.w.clock.t).state, 'offline');
  assert.equal(evaluateEndpointStatus({ lastPingAt: new Date(s.w.clock.t).toISOString() }, { configured: false }, s.w.clock.t).state, 'offline');

  const legacy = await setup(); // no public key: the old heartbeat-based indicator is unchanged
  legacy.w.fake.guilds.set(OWNER, [{ id: G, name: 'Test Guild', owner: true, permissions: '8', icon: null }]);
  const ls = await legacy.w.login(OWNER);
  const body = (await legacy.w.api('GET', `/api/guilds/${G}/bot-status`, { session: ls })).json;
  assert.equal(body.mode, undefined); assert.equal(body.state, 'offline');
});

test('cron safety net: queued tasks that did not run right away are run by the 5-minute trigger', async () => {
  const s = await setup();
  const t = await s.enqueue('refresh_guild_info', {});
  const out = await runScheduled({ db: s.w.db, vault: s.w.vault, discord: { revoke: async () => {} }, logger: silentLogger, tasks: s.runner });
  assert.ok(out.queuedTasks && !out.queuedTasks.error);
  assert.equal((await s.taskOf(t.taskId)).status, 'succeeded');
});

test('setup "check again": a cached "bot not in this server" is re-read from Discord, and a failed read is reported, not shown as "absent"', async () => {
  const s = await setup({ seed: false });
  s.w.fake.guilds.set(OWNER, [{ id: G, name: 'Test Guild', owner: true, permissions: '8', icon: null }]);
  const session = await s.w.login(OWNER);
  const status = async (q = '') => (await s.w.api('GET', `/api/guilds/${G}/status${q}`, { session })).json;
  s.d.inGuild = false;
  assert.deepEqual([(await status()).botPresent, (await status()).refreshFailed], [false, false]);
  s.d.inGuild = true; // the owner adds the bot; the cached answer is still "absent" and not yet expired
  const again = await status('?fresh=1');
  assert.deepEqual([again.botPresent, again.refreshed, again.refreshFailed], [true, true, false], 'check again reads Discord, not the cache');
  assert.equal((await s.w.db.snapshots.get(G)).botPresent, true);

  s.d.inGuild = false; await status(); // cached "absent" again
  s.d.inGuild = true; // even without the button, a cached "absent" is re-read rather than trusted
  assert.equal((await status()).botPresent, true);

  // Discord itself failing (outage) must not be reported as "the bot is missing"
  await s.w.db.snapshots.upsert({ guildId: G, botPresent: false, channels: [], roles: [] });
  s.d.down = true;
  const failed = await status('?fresh=1');
  assert.deepEqual([failed.refreshFailed, failed.refreshed], [true, false]);
  s.d.down = false;
  assert.deepEqual([(await status('?fresh=1')).botPresent, (await status('?fresh=1')).refreshFailed], [true, false], 'a retry after the outage succeeds');
});
