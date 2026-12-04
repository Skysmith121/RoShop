// Orders, tickets, payment steps, resolution wiring and the QR command.
import { TICKET_STATUS } from '../../shared/constants.js';
import { ITEM_ID_RE, randomBase32 } from '../../shared/ids.js';
import { createPricingCache } from '../inGamePurchases.js';
import { CUSTOM_GAME_ID, GIFTING_SERVICE_ID, findOrderService, gameOrderValues, normalizeInGamePurchases, resolveGame, robuxFieldOf, ticketPricingFields } from '../../shared/inGamePurchases.js';
import { createKeyedQueue } from '../orderQueue.js';
import { validateOrder } from '../../shared/validation.js';
import { OVERWRITE } from './guilds.js';
import { actorScopes, canActAsStaff, isCustomer } from './permissions.js';
import { createResolutionManager } from './resolution.js';
import { decodeFooter, decodeTopic, emptyFlow, encodeTopic } from './ticketState.js';
import { SYSTEM_FIELD } from './ui.js';

const MAX_QR_UPLOAD = 5 * 1024 * 1024;
const QR_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const PROOF_SCAN_PAGES = 2; // 2 x 100 messages
const DRAFT_TTL_MS = 15 * 60_000; // how long a customer has to confirm the Roblox account
const DONE_DRAFT_TTL_MS = 10 * 60_000; // a submitted confirmation is remembered briefly so a repeated click is answered, not re-run
// Which permission each staff button needs. The server owner holds all of them; a ticket-staff role only tickets.manage.
// Reviewing, verifying and rejecting payments, and starting fulfillment, are ticket handling. Completing or cancelling an
// order writes the permanent transaction record, so it keeps the stricter `transactions.resolve` it always had.
const ACTION_SCOPE = { claim: 'tickets.manage', review: 'tickets.manage', verify: 'tickets.manage', reject: 'tickets.manage', startful: 'tickets.manage', success: 'transactions.resolve', fail: 'transactions.resolve', force: 'transactions.resolve', already: 'transactions.resolve' };
const CUSTOMER_ACTIONS = new Set(['pay', 'submitproof']);
// Once staff claim an order, only that staff member does its steps (see claimScope / claimBlock).
const CLAIM_GATED = new Set(['review', 'verify', 'reject', 'startful', 'success', 'fail']);
/** The claimer may take every step of their own order with the ticket-handling permission; everyone else keeps the usual scope. */
const claimScope = (ticket, userId, action) => (CLAIM_GATED.has(action) && ticket.flow.claimerId === userId ? 'tickets.manage' : ACTION_SCOPE[action]);
/** A message when this person may not take this step because of the claim, otherwise null. An unclaimed order can still be cancelled with the usual permission. */
function claimBlock(ticket, userId, action) {
  if (!CLAIM_GATED.has(action)) return null;
  const claimer = ticket.flow.claimerId;
  if (claimer) return claimer === userId ? null : `This order was claimed by <@${claimer}>. Only they can handle it.`;
  return action === 'fail' ? null : 'Press Claim Order first. Only the staff member who claims an order can handle it.';
}
const LEGACY_ACTIONS = new Set(['paid', 'unpaid', 'proof']); // buttons from tickets created before this workflow

/** A reason the order was refused that is safe to show to the customer. */
class OrderRefused extends Error {}

export function createTicketService({ client, djs, runtime, dashboard, guilds, ui, logger, roblox, queue = createKeyedQueue(), options = {}, timers = { setTimeout, clearTimeout }, fetchImpl = globalThis.fetch }) {
  const { MessageFlags, PermissionFlagsBits: P, ChannelType: T } = djs;
  const EPHEMERAL = MessageFlags.Ephemeral;
  const pricing = createPricingCache({ logger }); // in-game purchase settings, kept in memory (see inGamePurchases.js)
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
      if (config) { runtime.shops.set(guildId, config); pricing.observe(guildId, config); return config; }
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
        const { message } = await fetchControlMessage(ticket);
        await message.edit(ui.ticketMessage(ticket));
        if (kind === 'closed') {
          const done = ticket.resolution.outcome === 'successful';
          await postStage(ticket, done ? 'delivered' : 'closed', {
            by: done ? (ticket.resolvedBy ?? ticket.flow?.fulfillerId ?? null) : null,
            reference: ticket.resolution.referenceId, outcome: ticket.resolution.outcome, thumbnailUrl: done ? (ticket.embedBase?.thumbnailUrl ?? null) : null,
          });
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

  // ------------------------------------------------------------------ small helpers for the order workflow
  /** A short, safe hint about why a Discord call failed, shown only to the person who pressed the button. */
  const reasonOf = (e) => {
    if (e?.code === 50013 || e?.code === 50001) return ' (the bot is missing a permission in this server)';
    if (e?.code) return ` (Discord error ${e.code})`;
    if (e?.status) return ` (HTTP ${e.status})`;
    if (e && e.constructor === Error && /^(download failed|bad size|payment channel missing)/.test(e.message)) return ` (${e.message})`;
    return e?.name && e.name !== 'Error' ? ` (${e.name})` : '';
  };

  const channelOf = async (ticket) => client.channels?.cache?.get(ticket.channelId) ?? (await client.channels.fetch(ticket.channelId));
  const linkToMessage = (ticket, messageId) => `https://discord.com/channels/${ticket.guildId}/${ticket.channelId}/${messageId}`;

  /** One line of order history in the ticket itself (who did what, when). Best effort: never blocks a transition. */
  async function logEvent(ticket, text) {
    try {
      const channel = await channelOf(ticket);
      await channel.send({ content: `🕒 <t:${Math.floor(Date.now() / 1000)}:f> · ${text}`.slice(0, 1900), allowedMentions: noMentions });
    } catch (e) { logger.warn('could not write order history', { error: e }); }
  }

  /** A visible message that pings the customer and/or the staff roles. `text` is built by this file, never raw user input. */
  async function notify(ticket, text, { customer = false, staff = false } = {}) {
    try {
      const channel = await channelOf(ticket);
      const config = runtime.shops.get(ticket.guildId);
      const guild = client.guilds.cache.get(ticket.guildId);
      const roles = staff ? (config?.ticket?.staffRoleIds ?? []).filter((id) => guild?.roles?.cache?.has(id)) : [];
      const pings = [customer ? `<@${ticket.customerId}>` : '', ...roles.map((id) => `<@&${id}>`)].filter(Boolean).join(' ');
      await channel.send({ content: `${pings} ${text}`.trim().slice(0, 1900), allowedMentions: { users: customer ? [ticket.customerId] : [], roles } });
    } catch (e) { logger.warn('could not post a ticket notice', { error: e }); }
  }

  // ------------------------------------------------------------------ stage cards
  // One colour-coded embed per major stage. A new card replaces the previous one (the previous card is deleted once the new one
  // is posted); the final, rejection and cancellation cards are kept. Only the bot's own cards are ever deleted, and only the
  // id of the current card is remembered in memory: after a restart an old card is simply left in place. The control message,
  // its footer, and the customer's proof messages are never touched here.
  const STAGE_PINGS = { proof: { staff: true }, verified: { customer: true }, fulfilling: { customer: true }, delivered: { customer: true }, rejected: { customer: true }, cancelled: { customer: true } };
  const STAGE_KEPT = new Set(['delivered', 'rejected', 'cancelled', 'closed']);

  const orderCode = (channel, ticket) => (/^order-([a-z0-9]+)$/i.exec(String(channel?.name ?? ''))?.[1] ?? String(ticket.channelId ?? '').slice(-5)).toUpperCase();

  async function deleteOwnMessage(channel, messageId) {
    if (!messageId) return;
    await channel.messages.fetch(messageId).then((m) => m.delete()).catch(() => {});
  }

  /** Post a stage card (pings go in the message text, since mentions inside an embed notify nobody), then delete the previous card. Best effort. */
  async function postStage(ticket, stage, data = {}) {
    try {
      const channel = await channelOf(ticket);
      const { customer = false, staff = false } = STAGE_PINGS[stage] ?? {};
      const cfg = runtime.shops.get(ticket.guildId);
      const guild = client.guilds.cache.get(ticket.guildId);
      const roles = staff ? (cfg?.ticket?.staffRoleIds ?? []).filter((id) => guild?.roles?.cache?.has(id)) : [];
      const pings = [customer ? `<@${ticket.customerId}>` : '', ...roles.map((id) => `<@&${id}>`)].filter(Boolean).join(' ');
      const closing = ['delivered', 'closed'].includes(stage) && cfg?.ticket?.closeAction !== 'lock' ? (cfg?.ticket?.closeDelaySeconds ?? 30) : null;
      const embed = ui.stageCard(stage, { code: orderCode(channel, ticket), customerId: ticket.customerId, at: Math.floor(Date.now() / 1000), deleteInSeconds: closing, ...data });
      const payload = { embeds: [embed], allowedMentions: pings ? { users: customer ? [ticket.customerId] : [], roles } : noMentions };
      if (pings) payload.content = pings;
      const sent = await channel.send(payload);
      const previous = ticket.stageMsgId;
      ticket.stageMsgId = STAGE_KEPT.has(stage) ? null : sent.id;
      if (previous && previous !== sent.id) await deleteOwnMessage(channel, previous);
    } catch (e) { logger.warn('could not post a stage card', { error: e }); }
  }

  // ------------------------------------------------------------------ ordering: details -> Roblox lookup -> confirmation -> ticket
  async function startOrder(interaction, serviceId) {
    const config = await shopConfig(interaction.guildId);
    const service = config ? findOrderService(config, serviceId) : null;
    if (!service) return say(interaction, 'This service is not available right now.');
    const open = runtime.openTicketsOf(interaction.guildId, interaction.user.id);
    if (open.length >= config.ticket.maxOpenPerUser) return say(interaction, `You already have an open order: <#${open[0].channelId}>. Please finish or cancel it first.`);
    if (runtime.cooldown(interaction.guildId, interaction.user.id)) return say(interaction, 'Please wait a few seconds before starting another order.');
    if (service.builtIn) { // In-Game Gifting: the buyer picks the game first (a form cannot hold a menu)
      const ig = normalizeInGamePurchases(config.inGamePurchases);
      if (ig.games.length === 0 && !ig.allowCustomGame) return say(interaction, 'No games are set up for In-Game Gifting yet. Please check back later.');
      if (ig.games.length === 0) return interaction.showModal(ui.orderModal(findOrderService(config, serviceId, { custom: true }), CUSTOM_GAME_ID));
      return interaction.reply({ ...ui.gamePicker(ig), flags: EPHEMERAL });
    }
    return interaction.showModal(ui.orderModal(service));
  }

  /** The buyer chose a game (a game's ID, or "custom") in the private list: show the order form for it. */
  async function selectGame(interaction, gameKey) {
    const config = await shopConfig(interaction.guildId);
    const service = config ? findOrderService(config, GIFTING_SERVICE_ID, { custom: gameKey === CUSTOM_GAME_ID }) : null;
    if (!service || !service.builtIn || !resolveGame(config.inGamePurchases, gameKey, 'x')) return say(interaction, 'That game is not available any more. Press the order button to start again.');
    return interaction.showModal(ui.orderModal(service, gameKey));
  }

  /** Price estimate lines shown on the confirmation card and in the ticket (empty while In-Game Purchases is off). */
  function pricingLines(config, guildId, service, order) {
    return ticketPricingFields({
      settings: pricing.isReady() ? pricing.get(guildId) : config.inGamePurchases, ready: pricing.isReady(),
      amountText: order.values.find((v) => v.id === robuxFieldOf(service))?.value,
    });
  }

  const draftKey = (guildId, userId) => `${guildId}:${userId}`;
  function sweepDrafts() {
    const t = Date.now();
    for (const [id, d] of runtime.drafts) {
      if (d.state === 'creating' || d.state === 'looking_up') continue;
      if (t - d.createdAt > (d.state === 'done' ? DONE_DRAFT_TTL_MS : DRAFT_TTL_MS)) runtime.drafts.delete(id);
    }
  }

  /** Look the Roblox account up and show the customer the result. The order itself is not created here. */
  async function presentLookup(interaction, draft, service) {
    const field = service.fields.find((f) => f.type === 'roblox_username');
    if (!field) { // a service without a Roblox username has nothing to look up; the customer still confirms the details
      draft.state = 'ready';
      return interaction.editReply(ui.confirmMessage({ draftId: draft.id, service, order: draft.order, profile: null, state: 'ready', extra: draft.extra }));
    }
    const username = draft.order.values.find((v) => v.id === field.id)?.value ?? '';
    draft.state = 'looking_up';
    let result;
    try { result = await roblox.lookup(username); } catch (e) { logger.warn('roblox lookup threw', { error: e }); result = { status: 'unavailable' }; }
    if (result.status === 'invalid' || result.status === 'not_found') {
      runtime.drafts.delete(draft.id);
      return interaction.editReply({ content: `No Roblox account named "${username}" was found. Check the spelling, then press the order button again. Nothing was ordered.`, embeds: [], components: [] });
    }
    if (result.status !== 'found') {
      draft.state = 'lookup_failed';
      return interaction.editReply(ui.confirmMessage({ draftId: draft.id, service, order: draft.order, extra: draft.extra, state: 'lookup_failed', note: 'Roblox could not be reached to check this account, so your order has NOT been placed. Press Try Again in a moment.' }));
    }
    draft.profile = result.profile;
    draft.state = 'ready';
    return interaction.editReply(ui.confirmMessage({ draftId: draft.id, service, order: draft.order, profile: result.profile, state: 'ready', extra: draft.extra }));
  }

  async function submitOrder(interaction) {
    const [serviceId, gameKey = null] = interaction.customId.slice('rs:modal:'.length).split(':');
    const config = await shopConfig(interaction.guildId);
    const service = config ? findOrderService(config, serviceId, { custom: gameKey === CUSTOM_GAME_ID }) : null;
    if (!service) return say(interaction, 'This service is not available right now.');
    if (service.builtIn && !gameKey) return say(interaction, 'Please press the order button again and choose a game first.');

    const raw = {};
    for (const f of service.fields) {
      try { raw[f.id] = interaction.fields.getTextInputValue(f.id); } catch { raw[f.id] = ''; }
    }
    const order = validateOrder(service, raw);
    let game = null;
    if (order.ok && service.builtIn) { // In-Game Gifting: the chosen game leads the order details
      game = resolveGame(config.inGamePurchases, gameKey, order.values.find((v) => v.id === 'game_name')?.value);
      if (!game) return say(interaction, 'That game is not available any more. Press the order button to start again.');
      order.values = [...gameOrderValues(game), ...order.values.filter((v) => v.id !== 'game_name')];
    }
    if (!order.ok) return say(interaction, `Your order has some problems:\n${Object.values(order.errors).map((m) => `• ${m}`).join('\n')}\nPlease press the order button again and fix them.`);

    const customerId = interaction.user.id;
    const key = draftKey(interaction.guildId, customerId);
    const open = runtime.openTicketsOf(interaction.guildId, customerId);
    if (open.length >= config.ticket.maxOpenPerUser) return say(interaction, `You already have an open order: <#${open[0].channelId}>.`);
    if (runtime.submitting.has(key) || [...runtime.drafts.values()].some((d) => d.guildId === interaction.guildId && d.userId === customerId && ['creating', 'looking_up'].includes(d.state))) {
      return say(interaction, 'Your order is already being processed. Please wait for it to finish.');
    }
    runtime.submitting.add(key); // synchronous: a second submission from the same customer now loses
    try {
      await interaction.deferReply({ flags: EPHEMERAL });
      sweepDrafts();
      for (const [id, d] of runtime.drafts) if (d.guildId === interaction.guildId && d.userId === customerId) runtime.drafts.delete(id); // an older unconfirmed order is replaced
      const draft = { id: randomBase32(10).toLowerCase(), guildId: interaction.guildId, userId: customerId, serviceId, gameKey, extra: service.builtIn ? pricingLines(config, interaction.guildId, service, order) : [], order, profile: null, state: 'new', createdAt: Date.now(), channelId: null };
      runtime.drafts.set(draft.id, draft);
      return await presentLookup(interaction, draft, service);
    } catch (e) {
      logger.error('order submission failed', { error: e });
      return say(interaction, 'Sorry, your order could not be processed. Nothing was ordered. Please try again in a moment.');
    } finally {
      runtime.submitting.delete(key);
    }
  }

  /** Create the private ticket. Runs inside the per-server queue, so simultaneous orders are handled one after another. */
  async function createTicket({ guild, draft }) {
    const config = await shopConfig(guild.id);
    const service = config ? findOrderService(config, draft.serviceId, { custom: draft.gameKey === CUSTOM_GAME_ID }) : null;
    if (!service) throw new OrderRefused('This service is not available right now. Nothing was ordered.');
    const open = runtime.openTicketsOf(guild.id, draft.userId);
    if (open.length >= config.ticket.maxOpenPerUser) throw new OrderRefused(`You already have an open order: <#${open[0].channelId}>.`);

    const customerId = draft.userId;
    const { profile } = draft;
    let channel;
    const ticket = {
      guildId: guild.id, channelId: null, customerId, serviceId: draft.serviceId, messageId: null, status: TICKET_STATUS.ORDER_SUBMITTED, resolution: null, notice: null, flow: emptyFlow(),
      embedBase: {
        title: `Order · ${service.name}`.slice(0, 256),
        description: `Customer: <@${customerId}>`,
        thumbnailUrl: profile?.avatarUrl ?? null,
        fields: [
          ...(profile ? [{ name: 'Confirmed Roblox Account', value: `[${profile.name}](${profile.profileUrl}) · ID ${profile.id}`.slice(0, 1024), inline: false }] : []),
          ...draft.order.values.map((v) => ({ name: v.label.slice(0, 256), value: (v.value || '—').slice(0, 1024), inline: true })),
          // The estimate is worked out once, here, and lives in the ticket's own message: later rate changes never alter an open ticket,
          // and it survives a restart because recovery keeps every field that is not a system field.
          ...pricingLines(config, guild.id, service, draft.order),
        ],
      },
    };
    try {
      const staffRoles = config.ticket.staffRoleIds.filter((id) => guild.roles.cache.has(id)); // a deleted role must not break ordering
      const parent = config.ticket.categoryId && guild.channels.cache.get(config.ticket.categoryId) ? config.ticket.categoryId : undefined;
      const botId = client.user.id;
      channel = await guild.channels.create({
        name: `order-${randomBase32(5).toLowerCase()}`, type: T.GuildText, ...(parent ? { parent } : {}),
        topic: encodeTopic({ customerId, serviceId: draft.serviceId }), reason: 'RoShop order',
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
      // No payment method is assumed or shown here: the customer chooses one from the shop's current list next.
      if (config.paymentMethods.filter((m) => m.enabled).length === 0) ticket.notice = 'No payment method is set up yet. Please wait for the seller.';
      ticket.status = TICKET_STATUS.AWAITING_PAYMENT;
      await control.edit(ui.ticketMessage(ticket));
      await channel.setTopic(encodeTopic({ customerId, serviceId: draft.serviceId, messageId: control.id })).catch((e) => logger.warn('could not save control message id', { error: e }));
      await postStage(ticket, 'created', { thumbnailUrl: profile?.avatarUrl ?? null });
    } catch (e) {
      logger.error('ticket creation failed', { error: e });
      if (ticket.channelId) runtime.tickets.delete(ticket.channelId);
      if (channel) await channel.delete('RoShop: ticket creation failed').catch(() => {});
      throw e;
    }
    // Best effort, single attempt: a notification problem never affects the order.
    Promise.resolve(dashboard.sendEvent?.({ type: 'order_created', guildId: guild.id, serviceId: draft.serviceId, channelId: channel.id })).catch(() => {});
    return channel;
  }

  /** The customer's answer to the confirmation card: rs:c:(ok|no|retry):<draftId> */
  async function draftButton(interaction, action, draftId) {
    sweepDrafts();
    const draft = runtime.drafts.get(draftId);
    if (!draft || draft.guildId !== interaction.guildId) return say(interaction, 'This confirmation has expired. Press the order button to start again. Nothing was ordered.');
    if (draft.userId !== interaction.user.id) return say(interaction, 'This confirmation belongs to someone else.');
    if (draft.state === 'done') return say(interaction, `Your order was already submitted: <#${draft.channelId}>.`);
    if (draft.state === 'creating' || draft.state === 'looking_up') return say(interaction, 'This is already being processed. Please wait a moment.');
    const config = await shopConfig(interaction.guildId);
    const service = config ? findOrderService(config, draft.serviceId, { custom: draft.gameKey === CUSTOM_GAME_ID }) : null;

    if (action === 'no') {
      runtime.drafts.delete(draft.id);
      await interaction.deferUpdate();
      return interaction.editReply({ content: 'Order cancelled. Nothing was ordered. Press the order button to start again.', embeds: [], components: [] });
    }
    if (!service) { runtime.drafts.delete(draft.id); await interaction.deferUpdate(); return interaction.editReply({ content: 'This service is not available right now. Nothing was ordered.', embeds: [], components: [] }); }

    if (action === 'retry') {
      if (draft.state !== 'lookup_failed') return say(interaction, 'That step is no longer available.');
      draft.state = 'looking_up'; // claimed synchronously
      await interaction.deferUpdate();
      try { return await presentLookup(interaction, draft, service); } catch (e) {
        logger.error('roblox lookup retry failed', { error: e });
        draft.state = 'lookup_failed';
        return say(interaction, 'Could not check the Roblox account. Nothing was ordered. Please try again.');
      }
    }

    // action === 'ok': the customer has seen the account and the order, and submits it.
    if (draft.state === 'creating' || draft.state === 'looking_up') return say(interaction, 'This is already being processed. Please wait a moment.'); // a second click that passed the checks above while the first was running
    if (draft.state === 'done') return say(interaction, `Your order was already submitted: <#${draft.channelId}>.`);
    if (draft.state !== 'ready') return say(interaction, 'That step is no longer available.');
    draft.state = 'creating'; // claimed synchronously: a double click, or a second tab, finds the order already being created
    await interaction.deferUpdate();
    try {
      const waiting = queue.waiting(interaction.guildId);
      if (waiting > 0) await interaction.editReply({ content: `Many orders are being placed right now. Yours is in line (${waiting} ahead). Please wait…`, embeds: [], components: [] }).catch(() => {});
      const channel = await queue.run(interaction.guildId, () => createTicket({ guild: interaction.guild, draft }));
      draft.state = 'done';
      draft.channelId = channel.id;
      return await interaction.editReply({ content: `Your order was submitted: <#${channel.id}>\nNext: choose how you will pay in that channel.`, embeds: [], components: [] });
    } catch (e) {
      if (e instanceof OrderRefused) { runtime.drafts.delete(draft.id); return interaction.editReply({ content: e.message, embeds: [], components: [] }); }
      draft.state = 'ready'; // nothing was created (the channel is cleaned up), so Confirm can safely be pressed again
      return interaction.editReply({ ...ui.confirmMessage({ draftId: draft.id, service, order: draft.order, profile: draft.profile, state: 'ready', extra: draft.extra }), content: `Sorry, your order could not be created. Nothing was ordered; you can press Confirm again.${reasonOf(e)}` });
    }
  }

  // ------------------------------------------------------------------ payment: method -> proof -> staff review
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

  const ticketOf = (interaction) => {
    const ticket = runtime.tickets.get(interaction.channelId);
    return ticket && ticket.guildId === interaction.guildId ? ticket : null;
  };

  /** Customer pressed Choose / Change Payment Method: show the shop's CURRENT supported methods privately. */
  async function showPaymentPicker(interaction, ticket, config) {
    if (ticket.status !== TICKET_STATUS.AWAITING_PAYMENT || ticket.resolution) return say(interaction, 'That step is no longer available.');
    const current = (await liveConfig(interaction.guildId)) ?? config;
    const methods = current.paymentMethods.filter((m) => m.enabled);
    if (methods.length === 0) return say(interaction, 'This shop has no payment method set up yet. Please wait for the seller.');
    return interaction.reply({ ...ui.paymentPicker(methods), flags: EPHEMERAL });
  }

  /** The customer picked a method in the private list. */
  async function selectPayment(interaction) {
    const ticket = ticketOf(interaction);
    if (!ticket) return say(interaction, 'This ticket is no longer active.');
    if (interaction.user.id !== ticket.customerId) return say(interaction, 'Only the customer who placed this order can choose how to pay.');
    if (ticket.status !== TICKET_STATUS.AWAITING_PAYMENT || ticket.resolution) return say(interaction, 'That step is no longer available.');
    const methodId = interaction.values?.[0];
    const current = (await liveConfig(interaction.guildId)) ?? runtime.shops.get(interaction.guildId);
    const method = ITEM_ID_RE.test(methodId ?? '') ? current?.paymentMethods.find((m) => m.id === methodId && m.enabled) : null;
    if (!method) return say(interaction, 'That payment method is no longer available. Press Choose Payment Method again.');
    if (ticket.busy) return say(interaction, 'Please wait a moment, your last step is still being saved.');
    if (ticket.status !== TICKET_STATUS.AWAITING_PAYMENT) return say(interaction, 'That step is no longer available.'); // re-checked after the awaits above
    ticket.busy = true; // claimed synchronously from here on
    try {
      await interaction.deferUpdate();
      const channel = await channelOf(ticket);
      const previousFlow = { ...ticket.flow };
      if (ticket.flow.methodId === method.id && ticket.flow.methodMsgId) {
        return await interaction.editReply({ content: `You already chose **${method.label}**. Its instructions are in this channel.`, components: [] });
      }
      const file = method.qr ? await guilds.fetchQrFile(interaction.guild, method.qr) : null;
      const posted = await channel.send(ui.paymentMessage(method, file));
      ticket.flow = { ...ticket.flow, methodId: method.id, methodLabel: method.label, methodMsgId: posted.id, usedProofIds: ticket.flow.usedProofIds };
      try { await store.persist(ticket); } catch (e) {
        ticket.flow = previousFlow;
        await posted.delete().catch(() => {});
        throw e;
      }
      if (previousFlow.methodMsgId) await channel.messages.fetch(previousFlow.methodMsgId).then((m) => m.delete()).catch(() => {});
      return await interaction.editReply({ content: `Payment method: **${method.label}**. Follow the instructions posted in this channel, then upload your payment proof here and press Submit Payment Proof.`, components: [] });
    } catch (e) {
      logger.error('could not set the payment method', { error: e });
      return interaction.editReply({ content: `Could not set the payment method. Nothing was changed; please try again.${reasonOf(e)}`, components: [] }).catch(() => {});
    } finally {
      ticket.busy = false;
    }
  }

  const isImage = (a) => /^image\//.test(String(a?.contentType ?? '').split(';')[0]) || /\.(png|jpe?g|gif|webp)$/i.test(String(a?.name ?? ''));

  /** The customer's newest unused image upload that came AFTER the payment instructions. Only attachment metadata is read. */
  async function findNewProof(channel, customerId, afterId, used) {
    let before;
    let best = null;
    for (let page = 0; page < PROOF_SCAN_PAGES; page += 1) {
      const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      const messages = [...batch.values()];
      for (const m of messages) {
        if (m.author?.id !== customerId || used.includes(m.id) || (afterId && BigInt(m.id) <= BigInt(afterId))) continue;
        if (![...(m.attachments?.values?.() ?? [])].some(isImage)) continue;
        if (!best || BigInt(m.id) > BigInt(best.id)) best = m;
      }
      if (messages.length < 100) break;
      before = messages.map((m) => m.id).reduce((min, id) => (BigInt(id) < BigInt(min) ? id : min));
    }
    return best;
  }

  /** Customer pressed Submit Payment Proof. Uploading a screenshot alone changes nothing; this explicit step does, and it never marks the order paid. */
  async function submitProof(interaction, ticket) {
    if (ticket.status !== TICKET_STATUS.AWAITING_PAYMENT || ticket.resolution) return say(interaction, 'That step is no longer available. Your payment proof may already have been submitted.');
    if (!ticket.flow.methodId) return say(interaction, 'Choose a payment method first, then upload your proof.');
    if (!runtime.features.messageContent) return say(interaction, 'Payment proof detection is unavailable because the Message Content intent is not enabled for this bot. Please tell the seller.');
    if (ticket.busy) return say(interaction, 'Please wait a moment, your last step is still being saved.');
    ticket.busy = true;
    try {
      await interaction.deferReply({ flags: EPHEMERAL });
      const channel = await channelOf(ticket);
      let proof;
      try { proof = await findNewProof(channel, ticket.customerId, ticket.flow.methodMsgId, ticket.flow.usedProofIds); } catch (e) {
        logger.warn('payment proof check failed', { error: e });
        return await interaction.editReply({ content: 'Could not check the channel for your upload right now. Please try again.' });
      }
      if (!proof) return await interaction.editReply({ content: 'No new payment proof found. Upload your payment screenshot (an image) in this channel, after choosing your payment method, then press Submit Payment Proof again.' });
      if (ticket.status !== TICKET_STATUS.AWAITING_PAYMENT) return await interaction.editReply({ content: 'That step is no longer available.' });
      const previous = { status: ticket.status, flow: { ...ticket.flow } };
      ticket.status = TICKET_STATUS.PROOF_SUBMITTED; // claimed synchronously
      ticket.flow = { ...ticket.flow, proofMessageId: proof.id, usedProofIds: [...ticket.flow.usedProofIds, proof.id] };
      try { await store.persist(ticket); } catch (e) {
        ticket.status = previous.status; ticket.flow = previous.flow;
        logger.error('could not save the payment proof submission', { error: e });
        return await interaction.editReply({ content: 'Could not save your submission. Nothing was changed; please try again.' });
      }
      await postStage(ticket, 'proof', { methodLabel: ticket.flow.methodLabel ?? ticket.flow.methodId, proofUrl: linkToMessage(ticket, proof.id) });
      return await interaction.editReply({ content: 'Your payment proof was submitted. It is NOT confirmed yet: staff will review it and you will be told the result here.' });
    } finally {
      ticket.busy = false;
    }
  }

  // ------------------------------------------------------------------ staff steps
  /** Move a ticket to its next stage. The new status is claimed synchronously so a second click sees it; a failed save is undone. */
  async function transition(interaction, ticket, { from, to, mutate, history, tell = null, stage = null, silent = false }) {
    if (!from.includes(ticket.status) || ticket.resolution) { await say(interaction, 'That step is no longer available.'); return false; }
    const previous = { status: ticket.status, flow: { ...ticket.flow } };
    ticket.status = to;
    mutate?.(ticket.flow);
    await interaction.deferUpdate();
    try { await store.persist(ticket); } catch (e) {
      ticket.status = previous.status; ticket.flow = previous.flow;
      logger.error('could not update ticket', { error: e });
      await say(interaction, 'Could not update the ticket. Please try again.');
      return false;
    }
    if (stage) await postStage(ticket, stage, { by: interaction.user?.id });
    else if (!silent) {
      await logEvent(ticket, `${history} Status: ${ui.statusText(ticket)}.`);
      if (tell) await notify(ticket, tell, { customer: true });
    }
    return true;
  }

  async function ticketButton(interaction, action) {
    const ticket = ticketOf(interaction);
    if (!ticket) return say(interaction, 'This ticket is no longer active.');
    if (LEGACY_ACTIONS.has(action)) { // a button from a ticket made before the new workflow: refresh the buttons instead of acting
      try { await store.persist(ticket); } catch (e) { logger.warn('could not refresh ticket buttons', { error: e }); }
      return say(interaction, 'This order uses the updated steps. Please use the buttons on the order message.');
    }
    const config = await shopConfig(interaction.guildId);
    if (!config) return say(interaction, 'The shop configuration is not available right now. Try again shortly.');
    const guildInfo = { ownerId: interaction.guild.ownerId };
    const actor = actorOf(interaction);
    const ownsTicket = isCustomer(actor, ticket);

    if (CUSTOMER_ACTIONS.has(action)) {
      if (!ownsTicket) return say(interaction, 'Only the customer who placed this order can press this.');
      return action === 'pay' ? showPaymentPicker(interaction, ticket, config) : submitProof(interaction, ticket);
    }

    const scope = claimScope(ticket, actor.userId, action);
    if (!scope) return say(interaction, 'Unknown action.');
    if (!canActAsStaff(actor, guildInfo, config, ticket, scope, { allowOwnerSelfResolve })) {
      return say(interaction, ownsTicket && actorScopes(actor, guildInfo, config).has(scope) ? 'You cannot manage your own order. Another staff member must do this.' : 'You are not allowed to use this button.');
    }
    if (ticket.resolution && !['force', 'already'].includes(action)) return say(interaction, 'This ticket is already being resolved.');
    const blocked = claimBlock(ticket, actor.userId, action);
    if (blocked) return say(interaction, blocked);
    const S = TICKET_STATUS;
    const by = `<@${actor.userId}>`;

    switch (action) {
      case 'claim': {
        if (ticket.status === S.CLOSED) return say(interaction, 'That step is no longer available.');
        if (ticket.flow.claimerId) return say(interaction, ticket.flow.claimerId === actor.userId ? 'You already claimed this order.' : `This order was already claimed by <@${ticket.flow.claimerId}>.`);
        await transition(interaction, ticket, {
          from: [S.AWAITING_PAYMENT, S.PROOF_SUBMITTED, S.UNDER_REVIEW, S.AWAITING_FULFILLMENT, S.FULFILLING, S.ORDER_SUBMITTED], to: ticket.status, mutate: (f) => { f.claimerId = actor.userId; },
          history: `${by} claimed the order.`, silent: true, // the control message already shows who claimed it
        });
        return undefined;
      }
      case 'review': {
        const ok = await transition(interaction, ticket, {
          from: [S.PROOF_SUBMITTED], to: S.UNDER_REVIEW, mutate: (f) => { f.reviewerId = actor.userId; },
          history: `${by} started reviewing the payment proof.`, stage: 'review',
        });
        if (ok && ticket.flow.proofMessageId) await interaction.followUp({ content: `Payment proof: ${linkToMessage(ticket, ticket.flow.proofMessageId)}`, flags: EPHEMERAL }).catch(() => {});
        return undefined;
      }
      case 'verify':
        if (!ticket.flow.proofMessageId) return say(interaction, 'There is no submitted payment proof to verify.');
        if (await transition(interaction, ticket, {
          from: [S.UNDER_REVIEW], to: S.AWAITING_FULFILLMENT,
          history: `Payment verified by ${by}. Delivery has not happened yet.`,
          tell: 'Your payment was verified. Staff will deliver your order next. It is not delivered yet.', stage: 'verified',
        })) await channelOf(ticket).then((c) => deleteOwnMessage(c, ticket.flow.methodMsgId)).catch(() => {}); // the payment instructions are no longer needed
        return undefined;
      case 'startful':
        await transition(interaction, ticket, {
          from: [S.AWAITING_FULFILLMENT], to: S.FULFILLING, mutate: (f) => { f.fulfillerId = actor.userId; },
          history: `${by} started fulfilling the order.`,
          tell: 'Staff started delivering your order. It is not complete until staff mark it completed.', stage: 'fulfilling',
        });
        return undefined;
      case 'reject':
        if (ticket.status !== S.UNDER_REVIEW) return say(interaction, 'Start the payment review first. Only a payment under review can be rejected.');
        return interaction.showModal(ui.reasonModal('reject'));
      case 'fail':
        if (ticket.status === S.CLOSED) return say(interaction, 'That step is no longer available.');
        return interaction.showModal(ui.reasonModal('cancel'));
      case 'force':
      case 'already':
      case 'success':
        break;
      default:
        return say(interaction, 'Unknown action.');
    }

    // Completing an order (or deciding an archived record) writes a permanent record, so the permission is re-checked against the CURRENT config.
    if (action === 'success' && ticket.status !== S.FULFILLING) return say(interaction, 'Start fulfillment first. An order can only be marked completed once delivery has started.');
    await interaction.deferUpdate();
    const live = await liveConfig(interaction.guildId);
    if (!live) return say(interaction, 'Could not confirm your current permissions right now. Nothing was changed. Please try again in a moment.');
    if (!canActAsStaff(actor, guildInfo, live, ticket, scope, { allowOwnerSelfResolve })) return say(interaction, 'You are not allowed to use this button.');
    if (claimBlock(ticket, actor.userId, action)) return say(interaction, claimBlock(ticket, actor.userId, action));
    if (action === 'force' || action === 'already') {
      const r = await resolution.decideAmbiguous(ticket, action);
      return r.ok ? undefined : say(interaction, 'Nothing to decide on this ticket.');
    }
    ticket.resolvedBy = actor.userId; // shown on the Order Delivered card, which is posted once the record is stored
    const r = await resolution.begin(ticket, 'successful');
    if (!r.started) return say(interaction, r.reason === 'persist_failed' ? 'Could not save the result to the ticket. Nothing was recorded; please try again.' : 'This ticket is already being resolved.');
    return undefined;
  }

  /** The reason form for rejecting a payment or cancelling an order. kind: 'reject' | 'cancel' */
  async function reasonSubmit(interaction, kind) {
    const ticket = ticketOf(interaction);
    if (!ticket) return say(interaction, 'This ticket is no longer active.');
    const S = TICKET_STATUS;
    const guildInfo = { ownerId: interaction.guild.ownerId };
    const actor = actorOf(interaction);
    const stepAction = kind === 'reject' ? 'reject' : 'fail';
    const scope = claimScope(ticket, actor.userId, stepAction);
    let reason = '';
    try { reason = String(interaction.fields.getTextInputValue('reason') ?? '').replace(/\s+/g, ' ').trim(); } catch { reason = ''; }
    if (reason.length < 5) return say(interaction, 'Please give a reason of at least 5 characters. Nothing was changed.');
    reason = reason.slice(0, 300);
    if (ticket.resolution) return say(interaction, 'This ticket is already being resolved.');
    if (kind === 'reject' ? ticket.status !== S.UNDER_REVIEW : ticket.status === S.CLOSED) return say(interaction, 'That step is no longer available.');
    await interaction.deferReply({ flags: EPHEMERAL });
    // Both actions are decisions about money, so the permission is re-checked against the CURRENT config.
    const live = await liveConfig(interaction.guildId);
    if (!live) return say(interaction, 'Could not confirm your current permissions right now. Nothing was changed. Please try again in a moment.');
    if (!canActAsStaff(actor, guildInfo, live, ticket, scope, { allowOwnerSelfResolve })) return say(interaction, 'You are not allowed to do this.');
    if (claimBlock(ticket, actor.userId, stepAction)) return say(interaction, claimBlock(ticket, actor.userId, stepAction));
    const by = `<@${actor.userId}>`;

    if (kind === 'reject') {
      if (ticket.status !== S.UNDER_REVIEW) return say(interaction, 'That step is no longer available.');
      const previous = { status: ticket.status, flow: { ...ticket.flow } };
      ticket.status = S.AWAITING_PAYMENT; // claimed synchronously
      ticket.flow = { ...ticket.flow, proofMessageId: null, reviewerId: null, rejections: ticket.flow.rejections + 1 };
      try { await store.persist(ticket); } catch (e) {
        ticket.status = previous.status; ticket.flow = previous.flow;
        logger.error('could not save the payment rejection', { error: e });
        return say(interaction, 'Could not save the rejection. Nothing was changed; please try again.');
      }
      await postStage(ticket, 'rejected', { by: actor.userId, reason });
      return interaction.editReply({ content: 'Payment rejected. The customer was told why and can submit new proof.' });
    }

    const r = await resolution.begin(ticket, 'failed');
    if (!r.started) return say(interaction, r.reason === 'persist_failed' ? 'Could not save the result to the ticket. Nothing was recorded; please try again.' : 'This ticket is already being resolved.');
    await postStage(ticket, 'cancelled', { by: actor.userId, reason, reference: r.referenceId });
    return interaction.editReply({ content: 'Order cancelled. The result is being saved.' });
  }

  // ------------------------------------------------------------------ /cancel (server owner override)
  /** The server owner can cancel any order from inside its ticket, even one that staff have claimed. Same result as the Cancel Order button. */
  async function cancelCommand(interaction) {
    const ticket = ticketOf(interaction);
    if (!ticket) return say(interaction, 'Use /cancel inside an active order ticket.');
    const guildInfo = { ownerId: interaction.guild.ownerId };
    if (interaction.user.id !== guildInfo.ownerId) return say(interaction, 'Only the server owner can use /cancel.');
    let reason = String(interaction.options.getString('reason') ?? '').replace(/\s+/g, ' ').trim();
    if (reason.length < 5) return say(interaction, 'Please give a reason of at least 5 characters. Nothing was changed.');
    reason = reason.slice(0, 300);
    if (ticket.resolution) return say(interaction, 'This ticket is already being resolved.');
    if (ticket.status === TICKET_STATUS.CLOSED) return say(interaction, 'That step is no longer available.');
    await interaction.deferReply({ flags: EPHEMERAL });
    // Cancelling writes the permanent record, so the permission is re-checked against the CURRENT config (as the Cancel Order form does).
    const live = await liveConfig(interaction.guildId);
    if (!live) return say(interaction, 'Could not confirm your current permissions right now. Nothing was changed. Please try again in a moment.');
    if (!canActAsStaff(actorOf(interaction), guildInfo, live, ticket, ACTION_SCOPE.fail, { allowOwnerSelfResolve })) return say(interaction, 'You cannot manage your own order. Another staff member must do this.');
    const r = await resolution.begin(ticket, 'failed');
    if (!r.started) return say(interaction, r.reason === 'persist_failed' ? 'Could not save the result to the ticket. Nothing was recorded; please try again.' : 'This ticket is already being resolved.');
    await postStage(ticket, 'cancelled', { by: interaction.user.id, reason, ownerOverride: true, reference: r.referenceId });
    return interaction.editReply({ content: 'Order cancelled. The result is being saved.' });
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
  /**
   * Drop tracked tickets whose channel no longer exists (a delete event can be missed), so they stop counting as open orders.
   * Each candidate is confirmed with a direct fetch and removed only on Discord's "unknown channel" answer (10003); any other
   * error leaves it alone. Tickets with a resolution not yet stored are kept so the record can still be delivered.
   */
  async function pruneDeleted(guildId, guild) {
    for (const [channelId, ticket] of [...runtime.tickets]) {
      if (ticket.guildId !== guildId || ticket.status === TICKET_STATUS.CLOSED || (ticket.resolution && !ticket.resolution.done)) continue;
      if (guild.channels.cache.has?.(channelId)) continue;
      try { await client.channels.fetch(channelId); } catch (e) {
        if (e?.code !== 10003) continue;
        if (ticket.retryTimer) { timers.clearTimeout(ticket.retryTimer); ticket.retryTimer = null; }
        ticket.status = TICKET_STATUS.CLOSED;
        runtime.tickets.delete(channelId);
        logger.info('removed a ticket whose channel no longer exists', { guildId, channelId });
      }
    }
  }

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
        await pruneDeleted(guildId, guild); // only reached when the channel list above was fetched successfully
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
      flow: { ...state.flow, methodLabel: state.flow.methodId ? (runtime.shops.get(guildId)?.paymentMethods.find((m) => m.id === state.flow.methodId)?.label ?? null) : null },
      embedBase: { title: embed.title ?? 'Order', description: embed.description ?? '', thumbnailUrl: embed.thumbnail?.url ?? null, fields: (embed.fields ?? []).filter((f) => !f.name.startsWith(SYSTEM_FIELD)).map((f) => ({ name: f.name, value: f.value, inline: f.inline })) },
    };
  }

  return { pricing, startOrder, selectGame, submitOrder, draftButton, selectPayment, reasonSubmit, ticketButton, cancelCommand, qrCommand, qrAutocomplete, recover, rescan: recover, shopConfig, resolution, store };
}
