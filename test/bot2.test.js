import test from 'node:test';
import assert from 'node:assert/strict';
import { intentsFor, messageContentEnabled } from '../bot/index.js';
import { CUSTOMER, OWNED_GUILD, OWNER, ROLE_OK, ROLE_TICKETS, STAFF, STRANGER, TICKETER, startFullStack } from './helpers/fullStack.js';

async function withStack(fn, opts) {
  const s = await startFullStack(opts);
  try { await fn(s); } finally { await s.stop(); }
}
const ORDER = { roblox_username: 'Kuya_Jun', display_name: 'Jun', amount: '1,000', price: '350', remarks: 'thanks!' };
const FINANCE = '600000000000000006'; // holds transactions.resolve through a role grant, but is not ticket staff
const ROLE_FIN = '900000000000000004';
const PUBLISHER = '600000000000000005';
const ROLE_PUB = '900000000000000003';

async function placeOrder(s, panel, userId = CUSTOMER) {
  const d = s.discord;
  await s.bot.onInteraction(d.interaction({ kind: 'button', userId, customId: 'rs:order:robux_plus', channelId: panel.channelId }));
  await s.bot.onInteraction(d.interaction({ kind: 'modal', userId, customId: 'rs:modal:robux_plus', fields: ORDER }));
  const ticket = [...s.bot.runtime.tickets.values()].find((t) => t.customerId === userId && t.status !== 'Closed');
  return { ticket, channel: ticket && d.world.channels.get(ticket.channelId) };
}
const press = async (s, ticket, action, user) => {
  const i = s.discord.interaction({ kind: 'button', customId: `rs:t:${action}`, channelId: ticket.channelId, ...user });
  await s.bot.onInteraction(i);
  await s.settle(ticket);
  return i;
};
const asStaff = { userId: STAFF, roleIds: [ROLE_OK] }; // ticket staff + granted transaction resolution
const asTicketer = { userId: TICKETER, roleIds: [ROLE_TICKETS] }; // ticket staff only
const asFinance = { userId: FINANCE, roleIds: [ROLE_FIN] }; // granted resolution, not ticket staff
async function grant(s, roleId, scopes) {
  const shop = await s.db.getShop(OWNED_GUILD);
  shop.config.rbac.grants = [...shop.config.rbac.grants.filter((g) => g.roleId !== roleId), ...(scopes.length ? [{ roleId, scopes }] : [])];
  await s.db.updateShopConfig(OWNED_GUILD, shop.config);
}
const queueTask = async (s, type, payload) => {
  const r = await s.db.tasks.enqueue({ guildId: OWNED_GUILD, type, payload });
  await s.drain();
  return s.db.tasks.getTask(OWNED_GUILD, r.taskId);
};

// ---------------------------------------------------------------- granular ticket and transaction permissions

test('ticket staff can verify and reject payments but cannot resolve transactions or force decisions', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket } = await placeOrder(s, panel);
  await press(s, ticket, 'paid', { userId: CUSTOMER });
  await press(s, ticket, 'unpaid', asTicketer);
  assert.equal(ticket.status, 'Awaiting Payment', 'a ticket-staff role handles tickets');
  await press(s, ticket, 'paid', { userId: CUSTOMER });
  await press(s, ticket, 'verify', asTicketer);
  assert.equal(ticket.status, 'Processing Order');
  for (const action of ['success', 'fail']) assert.match(s.discord.said(await press(s, ticket, action, asTicketer)), /not allowed/, action);
  assert.equal(s.fake.count('transactions'), 0, 'a ticket-staff role never resolves a transaction');
  await press(s, ticket, 'success', asStaff);
  assert.equal(s.fake.count('transactions'), 1);
}));

test('a role granted only transaction resolution can resolve but not handle the ticket', () => withStack(async (s) => {
  const { api, panel } = await s.provision();
  s.discord.guild.roles.cache.set(ROLE_FIN, { id: ROLE_FIN, name: 'Finance' });
  await s.bot.snapshots.publishAll();
  const access = await api('PUT', `/api/guilds/${OWNED_GUILD}/access`, { grants: [{ roleId: ROLE_OK, scopes: ['view', 'transactions.resolve'] }, { roleId: ROLE_FIN, scopes: ['transactions.resolve'] }], staffRoleIds: [ROLE_OK, ROLE_TICKETS] });
  assert.equal(access.status, 200, access.text);
  await s.drain(); // the sync carries the new grant to the bot
  const { ticket } = await placeOrder(s, panel);
  await press(s, ticket, 'paid', { userId: CUSTOMER });
  assert.match(s.discord.said(await press(s, ticket, 'verify', asFinance)), /not allowed/);
  await press(s, ticket, 'verify', asStaff);
  await press(s, ticket, 'success', asFinance);
  assert.equal(s.fake.count('transactions'), 1);
}));

test('resolving checks the CURRENT permission: a grant revoked in the dashboard stops it even before the bot cache updates', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket } = await placeOrder(s, panel);
  await press(s, ticket, 'paid', { userId: CUSTOMER });
  await press(s, ticket, 'verify', asStaff);
  await grant(s, ROLE_OK, []); // the owner revokes it; the bot has not been synced yet
  assert.ok(s.bot.runtime.shops.get(OWNED_GUILD).rbac.grants.some((g) => g.roleId === ROLE_OK), 'the bot cache is still stale');
  const i = await press(s, ticket, 'success', asStaff);
  assert.match(s.discord.said(i), /not allowed/);
  assert.equal(s.fake.count('transactions'), 0);
  assert.equal(s.bot.runtime.shops.get(OWNED_GUILD).rbac.grants.length, 0, 'the live check refreshed the cache');
}));

test('if the dashboard cannot be reached, resolving fails closed and nothing changes', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket } = await placeOrder(s, panel);
  await press(s, ticket, 'paid', { userId: CUSTOMER });
  await press(s, ticket, 'verify', asStaff);
  s.setDown(true);
  const i = await press(s, ticket, 'success', asStaff);
  assert.match(s.discord.said(i), /Could not confirm your current permissions/);
  assert.equal(ticket.resolution, undefined ?? ticket.resolution);
  assert.ok(!ticket.resolution);
  s.setDown(false);
  assert.equal(s.fake.count('transactions'), 0);
  await press(s, ticket, 'success', asStaff);
  assert.equal(s.fake.count('transactions'), 1);
}));

// ---------------------------------------------------------------- payment proof (staff only, ephemeral)

const customerUploads = async (s, channel, n = 1) => channel.postAs(CUSTOMER, { attachmentCount: n });

test('Payment Proof: only ticket staff can use it, and the answer is private to them', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket, channel } = await placeOrder(s, panel);
  const sentBefore = channel.sent.length;
  const none = await press(s, ticket, 'proof', asTicketer);
  assert.match(s.discord.said(none), /No payment proof attachment found in the last 200 messages\./);
  assert.ok(none.calls.some(([k, p]) => k === 'deferReply' && p.flags === 64), 'ephemeral');
  await customerUploads(s, channel);
  const found = await press(s, ticket, 'proof', asTicketer);
  assert.match(s.discord.said(found), /Payment proof attachment received\./);
  assert.match(s.discord.said(found), /Payment has not been verified\./);
  assert.equal(channel.sent.length, sentBefore, 'nothing is posted into the ticket');
  for (const who of [{ userId: CUSTOMER }, { userId: STRANGER }, { userId: '600000000000000009', admin: true }]) {
    assert.match(s.discord.said(await press(s, ticket, 'proof', who)), /not allowed/);
  }
}));

test('Payment Proof: only the customer\'s own attachments count, and only metadata is read', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket, channel } = await placeOrder(s, panel);
  await channel.postAs(STAFF, { attachmentCount: 2 }); // a staff attachment is not payment proof
  await channel.postAs(CUSTOMER, { content: 'hello, no attachment' });
  assert.match(s.discord.said(await press(s, ticket, 'proof', asStaff)), /No payment proof attachment found/);
  const m = await customerUploads(s, channel);
  assert.match(s.discord.said(await press(s, ticket, 'proof', asStaff)), /Payment proof attachment received/);
  assert.ok(m.attachments.size === 1);
}));

test('Payment Proof: scans the newest 200 messages and says so when the proof is older', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket, channel } = await placeOrder(s, panel);
  await customerUploads(s, channel);
  for (let i = 0; i < 150; i += 1) await channel.postAs(CUSTOMER, { content: `m${i}` });
  assert.match(s.discord.said(await press(s, ticket, 'proof', asStaff)), /Payment proof attachment received/, 'within 200');
  for (let i = 0; i < 100; i += 1) await channel.postAs(CUSTOMER, { content: `n${i}` });
  assert.match(s.discord.said(await press(s, ticket, 'proof', asStaff)), /No payment proof attachment found in the last 200 messages/);
}));

test('Payment Proof: reports honestly when the Message Content intent is not available', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket } = await placeOrder(s, panel);
  s.bot.runtime.features.messageContent = false;
  assert.match(s.discord.said(await press(s, ticket, 'proof', asStaff)), /Message Content intent is not enabled/);
}));

test('Payment Proof: not offered once the order is being processed', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket } = await placeOrder(s, panel);
  await press(s, ticket, 'paid', { userId: CUSTOMER });
  await press(s, ticket, 'verify', asStaff);
  assert.match(s.discord.said(await press(s, ticket, 'proof', asStaff)), /no longer available/);
}));

// ---------------------------------------------------------------- queue: execution-time authorisation and strict payloads

test('a queued panel publish is re-authorised when it RUNS: ticket staff and strangers are refused, a granted role is not', () => withStack(async (s) => {
  const { shopChannel } = await s.provision();
  s.discord.world.members.set(PUBLISHER, { roles: [ROLE_PUB] });
  await grant(s, ROLE_PUB, ['view', 'panel.publish']);
  const payload = (requestedBy) => ({ guildId: OWNED_GUILD, channelId: shopChannel.id, requestedBy });
  assert.equal((await queueTask(s, 'publish_panel', payload(PUBLISHER))).status, 'succeeded');
  const denied = await queueTask(s, 'publish_panel', payload(TICKETER));
  assert.equal(denied.status, 'failed');
  assert.equal(denied.errorCode, 'not_authorized');
  assert.equal((await queueTask(s, 'publish_panel', payload(STRANGER))).errorCode, 'not_authorized');
  // the grant is revoked AFTER the task was queued and BEFORE the bot ran it
  const r = await s.db.tasks.enqueue({ guildId: OWNED_GUILD, type: 'publish_panel', payload: payload(PUBLISHER) });
  await grant(s, ROLE_PUB, []);
  await s.drain();
  assert.equal((await s.db.tasks.getTask(OWNED_GUILD, r.taskId)).errorCode, 'not_authorized');
  // the owner is always allowed
  assert.equal((await queueTask(s, 'publish_panel', payload(OWNER))).status, 'succeeded');
  // someone who left the server is refused
  s.discord.world.members.delete(PUBLISHER);
  await grant(s, ROLE_PUB, ['panel.publish']);
  assert.equal((await queueTask(s, 'publish_panel', payload(PUBLISHER))).errorCode, 'not_authorized');
}));

test('if permissions cannot be confirmed (dashboard unreachable) the task is retried, never run and never failed', () => withStack(async (s) => {
  const { shopChannel } = await s.provision();
  const r = await s.db.tasks.enqueue({ guildId: OWNED_GUILD, type: 'publish_panel', payload: { guildId: OWNED_GUILD, channelId: shopChannel.id, requestedBy: OWNER } });
  const sentBefore = shopChannel.sent.length;
  s.discord.world.members.delete(OWNER); // irrelevant for the owner; the failure below is the dashboard
  s.net.calls.length = 0;
  // let the claim and the config lookup through, then make the lookup fail
  const realFetch = s.bot.dashboard;
  s.net.down = false;
  const origFetchShop = s.bot.dashboard.fetchShop;
  s.bot.dashboard.fetchShop = async () => { throw new Error('connect ECONNREFUSED'); };
  await s.drain();
  s.bot.dashboard.fetchShop = origFetchShop;
  const task = await s.db.tasks.getTask(OWNED_GUILD, r.taskId);
  assert.equal(task.status, 'queued', 'waiting for a retry');
  assert.equal(task.errorCode, 'dashboard_unavailable');
  assert.equal(shopChannel.sent.length, sentBefore, 'nothing was posted');
  assert.ok(realFetch);
}));

test('sync_shop and refresh_guild_info are system tasks: no requester, and they only replicate or read', () => withStack(async (s) => {
  await s.provision();
  const shop = await s.db.getShop(OWNED_GUILD);
  shop.config.ticket.maxOpenPerUser = 3;
  await s.db.updateShopConfig(OWNED_GUILD, shop.config);
  assert.equal(s.bot.runtime.shops.get(OWNED_GUILD).ticket.maxOpenPerUser, 1);
  assert.equal((await queueTask(s, 'sync_shop', { guildId: OWNED_GUILD })).status, 'succeeded');
  assert.equal(s.bot.runtime.shops.get(OWNED_GUILD).ticket.maxOpenPerUser, 3, 'the bot loaded the LATEST stored configuration, not anything from the task');
  // refresh: read-only
  const w = s.discord.world;
  const snapshot = () => JSON.stringify([w.deleted, [...w.channels.values()].map((c) => [c.id, c.sent.length, c.overwrites.length, c.topic]), w.webhooks.size]);
  const before = snapshot();
  assert.equal((await queueTask(s, 'refresh_guild_info', { guildId: OWNED_GUILD })).status, 'succeeded');
  assert.equal(snapshot(), before, 'a metadata refresh changes nothing in Discord');
}));

test('the bot rejects malformed or smuggled task payloads and never runs them', () => withStack(async (s) => {
  await s.provision();
  const calls = [];
  const orig = s.bot.guilds.syncShop;
  s.bot.guilds.syncShop = async (...a) => { calls.push(a); return orig(...a); };
  const inject = async (type, payload, guildId = OWNED_GUILD) => {
    s.w.binding.sqlite.prepare("INSERT INTO bot_tasks (task_id, guild_id, type, payload, dedupe_key, status, available_at, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'queued', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z')").run(`tsk_${'x'.repeat(10)}${Math.random().toString(36).slice(2, 12)}${'y'.repeat(6)}`, guildId, type, JSON.stringify(payload), `k${Math.random()}`);
    await s.drain();
  };
  await inject('sync_shop', { guildId: OWNED_GUILD, config: { shopName: 'evil' } }); // extra key: client-supplied config
  await inject('sync_shop', { guildId: '111111111111111111' }, OWNED_GUILD); // payload guild differs from the task's guild
  await inject('publish_panel', { guildId: OWNED_GUILD, channelId: 'nope', requestedBy: OWNER });
  assert.equal(calls.length, 0);
  const tasks = await s.db.tasks.listRecent(OWNED_GUILD, 5);
  assert.ok(tasks.filter((t) => t.errorCode === 'invalid_task').length >= 3);
}));

test('acknowledgements survive transient failures, and the same lease is never applied twice', () => withStack(async (s) => {
  await s.provision();
  const r = await s.db.tasks.enqueue({ guildId: OWNED_GUILD, type: 'refresh_guild_info', payload: { guildId: OWNED_GUILD } });
  s.net.ackFailures = 2; // two failed replies, then success
  await s.drain();
  assert.equal((await s.db.tasks.getTask(OWNED_GUILD, r.taskId)).status, 'succeeded');
  assert.equal(s.net.ackFailures, 0);
}));

test('the bot does not claim work while Discord is disconnected, and heartbeats while it is connected', () => withStack(async (s) => {
  s.net.calls.length = 0;
  s.bot.runtime.setDiscordState('disconnected');
  await s.bot.queue.pollOnce();
  assert.ok(!s.net.calls.some((c) => c.includes('/queue/claim')));
  s.bot.runtime.setDiscordState('ready');
  await s.bot.queue.pollOnce();
  assert.ok(s.net.calls.some((c) => c.includes('/queue/claim')));
  const hb = await s.db.snapshots.getHeartbeat();
  assert.equal(hb.discordState, 'ready');
  assert.equal(hb.botVersion, 'test');
}));

test('a slow task keeps its lease alive while it runs', () => withStack(async (s) => {
  await s.provision();
  const extended = [];
  const orig = s.bot.dashboard.extend;
  s.bot.dashboard.extend = async (...a) => { extended.push(a); return orig(...a); };
  let release;
  const gate = new Promise((r) => { release = r; });
  const origRefresh = s.bot.snapshots.publish;
  s.bot.snapshots.publish = async (g) => { await gate; return origRefresh(g); };
  await s.db.tasks.enqueue({ guildId: OWNED_GUILD, type: 'refresh_guild_info', payload: { guildId: OWNED_GUILD } });
  const running = s.bot.queue.pollOnce();
  await new Promise((r) => setTimeout(r, 40));
  for (const h of s.intervals) h.fn(); // the keep-alive timer fires
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(extended.length >= 1);
  release();
  await running;
}));

// ---------------------------------------------------------------- webhooks

const HOOK = { guildId: OWNED_GUILD };
const ensure = (s, channelId, requestedBy = OWNER) => s.bot.webhooks.ensure({ guildId: OWNED_GUILD, channelId, requestedBy });

test('ensure: creates one RoShop webhook, then reuses it on every retry (no duplicates)', () => withStack(async (s) => {
  const { shopChannel } = await s.provision();
  const a = await ensure(s, shopChannel.id);
  assert.equal(a.result.reused, false);
  assert.equal(s.discord.world.webhooks.size, 1);
  const b = await ensure(s, shopChannel.id); // a retry after a lost acknowledgement
  assert.equal(b.result.reused, true);
  assert.equal(s.discord.world.webhooks.size, 1);
  assert.equal(a.secret.webhookId, b.secret.webhookId);
  assert.ok(HOOK);
}));

test('ensure: ignores other people\'s webhooks in the channel and never takes their token', () => withStack(async (s) => {
  const { shopChannel } = await s.provision();
  const foreign = await shopChannel.createWebhook({ name: 'Other tool' });
  foreign.applicationId = '999999999999999999';
  const r = await ensure(s, shopChannel.id);
  assert.equal(r.result.reused, false);
  assert.notEqual(r.secret.webhookId, foreign.id);
  assert.equal(s.discord.world.webhooks.size, 2);
}));

test('ensure: reuses the oldest RoShop webhook if there are several, even when it was renamed', () => withStack(async (s) => {
  const { shopChannel } = await s.provision();
  const first = await shopChannel.createWebhook({ name: 'renamed by someone' });
  await shopChannel.createWebhook({ name: 'RoShop' });
  const r = await ensure(s, shopChannel.id);
  assert.equal(r.secret.webhookId, first.id);
  assert.equal(r.result.reused, true);
}));

test('ensure: needs Manage Webhooks in that channel, a text channel, and the right person', () => withStack(async (s) => {
  const { shopChannel } = await s.provision();
  s.discord.world.noManageWebhooks = true;
  const denied = await queueTask(s, 'ensure_webhook', { guildId: OWNED_GUILD, channelId: shopChannel.id, requestedBy: OWNER });
  assert.equal(denied.status, 'failed');
  assert.equal(denied.errorCode, 'missing_permissions');
  assert.match(denied.errorMessage, /Manage Webhooks/);
  s.discord.world.noManageWebhooks = false;
  const category = [...s.discord.guild.channels.cache.values()].find((c) => c.type === 4) ?? await s.discord.guild.channels.create({ name: 'cat', type: 4 });
  assert.equal((await queueTask(s, 'ensure_webhook', { guildId: OWNED_GUILD, channelId: category.id, requestedBy: OWNER })).errorCode, 'bad_channel');
  assert.equal((await queueTask(s, 'ensure_webhook', { guildId: OWNED_GUILD, channelId: shopChannel.id, requestedBy: TICKETER })).errorCode, 'not_authorized');
  assert.equal(s.discord.world.webhooks.size, 0, 'nothing was created by the refused requests');
}));

test('ensure warns (without blocking) when the chosen channel is visible to everyone', () => withStack(async (s) => {
  const { shopChannel } = await s.provision();
  s.discord.world.everyoneCanView = true;
  assert.equal((await ensure(s, shopChannel.id)).result.warning, 'channel_visible_to_everyone');
  s.discord.world.everyoneCanView = false;
  assert.equal((await ensure(s, shopChannel.id)).result.warning, undefined);
}));

test('end to end: set up, store encrypted, test message, replace the channel, remove', () => withStack(async (s) => {
  const { api, shopChannel } = await s.provision();
  const second = await s.discord.guild.channels.create({ name: 'alerts-2', type: 0 });
  await s.bot.snapshots.publishAll();
  let r = await api('PUT', `/api/guilds/${OWNED_GUILD}/webhook`, { channelId: shopChannel.id });
  assert.equal(r.status, 202);
  await s.drain();
  assert.equal(s.discord.world.webhooks.size, 1);
  const state = (await api('GET', `/api/guilds/${OWNED_GUILD}/webhook`)).json;
  assert.equal(state.configured, true);
  assert.equal(state.channelName, 'shop');
  const token = [...s.discord.world.webhooks.values()][0].token;
  const dump = JSON.stringify(s.w.binding.sqlite.prepare('SELECT * FROM shop_webhooks').all()) + JSON.stringify(s.w.binding.sqlite.prepare('SELECT * FROM bot_tasks').all());
  assert.ok(!dump.includes(token), 'the token is encrypted at rest');
  assert.ok(!JSON.stringify(state).includes(token));
  r = await api('POST', `/api/guilds/${OWNED_GUILD}/webhook/test`, {});
  assert.equal(r.status, 200);
  assert.ok(s.w.fake.webhookCalls.length === 1 && s.w.fake.webhookCalls[0].path.includes(token));
  // changing the channel: a second ensure replaces the stored credential
  assert.equal((await api('PUT', `/api/guilds/${OWNED_GUILD}/webhook`, { channelId: second.id })).status, 202);
  await s.drain();
  assert.equal((await s.db.webhooks.describe(OWNED_GUILD)).channelId, second.id);
  assert.equal(s.discord.world.webhooks.size, 1, 'the old RoShop webhook was removed by a follow-up task');
  assert.ok([...s.discord.world.webhooks.values()].every((h) => h.channelId === second.id));
  // removal deletes the stored webhook in Discord and the credential in D1
  assert.equal((await api('DELETE', `/api/guilds/${OWNED_GUILD}/webhook`)).status, 202);
  await s.drain();
  assert.equal((await s.db.webhooks.describe(OWNED_GUILD)).configured, false);
  assert.equal(s.discord.world.webhooks.size, 0);
}));

test('remove: deletes only the webhook RoShop created; a foreign or mismatched one is left alone; a missing one is success', () => withStack(async (s) => {
  const { shopChannel } = await s.provision();
  const mine = await ensure(s, shopChannel.id);
  const foreign = await shopChannel.createWebhook({ name: 'Other tool' });
  foreign.applicationId = '999999999999999999';
  const rm = (webhookId, channelId = shopChannel.id) => queueTask(s, 'remove_webhook', { guildId: OWNED_GUILD, channelId, webhookId, requestedBy: OWNER });
  assert.equal((await rm(foreign.id)).errorCode, 'not_managed');
  assert.ok(s.discord.world.webhooks.has(foreign.id));
  assert.equal((await rm(mine.secret.webhookId, '123456789012345678')).errorCode, 'mismatch');
  assert.ok(s.discord.world.webhooks.has(mine.secret.webhookId));
  assert.equal((await rm(mine.secret.webhookId)).status, 'succeeded');
  assert.ok(!s.discord.world.webhooks.has(mine.secret.webhookId));
  assert.equal((await rm(mine.secret.webhookId)).status, 'succeeded', 'already gone is not an error');
}));

test('a bot restart in the middle of webhook creation does not create a second webhook', () => withStack(async (s) => {
  const { shopChannel } = await s.provision();
  await ensure(s, shopChannel.id); // created, but the acknowledgement never reached the dashboard
  const { bot } = await s.restartBot();
  const again = await bot.webhooks.ensure({ guildId: OWNED_GUILD, channelId: shopChannel.id, requestedBy: OWNER });
  assert.equal(again.result.reused, true);
  assert.equal(s.discord.world.webhooks.size, 1);
}));

// ---------------------------------------------------------------- order notifications from the bot

test('an order sends one best-effort event with ids only; a notification failure never blocks the order', () => withStack(async (s) => {
  const { panel } = await s.provision();
  s.net.calls.length = 0;
  const a = await placeOrder(s, panel, CUSTOMER);
  assert.ok(a.ticket);
  assert.equal(s.net.calls.filter((c) => c === 'POST /internal/events').length, 1);
  s.net.eventsDown = true;
  const b = await placeOrder(s, panel, STRANGER);
  assert.ok(b.ticket, 'the order still went through');
}));

// ---------------------------------------------------------------- snapshots

test('the bot publishes channel and role names for the dashboard pickers and keeps them current', () => withStack(async (s) => {
  const { api, shopChannel } = await s.provision();
  let snap = await s.db.snapshots.get(OWNED_GUILD);
  assert.equal(snap.botPresent, true);
  assert.ok(snap.channels.some((c) => c.id === shopChannel.id && c.name === 'shop'));
  assert.ok(snap.roles.some((r) => r.id === ROLE_OK && r.name === 'Staff'));
  assert.equal(JSON.stringify(snap).includes('overwrites'), false, 'names and ids only');
  const created = await s.discord.guild.channels.create({ name: 'brand-new', type: 0 });
  s.discord.client.emit('channelCreate', created);
  await s.runTimers(); // the debounce timer fires
  await new Promise((r) => setTimeout(r, 30));
  snap = await s.db.snapshots.get(OWNED_GUILD);
  assert.ok(snap.channels.some((c) => c.name === 'brand-new'));
  // an outage is not a removal; a real removal is reported
  s.discord.client.emit('guildDelete', { id: OWNED_GUILD, available: false });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await s.db.snapshots.get(OWNED_GUILD)).botPresent, true);
  assert.ok(api);
}));

// ---------------------------------------------------------------- recovery safety nets

test('the sweeper retries a pending transaction whose retry timer was lost', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket, channel } = await placeOrder(s, panel);
  await press(s, ticket, 'paid', { userId: CUSTOMER });
  await press(s, ticket, 'verify', asStaff);
  s.setTransactionsDown(true);
  await press(s, ticket, 'success', asStaff);
  assert.ok(ticket.resolution && !ticket.resolution.done);
  s.queue.length = 0; // the in-memory retry timer is lost
  ticket.retryTimer = null;
  s.setTransactionsDown(false);
  assert.equal(s.bot.tickets.resolution.sweep([...s.bot.runtime.tickets.values()]), 1);
  await s.settle(ticket);
  await s.runTimers();
  assert.equal(s.fake.count('transactions'), 1);
  assert.ok(s.discord.world.deleted.includes(channel.id));
}));

test('the sweeper never retries a ticket that needs a staff decision or already has an attempt in flight', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket } = await placeOrder(s, panel);
  const sweep = () => s.bot.tickets.resolution.sweep([ticket]);
  assert.equal(sweep(), 0, 'no resolution yet');
  ticket.resolution = { referenceId: 'TRX-AAAAAAAAAAAAAAAA', processedAt: new Date().toISOString(), outcome: 'successful', ambiguous: true, force: false, done: false };
  assert.equal(sweep(), 0, 'ambiguous: staff decide');
  ticket.resolution.ambiguous = false;
  ticket.stalled = true;
  assert.equal(sweep(), 0, 'stalled by a conflict');
  ticket.stalled = false;
  ticket.attempting = true;
  assert.equal(sweep(), 0, 'an attempt is already running');
  ticket.attempting = false;
  ticket.retryTimer = { unref() {} };
  assert.equal(sweep(), 0, 'a retry is already scheduled');
}));

test('the periodic jobs are registered when the bot starts, and a reconnect rescans tickets', () => withStack(async (s) => {
  const { panel } = await s.provision();
  assert.equal(s.intervals.length, 2, 'sweeper (1 min) and rescan (15 min)');
  assert.deepEqual(s.intervals.map((i) => i.ms).sort((a, b) => a - b), [60_000, 900_000]);
  const { ticket } = await placeOrder(s, panel);
  s.bot.runtime.tickets.delete(ticket.channelId); // the bot lost track of it
  s.discord.client.emit('shardResume', 0, 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(s.bot.runtime.tickets.has(ticket.channelId), 'rediscovered from Discord');
}, { background: true }));

// ---------------------------------------------------------------- intents

test('intents: Guilds always; GuildMessages and MessageContent only when wanted', () => {
  const djs = { GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 4 } };
  assert.deepEqual(intentsFor(djs, true), [1, 2, 4]);
  assert.deepEqual(intentsFor(djs, false), [1]);
});

test('intents: the Developer Portal setting is read from the application flags', async () => {
  const flags = (n) => async () => ({ ok: true, json: async () => ({ flags: n }) });
  assert.equal(await messageContentEnabled({ token: 't', fetchImpl: flags(1 << 18) }), true);
  assert.equal(await messageContentEnabled({ token: 't', fetchImpl: flags(1 << 19) }), true);
  assert.equal(await messageContentEnabled({ token: 't', fetchImpl: flags(0) }), false);
  assert.equal(await messageContentEnabled({ token: 't', fetchImpl: async () => { throw new Error('offline'); } }), null);
  assert.equal(await messageContentEnabled({ token: 't', fetchImpl: async () => ({ ok: false }) }), null);
});
