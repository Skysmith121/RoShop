// Message builders. discord.js is injected (`djs`) so this module and its callers can be tested
// without the library installed.

import { TICKET_STATUS } from '../../shared/constants.js';
import { CUSTOM_GAME_ID, effectiveServices, normalizeInGamePurchases } from '../../shared/inGamePurchases.js';
import { encodeFooter } from './ticketState.js';

export const SYSTEM_FIELD = '▸ ';
const COLORS = { amber: 0xf2a33a, blue: 0x3b82f6, purple: 0x8b5cf6, orange: 0xf59e0b, green: 0x1e8e5a, red: 0xc23b3b, grey: 0x6b7280 };
const trunc = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function createUi(djs) {
  const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = djs;

  function panelMessage(config) {
    const services = effectiveServices(config).filter((s) => s.enabled).slice(0, 25); // In-Game Gifting joins the list while it is on
    const embed = new EmbedBuilder().setTitle(trunc(config.shopName, 256)).setColor(COLORS.blue);
    if (config.description) embed.setDescription(trunc(config.description, 4000));
    if (services.length === 0) {
      embed.addFields({ name: 'No services available', value: 'Please check back later.' });
      return { embeds: [embed], components: [], allowedMentions: { parse: [] } };
    }
    embed.addFields(...services.slice(0, 25).map((s) => ({
      name: trunc(s.name, 256),
      value: trunc([s.description, s.priceText ? `**${s.priceText}**` : ''].filter(Boolean).join('\n') || '\u200b', 1024),
    })));
    embed.setFooter({ text: services.length === 1 ? 'Press the button to place an order.' : 'Choose a service below to place an order.' });
    const row = new ActionRowBuilder();
    if (services.length === 1) {
      row.addComponents(new ButtonBuilder().setCustomId(`rs:order:${services[0].id}`).setLabel('Order Here').setStyle(ButtonStyle.Success));
    } else {
      row.addComponents(new StringSelectMenuBuilder().setCustomId('rs:svc').setPlaceholder('Choose a service').addOptions(
        services.map((s) => ({ label: trunc(s.name, 100), value: s.id, ...(s.priceText || s.description ? { description: trunc(s.priceText || s.description, 100) } : {}) })),
      ));
    }
    return { embeds: [embed], components: [row], allowedMentions: { parse: [] } };
  }

  /** The private list of games a buyer picks from for In-Game Gifting (plus "Other game" when the shop allows it). */
  function gamePicker(settings) {
    const s = normalizeInGamePurchases(settings);
    const options = s.games.slice(0, s.allowCustomGame ? 24 : 25).map((g) => ({ label: trunc(g.name, 100), value: g.id, ...(g.placeId ? { description: `Place ID ${g.placeId}` } : {}) }));
    if (s.allowCustomGame) options.push({ label: 'Other game (type its name)', value: CUSTOM_GAME_ID });
    const menu = new StringSelectMenuBuilder().setCustomId('rs:game').setPlaceholder('Choose a game').addOptions(options);
    return { content: 'Which game is the gift for?', components: [new ActionRowBuilder().addComponents(menu)], allowedMentions: { parse: [] } };
  }

  /** gameKey (a game's ID or "custom") rides in the form's ID so the answer knows which game it is for. */
  function orderModal(service, gameKey = null) {
    const modal = new ModalBuilder().setCustomId(`rs:modal:${service.id}${gameKey ? `:${gameKey}` : ''}`).setTitle(trunc(service.name, 45));
    for (const f of service.fields) {
      const input = new TextInputBuilder().setCustomId(f.id).setLabel(trunc(f.label, 45)).setRequired(f.required)
        .setStyle(f.style === 'paragraph' ? TextInputStyle.Paragraph : TextInputStyle.Short)
        .setMaxLength(Math.min(f.type === 'text' ? (f.max ?? (f.style === 'paragraph' ? 1000 : 200)) : 40, 4000));
      if (f.type === 'text' && f.min) input.setMinLength(Math.min(f.min, 4000));
      if (f.placeholder) input.setPlaceholder(f.placeholder);
      modal.addComponents(new ActionRowBuilder().addComponents(input));
    }
    return modal;
  }

  function statusText(ticket) {
    const r = ticket.resolution;
    const label = r ? (r.outcome === 'successful' ? 'Successful' : 'Failed') : '';
    if (r?.done) return r.outcome === 'successful' ? 'Completed' : 'Cancelled';
    if (r?.ambiguous) return `Resolution Pending (${label}) — possibly already recorded`;
    if (r) return `Resolution Pending (${label})`;
    if (ticket.status === TICKET_STATUS.AWAITING_FULFILLMENT) return 'Payment Verified — Awaiting Fulfillment';
    return ticket.status;
  }

  /** One plain sentence telling the customer where their order stands and what happens next. */
  function nextStep(ticket) {
    if (ticket.resolution) return null;
    const S = TICKET_STATUS;
    switch (ticket.status) {
      case S.ORDER_SUBMITTED: return 'Your order was received. Setting up your payment step…';
      case S.AWAITING_PAYMENT: return ticket.flow?.methodId
        ? 'Pay using the instructions above, upload your payment proof (a screenshot) in this channel, then press Submit Payment Proof. Uploading alone does not submit it.'
        : 'Press Choose Payment Method to see how to pay.';
      case S.PROOF_SUBMITTED: return 'Your payment proof was received. Staff will review it. Your payment is NOT confirmed yet.';
      case S.UNDER_REVIEW: return 'Staff are reviewing your payment proof. Your payment is NOT confirmed yet.';
      case S.AWAITING_FULFILLMENT: return 'Your payment was verified. Staff will deliver your order next. It is not delivered yet.';
      case S.FULFILLING: return 'Staff are delivering your order now. It is not complete until staff mark it completed.';
      default: return null;
    }
  }

  function colorOf(ticket) {
    const r = ticket.resolution;
    if (r?.done) return r.outcome === 'successful' ? COLORS.green : COLORS.red;
    if (r) return COLORS.orange;
    const S = TICKET_STATUS;
    return { [S.PROOF_SUBMITTED]: COLORS.blue, [S.UNDER_REVIEW]: COLORS.blue, [S.AWAITING_FULFILLMENT]: COLORS.purple, [S.FULFILLING]: COLORS.purple }[ticket.status] ?? COLORS.amber;
  }

  function buttons(ticket) {
    const r = ticket.resolution;
    const S = TICKET_STATUS;
    const b = (id, label, style) => new ButtonBuilder().setCustomId(`rs:t:${id}`).setLabel(label).setStyle(style);
    const cancel = (style = ButtonStyle.Danger) => b('fail', 'Cancel Order', style);
    let list = [];
    if (r?.done || ticket.status === S.CLOSED) list = [];
    else if (r?.ambiguous) list = [b('force', 'Record Anyway', ButtonStyle.Danger), b('already', 'Already Recorded', ButtonStyle.Secondary)];
    else if (r) list = [];
    else if (ticket.status === S.AWAITING_PAYMENT) {
      list = ticket.flow?.methodId
        ? [b('submitproof', 'Submit Payment Proof', ButtonStyle.Success), b('pay', 'Change Payment Method', ButtonStyle.Secondary), cancel()]
        : [b('pay', 'Choose Payment Method', ButtonStyle.Primary), cancel()];
    } else if (ticket.status === S.PROOF_SUBMITTED) list = [b('review', 'Start Payment Review', ButtonStyle.Primary), cancel(ButtonStyle.Secondary)];
    else if (ticket.status === S.UNDER_REVIEW) list = [b('verify', 'Verify Payment', ButtonStyle.Success), b('reject', 'Reject Payment', ButtonStyle.Danger), cancel(ButtonStyle.Secondary)];
    else if (ticket.status === S.AWAITING_FULFILLMENT) list = [b('startful', 'Start Fulfillment', ButtonStyle.Primary), cancel(ButtonStyle.Secondary)];
    else if (ticket.status === S.FULFILLING) list = [b('success', 'Mark Completed', ButtonStyle.Success), cancel()];
    if (list.length && !r && !ticket.flow?.claimerId) list = [b('claim', 'Claim Order', ButtonStyle.Primary), ...list]; // staff take the order first; until then it has no handler
    return list.length ? [new ActionRowBuilder().addComponents(...list)] : [];
  }

  const STAGES = {
    created: { color: COLORS.blue, icon: '🛒', title: 'Order Created Successfully!' },
    proof: { color: COLORS.blue, icon: '🧾', title: 'Payment Proof Submitted' },
    review: { color: COLORS.blue, icon: '🔍', title: 'Payment Under Review' },
    verified: { color: COLORS.green, icon: '✅', title: 'Payment Verified!' },
    fulfilling: { color: COLORS.green, icon: '📦', title: 'Fulfillment In Progress' },
    delivered: { color: COLORS.purple, icon: '🎉', title: 'Order Delivered!' },
    rejected: { color: COLORS.red, icon: '❌', title: 'Payment Rejected' },
    cancelled: { color: COLORS.red, icon: '🚫', title: 'Order Cancelled' },
    closed: { color: COLORS.grey, icon: '🔒', title: 'Ticket Closed' },
  };

  /**
   * A colour-coded card for one stage of an order (a native embed). d: { code, at (unix seconds), by, customerId, reason,
   * reference, proofUrl, methodLabel, outcome, ownerOverride, deleteInSeconds, thumbnailUrl }. Built from known values only;
   * the machine-readable state stays in the control message's footer, never here.
   */
  function stageCard(stage, d = {}) {
    const def = STAGES[stage];
    const badge = (t) => `\`${t}\``;
    const order = d.code ? `**#${d.code}**` : 'your order';
    const when = `<t:${d.at ?? Math.floor(Date.now() / 1000)}:f>`;
    const by = d.by ? `<@${d.by}>` : null;
    const closing = d.deleteInSeconds ? `This channel will be deleted in ${d.deleteInSeconds}s.` : null;
    let lines;
    switch (stage) {
      case 'created': lines = [`Your order ${order} has been received.`, `🕒 ${when} · Status: ${badge('Pending Payment')}`, 'Choose a payment method, upload your payment proof, then press Submit Payment Proof. Uploading alone does not submit it.']; break;
      case 'proof': lines = [`${d.customerId ? `<@${d.customerId}>` : 'The customer'} submitted payment proof${d.methodLabel ? ` via **${d.methodLabel}**` : ''}.${d.proofUrl ? ` [View proof](${d.proofUrl})` : ''}`, `🕒 ${when} · Status: ${badge('Proof Submitted')}`, 'Staff, please review it. The payment is **not** confirmed yet.']; break;
      case 'review': lines = [`${by ?? 'Staff'} started reviewing the payment proof.`, `🕒 ${when} · Status: ${badge('Under Review')}`, 'The payment is **not** confirmed yet.']; break;
      case 'verified': lines = ['The payment proof was approved. Delivery has **not** happened yet.', `Status: ${badge('Awaiting Fulfillment')}`, `Verified by ${by ?? 'staff'} · ${when}`]; break;
      case 'fulfilling': lines = [`Order ${order} is being delivered. It is not complete until staff mark it completed.`, `Status: ${badge('Fulfillment In Progress')}`, `Staff: ${by ?? 'staff'} · Started ${when}`]; break;
      case 'delivered': lines = [`Your order ${order} was delivered. Thank you for your order.`, `Status: ${badge('Completed')}${by ? ` · Delivered by ${by}` : ''}`, `Reference: ${badge(d.reference ?? '—')} · ${when}`, ...(closing ? [closing] : [])]; break;
      case 'rejected': lines = [`Reason: ${d.reason ?? '—'}`, `Status: ${badge('Awaiting Payment')} · By ${by ?? 'staff'} · ${when}`, 'Send a correct payment, then submit new proof, or ask staff for help.']; break;
      case 'cancelled': lines = [`Reason: ${d.reason ?? '—'}`, `Status: ${badge('Cancelled')} · By ${d.ownerOverride ? `the server owner ${by ?? ''} (owner override)`.replace('  ', ' ') : (by ?? 'staff')} · ${when}`, ...(d.reference ? [`Reference: ${badge(d.reference)}`] : [])]; break;
      default: lines = [`Status: ${badge(d.outcome === 'successful' ? 'Completed' : 'Cancelled')}`, `Reference: ${badge(d.reference ?? '—')}`, ...(closing ? [closing] : [])];
    }
    const embed = new EmbedBuilder().setTitle(trunc(`${def.icon} ${def.title}`, 256)).setColor(def.color).setDescription(trunc(lines.join('\n'), 4000));
    if (d.thumbnailUrl) embed.setThumbnail(d.thumbnailUrl);
    return embed;
  }

  /** The ticket's control message. The footer carries the machine-readable state. */
  function ticketMessage(ticket, { mentions = null } = {}) {
    const base = ticket.embedBase;
    const embed = new EmbedBuilder().setTitle(base.title).setDescription(base.description).setColor(colorOf(ticket))
      .addFields(...base.fields, { name: `${SYSTEM_FIELD}Status`, value: trunc(statusText(ticket), 1024) });
    if (base.thumbnailUrl) embed.setThumbnail(base.thumbnailUrl);
    const next = nextStep(ticket);
    if (next) embed.addFields({ name: `${SYSTEM_FIELD}What happens next`, value: trunc(next, 1024) });
    if (ticket.flow?.claimerId) embed.addFields({ name: `${SYSTEM_FIELD}Claimed By`, value: `<@${ticket.flow.claimerId}>`, inline: true });
    if (ticket.flow?.methodLabel) embed.addFields({ name: `${SYSTEM_FIELD}Payment Method`, value: trunc(ticket.flow.methodLabel, 1024), inline: true });
    if (ticket.resolution) embed.addFields({ name: `${SYSTEM_FIELD}Reference`, value: ticket.resolution.referenceId });
    if (ticket.notice) embed.addFields({ name: `${SYSTEM_FIELD}Notice`, value: trunc(ticket.notice, 1024) });
    embed.setFooter({ text: encodeFooter({ status: ticket.status, resolution: ticket.resolution, flow: ticket.flow }) });
    const payload = { embeds: [embed], components: buttons(ticket), allowedMentions: { parse: [] } };
    if (mentions) { payload.content = mentions.text; payload.allowedMentions = mentions.allowed; }
    return payload;
  }

  /**
   * Shown privately to the customer BEFORE any ticket exists: the Roblox profile that was found and the order,
   * so they can see they are ordering for the right account. state 'ready' | 'lookup_failed'.
   */
  function confirmMessage({ draftId, service, order, profile = null, state = 'ready', note = null, extra = [] }) {
    const embed = new EmbedBuilder().setTitle(trunc(`Confirm your order · ${service.name}`, 256)).setColor(state === 'ready' ? COLORS.blue : COLORS.orange);
    const row = new ActionRowBuilder();
    if (state === 'ready') {
      embed.setDescription(profile ? 'Check that this is the right Roblox account. Your order is NOT placed until you press Confirm.' : 'Check your order details. Your order is NOT placed until you press Confirm.');
      if (profile?.avatarUrl) embed.setThumbnail(profile.avatarUrl);
      if (profile) {
        embed.addFields(
          { name: 'Roblox Username', value: trunc(profile.name, 1024), inline: true },
          { name: 'Display Name', value: trunc(profile.displayName, 1024), inline: true },
          { name: 'Roblox ID', value: profile.id, inline: true },
          { name: 'Profile', value: profile.profileUrl },
        );
      }
      row.addComponents(new ButtonBuilder().setCustomId(`rs:c:ok:${draftId}`).setLabel('Confirm & Submit Order').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`rs:c:no:${draftId}`).setLabel('Wrong Account / Cancel').setStyle(ButtonStyle.Secondary));
    } else {
      embed.setDescription(trunc(note ?? 'The Roblox account could not be checked right now.', 4000));
      row.addComponents(new ButtonBuilder().setCustomId(`rs:c:retry:${draftId}`).setLabel('Try Again').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`rs:c:no:${draftId}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary));
    }
    embed.addFields(...order.values.filter((v) => v.value !== '').map((v) => ({ name: trunc(v.label, 256), value: trunc(v.value, 1024), inline: true })));
    if (extra.length) embed.addFields(...extra.map((f) => ({ name: trunc(f.name, 256), value: trunc(f.value, 1024), inline: f.inline === true }))); // e.g. the In-Game Gifting price estimate
    return { content: '', embeds: [embed], components: [row], allowedMentions: { parse: [] } };
  }

  /** The customer's private list of the shop's currently supported payment methods. */
  function paymentPicker(methods) {
    const menu = new StringSelectMenuBuilder().setCustomId('rs:pay').setPlaceholder('Choose a payment method')
      .addOptions(methods.slice(0, 25).map((m) => ({ label: trunc(m.label, 100), value: m.id })));
    return { content: 'How would you like to pay? Pick one of the methods this shop supports.', components: [new ActionRowBuilder().addComponents(menu)], allowedMentions: { parse: [] } };
  }

  /** Staff must give a reason to reject a payment or cancel an order. kind: 'reject' | 'cancel' */
  function reasonModal(kind) {
    const modal = new ModalBuilder().setCustomId(`rs:r:${kind}`).setTitle(kind === 'reject' ? 'Reject payment' : 'Cancel order');
    const input = new TextInputBuilder().setCustomId('reason').setLabel(kind === 'reject' ? 'Why is the payment rejected?' : 'Why is the order cancelled?')
      .setRequired(true).setStyle(TextInputStyle.Paragraph).setMinLength(5).setMaxLength(300);
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    return modal;
  }

  function paymentMessage(method, file) {
    const embed = new EmbedBuilder().setTitle(trunc(`Pay via ${method.label}`, 256)).setColor(COLORS.green);
    embed.setDescription(trunc(method.instructions || 'Ask the seller for payment details.', 4000));
    const payload = { embeds: [embed], allowedMentions: { parse: [] } };
    if (file) { embed.setImage(`attachment://${file.name}`); payload.files = [file.attachment]; }
    return payload;
  }

  return { panelMessage, gamePicker, orderModal, ticketMessage, stageCard, paymentMessage, statusText, confirmMessage, paymentPicker, reasonModal, nextStep };
}
