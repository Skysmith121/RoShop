// Orders, tickets, payment steps, resolution wiring and the QR command.
import { TICKET_STATUS } from '../../shared/constants.js';
import { randomBase32 } from '../../shared/ids.js';
import { validateOrder } from '../../shared/validation.js';
import { OVERWRITE } from './guilds.js';
import { actorScopes, canActAsStaff, isCustomer } from './permissions.js';
import { createResolutionManager } from './resolution.js';
import { decodeFooter, decodeTopic, encodeTopic } from './ticketState.js';
import { SYSTEM_FIELD } from './ui.js';

const MAX_QR_UPLOAD = 5 * 1024 * 1024;
const QR_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const PROOF_SCAN_PAGES = 2; // 2 x 100 messages
// Which permission each staff button needs. The server owner holds all of them; a ticket-staff role only tickets.manage.
const ACTION_SCOPE = { verify: 'tickets.manage', unpaid: 'tickets.manage', proof: 'tickets.manage', success: 'transactions.resolve', fail: 'transactions.resolve', force: 'transactions.resolve', already: 'transactions.resolve' };

export function createTicketService({ client, djs, runtime, dashboard, guilds, ui, logger, options = {}, timers = { setTimeout, clearTimeout }, fetchImpl = globalThis.fetch }) {
  const { MessageFlags, PermissionFlagsBits: P, ChannelType: T } = djs;
  const EPHEMERAL = MessageFlags.Ephemeral;
  const allowOwnerSelfResolve = options.allowOwnerSelfResolve === true;
  const noMentions = { parse: [] };

  // ------------------------------------------------------------------ helpers
  const memberRoleIds = (member) => {
    if (member?.roles?.cache) return [...member.roles.cache.keys()];
    return Array.isArray(member?.roles) ? member.roles : [];
  };
  // Discord's Administrator permission is deliberately NOT read: it grants nothing in RoShop.
  const actorOf = (i) => ({ userId: i.user.id, roleIds: memberRoleIds(i.member) });
  const say = (i, content) => (i.deferred || i.replied ? i.followUp({ content, flags: EPHEMERAL }) : i.reply({ content, flags: EPHEMERAL }));

  async function shopConfig(guildId) {
    const cached = runtime.shops.get(guildId);
    if (cached) return cached;
    if (Date.now() - (runtime.missing.get(guildId) ?? 0) < 30_000) return null; // do not hammer the dashboard
    try {
      const config = await dashboard.fetchShop(guildId);
      if (config) { runtime.shops.set(guildId, config); return config; }
    } catch (e) { logger.warn('could not load shop config', { error: e }); }
    runtime.missing.set(guildId, Date.now());
    return null;
  }

  // ------------------------------------------------------------------ ticket persistence + closing
  async function fetchControlMessage(ticket) {
    const channel = client.channels?.cache?.get(ticket.channelId) ?? (await client.channels.fetch(ticket.channelId));
    return { channel, message: await channel.messages.fetch(ticket.messageId) };
  }

  const store = {
    async persist(ticket) {
      const { message } = await fetchControlMessage(ticket);
      await message.edit(ui.ticketMessage(ticket));
    },
    async announce(ticket, kind, extra = {}) {
      const notices = {
        pending: extra.status === 'unauthorized' ? 'The bot cannot authenticate with the dashboard. The owner must check the shared secrets. Retrying…'
          : 'Saving the transaction record… the ticket will close automatically once it is stored. Retrying if the dashboard is unreachable.',
        ambiguous: 'This transaction ID may already have been recorded and archived. Press "Already Recorded" if it is in your archive file, or "Record Anyway" to store it again.',
        attention: 'The dashboard refused this record, so it was not saved. Staff attention is needed; the ticket stays open.',
        closed: null,
      };
      ticket.notice = notices[kind] ?? null;
      if (kind === 'closed') ticket.notice = null;
      try {
        const { channel, message } = await fetchControlMessage(ticket);
        await message.edit(ui.ticketMessage(ticket));
        if (kind === 'closed') {
          const cfg = runtime.shops.get(ticket.guildId);
          const seconds = cfg?.ticket?.closeDelaySeconds ?? 30;
          await channel.send({ content: `Ticket closed — ${ui.statusText(ticket)}. Reference: ${ticket.resolution.referenceId}${cfg?.ticket?.closeAction === 'lock' ? '' : `. This channel will be deleted in ${seconds}s.`}`, allowedMentions: noMentions });
        }
      } catch (e) { logger.warn('could not update ticket message', { error: e }); }
    },
  };

  const closer = {
    async close(ticket) {
      const cfg = runtime.shops.get(ticket.guildId);
      const delayMs = (cfg?.ticket?.closeDelaySeconds ?? 30) * 1000;
      const action = cfg?.ticket?.closeAction ?? 'delete';
      const run = async () => {
        runtime.tickets.delete(ticket.channelId);
        try {
          const channel = client.channels.cache.get(ticket.channelId) ?? (await client.channels.fetch(ticket.channelId));
          if (action === 'lock') await channel.permissionOverwrites.edit(ticket.customerId, { SendMessages: false, AddReactions: false, AttachFiles: false });
          else await channel.delete('RoShop: ticket closed');
        } catch (e) { logger.warn('could not close ticket channel', { error: e }); }
      };
      if (delayMs === 0) return run();
      const handle = timers.setTimeout(run, delayMs);
      handle.unref?.();
      return undefined;
    },
  };

  const resolution = createResolutionManager({ backend: { record: (p) => dashboard.recordTransaction(p) }, store, closer, logger, timers });

  // ------------------------------------------------------------------ ordering
  /** A short, safe hint about why a Discord call failed, shown only to the person who pressed the button. */
  const reasonOf = (e) => {
    if (e?.code === 50013 || e?.code === 50001) return ' (the bot is missing a permission in this server)';
    if (e?.code) return ` (Discord error ${e.code})`;
    if (e?.status) return ` (HTTP ${e.status})`;
    if (e && e.constructor === Error && /^(download failed|bad size|payment channel missing)/.test(e.message)) return ` (${e.message})`;
    return e?.name && e.name !== 'Error' ? ` (${e.name})` : '';
  };

  async function startOrder(interaction, serviceId) {
    const config = await shopConfig(interaction.guildId);
    const service = config?.services.find((s) => s.id === serviceId && s.enabled);
    if (!service) return say(interaction, 'This service is not available right now.');
    const open = runtime.openTicketsOf(interaction.guildId, interaction.user.id);
    if (open.length >= config.ticket.maxOpenPerUser) return say(interaction, `You already have an open order: <#${open[0].channelId}>. Please finish or cancel it first.`);
    if (runtime.cooldown(interaction.guildId, interaction.user.id)) return say(interaction, 'Please wait a few seconds before starting another order.');
    return interaction.showModal(ui.orderModal(service));
  }

  async function submitOrder(interaction) {
    const serviceId = interaction.customId.slice('rs:modal:'.length);
    const config = await shopConfig(interaction.guildId);
    const service = config?.services.find((s) => s.id === serviceId && s.enabled);
    if (!service) return say(interaction, 'This service is not available right now.');

    const raw = {};
    for (const f of service.fields) {
      try { raw[f.id] = interaction.fields.getTextInputValue(f.id); } catch { raw[f.id] = ''; }
    }
    const order = validateOrder(service, raw);
    if (!order.ok) return say(interaction, `Your order has some problems:\n${Object.values(order.errors).map((m) => `• ${m}`).join('\n')}\nPlease press the order button again and fix them.`);

    const customerId = interaction.user.id;
    if (runtime.openTicketsOf(interaction.guildId, customerId).length >= config.ticket.maxOpenPerUser) return say(interaction, 'You already have an open order.');
    await interaction.deferReply({ flags: EPHEMERAL });

    const guild = interaction.guild;
    let channel;
    const ticket = {
      guildId: interaction.guildId, channelId: null, customerId, serviceId, messageId: null, status: TICKET_STATUS.OPEN, resolution: null, notice: null,
      embedBase: {
        title: `Order · ${service.name}`.slice(0, 256),
        description: `Customer: <@${customerId}>`,
        fields: order.values.map((v) => ({ name: v.label.slice(0, 256), value: (v.value || '—').slice(0, 1024), inline: true })),
      },
    };
    try {
      const staffRoles = config.ticket.staffRoleIds.filter((id) => guild.roles.cache.has(id)); // a deleted role must not break ordering
      const parent = config.ticket.categoryId && guild.channels.cache.get(config.ticket.categoryId) ? config.ticket.categoryId : undefined;
      const botId = client.user.id;
      channel = await guild.channels.create({
        name: `order-${randomBase32(5).toLowerCase()}`, type: T.GuildText, ...(parent ? { parent } : {}),
        topic: encodeTopic({ customerId, serviceId }), reason: 'RoShop order',
        permissionOverwrites: [
          { id: guild.id, type: OVERWRITE.role, deny: [P.ViewChannel] },
          { id: botId, type: OVERWRITE.member, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.ManageChannels] },
          { id: customerId, type: OVERWRITE.member, allow: [P.ViewChannel, P.SendMessages, P.AttachFiles, P.ReadMessageHistory] },
          ...staffRoles.map((id) => ({ id, type: OVERWRITE.role, allow: [P.ViewChannel, P.SendMessages, P.AttachFiles, P.ReadMessageHistory] })),
        ],
      });
      ticket.channelId = channel.id;
      runtime.tickets.set(channel.id, ticket); // counted immediately, so a second order cannot slip in

      const staffPing = staffRoles.map((id) => `<@&${id}>`).join(' ');
      const control = await channel.send(ui.ticketMessage(ticket, {
        mentions: { text: `<@${customerId}> ${staffPing}`.trim(), allowed: { users: [customerId], roles: staffRoles } },
      }));
      ticket.messageId = control.id;

      const methods = config.paymentMethods.filter((m) => m.enabled);
      for (const method of methods) {
        const file = method.qr ? await guilds.fetchQrFile(guild, method.qr) : null;
        await channel.send(ui.paymentMessage(method, file));
      }
      if (methods.length === 0) ticket.notice = 'No payment method is set up yet. Please wait for the seller.';
      ticket.status = TICKET_STATUS.AWAITING_PAYMENT;
      await control.edit(ui.ticketMessage(ticket));
      await channel.setTopic(encodeTopic({ customerId, serviceId, messageId: control.id })).catch((e) => logger.warn('could not save control message id', { error: e }));
    } catch (e) {
      logger.error('ticket creation failed', { error: e });
      if (ticket.channelId) runtime.tickets.delete(ticket.channelId);
      if (channel) await channel.delete('RoShop: ticket creation failed').catch(() => {});
      return say(interaction, `Sorry, your ticket could not be created. Please try again in a moment.${reasonOf(e)}`);
    }
    // Best effort, single attempt: a notification problem never affects the order.
    Promise.resolve(dashboard.sendEvent?.({ type: 'order_created', guildId: interaction.guildId, serviceId, channelId: channel.id })).catch(() => {});
    return interaction.editReply({ content: `Your order ticket is ready: <#${channel.id}>` });
  }

  // ------------------------------------------------------------------ ticket buttons
  const TRANSITIONS = {
    paid: { who: 'customer', from: [TICKET_STATUS.AWAITING_PAYMENT], to: TICKET_STATUS.VERIFYING_PAYMENT },
    verify: { who: 'staff', from: [TICKET_STATUS.AWAITING_PAYMENT, TICKET_STATUS.VERIFYING_PAYMENT], to: TICKET_STATUS.PROCESSING_ORDER },
    unpaid: { who: 'staff', from: [TICKET_STATUS.VERIFYING_PAYMENT], to: TICKET_STATUS.AWAITING_PAYMENT },
  };

  /** The CURRENT shop config straight from the dashboard (never the cache). null when it cannot be confirmed. */
  async function liveConfig(guildId) {
    try {
      const config = await dashboard.fetchShop(guildId);
      if (config) runtime.shops.set(guildId, config);
      return config;
    } catch (e) {
      logger.warn('could not confirm permissions live', { error: e });
      return null;
    }
  }

  /** Newest 200 messages, looking only at attachment METADATA on the customer's own messages. */
  async function customerPostedAttachment(channel, customerId) {
    let before;
    for (let page = 0; page < PROOF_SCAN_PAGES; page += 1) {
      const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      const messages = [...batch.values()];
      if (messages.some((m) => m.author?.id === customerId && (m.attachments?.size ?? 0) > 0)) return true;
      if (messages.length < 100) break;
      before = messages.map((m) => m.id).reduce((min, id) => (BigInt(id) < BigInt(min) ? id : min));
    }
    return false;
  }

  /** Staff-only check. The answer is ephemeral: nobody else in the ticket sees it. */
  async function paymentProofCheck(interaction, ticket) {
    if (!runtime.features.messageContent) return say(interaction, 'Payment proof detection is unavailable because the Message Content intent is not enabled for this bot.');
    if (![TICKET_STATUS.AWAITING_PAYMENT, TICKET_STATUS.VERIFYING_PAYMENT].includes(ticket.status)) return say(interaction, 'That step is no longer available.');
    await interaction.deferReply({ flags: EPHEMERAL });
    try {
      const found = await customerPostedAttachment(interaction.channel, ticket.customerId);
      return await interaction.editReply({ content: found ? 'Payment proof attachment received.\nPayment has not been verified.' : 'No payment proof attachment found in the last 200 messages.' });
    } catch (e) {
      logger.warn('payment proof check failed', { error: e });
      return interaction.editReply({ content: 'Could not check the ticket messages right now. Please try again.' });
    }
  }

  async function ticketButton(interaction, action) {
    const ticket = runtime.tickets.get(interaction.channelId);
    if (!ticket || ticket.guildId !== interaction.guildId) return say(interaction, 'This ticket is no longer active.');
    const config = await shopConfig(interaction.guildId);
    if (!config) return say(interaction, 'The shop configuration is not available right now. Try again shortly.');
    const guildInfo = { ownerId: interaction.guild.ownerId };
    const actor = actorOf(interaction);
    const scope = ACTION_SCOPE[action]; // undefined for the customer's own "I've sent payment"
    const staff = scope ? canActAsStaff(actor, guildInfo, config, ticket, scope, { allowOwnerSelfResolve }) : false;
    const resolving = ['success', 'fail', 'force', 'already'].includes(action);
    const t = TRANSITIONS[action];

    const ownsTicket = isCustomer(actor, ticket);
    if (t?.who === 'customer') {
      if (!ownsTicket) return say(interaction, 'Only the customer who placed this order can press this.');
    } else if (!staff) {
      return say(interaction, ownsTicket && scope && actorScopes(actor, guildInfo, config).has(scope)
        ? 'You cannot manage your own order. Another staff member must do this.'
        : 'You are not allowed to use this button.');
    }
    if (action === 'proof') return paymentProofCheck(interaction, ticket);
    if (ticket.resolution && !['force', 'already'].includes(action)) return say(interaction, 'This ticket is already being resolved.');

    if (t) {
      if (!t.from.includes(ticket.status)) return say(interaction, 'That step is no longer available.');
      const previous = ticket.status;
      ticket.status = t.to; // claimed synchronously: a second click sees the new status
      await interaction.deferUpdate();
      try { await store.persist(ticket); } catch (e) { ticket.status = previous; logger.error('could not update ticket', { error: e }); return say(interaction, 'Could not update the ticket. Please try again.'); }
      return undefined;
    }
    if (!resolving) return say(interaction, 'Unknown action.');

    if (action === 'success' && ticket.status !== TICKET_STATUS.PROCESSING_ORDER) return say(interaction, 'Verify the payment first. Only an order in \"Processing Order\" can be marked successful.');
    await interaction.deferUpdate();
    // Resolving creates a permanent record, so the permission is re-checked against the CURRENT config.
    const live = await liveConfig(interaction.guildId);
    if (!live) return say(interaction, 'Could not confirm your current permissions right now. Nothing was changed. Please try again in a moment.');
    if (!canActAsStaff(actor, guildInfo, live, ticket, scope, { allowOwnerSelfResolve })) return say(interaction, 'You are not allowed to use this button.');
    if (action === 'force' || action === 'already') {
      const r = await resolution.decideAmbiguous(ticket, action);
      return r.ok ? undefined : say(interaction, 'Nothing to decide on this ticket.');
    }
    const r = await resolution.begin(ticket, action === 'success' ? 'successful' : 'failed');
    if (!r.started) return say(interaction, r.reason === 'persist_failed' ? 'Could not save the result to the ticket. Nothing was recorded; please try again.' : 'This ticket is already being resolved.');
    return undefined;
  }

  // ------------------------------------------------------------------ /roshop-qr
  async function qrAutocomplete(interaction) {
    const config = runtime.shops.get(interaction.guildId);
    if (!config || interaction.user.id !== interaction.guild.ownerId) return interaction.respond([]);
    const typed = String(interaction.options.getFocused() ?? '').toLowerCase();
    return interaction.respond(config.paymentMethods.filter((m) => m.label.toLowerCase().includes(typed)).slice(0, 25).map((m) => ({ name: m.label.slice(0, 100), value: m.id })));
  }

  async function qrCommand(interaction) {
    const config = await shopConfig(interaction.guildId);
    if (!config) return say(interaction, 'This server has not been set up in the RoShop dashboard yet.');
    // Changing a payment QR is a sensitive change. In the dashboard it needs a recent login; Discord has no
    // such step, so only the server owner may do it here.
    if (interaction.user.id !== interaction.guild.ownerId) return say(interaction, 'Only the server owner can upload payment QR codes.');
    const method = config.paymentMethods.find((m) => m.id === interaction.options.getString('method'));
    if (!method) return say(interaction, 'Choose one of the payment methods from the list. Add methods in the dashboard first.');
    const image = interaction.options.getAttachment('image');
    if (!image || !QR_TYPES.has(image.contentType?.split(';')[0]) || image.size > MAX_QR_UPLOAD) return say(interaction, 'Please upload a PNG, JPG, WEBP or GIF image under 5 MB.');
    await interaction.deferReply({ flags: EPHEMERAL });
    let posted = null;
    try {
      const res = await fetchImpl(image.url, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`download failed (${res.status})`);
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length === 0 || buffer.length > MAX_QR_UPLOAD) throw new Error('bad size');
      const channel = interaction.guild.channels.cache.get(config.ticket.paymentChannelId);
      if (!channel) throw new Error('payment channel missing');
      posted = await channel.send({ content: `QR code for **${method.label}**`, files: [new djs.AttachmentBuilder(buffer, { name: image.name ?? 'qr.png' })], allowedMentions: noMentions });
      await dashboard.savePaymentQr({ guildId: interaction.guildId, methodId: method.id, channelId: channel.id, messageId: posted.id });
    } catch (e) {
      logger.error('qr upload failed', { error: e });
      if (posted) await posted.delete().catch(() => {});
      return interaction.editReply({ content: `Could not save the QR code. Nothing was changed; please try again.${reasonOf(e)}` });
    }
    const previous = method.qr;
    method.qr = { channelId: posted.channelId ?? config.ticket.paymentChannelId, messageId: posted.id };
    if (previous && previous.messageId !== posted.id) {
      const old = await interaction.guild.channels.cache.get(previous.channelId)?.messages.fetch(previous.messageId).catch(() => null);
      await old?.delete().catch(() => {});
    }
    return interaction.editReply({ content: `Saved the QR code for **${method.label}**. New tickets will show it.` });
  }

  // ------------------------------------------------------------------ recovery after a restart
  /** Rebuild tickets from Discord (topic + control message footer) for every registered guild. */
  async function recover() {
    const recovered = [];
    for (const [guildId] of runtime.shops) {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) continue;
      try {
        await guild.channels.fetch();
        for (const channel of guild.channels.cache.values()) {
          if (channel.type !== T.GuildText) continue;
          const topic = decodeTopic(channel.topic);
          if (!topic || runtime.tickets.has(channel.id)) continue;
          const ticket = await rebuildTicket(guildId, channel, topic);
          if (ticket) { runtime.tickets.set(channel.id, ticket); recovered.push(ticket); }
        }
      } catch (e) { logger.error('ticket recovery failed for a server', { guildId, error: e }); }
    }
    resolution.resume(recovered);
    for (const t of recovered) if (t.resolution?.done) closer.close(t); // closing was interrupted
    logger.info('tickets recovered', { count: recovered.length });
    return recovered;
  }

  async function rebuildTicket(guildId, channel, topic) {
    let message = null;
    if (topic.messageId) message = await channel.messages.fetch(topic.messageId).catch(() => null);
    if (!message) { // fallback: the control message is the oldest message in the channel
      const first = await channel.messages.fetch({ limit: 1, after: '0' }).catch(() => null);
      message = first?.first?.() ?? null;
    }
    const embed = message?.author?.id === client.user.id ? message.embeds?.[0] : null;
    const state = decodeFooter(embed?.footer?.text);
    if (!embed || !state) { logger.warn('ticket channel without readable state; left alone', { channelId: channel.id }); return null; }
    return {
      guildId, channelId: channel.id, customerId: topic.customerId, serviceId: topic.serviceId, messageId: message.id,
      status: state.status, resolution: state.resolution, notice: null,
      embedBase: { title: embed.title ?? 'Order', description: embed.description ?? '', fields: (embed.fields ?? []).filter((f) => !f.name.startsWith(SYSTEM_FIELD)).map((f) => ({ name: f.name, value: f.value, inline: f.inline })) },
    };
  }

  return { startOrder, submitOrder, ticketButton, qrCommand, qrAutocomplete, recover, rescan: recover, shopConfig, resolution, store };
}
