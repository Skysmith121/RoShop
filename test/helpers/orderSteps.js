// Shared steps for tests that need an order at a given stage of the order workflow.
import { CUSTOMER, ROLE_OK, STAFF } from './fullStack.js';

const draftIdOf = (i) => i.calls.filter(([k]) => k === 'editReply').map(([, p]) => p).findLast((p) => p.components?.length)?.components?.[0]?.toJSON?.().components[0].custom_id.split(':').pop();

/** Press Order Here, fill in the details and confirm the Roblox account. Returns { ticket, channel }. */
export async function placeConfirmedOrder(s, { userId = CUSTOMER, fields, service = 'robux_plus', channelId = null } = {}) {
  const d = s.discord;
  await s.bot.onInteraction(d.interaction({ kind: 'button', userId, customId: `rs:order:${service}`, channelId }));
  const submit = d.interaction({ kind: 'modal', userId, customId: `rs:modal:${service}`, fields });
  await s.bot.onInteraction(submit);
  const id = draftIdOf(submit);
  let confirm = null;
  if (id) { confirm = d.interaction({ kind: 'button', userId, customId: `rs:c:ok:${id}` }); await s.bot.onInteraction(confirm); }
  const ticket = [...s.bot.runtime.tickets.values()].find((t) => t.customerId === userId && t.status !== 'Closed');
  return { ticket, channel: ticket && d.world.channels.get(ticket.channelId), submit, confirm };
}

/**
 * Move an order forward through the real workflow.
 * stage: 'method' | 'proof' | 'review' | 'verified' | 'fulfilling'
 */
export async function advance(s, ticket, stage = 'fulfilling', { customer = { userId: ticket.customerId }, staff = { userId: STAFF, roleIds: [ROLE_OK] } } = {}) {
  const d = s.discord;
  const press = async (action, who) => { await s.bot.onInteraction(d.interaction({ kind: 'button', customId: `rs:t:${action}`, channelId: ticket.channelId, ...who })); await s.settle(ticket); };
  await s.bot.onInteraction(d.interaction({ kind: 'select', customId: 'rs:pay', values: ['gcash'], channelId: ticket.channelId, ...customer }));
  if (stage === 'method') return;
  await d.world.channels.get(ticket.channelId).postAs(ticket.customerId, { attachmentCount: 1 });
  await press('submitproof', customer);
  if (stage === 'proof') return;
  await press('review', staff);
  if (stage === 'review') return;
  await press('verify', staff);
  if (stage === 'verified') return;
  await press('startful', staff);
}

/** Staff cancel an order: the Cancel Order button opens a reason form, and submitting it records the failed outcome. */
export async function cancelOrder(s, ticket, who, reason = 'Cancelled in a test.') {
  const i = s.discord.interaction({ kind: 'modal', customId: 'rs:r:cancel', channelId: ticket.channelId, fields: { reason }, ...who });
  await s.bot.onInteraction(i);
  await s.settle(ticket);
  return i;
}
/** Staff reject a payment that is under review. */
export async function rejectPayment(s, ticket, who, reason = 'The proof does not match the amount.') {
  const i = s.discord.interaction({ kind: 'modal', customId: 'rs:r:reject', channelId: ticket.channelId, fields: { reason }, ...who });
  await s.bot.onInteraction(i);
  await s.settle(ticket);
  return i;
}
