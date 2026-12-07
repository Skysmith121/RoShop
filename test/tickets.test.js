// Step 3: the complete ticket lifecycle on the Worker (order flow, payment and staff buttons with click locks, /cancel, cron timers).
// A SIMULATION on fakes (fake D1, a stateful fake Discord REST, a fake Roblox). It proves logic and wiring, not real Discord or Cloudflare behaviour.
import test from 'node:test';
import assert from 'node:assert/strict';
import { silentLogger } from '../shared/logger.js';
import { runScheduled } from '../worker/cron.js';
import { createDiscordHandlers } from '../worker/discordHandlers.js';
import { createDiscordBotClient } from '../worker/discordRest.js';
import { createInteractionEndpoint } from '../worker/interactions.js';
import { createTicketService, UNPAID_CLOSE_DEFAULT_MS } from '../worker/tickets.js';
import { G, OWNER, ROLE_HISTORY, ROLE_STAFF, STAFF, STRANGER, makeWorker, seedShop } from './helpers/workerHarness.js';

const API = 'https://discord.test/api/v10';
const APP_ID = '999999999999999999';
const CUSTOMER = '700000000000000009';
const STAFF2 = '700000000000000010';
const CATEGORY = '333333333333333333';
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');

/** A small stateful Discord: channels, messages (with attachments), edits, deletes. Every call is recorded. */
function makeDiscord(state) {
  const calls = []; const channels = new Map(); const messages = new Map(); let n = 0;
  const nextId = () => String(900000000000000000n + BigInt(++n));
  const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = init.method ?? 'GET'; const path = url.pathname.replace('/api/v10', '');
    let body = init.body;
    let files = [];
    if (body instanceof FormData) { files = [...body.entries()].filter(([k]) => k.startsWith('files[')).map(([, f]) => f); body = body.get('payload_json'); }
    body = typeof body === 'string' ? JSON.parse(body) : undefined;
    calls.push({ method, path, host: url.host, body, files, auth: init.headers?.authorization });
    if (url.host === 'cdn.discordapp.com') return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 });
    let m;
    if (method === 'GET' && path === `/guilds/${G}`) return json(200, { id: G, owner_id: OWNER });
    if (method === 'GET' && path === '/applications/@me') return json(200, { flags: state.contentIntent ? 1 << 18 : 0 });
    if (method === 'POST' && path === `/guilds/${G}/channels`) { const id = nextId(); channels.set(id, { id, ...body }); messages.set(id, []); return json(200, { id, name: body.name }); }
    if ((m = /^\/channels\/(\d+)$/.exec(path)) && method === 'DELETE') { if (!channels.has(m[1])) return json(404, { code: 10003, message: 'Unknown Channel' }); channels.delete(m[1]); messages.delete(m[1]); return json(204); }
    if ((m = /^\/channels\/(\d+)\/messages$/.exec(path))) {
      const list = messages.get(m[1]);
      if (!list) return json(404, { code: 10003, message: 'Unknown Channel' });
      if (method === 'POST') { const id = nextId(); const msg = { id, channel_id: m[1], author: { id: state.botId }, embeds: body.embeds ?? [], components: body.components ?? [], content: body.content ?? '', attachments: files.map((f, i) => ({ id: String(i), filename: f.name, content_type: f.type, url: `https://cdn.discordapp.com/attachments/${m[1]}/${id}/${f.name}` })) }; list.push(msg); return json(200, msg); }
      if (method === 'GET') return json(200, [...list].reverse().slice(0, Number(url.searchParams.get('limit') ?? 50)));
    }
    if ((m = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(path))) {
      const list = messages.get(m[1]); const msg = list?.find((x) => x.id === m[2]);
      if (!msg) return json(404, { code: 10008, message: 'Unknown Message' });
      if (method === 'GET') return json(200, msg);
      if (method === 'PATCH') { Object.assign(msg, { embeds: body.embeds ?? msg.embeds, components: body.components ?? msg.components }); return json(200, msg); }
      if (method === 'DELETE') { list.splice(list.indexOf(msg), 1); return json(204); }
    }
    if (method === 'PUT' && /^\/channels\/\d+\/permissions\//.test(path)) return json(204);
    if (path.startsWith('/webhooks/')) return json(200, {});
    return json(404, { code: 0, message: `unexpected ${method} ${path}` });
  };
  return { fetchImpl, calls, channels, messages, addMessage: (channelId, msg) => { const id = nextId(); const full = { id, channel_id: channelId, embeds: [], attachments: [], content: '', ...msg }; messages.get(channelId).push(full); return full; } };
}

async function setup({ methods = true, staffRoles = [ROLE_STAFF], closeAction = 'delete' } = {}) {
  const w = await makeWorker();
  const cfg = await seedShop(w, { staffRoleIds: staffRoles, rbac: { grants: [{ roleId: ROLE_HISTORY, scopes: ['transactions.resolve'] }] } });
  const live = await w.db.getShop(G);
  live.config.ticket.closeAction = closeAction;
  live.config.ticket.closeDelaySeconds = 30;
  if (methods) live.config.paymentMethods = [{ id: 'gcash', label: 'GCash', instructions: 'Send to 0917…', enabled: true }];
  await w.db.updateShopConfig(G, live.config);
  const state = { contentIntent: true, botId: APP_ID };
  const discord = makeDiscord(state);
  const rest = createDiscordBotClient({ apiBase: API, token: 't'.repeat(40), fetchImpl: discord.fetchImpl });
  const roblox = { lookup: async (name) => (name === 'ghost' ? { status: 'not_found' } : name === 'down' ? { status: 'unavailable' } : { status: 'found', profile: { id: '123456', name, displayName: name, avatarUrl: null, profileUrl: `https://www.roblox.com/users/123456/profile` } }) };
  const notes = [];
  const notifier = { notify: async (g, e) => { notes.push(e); } };
  const config = { ...w.config, discordClientId: APP_ID, discordPublicKey: '', discordToken: 't'.repeat(40) };
  const tickets = createTicketService({ db: w.db, rest, logger: silentLogger, roblox, config, notifier, fetchImpl: discord.fetchImpl, now: () => w.clock.t });
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  config.discordPublicKey = hex(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const endpoint = createInteractionEndpoint({ config, db: w.db, rest, logger: silentLogger, handlers: createDiscordHandlers({ db: w.db, rest, logger: silentLogger, tickets, fetchImpl: discord.fetchImpl }), now: () => w.clock.t });
  let seq = 0;
  const post = async (payload) => {
    const body = JSON.stringify(payload); const timestamp = String(Math.floor(w.clock.t / 1000));
    const sig = hex(new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(timestamp + body))));
    const res = await endpoint.handle(new Request('https://dash.test/discord', { method: 'POST', headers: { 'x-signature-timestamp': timestamp, 'x-signature-ed25519': sig }, body }), w.ctx);
    return res.json();
  };
  const base = (type, user, extra) => ({ id: `7${String(++seq).padStart(17, '0')}`, type, application_id: APP_ID, token: `tok${seq}`, guild_id: G, member: { user: { id: user }, roles: extra?.roles ?? [] }, ...extra });
  const s = { w, state, discord, rest, tickets, endpoint, roblox, notes, config, post, base };
  const surface = (r, before) => { // the answer to a button is a placeholder; what the person is TOLD arrives right after, as a private message or an edit
    if (r.type !== 5 && r.type !== 6) return r;
    const told = discord.calls.slice(before).filter((c) => c.path.startsWith('/webhooks/') && c.body?.content).map((c) => c.body.content);
    return told.length ? { ...r, data: { ...(r.data ?? {}), content: told.at(-1) } } : r;
  };
  s.press = async (customId, user, extra = {}) => { const before = discord.calls.length; const r = await post(base(3, user, { channel_id: extra.channel_id, message: extra.message, data: { custom_id: customId, component_type: 2, values: extra.values }, roles: extra.roles })); await w.flush(); return surface(r, before); };
  s.submit = async (customId, user, values, extra = {}) => { const r = await post(base(5, user, { channel_id: extra.channel_id, message: extra.message, roles: extra.roles, data: { custom_id: customId, components: Object.entries(values).map(([k, v]) => ({ type: 1, components: [{ type: 4, custom_id: k, value: v }] })) } })); await w.flush(); return r; };
  s.command = async (name, user, options, extra = {}) => { const r = await post(base(2, user, { channel_id: extra.channel_id, roles: extra.roles, data: { name, options } })); await w.flush(); return r; };
  s.edits = (token) => discord.calls.filter((c) => c.method === 'PATCH' && c.path.includes('/messages/@original') && (!token || c.path.includes(`/${token}/`)));
  s.lastEdit = () => s.edits().at(-1)?.body;
  s.followups = () => discord.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/webhooks/')).map((c) => c.body.content);
  s.countCalls = (method, re) => discord.calls.filter((c) => c.method === method && re.test(c.path)).length;
  s.ticketRow = async (channelId) => (await w.db.tickets.contextByChannel(channelId, G)).ticket;
  s.card = (channelId, messageId) => discord.messages.get(channelId).find((m) => m.id === messageId);
  s.footer = (channelId, messageId) => s.card(channelId, messageId).embeds[0].footer.text;
  s.fields = (channelId, messageId) => Object.fromEntries(s.card(channelId, messageId).embeds[0].fields.map((f) => [f.name, f.value]));

  /** The whole order flow for one customer: returns the ticket. */
  s.order = async (customer = CUSTOMER, username = 'builderman') => {
    await s.submit('rs:modal:robux_plus', customer, { roblox_username: username, display_name: 'Builder', amount: '1000', price: '350', remarks: '' });
    const confirm = s.lastEdit();
    const draftId = confirm.components[0].components[0].custom_id.split(':')[3];
    await s.press(`rs:c:ok:${draftId}`, customer);
    const { rows } = await w.db.tickets.dueTimers('9999-01-01T00:00:00.000Z', 50).then((t) => ({ rows: t }));
    const channelId = [...discord.channels.keys()].at(-1);
    const row = await s.ticketRow(channelId);
    return { draftId, channelId, row, ticketId: row.ticketId, messageId: row.messageId, timers: rows };
  };
  s.msgFor = (t) => s.card(t.channelId, t.messageId);
  s.staffPress = (t, action, user, extra = {}) => s.press(`rs:t:${action}`, user, { channel_id: t.channelId, message: s.msgFor(t), ...extra });
  return s;
}

const staffRoles = [ROLE_STAFF];

// ================================================================== 1. ORDER FLOW

test('order flow: panel menu opens the form, the form shows a confirmation, Confirm creates ticket + channel + timer', async () => {
  const s = await setup();
  const open = await s.press('rs:svc', CUSTOMER, { values: ['robux_plus'] });
  assert.equal(open.type, 9); assert.equal(open.data.custom_id, 'rs:modal:robux_plus');
  assert.deepEqual(open.data.components.map((r) => r.components[0].custom_id), ['roblox_username', 'display_name', 'amount', 'price', 'remarks']);

  const submitted = await s.submit('rs:modal:robux_plus', CUSTOMER, { roblox_username: 'builderman', display_name: 'Builder', amount: '1000', price: '350', remarks: '' });
  assert.deepEqual(submitted, { type: 5, data: { flags: 64 } }); // answered at once, privately
  const confirm = s.lastEdit();
  assert.match(confirm.embeds[0].title, /Confirm your order/);
  const draftId = confirm.components[0].components[0].custom_id.split(':')[3];
  assert.equal((await s.w.db.tickets.getDraft(draftId)).state, 'confirm');

  const ok = await s.press(`rs:c:ok:${draftId}`, CUSTOMER);
  assert.equal(ok.type, 6);
  const [channelId] = [...s.discord.channels.keys()];
  const ch = s.discord.channels.get(channelId);
  assert.equal(ch.parent_id, CATEGORY);
  assert.deepEqual(ch.permission_overwrites.map((o) => o.id), [G, APP_ID, CUSTOMER, ROLE_STAFF]);
  assert.equal(ch.permission_overwrites[0].deny, String(1 << 10)); // @everyone cannot view
  const row = await s.ticketRow(channelId);
  assert.equal(row.status, 'Awaiting Payment'); assert.equal(row.customerId, CUSTOMER); assert.ok(row.messageId);
  assert.match(s.footer(channelId, row.messageId), /^RoShop ticket \| st=1/);
  const timers = await s.w.db.tickets.dueTimers('9999-01-01T00:00:00.000Z', 10);
  assert.deepEqual(timers.map((t) => t.kind), ['unpaid_close']);
  assert.equal(new Date(timers[0].dueAt) - new Date(s.w.clock.t), UNPAID_CLOSE_DEFAULT_MS);
  assert.equal((await s.w.db.tickets.getDraft(draftId)).state, 'done');
  assert.match(s.lastEdit().content, new RegExp(`Your order was submitted: <#${channelId}>`));
  assert.deepEqual(s.notes.map((n) => n.type), ['order_created']); // handed to the notifier, which sends only what the shop turned on
  assert.ok(s.discord.messages.get(channelId).some((m) => m.embeds[0]?.title?.includes('Order Created')), 'created stage card posted');
  assert.equal(s.countCalls('POST', /\/channels$|\/guilds\/\d+\/channels$/) , 1);
});

test('order flow: a double click on Confirm (or two tabs) creates exactly one ticket and one channel', async () => {
  const s = await setup();
  await s.submit('rs:modal:robux_plus', CUSTOMER, { roblox_username: 'builderman', display_name: 'B', amount: '1000', price: '350', remarks: '' });
  const draftId = s.lastEdit().components[0].components[0].custom_id.split(':')[3];
  const [a, b, c] = await Promise.all([s.press(`rs:c:ok:${draftId}`, CUSTOMER), s.press(`rs:c:ok:${draftId}`, CUSTOMER), s.press(`rs:c:ok:${draftId}`, CUSTOMER)]);
  await s.w.flush(); // the three presses ran concurrently: wait for all of their background work
  for (const r of [a, b, c]) assert.ok([4, 6].includes(r.type), 'every press is answered at once (a private message or a deferred update)');
  assert.equal(s.discord.channels.size, 1, 'one channel');
  const { rows } = await s.w.db.tickets.dueTimers('9999-01-01T00:00:00.000Z', 10).then((t) => ({ rows: t }));
  assert.equal(rows.length, 1, 'one ticket timer');
  assert.equal((await s.w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM tickets').get()).n, 1);
  const told = [...[a, b, c].filter((r) => r.type === 4).map((r) => r.data.content), ...s.followups(), ...s.edits().map((e) => e.body.content)];
  assert.equal(told.filter((t) => /already being processed|already submitted/.test(t)).length, 2, 'the two losing presses are each told (immediately, or right after), not ignored');
  assert.equal(told.filter((t) => /Your order was submitted/.test(t)).length, 1, 'exactly one press is told the order was created');
});

test('order flow: unknown Roblox account, Roblox down + retry, bad form values, expired and foreign drafts', async () => {
  const s = await setup();
  await s.submit('rs:modal:robux_plus', CUSTOMER, { roblox_username: 'ghost', display_name: 'B', amount: '1000', price: '350', remarks: '' });
  assert.match(s.lastEdit().content, /No Roblox account named "ghost" was found/);
  assert.equal((await s.w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM order_drafts').get()).n, 0);

  await s.submit('rs:modal:robux_plus', CUSTOMER, { roblox_username: 'down', display_name: 'B', amount: '1000', price: '350', remarks: '' });
  const failed = s.lastEdit();
  assert.equal(failed.components[0].components[0].custom_id.split(':')[2], 'retry');
  const draftId = failed.components[0].components[0].custom_id.split(':')[3];
  assert.match((await s.press(`rs:c:ok:${draftId}`, CUSTOMER)).data.content, /no longer available/); // cannot confirm without a lookup
  s.roblox.lookup = async (name) => ({ status: 'found', profile: { id: '1', name, displayName: name, avatarUrl: null, profileUrl: 'https://www.roblox.com/users/1/profile' } });
  assert.equal((await s.press(`rs:c:retry:${draftId}`, CUSTOMER)).type, 6);
  assert.equal(s.lastEdit().components[0].components[0].custom_id, `rs:c:ok:${draftId}`);

  assert.match((await s.press(`rs:c:ok:${draftId}`, STRANGER)).data.content, /belongs to someone else/);
  s.w.clock.t += 16 * 60_000;
  assert.match((await s.press(`rs:c:ok:${draftId}`, CUSTOMER)).data.content, /expired/);

  await s.submit('rs:modal:robux_plus', CUSTOMER, { roblox_username: 'builderman', display_name: 'B', amount: 'abc', price: '350', remarks: '' });
  assert.match(s.lastEdit().content, /Your order has some problems/);
});

test('order flow: Cancel on the confirmation card removes the draft; one open order per customer is enforced', async () => {
  const s = await setup();
  await s.submit('rs:modal:robux_plus', CUSTOMER, { roblox_username: 'builderman', display_name: 'B', amount: '1000', price: '350', remarks: '' });
  const draftId = s.lastEdit().components[0].components[0].custom_id.split(':')[3];
  const no = await s.press(`rs:c:no:${draftId}`, CUSTOMER);
  assert.equal(no.type, 7); assert.match(no.data.content, /Order cancelled/);
  assert.equal(await s.w.db.tickets.getDraft(draftId), null);

  const t = await s.order();
  assert.ok(t.row);
  const again = await s.press('rs:svc', CUSTOMER, { values: ['robux_plus'] });
  assert.match(again.data.content, new RegExp(`already have an open order: <#${t.channelId}>`));
  await s.submit('rs:modal:robux_plus', CUSTOMER, { roblox_username: 'builderman', display_name: 'B', amount: '1000', price: '350', remarks: '' });
  assert.match(s.lastEdit().content, /already have an open order/);
});

test('order flow: if saving the ticket fails the new channel is removed and Confirm can be pressed again', async () => {
  const s = await setup();
  await s.submit('rs:modal:robux_plus', CUSTOMER, { roblox_username: 'builderman', display_name: 'B', amount: '1000', price: '350', remarks: '' });
  const draftId = s.lastEdit().components[0].components[0].custom_id.split(':')[3];
  const real = s.w.db.tickets.create; s.w.db.tickets.create = async () => { throw new Error('d1 down'); };
  await s.press(`rs:c:ok:${draftId}`, CUSTOMER);
  s.w.db.tickets.create = real;
  assert.equal(s.discord.channels.size, 0, 'the channel was deleted again');
  assert.match(s.lastEdit().content, /could not be created/);
  assert.equal((await s.w.db.tickets.getDraft(draftId)).state, 'confirm');
  await s.press(`rs:c:ok:${draftId}`, CUSTOMER);
  assert.equal(s.discord.channels.size, 1);
});

test('order flow keeps REST calls low: creating a ticket is 2 Discord writes + the reply, in few D1 statements', async () => {
  const s = await setup();
  await s.submit('rs:modal:robux_plus', CUSTOMER, { roblox_username: 'builderman', display_name: 'B', amount: '1000', price: '350', remarks: '' });
  const draftId = s.lastEdit().components[0].components[0].custom_id.split(':')[3];
  const before = s.discord.calls.length;
  await s.press(`rs:c:ok:${draftId}`, CUSTOMER);
  const made = s.discord.calls.slice(before).filter((c) => c.host === 'discord.test');
  assert.deepEqual(made.map((c) => `${c.method} ${c.path.replace(/\d{15,}/g, 'ID').replace(/tok\d+/, 'TOKEN')}`), [
    'POST /guilds/ID/channels', 'POST /channels/ID/messages', 'POST /channels/ID/messages', 'PATCH /webhooks/ID/TOKEN/messages/@original',
  ]);
  const batches = s.w.binding.calls.filter((c) => /INSERT INTO tickets/.test(c.sql));
  assert.equal(batches.length, 1, 'the ticket, its timer and the used draft are written in one batch');
});

// ================================================================== 2. PAYMENT + STAFF BUTTONS + LOCKS + PERMISSIONS

test('payment: only the customer sees the picker; choosing a method posts instructions (with the QR re-uploaded) and updates the card', async () => {
  const s = await setup();
  const live = await s.w.db.getShop(G);
  const qrMsg = s.discord.messages; // a stored QR message in the payment channel
  qrMsg.set('444444444444444444', []);
  const qr = s.discord.addMessage('444444444444444444', { attachments: [{ id: '1', filename: 'gcash.png', content_type: 'image/png', url: 'https://cdn.discordapp.com/attachments/1/1/gcash.png' }] });
  live.config.paymentMethods[0].qr = { channelId: '444444444444444444', messageId: qr.id };
  await s.w.db.updateShopConfig(G, live.config);
  const t = await s.order();

  assert.match((await s.staffPress(t, 'pay', STRANGER)).data.content, /Only the customer/);
  const placeholder = await s.staffPress(t, 'pay', CUSTOMER);
  assert.deepEqual([placeholder.type, placeholder.data.flags], [5, 64]); // answered at once, privately
  const picker = s.lastEdit(); // ...then the menu is shown by editing that reply
  assert.equal(picker.components[0].components[0].custom_id, 'rs:pay');
  assert.deepEqual(picker.components[0].components[0].options.map((o) => o.value), ['gcash']);

  const sel = await s.press('rs:pay', CUSTOMER, { channel_id: t.channelId, values: ['gcash'] });
  assert.equal(sel.type, 6);
  const posted = s.discord.calls.find((c) => c.method === 'POST' && c.files.length && c.path === `/channels/${t.channelId}/messages`);
  assert.ok(posted, 'QR image re-uploaded into the ticket'); assert.equal(posted.body.attachments[0].filename, 'gcash.png');
  assert.match(s.footer(t.channelId, t.messageId), /pm=gcash \| pmm=\d+/);
  assert.equal(s.fields(t.channelId, t.messageId)['▸ Payment Method'], 'GCash');
  assert.match(s.lastEdit().content, /Payment method: \*\*GCash\*\*/);
  // choosing again replaces the instructions message instead of stacking them
  const before = s.countCalls('DELETE', /\/messages\//);
  await s.press('rs:pay', CUSTOMER, { channel_id: t.channelId, values: ['gcash'] });
  assert.match(s.lastEdit().content, /already chose/);
  assert.equal(s.countCalls('DELETE', /\/messages\//), before);
});

test('payment proof: found in the channel via REST, saved on the ticket, never marks it paid; needs the Message Content intent', async () => {
  const s = await setup();
  const t = await s.order();
  await s.press('rs:pay', CUSTOMER, { channel_id: t.channelId, values: ['gcash'] });
  assert.match((await s.staffPress(t, 'submitproof', STAFF)).data.content, /Only the customer/);

  let r = await s.staffPress(t, 'submitproof', CUSTOMER, { message: s.msgFor(t) });
  assert.equal(r.type, 5); assert.equal(r.data.flags, 64);
  assert.match(s.lastEdit().content, /No new payment proof found/);

  s.discord.addMessage(t.channelId, { author: { id: CUSTOMER }, content: 'hello', attachments: [] }); // text only: not a receipt
  s.discord.addMessage(t.channelId, { author: { id: STRANGER }, attachments: [{ filename: 'x.png', content_type: 'image/png' }] }); // someone else's image
  await s.staffPress(t, 'submitproof', CUSTOMER, { message: s.msgFor(t) });
  assert.match(s.lastEdit().content, /No new payment proof found/);

  s.state.contentIntent = false; s.w.clock.t += 6 * 60_000; // (the intent answer is cached for 5 minutes)
  s.discord.addMessage(t.channelId, { author: { id: CUSTOMER }, attachments: [{ filename: 'receipt.png', content_type: 'image/png' }] });
  await s.staffPress(t, 'submitproof', CUSTOMER, { message: s.msgFor(t) });
  assert.match(s.lastEdit().content, /Message Content intent is not enabled/);
  assert.equal((await s.ticketRow(t.channelId)).status, 'Awaiting Payment');

  s.state.contentIntent = true; s.w.clock.t += 6 * 60_000;
  const receipt = s.discord.messages.get(t.channelId).at(-1);
  await s.staffPress(t, 'submitproof', CUSTOMER, { message: s.msgFor(t) });
  const row = await s.ticketRow(t.channelId);
  assert.equal(row.status, 'Payment Proof Submitted'); assert.equal(row.proofMessageId, receipt.id);
  assert.match(s.footer(t.channelId, t.messageId), new RegExp(`pu=${receipt.id}`));
  assert.match(s.lastEdit().content, /NOT confirmed yet/);
  assert.deepEqual((await s.w.db.tickets.dueTimers('9999-01-01T00:00:00.000Z', 10)).map((x) => x.kind), [], 'the unpaid auto-close timer is cancelled once proof is in');
  assert.ok(s.discord.messages.get(t.channelId).some((m) => m.embeds[0]?.title?.includes('Payment Proof Submitted')));
});

async function toFulfilling(s, t) {
  await s.press('rs:pay', CUSTOMER, { channel_id: t.channelId, values: ['gcash'] });
  s.discord.addMessage(t.channelId, { author: { id: CUSTOMER }, attachments: [{ filename: 'r.png', content_type: 'image/png' }] });
  await s.staffPress(t, 'submitproof', CUSTOMER, { message: s.msgFor(t) });
  await s.staffPress(t, 'claim', STAFF, { roles: staffRoles });
  await s.staffPress(t, 'review', STAFF, { roles: staffRoles });
  await s.staffPress(t, 'verify', STAFF, { roles: staffRoles });
  await s.staffPress(t, 'startful', STAFF, { roles: staffRoles });
}

test('permissions: claim gates the steps, roles come from the payload, the owner is asked live only when roles do not decide', async () => {
  const s = await setup();
  const t = await s.order();
  await s.press('rs:pay', CUSTOMER, { channel_id: t.channelId, values: ['gcash'] });
  s.discord.addMessage(t.channelId, { author: { id: CUSTOMER }, attachments: [{ filename: 'r.png', content_type: 'image/png' }] });
  await s.staffPress(t, 'submitproof', CUSTOMER, { message: s.msgFor(t) });

  const guildReads = () => s.countCalls('GET', new RegExp(`^/guilds/${G}$`));
  assert.match((await s.staffPress(t, 'claim', STRANGER)).data.content, /not allowed/);
  assert.match((await s.staffPress(t, 'claim', CUSTOMER, { roles: staffRoles })).data.content, /cannot manage your own order/);
  const g0 = guildReads();
  assert.match((await s.staffPress(t, 'review', STAFF, { roles: staffRoles })).data.content, /Press Claim Order first/);
  assert.equal(guildReads(), g0, 'a staff role decides on its own: no Discord lookup');

  assert.equal((await s.staffPress(t, 'claim', STAFF, { roles: staffRoles })).type, 6);
  assert.equal((await s.ticketRow(t.channelId)).claimerId, STAFF);
  assert.match(s.fields(t.channelId, t.messageId)['▸ Claimed By'], new RegExp(STAFF));
  assert.match((await s.staffPress(t, 'claim', STAFF2, { roles: staffRoles })).data?.content ?? s.followups().at(-1), /already claimed|claimed/);
  assert.match((await s.staffPress(t, 'review', STAFF2, { roles: staffRoles })).data.content, new RegExp(`claimed by <@${STAFF}>`));

  await s.staffPress(t, 'review', STAFF, { roles: staffRoles });
  assert.equal((await s.ticketRow(t.channelId)).status, 'Payment Under Review');
  await s.staffPress(t, 'verify', STAFF, { roles: staffRoles });
  assert.equal((await s.ticketRow(t.channelId)).status, 'Awaiting Fulfillment');
  await s.staffPress(t, 'startful', STAFF, { roles: staffRoles });
  const row = await s.ticketRow(t.channelId);
  assert.equal(row.status, 'Fulfillment In Progress'); assert.equal(row.fulfillerId, STAFF); assert.equal(row.reviewerId, STAFF);

  // final success needs transactions.resolve (owner, or a role the owner granted): ticket-staff alone is refused, claimer included
  assert.match((await s.staffPress(t, 'success', STAFF, { roles: staffRoles })).data.content, /not allowed/);
  await s.staffPress(t, 'fail', STAFF, { roles: staffRoles });
  await s.submit('rs:r:cancel', STAFF, { reason: 'Claimer trying to cancel' }, { channel_id: t.channelId, message: s.msgFor(t), roles: staffRoles });
  assert.match(s.lastEdit().content, /not allowed/);
  assert.equal((await s.ticketRow(t.channelId)).status, 'Fulfillment In Progress');
  assert.equal((await s.staffPress(t, 'success', OWNER)).type, 6); // owner: roles do not decide, Discord confirms the owner live
  assert.ok(guildReads() > g0);
  const closed = await s.ticketRow(t.channelId);
  assert.equal(closed.status, 'Closed'); assert.equal(closed.resolution.done, true); assert.equal(closed.resolution.outcome, 'successful');
  const tx = s.w.binding.sqlite.prepare('SELECT outcome, reference_id FROM transactions').all();
  assert.deepEqual(tx.map((x) => x.outcome), ['successful']); assert.equal(tx[0].reference_id, closed.resolution.referenceId);
  assert.match(s.footer(t.channelId, t.messageId), /done=1/);
  assert.equal(s.card(t.channelId, t.messageId).components.length, 0, 'no buttons left');
  assert.deepEqual((await s.w.db.tickets.dueTimers('9999-01-01T00:00:00.000Z', 10)).map((x) => x.kind), ['close_delete']);
  assert.ok(s.discord.messages.get(t.channelId).some((m) => m.embeds[0]?.title?.includes('Order Delivered')));
});

test('permissions: a role the owner granted transactions.resolve can finish an order without being the owner', async () => {
  const s = await setup();
  const t = await s.order(); await toFulfilling(s, t);
  assert.equal((await s.staffPress(t, 'success', STAFF2, { roles: [ROLE_HISTORY] })).type, 6);
  assert.equal((await s.ticketRow(t.channelId)).status, 'Closed');
});

test('click locks: a press while another action holds the ticket fails cleanly; stale locks free themselves; concurrent claims have one winner', async () => {
  const s = await setup();
  const t = await s.order();
  await s.press('rs:pay', CUSTOMER, { channel_id: t.channelId, values: ['gcash'] });
  assert.equal(await s.w.db.tickets.acquireLock(t.ticketId, 'someone-else', new Date(s.w.clock.t).toISOString(), new Date(s.w.clock.t + 30_000).toISOString()), true);
  const before = s.followups().length;
  await s.staffPress(t, 'claim', STAFF, { roles: staffRoles });
  assert.match(s.followups().at(-1), /still running/); assert.equal(s.followups().length, before + 1);
  assert.equal((await s.ticketRow(t.channelId)).claimerId, null, 'nothing changed');

  s.w.clock.t += 31_000; // the lock ran out (a crashed handler)
  await s.staffPress(t, 'claim', STAFF, { roles: staffRoles });
  assert.equal((await s.ticketRow(t.channelId)).claimerId, STAFF);
  assert.equal((await s.w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM ticket_locks').get()).n, 0, 'the lock is released after the action');

  const t2 = await s.order(STAFF2 === CUSTOMER ? OWNER : '700000000000000011', 'other');
  await Promise.all([s.staffPress(t2, 'claim', STAFF, { roles: staffRoles }), s.staffPress(t2, 'claim', STAFF2, { roles: staffRoles })]);
  await s.w.flush();
  const winner = (await s.ticketRow(t2.channelId)).claimerId;
  assert.ok([STAFF, STAFF2].includes(winner));
  assert.equal(s.fields(t2.channelId, t2.messageId)['▸ Claimed By'], `<@${winner}>`);
});

test('reject: opens the reason form, returns the ticket to Awaiting Payment, re-arms the unpaid timer and counts the rejection', async () => {
  const s = await setup();
  const t = await s.order(); await s.press('rs:pay', CUSTOMER, { channel_id: t.channelId, values: ['gcash'] });
  s.discord.addMessage(t.channelId, { author: { id: CUSTOMER }, attachments: [{ filename: 'r.png', content_type: 'image/png' }] });
  await s.staffPress(t, 'submitproof', CUSTOMER, { message: s.msgFor(t) });
  await s.staffPress(t, 'claim', STAFF, { roles: staffRoles });
  assert.equal((await s.staffPress(t, 'reject', STAFF, { roles: staffRoles })).type, 9); // the form opens at once; the step is checked when it is submitted
  await s.submit('rs:r:reject', STAFF, { reason: 'Too early to reject' }, { channel_id: t.channelId, message: s.msgFor(t), roles: staffRoles });
  assert.match(s.lastEdit().content, /no longer available/);
  assert.equal((await s.ticketRow(t.channelId)).status, 'Payment Proof Submitted');
  await s.staffPress(t, 'review', STAFF, { roles: staffRoles });
  const form = await s.staffPress(t, 'reject', STAFF, { roles: staffRoles });
  assert.equal(form.type, 9); assert.equal(form.data.custom_id, 'rs:r:reject');
  const short = await s.submit('rs:r:reject', STAFF, { reason: 'no' }, { channel_id: t.channelId, message: s.msgFor(t), roles: staffRoles });
  assert.equal(short.type, 5); assert.match(s.lastEdit().content, /at least 5 characters/);
  await s.submit('rs:r:reject', STAFF, { reason: 'Amount does not match the order' }, { channel_id: t.channelId, message: s.msgFor(t), roles: staffRoles });
  const row = await s.ticketRow(t.channelId);
  assert.equal(row.status, 'Awaiting Payment'); assert.equal(row.rejections, 1); assert.equal(row.proofMessageId, null); assert.equal(row.reviewerId, null);
  assert.deepEqual((await s.w.db.tickets.dueTimers('9999-01-01T00:00:00.000Z', 10)).map((x) => x.kind), ['unpaid_close']);
  assert.match(s.lastEdit().content, /Payment rejected/);
  assert.ok(s.discord.messages.get(t.channelId).some((m) => /Amount does not match/.test(m.embeds[0]?.description ?? '')));
});

test('cancel button: needs transactions.resolve, asks for a reason, records a failed transaction and closes', async () => {
  const s = await setup();
  const t = await s.order();
  assert.equal((await s.staffPress(t, 'fail', STAFF, { roles: staffRoles })).type, 9);
  await s.submit('rs:r:cancel', STAFF, { reason: 'Staff trying to cancel' }, { channel_id: t.channelId, message: s.msgFor(t), roles: staffRoles });
  assert.match(s.lastEdit().content, /not allowed/); assert.equal((await s.ticketRow(t.channelId)).status, 'Awaiting Payment');
  const form = await s.staffPress(t, 'fail', OWNER);
  assert.equal(form.type, 9); assert.equal(form.data.custom_id, 'rs:r:cancel');
  await s.submit('rs:r:cancel', OWNER, { reason: 'Customer asked to cancel' }, { channel_id: t.channelId, message: s.msgFor(t) });
  const row = await s.ticketRow(t.channelId);
  assert.equal(row.status, 'Closed'); assert.equal(row.resolution.outcome, 'failed');
  assert.deepEqual(s.w.binding.sqlite.prepare('SELECT outcome FROM transactions').all().map((x) => x.outcome), ['failed']);
  assert.ok(s.discord.messages.get(t.channelId).some((m) => m.embeds[0]?.title?.includes('Order Cancelled')));
  await s.submit('rs:r:cancel', OWNER, { reason: 'Second cancel attempt' }, { channel_id: t.channelId, message: s.msgFor(t) });
  assert.match(s.lastEdit().content, /no longer active/);
});

test('resolution: a record that cannot be stored is retried by the cron; "possibly archived" asks staff; Already Recorded closes', async () => {
  const s = await setup();
  const t = await s.order(); await toFulfilling(s, t);
  const real = s.w.db.recordTransaction;
  s.w.db.recordTransaction = async () => { throw new Error('d1 unavailable'); };
  await s.staffPress(t, 'success', OWNER);
  let row = await s.ticketRow(t.channelId);
  assert.equal(row.status, 'Fulfillment In Progress'); assert.ok(row.resolution.referenceId); assert.equal(row.resolution.done, false);
  assert.match(s.fields(t.channelId, t.messageId)['▸ Notice'], /Saving the transaction record/);
  const kinds = async () => (await s.w.db.tickets.dueTimers('9999-01-01T00:00:00.000Z', 10)).map((x) => x.kind);
  assert.ok((await kinds()).includes('resolution_retry'));
  s.w.db.recordTransaction = real;
  s.w.clock.t += 4 * 60_000;
  const run = await s.tickets.runDueTimers();
  assert.equal(run.done >= 1, true);
  row = await s.ticketRow(t.channelId);
  assert.equal(row.status, 'Closed'); assert.equal(row.resolution.referenceId, row.resolution.referenceId);
  assert.equal(s.w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM transactions').get().n, 1);

  const s2 = await setup();
  const t2 = await s2.order(); await toFulfilling(s2, t2);
  s2.w.db.recordTransaction = async () => ({ status: 'possibly_archived' });
  await s2.staffPress(t2, 'success', OWNER);
  assert.equal((await s2.ticketRow(t2.channelId)).resolution.ambiguous, true);
  assert.deepEqual(s2.card(t2.channelId, t2.messageId).components[0].components.map((c) => c.custom_id), ['rs:t:force', 'rs:t:already']);
  assert.match((await s2.staffPress(t2, 'already', STAFF, { roles: staffRoles })).data.content, /not allowed/);
  await s2.staffPress(t2, 'already', OWNER);
  assert.equal((await s2.ticketRow(t2.channelId)).status, 'Closed');
});

test('legacy buttons, unknown actions and closed tickets answer privately without changing anything', async () => {
  const s = await setup();
  const t = await s.order();
  assert.match((await s.staffPress(t, 'paid', STAFF, { roles: staffRoles })).data.content, /updated steps/);
  assert.match((await s.staffPress(t, 'nonsense', STAFF, { roles: staffRoles })).data.content, /Unknown action/);
  assert.match((await s.press('rs:t:claim', STAFF, { channel_id: '123456789012345678', roles: staffRoles })).data.content, /no longer active/);
});

// ================================================================== 3. /cancel AND CRON

test('/cancel: owner only, only inside a ticket, cancels the order (override), cancels pending timers, and the channel closes via cron', async () => {
  const s = await setup();
  const t = await s.order();
  const opts = [{ name: 'reason', type: 3, value: 'Fraud suspected' }];
  assert.deepEqual(await s.command('cancel', OWNER, opts, { channel_id: '555555555555555551' }), { type: 5, data: { flags: 64 } });
  assert.match(s.lastEdit().content, /Use \/cancel inside an active order ticket/);
  await s.command('cancel', STAFF, opts, { channel_id: t.channelId, roles: staffRoles });
  assert.match(s.lastEdit().content, /Only the server owner/);
  await s.command('cancel', OWNER, [{ name: 'reason', type: 3, value: 'no' }], { channel_id: t.channelId });
  assert.match(s.lastEdit().content, /at least 5 characters/);
  assert.equal((await s.ticketRow(t.channelId)).status, 'Awaiting Payment');

  await s.command('cancel', OWNER, opts, { channel_id: t.channelId });
  const row = await s.ticketRow(t.channelId);
  assert.equal(row.status, 'Closed'); assert.equal(row.resolution.outcome, 'failed'); assert.equal(row.resolution.done, true);
  assert.deepEqual(s.w.binding.sqlite.prepare('SELECT outcome FROM transactions').all().map((x) => x.outcome), ['failed']);
  assert.deepEqual((await s.w.db.tickets.dueTimers('9999-01-01T00:00:00.000Z', 10)).map((x) => x.kind), ['close_delete'], 'the unpaid timer is gone; only the close timer remains');
  const stage = s.discord.messages.get(t.channelId).find((m) => m.embeds[0]?.title?.includes('Order Cancelled'));
  assert.match(stage.embeds[0].description, /owner override/);
  await s.command('cancel', OWNER, opts, { channel_id: t.channelId });
  assert.match(s.lastEdit().content, /Use \/cancel inside an active order ticket/); // already closed

  assert.equal(s.discord.channels.has(t.channelId), true, 'not deleted before the close delay');
  s.w.clock.t += 31_000;
  const run = await s.tickets.runDueTimers();
  assert.equal(run.done, 1); assert.equal(s.discord.channels.has(t.channelId), false, 'channel deleted by the cron');
  assert.equal((await s.w.db.tickets.dueTimers('9999-01-01T00:00:00.000Z', 10)).length, 0);
});

test('cron: closing with "lock" removes the customer\'s write access instead of deleting the channel', async () => {
  const s = await setup({ closeAction: 'lock' });
  const t = await s.order();
  await s.command('cancel', OWNER, [{ name: 'reason', type: 3, value: 'Customer left' }], { channel_id: t.channelId });
  s.w.clock.t += 31_000; await s.tickets.runDueTimers();
  const put = s.discord.calls.find((c) => c.method === 'PUT' && c.path === `/channels/${t.channelId}/permissions/${CUSTOMER}`);
  assert.ok(put); assert.equal(put.body.deny, String((1 << 11) | (1 << 6) | (1 << 15)));
  assert.equal(s.discord.channels.has(t.channelId), true);
});

test('cron: unpaid tickets with no receipt image are closed once the window has passed; engaged customers and a missing intent are left alone', async () => {
  const s = await setup();
  const a = await s.order(CUSTOMER, 'userA'); const b = await s.order('700000000000000012', 'userB'); const c = await s.order('700000000000000013', 'userC');
  s.discord.addMessage(b.channelId, { author: { id: '700000000000000012' }, attachments: [{ filename: 'proof.png', content_type: 'image/png' }] }); // b uploaded a receipt but never pressed Submit

  s.w.clock.t += 10 * 60_000; // still inside the window
  assert.equal((await s.tickets.runDueTimers()).due, 0);

  s.w.clock.t += UNPAID_CLOSE_DEFAULT_MS;
  s.state.contentIntent = false;
  await s.tickets.runDueTimers();
  assert.equal((await s.ticketRow(a.channelId)).status, 'Awaiting Payment', 'Message Content is off: nothing is closed');
  assert.equal(s.countCalls('DELETE', /^\/channels\/\d+$/), 0);

  s.state.contentIntent = true;
  s.w.clock.t += 5 * 60_000; // the next configured run
  const run = await s.tickets.runDueTimers();
  assert.equal(run.failed, 0);
  assert.equal((await s.ticketRow(a.channelId)).status, 'Closed'); assert.equal(s.discord.channels.has(a.channelId), false);
  assert.equal((await s.ticketRow(b.channelId)).status, 'Awaiting Payment'); assert.equal(s.discord.channels.has(b.channelId), true, 'a customer with a receipt image is left to staff');
  assert.ok((await s.w.db.tickets.dueTimers('9999-01-01T00:00:00.000Z', 10)).every((x) => x.ticketId !== b.ticketId), 'its timer is dropped');
  assert.equal(s.w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM transactions').get().n, 0, 'an abandoned unpaid ticket writes no transaction record');
  assert.equal((await s.ticketRow(c.channelId)).status, 'Closed');
});

test('cron: a timer is worked by one run only (leased), a channel that is already gone is not an error, and a failing timer is retried', async () => {
  const s = await setup();
  const t = await s.order();
  s.w.clock.t += UNPAID_CLOSE_DEFAULT_MS + 1000;
  const [r1, r2] = await Promise.all([s.tickets.runDueTimers(), s.tickets.runDueTimers()]);
  assert.equal(r1.done + r2.done, 1, 'exactly one run processed it');

  const s2 = await setup();
  const t2 = await s2.order();
  await s2.command('cancel', OWNER, [{ name: 'reason', type: 3, value: 'Customer left' }], { channel_id: t2.channelId });
  s2.discord.channels.delete(t2.channelId); s2.discord.messages.delete(t2.channelId); // someone deleted the channel by hand
  s2.w.clock.t += 31_000;
  assert.equal((await s2.tickets.runDueTimers()).failed, 0);
  assert.equal((await s2.w.db.tickets.dueTimers('9999-01-01T00:00:00.000Z', 10)).length, 0);

  const s3 = await setup();
  const t3 = await s3.order();
  s3.w.clock.t += UNPAID_CLOSE_DEFAULT_MS + 1000;
  const real = s3.rest.listMessages; s3.rest.listMessages = async () => { throw new Error('discord down'); };
  assert.equal((await s3.tickets.runDueTimers()).failed, 1);
  assert.equal((await s3.ticketRow(t3.channelId)).status, 'Awaiting Payment');
  s3.rest.listMessages = real;
  s3.w.clock.t += 3 * 60_000;
  assert.equal((await s3.tickets.runDueTimers()).done, 1);
  assert.equal((await s3.ticketRow(t3.channelId)).status, 'Closed');
});

test('cron: due-timer work per run is capped to stay inside the free subrequest limit', async () => {
  const s = await setup();
  const ids = [];
  for (let k = 0; k < 8; k += 1) ids.push(await s.order(`7000000000000001${String(k).padStart(2, '0')}`, `user${k}`));
  s.w.clock.t += UNPAID_CLOSE_DEFAULT_MS + 1000;
  const first = await s.tickets.runDueTimers();
  assert.equal(first.due, 6); assert.equal(first.done, 6);
  s.w.clock.t += 3 * 60_000;
  assert.equal((await s.tickets.runDueTimers()).done, 2);
});

test('cron clean-up removes expired locks, drafts and old cached snapshots, and leaves live ones; runScheduled wires both steps in', async () => {
  const s = await setup();
  const iso = (ms) => new Date(ms).toISOString(); const t0 = s.w.clock.t;
  await s.w.db.tickets.acquireLock('old', 'h', iso(t0 - 60_000), iso(t0 - 30_000));
  await s.w.db.tickets.acquireLock('live', 'h', iso(t0), iso(t0 + 30_000));
  const draft = (id, exp) => s.w.db.tickets.putDraft({ draftId: id, guildId: G, userId: `7000000000000002${id.length}${id}`.slice(0, 18), serviceId: 'robux_plus', state: 'confirm', payload: {}, at: iso(t0), expiresAt: iso(exp) });
  await draft('aaaaaaaaaa', t0 - 1000); await draft('bbbbbbbbb', t0 + 60_000);
  await s.w.binding.sqlite.prepare("UPDATE guild_snapshots SET expires_at = ?").run(iso(t0 - 25 * 3600_000));
  const out = await s.tickets.cleanup();
  assert.deepEqual(out, { locks: 1, drafts: 1, snapshots: 1 });
  assert.equal(s.w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM ticket_locks').get().n, 1);
  assert.equal(s.w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM order_drafts').get().n, 1);

  const result = await runScheduled({ db: s.w.db, vault: s.w.vault, discord: { revoke: async () => {} }, logger: silentLogger, tickets: s.tickets });
  assert.ok('ticketTimers' in result && 'ticketCleanup' in result && !result.ticketTimers.error && !result.ticketCleanup.error);
  assert.ok('nonces' in result, 'processed interactions are purged by the existing nonce step');
});

test('the cron trigger is every 5 minutes', async () => {
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.equal([...text.matchAll(/"crons":\s*\["([^"]+)"\]/g)].map((m) => m[1]).every((c) => c === '*/5 * * * *'), true);
});

// ================================================================== REQUIREMENT CHECKS carried across the steps

test('every command, button, menu and form the shop uses is routed (none falls through to "not available")', async () => {
  const s = await setup();
  const t = await s.order();
  const draft = 'abcdefghij';
  const ids = ['rs:svc', 'rs:order:robux_plus', 'rs:game', 'rs:pay', `rs:c:ok:${draft}`, `rs:c:no:${draft}`, `rs:c:retry:${draft}`,
    ...['pay', 'submitproof', 'claim', 'review', 'verify', 'reject', 'startful', 'success', 'fail', 'force', 'already', 'paid', 'unpaid', 'proof'].map((a) => `rs:t:${a}`)];
  for (const id of ids) {
    const r = await s.press(id, STAFF, { channel_id: t.channelId, message: s.msgFor(t), values: ['robux_plus'], roles: staffRoles });
    assert.ok([4, 5, 6, 7, 9].includes(r.type), `${id} answered with a valid interaction response`);
    assert.doesNotMatch(r.data?.content ?? '', /not available yet|Unknown action/, `${id} is routed`);
  }
  for (const id of ['rs:modal:robux_plus', 'rs:r:reject', 'rs:r:cancel']) {
    const r = await s.submit(id, STAFF, { roblox_username: 'builderman', reason: 'a reason' }, { channel_id: t.channelId, message: s.msgFor(t), roles: staffRoles });
    assert.equal(r.type, 5, `${id} (form) is answered with a deferred reply`);
  }
  for (const name of ['cancel', 'roshop-qr']) assert.equal((await s.command(name, STAFF, [], { channel_id: t.channelId })).type, 5, `/${name} is routed`);
});

test('Discord is answered first: no read of D1 or Discord happens before the answer to buttons, drafts, forms or commands', async () => {
  const s = await setup();
  const t = await s.order();
  await s.press('rs:pay', CUSTOMER, { channel_id: t.channelId, values: ['gcash'] });
  const slow = (obj, key) => { const real = obj[key]; obj[key] = async (...a) => { await new Promise((r) => setTimeout(r, 400)); return real.apply(obj, a); }; };
  for (const key of ['contextByChannel', 'getDraft', 'listOpenByCustomer']) slow(s.w.db.tickets, key);
  slow(s.w.db, 'getShop');
  const timed = async (fn) => { const t0 = Date.now(); const r = await fn(); return [Date.now() - t0, r]; };
  const draftId = 'abcdefghij';
  const paths = {
    'staff button (claim)': () => s.post(s.base(3, STAFF, { channel_id: t.channelId, message: s.msgFor(t), roles: staffRoles, data: { custom_id: 'rs:t:claim', component_type: 2 } })),
    'staff button (success, needs a live owner check)': () => s.post(s.base(3, OWNER, { channel_id: t.channelId, message: s.msgFor(t), data: { custom_id: 'rs:t:success', component_type: 2 } })),
    'customer button (pay)': () => s.post(s.base(3, CUSTOMER, { channel_id: t.channelId, message: s.msgFor(t), data: { custom_id: 'rs:t:pay', component_type: 2 } })),
    'customer button (submit proof)': () => s.post(s.base(3, CUSTOMER, { channel_id: t.channelId, message: s.msgFor(t), data: { custom_id: 'rs:t:submitproof', component_type: 2 } })),
    'payment menu': () => s.post(s.base(3, CUSTOMER, { channel_id: t.channelId, data: { custom_id: 'rs:pay', component_type: 3, values: ['gcash'] } })),
    'confirm / retry buttons': () => s.post(s.base(3, CUSTOMER, { channel_id: t.channelId, data: { custom_id: `rs:c:ok:${draftId}`, component_type: 2 } })),
    'reason form (open)': () => s.post(s.base(3, STAFF, { channel_id: t.channelId, roles: staffRoles, data: { custom_id: 'rs:t:reject', component_type: 2 } })),
    'order form (submit)': () => s.post(s.base(5, CUSTOMER, { channel_id: t.channelId, data: { custom_id: 'rs:modal:robux_plus', components: [] } })),
    'reason form (submit)': () => s.post(s.base(5, STAFF, { channel_id: t.channelId, roles: staffRoles, data: { custom_id: 'rs:r:reject', components: [] } })),
    '/cancel': () => s.post(s.base(2, OWNER, { channel_id: t.channelId, data: { name: 'cancel', options: [{ name: 'reason', type: 3, value: 'a reason' }] } })),
    '/roshop-qr': () => s.post(s.base(2, OWNER, { channel_id: t.channelId, data: { name: 'roshop-qr', options: [] } })),
  };
  for (const [name, fn] of Object.entries(paths)) {
    const [ms, r] = await timed(fn);
    assert.ok(ms < 250, `${name}: answered in ${ms} ms, before the slow reads (400 ms each) could finish`);
    assert.ok([5, 6, 9].includes(r.type), `${name}: a deferred reply, deferred update or form (got type ${r.type})`);
  }
  await s.w.flush();
});

// ---------------------------------------------------------------- quieter background work

test('a retry that fails the same way does not re-read and re-edit the ticket message every few minutes', async () => {
  const s = await setup();
  const t = await s.order(); await toFulfilling(s, t);
  s.w.db.recordTransaction = async () => { throw new Error('d1 unavailable'); };
  await s.staffPress(t, 'success', OWNER);
  assert.match(s.fields(t.channelId, t.messageId)['▸ Notice'], /Saving the transaction record/, 'the first attempt tells staff once');
  const touches = () => s.countCalls('PATCH', /^\/channels\/\d+\/messages\/\d+$/) + s.countCalls('GET', /^\/channels\/\d+\/messages\/\d+$/);
  const before = touches();
  for (let n = 0; n < 3; n += 1) { s.w.clock.t += 4 * 60_000; await s.tickets.runDueTimers(); }
  assert.equal(touches(), before, 'three failed retries made no Discord requests for the notice that is already shown');
  assert.equal((await s.ticketRow(t.channelId)).resolution.done, false, 'and the retry timer is still there for when the database is back');
});

test('the Message Content check is made once per cron run, however many unpaid tickets are due', async () => {
  const s = await setup();
  await s.order(CUSTOMER, 'userA'); await s.order('700000000000000012', 'userB'); await s.order('700000000000000013', 'userC');
  s.state.contentIntent = false;
  s.w.clock.t += 31 * 60_000;
  const asks = () => s.countCalls('GET', /^\/applications\/@me$/);
  const before = asks();
  assert.equal((await s.tickets.runDueTimers()).due, 3);
  assert.equal(asks() - before, 1);
});

test('a step that checks permission twice asks Discord who owns the server once', async () => {
  const s = await setup();
  const t = await s.order(); await toFulfilling(s, t);
  const owners = () => s.countCalls('GET', /^\/guilds\/\d+$/);
  const before = owners();
  await s.staffPress(t, 'success', OWNER);
  assert.equal(owners() - before, 1, 'the button check and the re-check under the lock share one live lookup');
  assert.equal((await s.ticketRow(t.channelId)).status, 'Closed');
});
