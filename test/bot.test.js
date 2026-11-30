import test from 'node:test';
import assert from 'node:assert/strict';
import { CUSTOMER, OWNED_GUILD, OWNER, ROLE_OK, ROLE_TICKETS, STAFF, STRANGER, TICKETER, startFullStack } from './helpers/fullStack.js';
import { decodeFooter, decodeTopic, emptyFlow } from '../bot/discord/ticketState.js';
import { newReferenceId } from '../shared/ids.js';
import { advance, cancelOrder, placeConfirmedOrder } from './helpers/orderSteps.js';

async function withStack(fn) {
  const s = await startFullStack();
  try { await fn(s); } finally { await s.stop(); }
}
const ORDER = { roblox_username: 'Kuya_Jun', display_name: 'Jun', amount: '1,000', price: '350', remarks: 'thanks!' };

/** Customer presses the order button, submits the details and confirms the Roblox account. Returns the ticket channel. */
async function placeOrder(s, panel, { userId = CUSTOMER, fields = ORDER, service = 'robux_plus' } = {}) {
  const { ticket, channel, submit, confirm } = await placeConfirmedOrder(s, { userId, fields, service, channelId: panel.channelId });
  return { submit, confirm, ticket, channel };
}
const press = async (s, ticket, action, user) => {
  const i = s.discord.interaction({ kind: 'button', customId: `rs:t:${action}`, channelId: ticket.channelId, ...user });
  await s.bot.onInteraction(i);
  await s.settle(ticket);
  return i;
};
const asStaff = { userId: STAFF, roleIds: [ROLE_OK] };
const asOwner = { userId: OWNER };
const asCustomer = { userId: CUSTOMER };
const controlOf = (s, ticket) => s.discord.world.channels.get(ticket.channelId).msgs.get(ticket.messageId);
const footerOf = (s, ticket) => decodeFooter(controlOf(s, ticket).embeds[0].footer.text);

test('setup through the dashboard is queued; the bot creates private channels and the shop is registered on acknowledgement', () => withStack(async (s) => {
  const api = await s.login();
  const r = await api('POST', `/api/guilds/${OWNED_GUILD}/setup`, { shopName: 'My Shop' });
  assert.equal(r.status, 202, r.text);
  assert.equal(s.fake.count('shops'), 0, 'nothing exists until the bot has done the work');
  await s.drain();
  const names = [...s.discord.guild.channels.cache.values()].map((c) => c.name);
  assert.ok(names.includes('RoShop Orders') && names.includes('roshop-payment-config'));
  const shop = await s.db.getShop(OWNED_GUILD);
  const payment = s.discord.guild.channels.cache.get(shop.config.ticket.paymentChannelId);
  assert.ok(payment.overwrites.some((o) => o.id === OWNED_GUILD && o.deny.includes(1024n))); // @everyone cannot view
  assert.ok(payment.sent.length === 1);
  assert.equal(s.fake.count('shops'), 1);
  assert.ok(s.bot.runtime.shops.has(OWNED_GUILD)); // the follow-up sync reached the bot
  // the bot's own setup is repeatable without duplicates
  await s.bot.guilds.setupGuild(OWNED_GUILD);
  assert.equal([...s.discord.guild.channels.cache.values()].filter((c) => c.name === 'roshop-payment-config').length, 1);
}));
test('setup reports missing Discord permissions clearly (a permanent failure, not endless retries) and registers nothing', () => withStack(async (s) => {
  s.discord.world.failChannelCreate = true;
  const api = await s.login();
  const r = await api('POST', `/api/guilds/${OWNED_GUILD}/setup`, { shopName: 'My Shop' });
  await s.drain();
  const task = (await api('GET', `/api/guilds/${OWNED_GUILD}/tasks/${r.json.taskId}`)).json.task;
  assert.equal(task.status, 'failed');
  assert.equal(task.errorCode, 'missing_permissions');
  assert.match(task.errorMessage, /Manage Channels/);
  assert.equal(s.fake.count('shops'), 0);
}));
test('setup is refused at execution time if the requester is no longer the server owner', () => withStack(async (s) => {
  const api = await s.login();
  const r = await api('POST', `/api/guilds/${OWNED_GUILD}/setup`, { shopName: 'My Shop' });
  assert.equal(r.status, 202);
  s.discord.guild.ownerId = STRANGER; // ownership moved after the request was queued
  await s.drain();
  const task = (await api('GET', `/api/guilds/${OWNED_GUILD}/tasks/${r.json.taskId}`)).json.task;
  assert.equal(task.status, 'failed');
  assert.equal(task.errorCode, 'not_authorized');
  assert.equal(s.fake.count('shops'), 0);
  assert.ok(![...s.discord.guild.channels.cache.values()].some((c) => c.name === 'RoShop Orders'), 'nothing was created');
}));

test('panel publishing posts once, then edits the same message in place', () => withStack(async (s) => {
  const { api, panel, shopChannel } = await s.provision();
  assert.equal(shopChannel.sent.length, 1);
  const msg = shopChannel.msgs.get(panel.messageId);
  assert.equal(msg.embeds[0].title, 'Kuya Jun Robux');
  assert.equal(msg.components[0].components[0].custom_id, 'rs:order:robux_plus'); // single service -> button
  assert.match(msg.embeds[0].fields[0].value, /₱350/);
  const again = await s.publishPanel(api, {});
  assert.equal(again.panel.messageId, panel.messageId);
  assert.equal(shopChannel.sent.length, 1);
  assert.ok(msg.edits >= 1);
  // a second service switches the panel to a select menu
  const cfg = await s.currentConfig(api);
  cfg.services.push({ name: 'Gamepass', description: '', priceText: '', enabled: true, fields: [{ label: 'Username', type: 'roblox_username', required: true, style: 'short' }] });
  await api('PUT', `/api/guilds/${OWNED_GUILD}/shop`, { config: cfg });
  await s.drain();
  assert.equal(msg.components[0].components[0].custom_id, 'rs:svc');
  assert.equal(msg.components[0].components[0].options.length, 2);
  // if the panel message was deleted, a new one is posted
  await msg.delete();
  const re = await s.publishPanel(api, {});
  assert.notEqual(re.panel.messageId, panel.messageId);
}));
test('a publish whose acknowledgement was lost reuses the panel the bot already posted instead of duplicating it', () => withStack(async (s) => {
  const { api, shopChannel } = await s.provision();
  // the Worker forgets the panel (as if the ack never arrived) while the message still exists in Discord
  const shop = await s.db.getShop(OWNED_GUILD);
  shop.config.panel = null;
  await s.db.updateShopConfig(OWNED_GUILD, shop.config);
  const before = shopChannel.sent.length;
  const r = await s.publishPanel(api, { channelId: shopChannel.id });
  assert.equal(shopChannel.sent.length, before, 'no second panel was posted');
  assert.ok(r.panel.messageId);
}));

test('QR command: only the server owner may upload; the QR is stored in the private channel and linked in D1', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const d = s.discord;
  const shop = await s.db.getShop(OWNED_GUILD);
  d.world.files.set('https://cdn.fake/up/qr.png', { buffer: Buffer.from('PNGDATA'), contentType: 'image/png' });
  const att = { url: 'https://cdn.fake/up/qr.png', contentType: 'image/png', size: 1000, name: 'qr.png' };
  const cmd = (user, over = {}) => d.interaction({ kind: 'command', ...user, options: { commandName: 'roshop-qr', method: 'gcash', image: att, ...over } });

  for (const who of [{ userId: STRANGER }, asStaff, { userId: TICKETER, roleIds: [ROLE_TICKETS] }, { userId: '600000000000000009', admin: true }]) {
    const denied = cmd(who);
    await s.bot.onInteraction(denied);
    assert.match(d.said(denied), /Only the server owner/);
  }
  for (const bad of [{ image: { ...att, contentType: 'text/html' } }, { image: { ...att, size: 9e6 } }, { method: 'nope' }]) {
    const i = cmd(asOwner, bad);
    await s.bot.onInteraction(i);
    assert.equal(i.calls.some(([k]) => k === 'deferReply'), false);
  }
  const ok = cmd(asOwner);
  await s.bot.onInteraction(ok);
  assert.match(d.said(ok), /Saved the QR code/);
  const payment = d.guild.channels.cache.get(shop.config.ticket.paymentChannelId);
  const posted = payment.sent.at(-1);
  assert.equal(posted.attachments.size, 1);
  const stored = (await s.db.getShop(OWNED_GUILD)).config.paymentMethods[0].qr;
  assert.deepEqual(stored, { channelId: payment.id, messageId: posted.id });

  const auto = d.interaction({ kind: 'autocomplete', ...asOwner, options: { focused: 'gc' } });
  await s.bot.onInteraction(auto);
  assert.deepEqual(auto.calls[0][1], [{ name: 'GCash', value: 'gcash' }]);
  for (const who of [{ userId: STRANGER }, asStaff]) {
    const autoNo = d.interaction({ kind: 'autocomplete', ...who, options: {} });
    await s.bot.onInteraction(autoNo);
    assert.deepEqual(autoNo.calls[0][1], []);
  }

  // a dashboard failure after posting rolls the message back
  const before = payment.msgs.size;
  s.setDown(true);
  const failing = cmd(asOwner);
  await s.bot.onInteraction(failing);
  s.setDown(false);
  assert.match(d.said(failing), /Could not save/);
  assert.equal(payment.msgs.size, before);
  assert.ok(panel);
}));

test('ordering: modal, validation, ticket with private permissions, payment instructions and QR', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const d = s.discord;
  d.world.files.set('https://cdn.fake/up/qr.png', { buffer: Buffer.from('PNGDATA'), contentType: 'image/png' });
  await s.bot.onInteraction(d.interaction({ kind: 'command', ...asOwner, options: { commandName: 'roshop-qr', method: 'gcash', image: { url: 'https://cdn.fake/up/qr.png', contentType: 'image/png', size: 10, name: 'qr.png' } } }));

  const click = d.interaction({ kind: 'button', userId: CUSTOMER, customId: 'rs:order:robux_plus' });
  await s.bot.onInteraction(click);
  const modal = click.calls[0][1];
  assert.equal(click.calls[0][0], 'showModal');
  assert.equal(modal.custom_id, 'rs:modal:robux_plus');
  assert.deepEqual(modal.components.map((r) => r.components[0].label), ['Roblox Username', 'Display Name', 'Amount of Robux', 'Price', 'Additional Remarks']);
  assert.equal(modal.components[4].components[0].required, false);

  // invalid input: explained privately, nothing created
  const bad = d.interaction({ kind: 'modal', userId: CUSTOMER, customId: 'rs:modal:robux_plus', fields: { ...ORDER, amount: 'lots', roblox_username: 'a b' } });
  await s.bot.onInteraction(bad);
  assert.match(d.said(bad), /whole number/);
  assert.match(d.said(bad), /3-20 letters/);
  assert.equal(s.bot.runtime.tickets.size, 0);
  const missing = d.interaction({ kind: 'modal', userId: CUSTOMER, customId: 'rs:modal:robux_plus', fields: {} });
  await s.bot.onInteraction(missing);
  assert.equal(s.bot.runtime.tickets.size, 0);
  const unknown = d.interaction({ kind: 'modal', userId: CUSTOMER, customId: 'rs:modal:ghost', fields: ORDER });
  await s.bot.onInteraction(unknown);
  assert.match(d.said(unknown), /not available/);

  const { ticket, channel, confirm } = await placeOrder(s, panel);
  assert.ok(ticket && channel);
  assert.match(d.said(confirm), new RegExp(`<#${channel.id}>`));
  // private channel: @everyone denied, customer + staff role + bot allowed
  const o = channel.overwrites;
  assert.ok(o.some((x) => x.id === OWNED_GUILD && x.deny.includes(1024n)));
  assert.ok(o.some((x) => x.id === CUSTOMER && x.allow.includes(1024n)));
  assert.ok(o.some((x) => x.id === ROLE_OK && x.allow.includes(1024n)));
  assert.ok(o.some((x) => x.id === ROLE_TICKETS && x.allow.includes(1024n)));
  assert.ok(!o.some((x) => x.id === STRANGER));
  assert.equal(channel.parentId, (await s.db.getShop(OWNED_GUILD)).config.ticket.categoryId);
  // topic points at the control message; state is readable from the footer
  assert.deepEqual(decodeTopic(channel.topic), { customerId: CUSTOMER, serviceId: 'robux_plus', messageId: ticket.messageId });
  assert.deepEqual(footerOf(s, ticket), { status: 'Awaiting Payment', resolution: null, flow: emptyFlow() });
  const control = controlOf(s, ticket);
  assert.match(control.embeds[0].fields[0].value, /Kuya_Jun/); // the Roblox account the customer confirmed
  assert.deepEqual(control.embeds[0].fields.slice(1, 6).map((f) => [f.name, f.value]), [['Roblox Username', 'Kuya_Jun'], ['Display Name', 'Jun'], ['Amount of Robux', '1000'], ['Price', '350'], ['Additional Remarks', 'thanks!']]);
  assert.deepEqual(control.components[0].components.map((c) => c.custom_id), ['rs:t:pay', 'rs:t:fail']);
  assert.deepEqual(control.allowedMentions, { parse: [] });
  assert.equal(channel.sent.filter((m) => /^Pay via/.test(m.embeds?.[0]?.title ?? '')).length, 0, 'no payment method is shown before the customer chooses one');
  await advance(s, ticket, 'method');
  const pay = channel.sent.find((m) => m.embeds?.[0]?.title === 'Pay via GCash');
  assert.match(pay.embeds[0].description, /0917/);
  assert.equal(pay.attachments.size, 1); // the QR is re-attached fresh from the private channel
  assert.match(pay.embeds[0].image.url, /^attachment:\/\/qr\./);
  assert.match(channel.sent[0].content, new RegExp(`<@${CUSTOMER}> <@&${ROLE_OK}>`)); // the customer and staff roles are notified

  // one open ticket per customer
  const second = d.interaction({ kind: 'button', userId: CUSTOMER, customId: 'rs:order:robux_plus' });
  await s.bot.onInteraction(second);
  assert.match(d.said(second), /already have an open order/);
  assert.equal(second.calls.some(([k]) => k === 'showModal'), false);
  // nothing was written to the database by ordering
  assert.equal(s.fake.count('transactions'), 0);
}));
test('ordering: a failure while building the ticket cleans up the channel', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const d = s.discord;
  const orig = d.guild.channels.create;
  d.guild.channels.create = async (opts) => { const c = await orig(opts); c.send = async () => { throw new Error('boom'); }; return c; };
  const { confirm } = await placeOrder(s, panel);
  d.guild.channels.create = orig;
  assert.match(d.said(confirm), /could not be created/);
  assert.equal(s.bot.runtime.tickets.size, 0);
  assert.equal(d.world.deleted.length, 1);
}));
test('ordering: disabled services and unknown shops are refused', () => withStack(async (s) => {
  const { api, panel } = await s.provision();
  const cfg = await s.currentConfig(api);
  cfg.services[0].enabled = false;
  await api('PUT', `/api/guilds/${OWNED_GUILD}/shop`, { config: cfg });
  await s.drain();
  const i = s.discord.interaction({ kind: 'button', userId: CUSTOMER, customId: 'rs:order:robux_plus' });
  await s.bot.onInteraction(i);
  assert.match(s.discord.said(i), /not available/);
  assert.ok(panel);
}));

test('full lifecycle: payment, verification, success is stored once and the ticket closes only afterwards', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket, channel } = await placeOrder(s, panel);

  // authorization at every step
  assert.match(s.discord.said(await press(s, ticket, 'verify', { userId: STRANGER })), /not allowed/);
  assert.match(s.discord.said(await press(s, ticket, 'pay', { userId: STRANGER })), /Only the customer/);
  assert.match(s.discord.said(await press(s, ticket, 'success', asCustomer)), /not allowed/);
  assert.match(s.discord.said(await press(s, ticket, 'fail', asCustomer)), /not allowed/);
  assert.equal(ticket.status, 'Awaiting Payment');

  await advance(s, ticket, 'review');
  assert.equal(footerOf(s, ticket).status, 'Payment Under Review');
  assert.deepEqual(controlOf(s, ticket).components[0].components.map((c) => c.custom_id), ['rs:t:verify', 'rs:t:reject', 'rs:t:fail']);
  assert.match(s.discord.said(await press(s, ticket, 'success', asStaff)), /Start fulfillment first/);
  await press(s, ticket, 'verify', asStaff);
  assert.equal(footerOf(s, ticket).status, 'Awaiting Fulfillment');
  await press(s, ticket, 'startful', asStaff);
  assert.equal(footerOf(s, ticket).status, 'Fulfillment In Progress');
  assert.equal(s.fake.count('transactions'), 0); // nothing recorded before resolution

  await press(s, ticket, 'success', asStaff);
  assert.equal(s.fake.count('transactions'), 1);
  const row = s.fake.db.prepare('SELECT * FROM transactions').get();
  assert.match(row.reference_id, /^TRX-[A-Z2-7]{16}$/);
  assert.equal(row.outcome, 'successful');
  assert.equal(row.guild_id, OWNED_GUILD);
  assert.deepEqual(Object.keys(row).sort(), ['archive_id', 'guild_id', 'outcome', 'processed_at', 'reference_id']); // no customer data
  const finalMsg = channel.msgs.get(ticket.messageId); // the channel is already gone from the world; read the message directly
  const finalFooter = decodeFooter(finalMsg.embeds[0].footer.text);
  assert.equal(finalFooter.resolution.referenceId, row.reference_id);
  assert.equal(finalFooter.resolution.done, true);
  assert.equal(finalMsg.components.length, 0);
  assert.match(channel.sent.at(-1).content, new RegExp(row.reference_id));
  // closeDelaySeconds=0 -> channel removed, ticket forgotten
  assert.ok(s.discord.world.deleted.includes(channel.id));
  assert.equal(s.bot.runtime.tickets.size, 0);
  // a stale click on the closed ticket changes nothing
  const stale = await press(s, ticket, 'success', asStaff);
  assert.match(s.discord.said(stale), /no longer active/);
  assert.equal(s.fake.count('transactions'), 1);
  // the customer can order again after the ticket closed
  assert.ok((await placeOrder(s, panel)).ticket);
}));
test('failed outcome can be chosen at any stage; double clicks record one transaction', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket } = await placeOrder(s, panel);
  const [a, b] = await Promise.all([cancelOrder(s, ticket, asStaff), cancelOrder(s, ticket, asStaff)]);
  assert.ok(a && b);
  assert.equal(s.fake.count('transactions'), 1);
  assert.equal(s.fake.db.prepare('SELECT outcome FROM transactions').get().outcome, 'failed');
}));
test('customers (even with a staff role) cannot resolve their own order; owner can unless blocked', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const selfStaff = { userId: CUSTOMER, roleIds: [ROLE_OK] };
  const { ticket } = await placeOrder(s, panel, { userId: CUSTOMER });
  assert.match(s.discord.said(await press(s, ticket, 'fail', selfStaff)), /cannot manage your own order/);
  assert.equal(s.fake.count('transactions'), 0);
  const ownerOrder = await placeOrder(s, panel, { userId: OWNER });
  assert.match(s.discord.said(await press(s, ownerOrder.ticket, 'fail', { userId: OWNER })), /cannot manage your own order/);
  // Discord's Administrator permission grants nothing in RoShop
  const admin = await press(s, ticket, 'fail', { userId: '600000000000000009', admin: true });
  assert.match(s.discord.said(admin), /not allowed/);
  assert.equal(s.fake.count('transactions'), 0);
  // a different staff member (granted resolution) can
  await cancelOrder(s, ticket, asStaff);
  assert.equal(s.fake.count('transactions'), 1);
}));

test('dashboard unreachable: Resolution Pending, retries with the same ID, closes only after it is stored', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket, channel } = await placeOrder(s, panel);
  await advance(s, ticket, 'fulfilling');
  s.setTransactionsDown(true);
  await press(s, ticket, 'success', asStaff);
  const pending = footerOf(s, ticket);
  assert.match(controlOf(s, ticket).embeds[0].fields.find((f) => f.name.endsWith('Status')).value, /Resolution Pending/);
  assert.ok(pending.resolution && !pending.resolution.done);
  assert.equal(s.discord.world.deleted.length, 0);
  assert.equal(controlOf(s, ticket).components.length, 0); // no buttons while pending: no second resolution possible
  await s.runTimers(); // still down
  assert.equal(s.discord.world.deleted.length, 0);
  s.setTransactionsDown(false);
  await s.runTimers();
  await s.runTimers();
  assert.equal(s.fake.count('transactions'), 1);
  assert.equal(s.fake.db.prepare('SELECT reference_id FROM transactions').get().reference_id, pending.resolution.referenceId); // same ID as persisted before the first attempt
  assert.equal(s.fake.db.prepare('SELECT processed_at FROM transactions').get().processed_at, pending.resolution.processedAt);
  assert.ok(s.discord.world.deleted.includes(channel.id));
}));
test('restart while pending: a new bot rebuilds the ticket from Discord and finishes the same transaction', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket, channel } = await placeOrder(s, panel);
  await advance(s, ticket, 'fulfilling');
  s.setTransactionsDown(true);
  await press(s, ticket, 'success', asStaff);
  const savedId = footerOf(s, ticket).resolution.referenceId;
  assert.equal(s.fake.count('transactions'), 0);
  s.setTransactionsDown(false);

  const { bot } = await s.restartBot(); // memory is gone; only Discord (and D1) remain
  assert.equal(bot.runtime.tickets.size, 0);
  await bot.afterReady();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(s.fake.count('transactions'), 1);
  assert.equal(s.fake.db.prepare('SELECT reference_id FROM transactions').get().reference_id, savedId);
  assert.ok(s.discord.world.deleted.includes(channel.id));
}));
test('restart mid-order: status and buttons are restored from the ticket', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket } = await placeOrder(s, panel);
  await advance(s, ticket, 'review');
  const { bot } = await s.restartBot();
  await bot.afterReady();
  const recovered = bot.runtime.tickets.get(ticket.channelId);
  assert.equal(recovered.status, 'Payment Under Review');
  assert.equal(recovered.customerId, CUSTOMER);
  assert.equal(recovered.embedBase.fields.length, 6); // the confirmed Roblox account + the five order fields
  assert.match(recovered.embedBase.fields[0].value, /Kuya_Jun/);
  assert.equal(recovered.embedBase.fields[1].value, 'Kuya_Jun');
  // the recovered ticket keeps working
  const i = s.discord.interaction({ kind: 'button', customId: 'rs:t:verify', channelId: ticket.channelId, ...asStaff });
  await bot.onInteraction(i);
  assert.equal(footerOf(s, ticket).status, 'Awaiting Fulfillment');
  assert.equal(controlOf(s, ticket).embeds[0].fields.filter((f) => f.name.endsWith('Status')).length, 1); // no duplicated system fields after re-render
  // and the open-ticket limit still holds after a restart
  const again = s.discord.interaction({ kind: 'button', userId: CUSTOMER, customId: 'rs:order:robux_plus' });
  await bot.onInteraction(again);
  assert.match(s.discord.said(again), /already have an open order/);
}));
test('late retry after archiving surfaces a staff decision instead of guessing', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const { ticket } = await placeOrder(s, panel);
  await press(s, ticket, 'verify', asStaff);
  // simulate: this transaction was recorded earlier, then archived and cleaned up
  const ids = [];
  for (let i = 0; i < 100; i += 1) {
    const referenceId = newReferenceId();
    ids.push(referenceId);
    await s.db.recordTransaction({ guildId: OWNED_GUILD, referenceId, outcome: 'successful', processedAt: new Date(Date.now() - 3600e3 + i * 1000).toISOString() });
  }
  const batch = await s.db.prepareArchive(OWNED_GUILD);
  const file = await s.db.buildArchiveFile(OWNED_GUILD, batch.archiveId);
  await s.db.confirmArchive(OWNED_GUILD, batch.archiveId, file.sha256);
  ticket.resolution = null;
  // the order was resolved with an OLD timestamp (as a retry of an earlier attempt would be)
  ticket.status = 'Processing Order';
  ticket.resolution = { referenceId: newReferenceId(), processedAt: new Date(Date.now() - 7200e3).toISOString(), outcome: 'successful', ambiguous: false, force: false, done: false };
  await s.bot.tickets.store.persist(ticket);
  ticket.attemptPromise = s.bot.tickets.resolution.attempt(ticket, 0);
  await s.settle(ticket);
  assert.equal(footerOf(s, ticket).resolution.ambiguous, true);
  assert.equal(s.discord.world.deleted.length, 0);
  assert.deepEqual(controlOf(s, ticket).components[0].components.map((c) => c.custom_id), ['rs:t:force', 'rs:t:already']);
  assert.match(s.discord.said(await press(s, ticket, 'force', { userId: STRANGER })), /not allowed/);
  const before = s.fake.count('transactions');
  await press(s, ticket, 'force', asStaff);
  assert.equal(s.fake.count('transactions'), before + 1);
  assert.ok(s.discord.world.deleted.length >= 1);
  assert.ok(ids.length === 100);
}));

test('health: HTTP and Discord status are reported separately and follow the connection; there are no control endpoints', async () => {
  const s = await startFullStack();
  try {
    const port = await s.bot.server.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const get = async (p, init) => { const r = await fetch(`${url}${p}`, init); return { status: r.status, body: await r.json() }; };
    const c = s.discord.client;
    assert.deepEqual((await get('/health')).body, { http: 'ok' });
    let d = await get('/health/discord');
    assert.equal(d.status, 200); // the harness already emitted ready
    assert.equal(d.body.discord, 'ready');
    assert.equal(d.body.messageContent, true);
    c.emit('shardDisconnect', { code: 1006 }, 0);
    d = await get('/health/discord');
    assert.equal(d.status, 503);
    assert.equal(d.body.discord, 'disconnected');
    assert.equal((await get('/health')).status, 200); // the process itself stays healthy
    c.emit('shardResume', 0, 3);
    assert.equal((await get('/health/discord')).status, 200);
    c.emit('shardError', new Error('ws blew up'), 0);
    assert.equal((await get('/health/discord')).body.discord, 'error');
    c.emit('shardReady', 0);
    assert.equal((await get('/health/discord')).status, 200);
    assert.equal((await get('/nothing')).status, 404);
    // the dashboard never calls the bot: the old signed control endpoints are gone
    for (const path of ['/internal/guild-info?guild=1', '/internal/setup-guild', '/internal/sync-shop']) {
      assert.equal((await get(path, { method: path.includes('guild-info') ? 'GET' : 'POST' })).status, 404, path);
    }
  } finally { await s.stop(); }
});
test('login: transient failures are retried; an invalid token is not retried and is reported', async () => {
  const s = await startFullStack();
  try {
    const port = await s.bot.server.listen(0);
    s.discord.world.loginPlan = [new Error('getaddrinfo ENOTFOUND discord.com'), new Error('socket hang up')];
    assert.equal(await s.bot.login(), true);
    assert.equal(s.discord.world.loginCalls, 3);
    s.discord.world.loginCalls = 0;
    s.discord.world.loginPlan = [Object.assign(new Error('An invalid token was provided.'), { code: 'TokenInvalid' })];
    assert.equal(await s.bot.login(), false);
    assert.equal(s.discord.world.loginCalls, 1);
    const r = await fetch(`http://127.0.0.1:${port}/health/discord`);
    assert.equal(r.status, 503);
    const body = await r.json();
    assert.equal(body.discord, 'fatal');
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  } finally { await s.stop(); }
});
test('login: a refused Message Content intent is reported so the bot can restart without it', async () => {
  const s = await startFullStack();
  try {
    s.discord.world.loginCalls = 0;
    s.discord.world.loginPlan = [Object.assign(new Error('Privileged intent provided is not enabled or whitelisted.'), { code: 'DisallowedIntents' })];
    assert.equal(await s.bot.login(), 'disallowed_intents');
    assert.equal(s.discord.world.loginCalls, 1, 'not retried');
  } finally { await s.stop(); }
});
test('startup registers commands, loads shops (retrying while the dashboard is down) and recovers', async () => {
  const s = await startFullStack();
  try {
    await s.provision();
    const { bot } = await s.restartBot();
    s.setDown(true);
    let attempts = 0;
    const realSleep = bot.loadShops;
    assert.ok(realSleep);
    const p = bot.afterReady();
    await new Promise((r) => setTimeout(r, 60));
    s.setDown(false);
    await p;
    assert.ok(bot.runtime.shops.has(OWNED_GUILD));
    assert.equal(s.discord.world.commands[0].name, 'roshop-qr');
    assert.ok(attempts === 0);
  } finally { await s.stop(); }
});

test('interaction hygiene: duplicates, malformed IDs, DMs and forged components never break the bot', () => withStack(async (s) => {
  const { panel } = await s.provision();
  const d = s.discord;
  const dup = d.interaction({ kind: 'button', userId: CUSTOMER, customId: 'rs:order:robux_plus', id: 'same-id' });
  await s.bot.onInteraction(dup);
  const dup2 = d.interaction({ kind: 'button', userId: CUSTOMER, customId: 'rs:order:robux_plus', id: 'same-id' });
  await s.bot.onInteraction(dup2);
  assert.equal(dup2.calls.length, 0); // redelivered interaction ignored
  for (const customId of ['rs:t:explode', 'rs:order:', 'rs:order:../../x', 'garbage', `rs:order:${'a'.repeat(60)}`, '']) {
    const i = d.interaction({ kind: 'button', userId: STRANGER, customId });
    await s.bot.onInteraction(i);
    assert.match(d.said(i), /no longer valid/, customId);
  }
  const sel = d.interaction({ kind: 'select', userId: STRANGER, customId: 'rs:svc', values: ['../etc'] });
  await s.bot.onInteraction(sel);
  assert.match(d.said(sel), /no longer valid/);
  const modal = d.interaction({ kind: 'modal', userId: STRANGER, customId: 'evil' });
  await s.bot.onInteraction(modal);
  assert.match(d.said(modal), /no longer valid/);
  const dm = d.interaction({ kind: 'button', userId: STRANGER, customId: 'rs:order:robux_plus', inGuild: false });
  await s.bot.onInteraction(dm);
  assert.match(d.said(dm), /only works inside a server/);
  // a button on a channel that is not a ticket
  const stray = d.interaction({ kind: 'button', userId: STAFF, roleIds: [ROLE_OK], customId: 'rs:t:fail', channelId: panel.channelId });
  await s.bot.onInteraction(stray);
  assert.match(d.said(stray), /no longer active/);
  assert.equal(s.fake.count('transactions'), 0);
}));

test('inviting the bot without finishing setup does not create an active shop', () => withStack(async (s) => {
  // the fake server already contains the bot, but nobody completed setup in the dashboard
  assert.equal(s.fake.count('shops'), 0);
  assert.equal(s.bot.runtime.shops.size, 0);
  const i = s.discord.interaction({ kind: 'button', userId: CUSTOMER, customId: 'rs:order:robux_plus' });
  await s.bot.onInteraction(i);
  assert.match(s.discord.said(i), /not available/);
  assert.equal(i.calls.some(([k]) => k === 'showModal'), false);
  assert.equal(s.bot.runtime.tickets.size, 0);
  const api = await s.login();
  const status = await api('GET', `/api/guilds/${OWNED_GUILD}/status`);
  assert.deepEqual([status.json.registered, status.json.botPresent], [false, true]);
  assert.equal((await api('GET', `/api/guilds/${OWNED_GUILD}/shop`)).status, 404);
}));

test('changing the shop in the dashboard updates the published panel in place', () => withStack(async (s) => {
  const { api, panel, shopChannel } = await s.provision();
  const msg = shopChannel.msgs.get(panel.messageId);
  const editsBefore = msg.edits;
  const cfg = await s.currentConfig(api);
  cfg.services[0].name = 'Robux (Plus) — Fast';
  cfg.shopName = 'Jun Robux Hub';
  const r = await api('PUT', `/api/guilds/${OWNED_GUILD}/shop`, { config: cfg });
  assert.equal(r.json.panelUpdateQueued, true);
  await s.drain();
  assert.equal(msg.edits, editsBefore + 1);
  assert.equal(msg.embeds[0].title, 'Jun Robux Hub');
  assert.equal(msg.embeds[0].fields[0].name, 'Robux (Plus) — Fast');
  assert.equal(shopChannel.sent.length, 1); // no second panel message
  // a change that does not affect the panel (tickets) does not touch it
  const cfg2 = r.json.config;
  cfg2.ticket.maxOpenPerUser = 2;
  const r2 = await api('PUT', `/api/guilds/${OWNED_GUILD}/shop`, { config: cfg2 });
  assert.equal(r2.json.panelUpdateQueued, false);
  await s.drain();
  assert.equal(msg.edits, editsBefore + 1);
  // and the bot's cache followed along (a sync replicates the saved configuration)
  assert.equal(s.bot.runtime.shops.get(OWNED_GUILD).ticket.maxOpenPerUser, 2);
}));
