// Message builders. discord.js is injected (`djs`) so this module and its callers can be tested
// without the library installed.

import { TICKET_STATUS } from '../../shared/constants.js';
import { encodeFooter } from './ticketState.js';

export const SYSTEM_FIELD = '▸ ';
const COLORS = { amber: 0xf2a33a, blue: 0x3b82f6, purple: 0x8b5cf6, orange: 0xf59e0b, green: 0x1e8e5a, red: 0xc23b3b, grey: 0x6b7280 };
const trunc = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function createUi(djs) {
  const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = djs;

  function panelMessage(config) {
    const services = config.services.filter((s) => s.enabled);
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

  function orderModal(service) {
    const modal = new ModalBuilder().setCustomId(`rs:modal:${service.id}`).setTitle(trunc(service.name, 45));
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
    if (r?.done) return `Closed — ${label}`;
    if (r?.ambiguous) return `Resolution Pending (${label}) — possibly already recorded`;
    if (r) return `Resolution Pending (${label})`;
    return ticket.status;
  }

  function colorOf(ticket) {
    const r = ticket.resolution;
    if (r?.done) return r.outcome === 'successful' ? COLORS.green : COLORS.red;
    if (r) return COLORS.orange;
    return { [TICKET_STATUS.VERIFYING_PAYMENT]: COLORS.blue, [TICKET_STATUS.PROCESSING_ORDER]: COLORS.purple }[ticket.status] ?? COLORS.amber;
  }

  function buttons(ticket) {
    const r = ticket.resolution;
    const b = (id, label, style) => new ButtonBuilder().setCustomId(`rs:t:${id}`).setLabel(label).setStyle(style);
    let list = [];
    if (r?.done || ticket.status === TICKET_STATUS.CLOSED) list = [];
    else if (r?.ambiguous) list = [b('force', 'Record Anyway', ButtonStyle.Danger), b('already', 'Already Recorded', ButtonStyle.Secondary)];
    else if (r) list = [];
    else if (ticket.status === TICKET_STATUS.AWAITING_PAYMENT) list = [b('paid', "I've Sent Payment", ButtonStyle.Primary), b('fail', 'Mark Failed', ButtonStyle.Danger), b('proof', 'Payment Proof', ButtonStyle.Secondary)];
    else if (ticket.status === TICKET_STATUS.VERIFYING_PAYMENT) list = [b('verify', 'Payment Verified', ButtonStyle.Success), b('unpaid', 'Payment Not Received', ButtonStyle.Secondary), b('fail', 'Mark Failed', ButtonStyle.Danger), b('proof', 'Payment Proof', ButtonStyle.Secondary)];
    else if (ticket.status === TICKET_STATUS.PROCESSING_ORDER) list = [b('success', 'Mark Successful', ButtonStyle.Success), b('fail', 'Mark Failed', ButtonStyle.Danger)];
    return list.length ? [new ActionRowBuilder().addComponents(...list)] : [];
  }

  /** The ticket's control message. The footer carries the machine-readable state. */
  function ticketMessage(ticket, { mentions = null } = {}) {
    const base = ticket.embedBase;
    const embed = new EmbedBuilder().setTitle(base.title).setDescription(base.description).setColor(colorOf(ticket))
      .addFields(...base.fields, { name: `${SYSTEM_FIELD}Status`, value: trunc(statusText(ticket), 1024) });
    if (ticket.resolution) embed.addFields({ name: `${SYSTEM_FIELD}Reference`, value: ticket.resolution.referenceId });
    if (ticket.notice) embed.addFields({ name: `${SYSTEM_FIELD}Notice`, value: trunc(ticket.notice, 1024) });
    embed.setFooter({ text: encodeFooter({ status: ticket.status, resolution: ticket.resolution }) });
    const payload = { embeds: [embed], components: buttons(ticket), allowedMentions: { parse: [] } };
    if (mentions) { payload.content = mentions.text; payload.allowedMentions = mentions.allowed; }
    return payload;
  }

  function paymentMessage(method, file) {
    const embed = new EmbedBuilder().setTitle(trunc(`Pay via ${method.label}`, 256)).setColor(COLORS.green);
    embed.setDescription(trunc(method.instructions || 'Ask the seller for payment details.', 4000));
    const payload = { embeds: [embed], allowedMentions: { parse: [] } };
    if (file) { embed.setImage(`attachment://${file.name}`); payload.files = [file.attachment]; }
    return payload;
  }

  return { panelMessage, orderModal, ticketMessage, paymentMessage, statusText };
}
