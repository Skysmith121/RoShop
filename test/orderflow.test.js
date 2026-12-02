// Focused tests for the customer order workflow: details -> Roblox lookup -> confirmation -> payment method ->
// payment proof -> staff review -> verification -> fulfillment -> completion. Runs on the fakes in test/helpers
// (fake Discord, fake Roblox, the real Worker on a fake D1): it proves logic and wiring, not real Discord or Roblox.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CUSTOMER, OWNED_GUILD, OWNER, ROLE_OK, ROLE_TICKETS, STAFF, STRANGER, TICKETER, startFullStack } from './helpers/fullStack.js';
import { decodeFooter, encodeFooter } from '../bot/discord/ticketState.js';
import { createRobloxClient } from '../bot/roblox.js';
import { createKeyedQueue } from '../bot/orderQueue.js';

async function withStack(fn) {
  const s = await startFullStack();
  try { await fn(s); } finally { await s.stop(); }
}
const ORDER = { roblox_username: 'Kuya_Jun', display_name: 'Jun', amount: '1,000', price: '350', remarks: 'thanks!' };
const asStaff = { userId: STAFF, roleIds: [ROLE_OK] };
const asTicketer = { userId: TICKETER, roleIds: [ROLE_TICKETS] };
const asOwner = { userId: OWNER };
const asCustomer = { userId: CUSTOMER };
const asStranger = { userId: STRANGER };

const json = (x) => (x?.toJSON ? x.toJSON() : x);
const norm = (p) => ({ ...p, ...(p.embeds ? { embeds: p.embeds.map(json) } : {}), ...(p.components ? { components: p.components.map(json) } : {}) });
const edits = (i) => i.calls.filter(([k]) => k === 'editReply').map(([, p]) => norm(p));
const draftIdOf = (i) => edits(i).findLast((p) => p.components?.length)?.components[0].components[0].custom_id.split(':').pop();
const lastEdit = (i) => edits(i).at(-1);
const embedField = (payload, name) => payload.embeds?.[0].fields.find((f) => f.name === name)?.value;

/** Steps 1-4: press Order Here, fill in the details, let the bot look up the Roblox account. */
async function submitDetails(s, { userId = CUSTOMER, fields = ORDER } = {}) {
  const d = s.discord;
  const click = d.interaction({ kind: 'button', userId, customId: 'rs:order:robux_plus' });
  await s.bot.onInteraction(click);
  const submit = d.interaction({ kind: 'modal', userId, customId: 'rs:modal:robux_plus', fields });
  await s.bot.onInteraction(submit);
  return { click, submit };
}
/** Steps 5-6: the customer confirms. Returns the confirm interaction and the new ticket, if one was created. */
async function confirmOrder(s, submit, userId = CUSTOMER) {
  const confirm = s.discord.interaction({ kind: 'button', userId, customId: `rs:c:ok:${draftIdOf(submit)}` });
  await s.bot.onInteraction(confirm);
  const ticket = [...s.bot.runtime.tickets.values()].find((t) => t.customerId === userId && t.status !== 'Closed');
  return { confirm, ticket, channel: ticket && s.discord.world.channels.get(ticket.channelId) };
}
async function placeOrder(s, opts = {}) {
  const { submit } = await submitDetails(s, opts);
  return { submit, ...(await confirmOrder(s, submit, opts.userId ?? CUSTOMER)) };
}
const press = async (s, ticket, action, who) => {
  const i = s.discord.interaction({ kind: 'button', customId: `rs:t:${action}`, channelId: ticket.channelId, ...who });
  await s.bot.onInteraction(i);
  await s.settle(ticket);
  return i;
};
const controlOf = (s, ticket) => s.discord.world.channels.get(ticket.channelId).msgs.get(ticket.messageId);
const footerOf = (s, ticket) => decodeFooter(controlOf(s, ticket).embeds[0].footer.text);
const buttonsOf = (s, ticket) => (controlOf(s, ticket).components[0]?.components ?? []).map((c) => c.custom_id);
const STAGE_TITLES = ['Order Created Successfully!', 'Payment Proof Submitted', 'Payment Under Review', 'Payment Verified!', 'Fulfillment In Progress', 'Order Delivered!', 'Payment Rejected', 'Order Cancelled', 'Ticket Closed'];
const stageTitle = (m) => String(m.embeds?.[0]?.title ?? '').replace(/^\S+\s/, ''); // the leading emoji is not part of the name
const stageCards = (messages) => [...messages].filter((m) => STAGE_TITLES.includes(stageTitle(m)));

/** Step 7: the customer opens the payment list and picks a method. */
async function choosePayment(s, ticket, methodId = 'gcash', who = asCustomer) {
  const open = await press(s, ticket, 'pay', who);
  const pick = s.discord.interaction({ kind: 'select', customId: 'rs:pay', values: [methodId], channelId: ticket.channelId, ...who });
  await s.bot.onInteraction(pick);
  return { open, pick };
}
/** Step 8: the customer uploads a screenshot (just a message with an image) and, separately, submits it. */
const uploadScreenshot = (s, ticket, userId = CUSTOMER) => s.discord.world.channels.get(ticket.channelId).postAs(userId, { attachmentCount: 1 });

test('the whole workflow, one stage at a time, with every stage kept distinct', () => withStack(async (s) => {
  await s.provision();
  const d = s.discord;
  const { submit } = await submitDetails(s);

  // 3-5: the Roblox profile is looked up and shown BEFORE any order exists
  assert.deepEqual(s.roblox.state.calls, ['Kuya_Jun']);
  assert.equal(s.bot.runtime.tickets.size, 0, 'nothing is created until the customer confirms');
  const card = lastEdit(submit);
  assert.equal(embedField(card, 'Roblox Username'), 'Kuya_Jun');
  assert.match(embedField(card, 'Roblox ID'), /^\d+$/);
  assert.match(embedField(card, 'Profile'), /roblox\.com\/users\/\d+\/profile/);
  assert.equal(embedField(card, 'Amount of Robux'), '1000');
  assert.equal(card.embeds[0].thumbnail.url, 'https://tr.rbxcdn.com/fake.png');
  assert.deepEqual(card.components[0].components.map((c) => c.label), ['Confirm & Submit Order', 'Wrong Account / Cancel']);

  // 6: confirm -> ticket, status Awaiting Payment, and NO payment method is assumed or shown yet
  const { confirm, ticket, channel } = await confirmOrder(s, submit);
  assert.ok(ticket && channel);
  assert.match(d.said(confirm), new RegExp(`<#${channel.id}>`));
  assert.equal(footerOf(s, ticket).status, 'Awaiting Payment');
  assert.equal(channel.sent.filter((m) => m.embeds?.[0]?.title?.startsWith('Pay via')).length, 0, 'no payment instructions before the customer chooses');
  assert.deepEqual(buttonsOf(s, ticket), ['rs:t:claim', 'rs:t:pay', 'rs:t:fail']);
  assert.deepEqual(stageCards(channel.msgs.values()).map(stageTitle), ['Order Created Successfully!']);
  assert.match(stageCards(channel.msgs.values())[0].embeds[0].description, /`Pending Payment`/);
  const control = controlOf(s, ticket).embeds[0];
  assert.match(control.fields.find((f) => f.name === 'Confirmed Roblox Account').value, /Kuya_Jun/);
  assert.match(control.fields.find((f) => f.name.endsWith('What happens next')).value, /Choose Payment Method/);

  // 7: the payment list shows the shop's current methods; only the customer can open it
  assert.match(d.said(await press(s, ticket, 'pay', asStranger)), /Only the customer/);
  const { open, pick } = await choosePayment(s, ticket);
  const picker = norm(open.calls.find(([k]) => k === 'reply')[1]);
  assert.deepEqual(picker.components[0].components[0].options.map((o) => o.label), ['GCash']);
  assert.equal(picker.flags, 64, 'the list is private to the customer');
  assert.match(d.said(pick), /GCash/);
  const payMsg = channel.sent.find((m) => m.embeds?.[0]?.title === 'Pay via GCash');
  assert.match(payMsg.embeds[0].description, /0917/);
  assert.equal(footerOf(s, ticket).status, 'Awaiting Payment', 'choosing a method is not paying');
  assert.equal(footerOf(s, ticket).flow.methodId, 'gcash');
  assert.deepEqual(buttonsOf(s, ticket), ['rs:t:claim', 'rs:t:submitproof', 'rs:t:pay', 'rs:t:fail']);

  // 8: uploading a screenshot changes NOTHING; only the explicit submission does, and it is not "paid"
  assert.match(d.said(await press(s, ticket, 'submitproof', asCustomer)), /No new payment proof found/);
  assert.equal(ticket.status, 'Awaiting Payment');
  const shot = await uploadScreenshot(s, ticket);
  assert.equal(ticket.status, 'Awaiting Payment', 'a screenshot alone is not a submission');
  assert.match(d.said(await press(s, ticket, 'submitproof', asCustomer)), /NOT confirmed/);
  assert.equal(footerOf(s, ticket).status, 'Payment Proof Submitted');
  assert.equal(footerOf(s, ticket).flow.proofMessageId, shot.id);
  assert.deepEqual(buttonsOf(s, ticket), ['rs:t:claim', 'rs:t:review', 'rs:t:fail']);
  assert.equal(s.fake.count('transactions'), 0);
  const proofCard = channel.sent.find((m) => stageTitle(m) === 'Payment Proof Submitted');
  assert.match(proofCard.content, /<@&900000000000000001>/, 'staff are pinged in the message text');
  assert.match(proofCard.embeds[0].description, new RegExp(shot.id));

  // 9: staff claim the order, start the review, then explicitly verify. They cannot skip ahead.
  assert.match(d.said(await press(s, ticket, 'review', asStaff)), /Claim Order first/);
  await press(s, ticket, 'claim', asStaff);
  assert.equal(footerOf(s, ticket).flow.claimerId, STAFF);
  assert.deepEqual(stageCards(channel.msgs.values()).map(stageTitle), ['Payment Proof Submitted'], 'the Order Created card was replaced, and claiming posts no card of its own');
  assert.match(d.said(await press(s, ticket, 'verify', asStaff)), /no longer available/);
  assert.match(d.said(await press(s, ticket, 'startful', asStaff)), /no longer available/);
  const review = await press(s, ticket, 'review', asStaff);
  assert.match(d.said(review), new RegExp(shot.id));
  assert.equal(footerOf(s, ticket).status, 'Payment Under Review');
  assert.equal(footerOf(s, ticket).flow.reviewerId, STAFF);
  assert.deepEqual(buttonsOf(s, ticket), ['rs:t:verify', 'rs:t:reject', 'rs:t:fail']);
  assert.deepEqual(stageCards(channel.msgs.values()).map(stageTitle), ['Payment Under Review'], 'each new card replaces the previous one');
  await press(s, ticket, 'verify', asStaff);
  assert.equal(footerOf(s, ticket).status, 'Awaiting Fulfillment');
  assert.deepEqual(stageCards(channel.msgs.values()).map(stageTitle), ['Payment Verified!']);
  assert.match(stageCards(channel.msgs.values())[0].content, new RegExp(`<@${CUSTOMER}>`), 'the customer is pinged in the message text');
  assert.ok(![...channel.msgs.values()].some((m) => m.embeds?.[0]?.title === 'Pay via GCash'), 'the payment instructions are removed once the payment is verified');
  assert.ok(channel.msgs.get(shot.id) && channel.msgs.get(ticket.messageId), 'the proof and the control message are never deleted');
  const afterVerify = controlOf(s, ticket).embeds[0].footer.text;
  assert.doesNotMatch(afterVerify, /\b(pm|pmm|pf|pu)=/, 'the payment bookkeeping is dropped from the footer once the payment is verified');
  assert.match(afterVerify, /st=8 \| rv=\d+ \| cl=\d+/, 'the stage, reviewer and claimer stay');
  assert.match(controlOf(s, ticket).embeds[0].fields.find((f) => f.name.endsWith('Status')).value, /Payment Verified/);
  assert.equal(s.fake.count('transactions'), 0, 'verifying a payment is not delivery');
  assert.deepEqual(buttonsOf(s, ticket), ['rs:t:startful', 'rs:t:fail']);

  // 10-11: delivery is its own step; completion is explicit and recorded once
  assert.match(d.said(await press(s, ticket, 'success', asStaff)), /Start fulfillment first/);
  await press(s, ticket, 'startful', asStaff);
  assert.equal(footerOf(s, ticket).status, 'Fulfillment In Progress');
  assert.equal(footerOf(s, ticket).flow.fulfillerId, STAFF);
  assert.deepEqual(buttonsOf(s, ticket), ['rs:t:success', 'rs:t:fail']);
  assert.deepEqual(stageCards(channel.msgs.values()).map(stageTitle), ['Fulfillment In Progress']);
  assert.equal(s.fake.count('transactions'), 0);
  await press(s, ticket, 'success', asStaff);
  assert.equal(s.fake.count('transactions'), 1);
  assert.equal(s.fake.db.prepare('SELECT outcome FROM transactions').get().outcome, 'successful');
  const last = channel.msgs.get(ticket.messageId).embeds[0];
  assert.equal(last.fields.find((f) => f.name.endsWith('Status')).value, 'Completed');
  const again = await press(s, ticket, 'success', asStaff);
  assert.match(d.said(again), /no longer active/);
  assert.equal(s.fake.count('transactions'), 1, 'delivery is never recorded twice');

  // the stages were posted in order; only the final card (with the reference) is left, next to the control message and the proof
  assert.deepEqual(stageCards(channel.sent).map(stageTitle), ['Order Created Successfully!', 'Payment Proof Submitted', 'Payment Under Review', 'Payment Verified!', 'Fulfillment In Progress', 'Order Delivered!']);
  const left = stageCards(channel.msgs.values());
  assert.deepEqual(left.map(stageTitle), ['Order Delivered!']);
  assert.match(left[0].embeds[0].description, /TRX-[A-Z2-7]{16}/);
  assert.match(left[0].embeds[0].description, new RegExp(`Delivered by <@${STAFF}>`));
  assert.match(left[0].content, new RegExp(`<@${CUSTOMER}>`));
  assert.ok(channel.msgs.get(shot.id) && channel.msgs.get(ticket.messageId));
  assert.equal(ticket.status, 'Closed');
}));

test('Roblox lookup: unknown names and outages never create an order; Try Again recovers without duplicates', () => withStack(async (s) => {
  await s.provision();
  s.roblox.state.missing.add('ghost_user');
  const { submit: ghost } = await submitDetails(s, { fields: { ...ORDER, roblox_username: 'Ghost_User' } });
  assert.match(lastEdit(ghost).content, /No Roblox account named "Ghost_User"/);
  assert.equal(s.bot.runtime.tickets.size, 0);
  assert.equal(s.bot.runtime.drafts.size, 0);

  s.roblox.state.mode = 'down';
  s.bot.runtime.cooldown(); // (no-op, keeps the helper honest)
  const { submit } = await submitDetails(s, { userId: STRANGER });
  const card = lastEdit(submit);
  assert.match(card.embeds[0].description, /NOT been placed/);
  assert.deepEqual(card.components[0].components.map((c) => c.label), ['Try Again', 'Cancel']);
  assert.equal(s.bot.runtime.tickets.size, 0);
  const stillDown = s.discord.interaction({ kind: 'button', userId: STRANGER, customId: `rs:c:retry:${draftIdOf(submit)}` });
  await s.bot.onInteraction(stillDown);
  assert.match(lastEdit(stillDown).embeds[0].description, /NOT been placed/);
  s.roblox.state.mode = 'found';
  const retry = s.discord.interaction({ kind: 'button', userId: STRANGER, customId: `rs:c:retry:${draftIdOf(submit)}` });
  await s.bot.onInteraction(retry);
  assert.equal(embedField(lastEdit(retry), 'Roblox Username'), 'Kuya_Jun');
  assert.equal(s.bot.runtime.tickets.size, 0, 'a successful lookup still waits for the customer to confirm');
}));

test('the customer can reject the profile ("wrong account"); confirmations cannot be used by someone else or after cancelling', () => withStack(async (s) => {
  await s.provision();
  const { submit } = await submitDetails(s);
  const id = draftIdOf(submit);
  const thief = s.discord.interaction({ kind: 'button', userId: STRANGER, customId: `rs:c:ok:${id}` });
  await s.bot.onInteraction(thief);
  assert.match(s.discord.said(thief), /belongs to someone else/);
  assert.equal(s.bot.runtime.tickets.size, 0);
  const no = s.discord.interaction({ kind: 'button', userId: CUSTOMER, customId: `rs:c:no:${id}` });
  await s.bot.onInteraction(no);
  assert.match(lastEdit(no).content, /Nothing was ordered/);
  const late = s.discord.interaction({ kind: 'button', userId: CUSTOMER, customId: `rs:c:ok:${id}` });
  await s.bot.onInteraction(late);
  assert.match(s.discord.said(late), /expired/);
  assert.equal(s.bot.runtime.tickets.size, 0);
  const forged = s.discord.interaction({ kind: 'button', userId: CUSTOMER, customId: 'rs:c:ok:aaaaaaaaaa' });
  await s.bot.onInteraction(forged);
  assert.match(s.discord.said(forged), /expired/);
}));

test('duplicates: a double click on Confirm, a double submit and a second order all produce ONE ticket', () => withStack(async (s) => {
  await s.provision();
  const d = s.discord;
  s.roblox.state.delayMs = 25;
  const click = d.interaction({ kind: 'button', userId: CUSTOMER, customId: 'rs:order:robux_plus' });
  await s.bot.onInteraction(click);
  const a = d.interaction({ kind: 'modal', userId: CUSTOMER, customId: 'rs:modal:robux_plus', fields: ORDER });
  const b = d.interaction({ kind: 'modal', userId: CUSTOMER, customId: 'rs:modal:robux_plus', fields: ORDER });
  await Promise.all([s.bot.onInteraction(a), s.bot.onInteraction(b)]);
  assert.equal(s.roblox.state.calls.length, 1, 'the second submission did not start another lookup');
  assert.match(d.said(b), /already being processed/);
  const submit = a;

  const c1 = d.interaction({ kind: 'button', userId: CUSTOMER, customId: `rs:c:ok:${draftIdOf(submit)}` });
  const c2 = d.interaction({ kind: 'button', userId: CUSTOMER, customId: `rs:c:ok:${draftIdOf(submit)}` });
  await Promise.all([s.bot.onInteraction(c1), s.bot.onInteraction(c2)]);
  assert.equal(s.bot.runtime.tickets.size, 1);
  assert.equal([...d.world.channels.values()].filter((c) => /^order-/.test(c.name)).length, 1);
  assert.match(`${d.said(c1)} ${d.said(c2)}`, /already being processed|already submitted/);
  const third = d.interaction({ kind: 'button', userId: CUSTOMER, customId: `rs:c:ok:${draftIdOf(submit)}` });
  await s.bot.onInteraction(third);
  assert.match(d.said(third), /already submitted/);
  const second = d.interaction({ kind: 'button', userId: CUSTOMER, customId: 'rs:order:robux_plus' });
  await s.bot.onInteraction(second);
  assert.match(d.said(second), /already have an open order/);
}));

test('simultaneous orders: many customers at once all get their own ticket, created one at a time, in order', () => withStack(async (s) => {
  await s.provision();
  const d = s.discord;
  const customers = Array.from({ length: 6 }, (_, i) => `6000000000000001${String(i).padStart(2, '0')}`);
  const details = [];
  for (const userId of customers) details.push((await submitDetails(s, { userId, fields: { ...ORDER, roblox_username: `Buyer_${userId.slice(-2)}` } })).submit);
  let running = 0; let peak = 0; const order = [];
  const create = d.guild.channels.create;
  d.guild.channels.create = async (opts) => { running += 1; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 10)); order.push(opts.topic); running -= 1; return create(opts); };
  await Promise.all(customers.map((userId, i) => s.bot.onInteraction(d.interaction({ kind: 'button', userId, customId: `rs:c:ok:${draftIdOf(details[i])}` }))));
  d.guild.channels.create = create;
  assert.equal(peak, 1, 'channels are created one at a time');
  assert.equal(s.bot.runtime.tickets.size, 6);
  assert.equal(new Set([...s.bot.runtime.tickets.values()].map((t) => t.channelId)).size, 6);
  for (const userId of customers) assert.equal(s.bot.runtime.openTicketsOf(OWNED(s), userId).length, 1);
  assert.deepEqual(order.map((t) => t.split(' ')[1]), customers.map((c) => `c=${c}`), 'first come, first served');
}));
const OWNED = () => OWNED_GUILD;

test('rejecting a payment needs a reason, returns the order to Awaiting Payment, and the old proof cannot be reused', () => withStack(async (s) => {
  await s.provision();
  const d = s.discord;
  const { ticket } = await placeOrder(s);
  await choosePayment(s, ticket);
  const first = await uploadScreenshot(s, ticket);
  await press(s, ticket, 'submitproof', asCustomer);
  await press(s, ticket, 'claim', asStaff);
  await press(s, ticket, 'review', asStaff);

  // the form opens; an empty or tiny reason changes nothing
  const open = await press(s, ticket, 'reject', asStaff);
  assert.equal(open.calls[0][0], 'showModal');
  assert.equal(open.calls[0][1].custom_id, 'rs:r:reject');
  assert.equal(open.calls[0][1].components[0].components[0].required, true);
  const reject = (fields, who = asStaff) => s.bot.onInteraction(d.interaction({ kind: 'modal', customId: 'rs:r:reject', channelId: ticket.channelId, fields, ...who }));
  const tiny = d.interaction({ kind: 'modal', customId: 'rs:r:reject', channelId: ticket.channelId, fields: { reason: 'no' }, ...asStaff });
  await s.bot.onInteraction(tiny);
  assert.match(d.said(tiny), /at least 5 characters/);
  assert.equal(ticket.status, 'Payment Under Review');
  const denied = d.interaction({ kind: 'modal', customId: 'rs:r:reject', channelId: ticket.channelId, fields: { reason: 'looks fake to me' }, ...asStranger });
  await s.bot.onInteraction(denied);
  assert.match(d.said(denied), /not allowed/);
  assert.equal(ticket.status, 'Payment Under Review');

  await reject({ reason: 'The amount in the screenshot is 300, not 350.' });
  assert.equal(footerOf(s, ticket).status, 'Awaiting Payment');
  assert.equal(footerOf(s, ticket).flow.proofMessageId, null);
  assert.equal(footerOf(s, ticket).flow.rejections, 1);
  const channel = d.world.channels.get(ticket.channelId);
  const notice = channel.sent.find((m) => stageTitle(m) === 'Payment Rejected');
  assert.match(notice.embeds[0].description, /amount in the screenshot is 300/);
  assert.match(notice.embeds[0].description, new RegExp(`By <@${STAFF}>`));
  assert.equal(notice.content, `<@${CUSTOMER}>`);
  assert.deepEqual(notice.allowedMentions, { users: [CUSTOMER], roles: [] });
  assert.deepEqual(stageCards(channel.msgs.values()).map(stageTitle), ['Payment Rejected'], 'the review card is replaced; the rejection stays');
  assert.equal(s.fake.count('transactions'), 0);

  // the same screenshot cannot be submitted again; a new one can
  assert.match(d.said(await press(s, ticket, 'submitproof', asCustomer)), /No new payment proof found/);
  const second = await uploadScreenshot(s, ticket);
  await press(s, ticket, 'submitproof', asCustomer);
  assert.equal(footerOf(s, ticket).status, 'Payment Proof Submitted');
  assert.equal(footerOf(s, ticket).flow.proofMessageId, second.id);
  assert.deepEqual(footerOf(s, ticket).flow.usedProofIds, [first.id, second.id]);
}));

test('proof submission is guarded: double clicks, other people, no method chosen, and only images count', () => withStack(async (s) => {
  await s.provision();
  const d = s.discord;
  const { ticket, channel } = await placeOrder(s);
  assert.match(d.said(await press(s, ticket, 'submitproof', asCustomer)), /Choose a payment method first/);
  await choosePayment(s, ticket);
  assert.match(d.said(await press(s, ticket, 'submitproof', asStranger)), /Only the customer/);
  await channel.postAs(STAFF, { attachmentCount: 1 });                     // someone else's upload does not count
  await channel.postAs(CUSTOMER, { content: 'here is my proof' });          // no attachment
  assert.match(d.said(await press(s, ticket, 'submitproof', asCustomer)), /No new payment proof found/);
  await uploadScreenshot(s, ticket);
  const [one, two] = await Promise.all([press(s, ticket, 'submitproof', asCustomer), press(s, ticket, 'submitproof', asCustomer)]);
  assert.equal(ticket.flow.usedProofIds.length, 1);
  assert.match(`${d.said(one)} ${d.said(two)}`, /NOT confirmed/);
  assert.match(`${d.said(one)} ${d.said(two)}`, /wait a moment|no longer available/);
  assert.equal(channel.sent.filter((m) => stageTitle(m) === 'Payment Proof Submitted').length, 1, 'staff are alerted once');
  assert.match(d.said(await press(s, ticket, 'pay', asCustomer)), /no longer available/);
}));

test('proof submission reports honestly when the Message Content intent is unavailable, and nothing changes', () => withStack(async (s) => {
  await s.provision();
  const { ticket } = await placeOrder(s);
  await choosePayment(s, ticket);
  await uploadScreenshot(s, ticket);
  s.bot.runtime.features.messageContent = false;
  assert.match(s.discord.said(await press(s, ticket, 'submitproof', asCustomer)), /Message Content intent/);
  assert.equal(ticket.status, 'Awaiting Payment');
}));

test('payment methods: only currently enabled ones are offered; a method disabled meanwhile is refused; none configured is explained', () => withStack(async (s) => {
  const { api } = await s.provision();
  const cfg = await s.currentConfig(api);
  cfg.paymentMethods = [...cfg.paymentMethods, { id: 'maya', label: 'Maya', instructions: 'Send to 0918', enabled: true }, { id: 'old', label: 'Old Bank', instructions: 'x', enabled: false }];
  await api('PUT', `/api/guilds/${OWNED_GUILD}/shop`, { config: cfg });
  await s.drain();
  const { ticket } = await placeOrder(s);
  const { open } = await choosePayment(s, ticket, 'maya');
  assert.deepEqual(norm(open.calls.find(([k]) => k === 'reply')[1]).components[0].components[0].options.map((o) => o.label), ['GCash', 'Maya']);
  assert.equal(ticket.flow.methodId, 'maya');
  // switching method replaces the instructions instead of piling them up
  await choosePayment(s, ticket, 'gcash');
  const channel = s.discord.world.channels.get(ticket.channelId);
  assert.deepEqual([...channel.msgs.values()].filter((m) => /^Pay via/.test(m.embeds?.[0]?.title ?? '')).map((m) => m.embeds[0].title), ['Pay via GCash']);
  // a disabled or invented method is refused
  const bad = s.discord.interaction({ kind: 'select', customId: 'rs:pay', values: ['old'], channelId: ticket.channelId, ...asCustomer });
  await s.bot.onInteraction(bad);
  assert.match(s.discord.said(bad), /no longer available/);
  // with no methods at all the customer is told, not shown an empty list
  cfg.paymentMethods = [];
  await api('PUT', `/api/guilds/${OWNED_GUILD}/shop`, { config: cfg });
  await s.drain();
  const open2 = await press(s, ticket, 'pay', asCustomer);
  assert.match(s.discord.said(open2), /no payment method set up/);
}));

test('authorization: customers, strangers and ticket-only staff can each do only their own steps', () => withStack(async (s) => {
  await s.provision();
  const d = s.discord;
  const { ticket } = await placeOrder(s);
  await choosePayment(s, ticket);
  await uploadScreenshot(s, ticket);
  await press(s, ticket, 'submitproof', asCustomer);

  for (const action of ['review', 'verify', 'reject', 'startful', 'success', 'fail']) {
    assert.match(d.said(await press(s, ticket, action, asCustomer)), /not allowed/, `customer: ${action}`);
    assert.match(d.said(await press(s, ticket, action, asStranger)), /not allowed/, `stranger: ${action}`);
  }
  const selfStaff = { userId: CUSTOMER, roleIds: [ROLE_OK] }; // a customer who also holds a staff role
  assert.match(d.said(await press(s, ticket, 'review', selfStaff)), /cannot manage your own order/);
  assert.equal(ticket.status, 'Payment Proof Submitted');

  await press(s, ticket, 'review', asTicketer);
  await press(s, ticket, 'verify', asTicketer);
  await press(s, ticket, 'startful', asTicketer);
  assert.equal(ticket.status, 'Fulfillment In Progress');
  // ticket-only staff handle the order but cannot write the permanent record
  assert.match(d.said(await press(s, ticket, 'success', asTicketer)), /not allowed/);
  assert.match(d.said(await press(s, ticket, 'fail', asTicketer)), /not allowed/);
  assert.equal(s.fake.count('transactions'), 0);
  await press(s, ticket, 'success', asOwner);
  assert.equal(s.fake.count('transactions'), 1);
}));

test('cancelling needs a reason, records a failed order once and shows it as Cancelled', () => withStack(async (s) => {
  await s.provision();
  const d = s.discord;
  const { ticket, channel } = await placeOrder(s);
  const open = await press(s, ticket, 'fail', asStaff);
  assert.equal(open.calls[0][1].custom_id, 'rs:r:cancel');
  const cancel = (fields, who = asStaff) => { const i = d.interaction({ kind: 'modal', customId: 'rs:r:cancel', channelId: ticket.channelId, fields, ...who }); return s.bot.onInteraction(i).then(() => i); };
  assert.match(d.said(await cancel({ reason: '' })), /at least 5 characters/);
  assert.equal(s.fake.count('transactions'), 0);
  const [a, b] = await Promise.all([cancel({ reason: 'Customer asked to cancel.' }), cancel({ reason: 'Customer asked to cancel.' })]);
  await s.settle(ticket);
  assert.ok(a && b);
  assert.equal(s.fake.count('transactions'), 1);
  assert.equal(s.fake.db.prepare('SELECT outcome FROM transactions').get().outcome, 'failed');
  const final = channel.msgs.get(ticket.messageId).embeds[0];
  assert.equal(final.fields.find((f) => f.name.endsWith('Status')).value, 'Cancelled');
  const cancelled = channel.sent.filter((m) => stageTitle(m) === 'Order Cancelled');
  assert.equal(cancelled.length, 1);
  assert.match(cancelled[0].embeds[0].description, /Reason: Customer asked to cancel\./);
  assert.match(cancelled[0].embeds[0].description, new RegExp(`By <@${STAFF}>`));
  assert.equal(cancelled[0].content, `<@${CUSTOMER}>`);
  assert.deepEqual(stageCards(channel.msgs.values()).map(stageTitle).sort(), ['Order Cancelled', 'Ticket Closed'], 'the cancellation and the closing card are kept');
}));

test('stage cards: a card that cannot be deleted never blocks the order, and a restart leaves old cards alone', () => withStack(async (s) => {
  await s.provision();
  const { ticket, channel } = await placeOrder(s);
  const created = stageCards(channel.msgs.values())[0];
  created.delete = async () => { throw new Error('missing permission'); };
  await choosePayment(s, ticket);
  await uploadScreenshot(s, ticket);
  await press(s, ticket, 'submitproof', asCustomer);
  assert.equal(footerOf(s, ticket).status, 'Payment Proof Submitted', 'the step still went through');
  assert.deepEqual(stageCards(channel.msgs.values()).map(stageTitle), ['Order Created Successfully!', 'Payment Proof Submitted']);
  ticket.stageMsgId = null; // what a restarted bot knows: nothing about earlier cards
  await press(s, ticket, 'claim', asStaff);
  await press(s, ticket, 'review', asStaff);
  assert.deepEqual(stageCards(channel.msgs.values()).map(stageTitle), ['Order Created Successfully!', 'Payment Proof Submitted', 'Payment Under Review']);
}));

test('a restart in the middle of an order keeps its stage, chosen method and used proofs', () => withStack(async (s) => {
  await s.provision();
  const { ticket } = await placeOrder(s);
  await choosePayment(s, ticket);
  const shot = await uploadScreenshot(s, ticket);
  await press(s, ticket, 'submitproof', asCustomer);
  await press(s, ticket, 'review', asStaff);
  const { bot } = await s.restartBot();
  await bot.loadShops();
  await bot.tickets.recover();
  const back = [...bot.runtime.tickets.values()][0];
  assert.equal(back.status, 'Payment Under Review');
  assert.equal(back.flow.methodId, 'gcash');
  assert.equal(back.flow.methodLabel, 'GCash');
  assert.equal(back.flow.proofMessageId, shot.id);
  assert.equal(back.flow.reviewerId, STAFF);
  assert.deepEqual(back.flow.usedProofIds, [shot.id]);
  assert.equal(back.embedBase.thumbnailUrl, 'https://tr.rbxcdn.com/fake.png');
  assert.match(back.embedBase.fields[0].value, /Kuya_Jun/);
  // the restarted bot continues the workflow
  const i = s.discord.interaction({ kind: 'button', customId: 'rs:t:verify', channelId: back.channelId, ...asStaff });
  await bot.onInteraction(i);
  assert.equal(back.status, 'Awaiting Fulfillment');
}));

test('tickets created by the previous version are read as the matching new stage, and their old buttons refresh instead of acting', () => withStack(async (s) => {
  await s.provision();
  const { ticket, channel } = await placeOrder(s);
  const control = channel.msgs.get(ticket.messageId);
  control.embeds[0].footer.text = 'RoShop ticket | st=3'; // the old "Processing Order"
  const { bot } = await s.restartBot();
  await bot.loadShops();
  await bot.tickets.recover();
  const back = [...bot.runtime.tickets.values()][0];
  assert.equal(back.status, 'Awaiting Fulfillment');
  const old = s.discord.interaction({ kind: 'button', customId: 'rs:t:paid', channelId: back.channelId, ...asCustomer });
  await bot.onInteraction(old);
  assert.match(s.discord.said(old), /updated steps/);
  assert.equal(back.status, 'Awaiting Fulfillment');
}));

test('a failure while building the ticket cleans up and lets the customer press Confirm again', () => withStack(async (s) => {
  await s.provision();
  const d = s.discord;
  const { submit } = await submitDetails(s);
  const orig = d.guild.channels.create;
  d.guild.channels.create = async (opts) => { const c = await orig(opts); c.send = async () => { throw new Error('boom'); }; return c; };
  const { confirm } = await confirmOrder(s, submit);
  d.guild.channels.create = orig;
  assert.match(lastEdit(confirm).content, /could not be created/);
  assert.equal(s.bot.runtime.tickets.size, 0);
  assert.equal(d.world.deleted.length, 1);
  const retry = await confirmOrder(s, submit);
  assert.ok(retry.ticket, 'the same confirmation still works');
  assert.equal([...d.world.channels.values()].filter((c) => /^order-/.test(c.name) && !d.world.deleted.includes(c.id)).length, 1);
}));

test('Roblox client: finds a profile, caches it, reports unknown names, retries a rate limit once, never throws', async () => {
  const calls = [];
  const reply = (status, json) => ({ ok: status >= 200 && status < 300, status, json: async () => json });
  const plan = [];
  const fetchImpl = async (url, init) => { calls.push([String(url), init?.method ?? 'GET']); const next = plan.shift(); if (next instanceof Error) throw next; return next; };
  const client = createRobloxClient({ fetchImpl, retryDelayMs: 1, sleep: async () => {} });

  assert.deepEqual(await client.lookup('a b'), { status: 'invalid' });
  assert.equal(calls.length, 0);
  plan.push(reply(200, { data: [{ id: 12345, name: 'Kuya_Jun', displayName: 'Jun' }] }), reply(200, { data: [{ imageUrl: 'https://tr.rbxcdn.com/a.png' }] }));
  const found = await client.lookup('kuya_jun');
  assert.deepEqual(found, { status: 'found', profile: { id: '12345', name: 'Kuya_Jun', displayName: 'Jun', avatarUrl: 'https://tr.rbxcdn.com/a.png', profileUrl: 'https://www.roblox.com/users/12345/profile' } });
  assert.match(calls[0][0], /users\.roblox\.com\/v1\/usernames\/users/);
  assert.equal(calls[0][1], 'POST');
  assert.equal((await client.lookup('KUYA_JUN')).status, 'found');
  assert.equal(calls.length, 2, 'the second lookup came from the cache');

  plan.push(reply(200, { data: [] }));
  assert.deepEqual(await client.lookup('nobody_here'), { status: 'not_found' });
  plan.push(reply(429, {}), reply(200, { data: [{ id: 7, name: 'Retry_Me', displayName: 'R' }] }), reply(500, {}), reply(500, {}));
  const retried = await client.lookup('Retry_Me');
  assert.equal(retried.status, 'found');
  assert.equal(retried.profile.avatarUrl, null, 'a failed picture never blocks the lookup');
  plan.push(reply(503, {}), reply(503, {}));
  assert.deepEqual(await client.lookup('Down_Now'), { status: 'unavailable' });
  plan.push(new Error('network'), new Error('network'));
  assert.deepEqual(await client.lookup('Offline_1'), { status: 'unavailable' });
});

test('keyed queue: one job at a time per key, in arrival order, and a failing job does not block the rest', async () => {
  const q = createKeyedQueue();
  const log = [];
  let running = 0; let peak = 0;
  const job = (name, ms, fail = false) => async () => { running += 1; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, ms)); running -= 1; log.push(name); if (fail) throw new Error(name); return name; };
  const results = await Promise.allSettled([q.run('g', job('a', 15)), q.run('g', job('b', 1, true)), q.run('g', job('c', 1)), q.run('other', job('x', 1))]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  assert.deepEqual(log.filter((n) => n !== 'x'), ['a', 'b', 'c']);
  assert.equal(q.waiting('g'), 0);
});

test('footer: payment bookkeeping is left out once the payment is verified, and older footers still decode', () => {
  const flow = { methodId: 'pm_abc', methodMsgId: '1111111111111111111', proofMessageId: '2222222222222222222', usedProofIds: ['2222222222222222222'], reviewerId: '3333333333333333333', fulfillerId: '4444444444444444444', claimerId: '5555555555555555555', rejections: 1 };
  const resolution = { referenceId: 'TRX-EWSLNTUQZRDTMTXA', processedAt: '2026-11-30T23:48:39.084Z', outcome: 'successful', done: true };
  const PAYMENT_KEYS = /\b(pm|pmm|pf|pu)=/;
  for (const status of ['Awaiting Payment', 'Order Submitted', 'Payment Proof Submitted', 'Payment Under Review']) {
    assert.match(encodeFooter({ status, flow }), PAYMENT_KEYS, `${status} keeps them`);
    assert.deepEqual(decodeFooter(encodeFooter({ status, flow })).flow.usedProofIds, flow.usedProofIds);
  }
  // a cancellation recorded before verification keeps them too, so the ticket can still be recovered at its stage
  assert.match(encodeFooter({ status: 'Payment Under Review', flow, resolution: { ...resolution, outcome: 'failed', done: false } }), PAYMENT_KEYS);
  for (const status of ['Awaiting Fulfillment', 'Fulfillment In Progress', 'Closed']) {
    const text = encodeFooter({ status, flow, resolution });
    assert.doesNotMatch(text, PAYMENT_KEYS, `${status} drops them`);
    const back = decodeFooter(text);
    assert.equal(back.status, status);
    assert.deepEqual([back.flow.reviewerId, back.flow.fulfillerId, back.flow.claimerId, back.flow.rejections], ['3333333333333333333', '4444444444444444444', '5555555555555555555', 1]);
    assert.deepEqual(back.resolution, { referenceId: resolution.referenceId, processedAt: resolution.processedAt, outcome: 'successful', ambiguous: false, force: false, done: true });
    assert.equal(back.flow.methodId, null);
    assert.deepEqual(back.flow.usedProofIds, []);
  }
  // a footer written before this change (long, with the payment keys at a late stage) still decodes in full
  const old = `RoShop ticket | st=8 | pm=pm_abc | pmm=1111111111111111111 | pf=2222222222222222222 | pu=2222222222222222222 | rv=3333333333333333333 | cl=5555555555555555555`;
  const decoded = decodeFooter(old);
  assert.deepEqual([decoded.status, decoded.flow.methodId, decoded.flow.methodMsgId, decoded.flow.proofMessageId, decoded.flow.usedProofIds], ['Awaiting Fulfillment', 'pm_abc', '1111111111111111111', '2222222222222222222', ['2222222222222222222']]);
});
