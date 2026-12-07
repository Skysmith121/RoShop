// The whole ticket lifecycle on the Worker: order flow, payment, staff steps, /cancel and the cron timers.
//
// What replaces the Render bot's memory:
//   tickets        status, claim/review/fulfil, payment-proof message, pending resolution (D1 is the authority)
//   ticket_locks   one short lock per ticket (or per customer while an order is created), so a double click fails cleanly
//   order_drafts   the confirmation step between the order form and the ticket
//   ticket_timers  unpaid auto-close, close-after-delay, resolution retry; the cron trigger acts on them
// The ticket message in Discord still carries the payment-method bookkeeping in its footer, exactly as before.
//
// Every handler answers Discord at once (deferred reply, deferred update, a private message, or a form) and does its D1 and
// Discord REST work afterwards through tools.background() (ctx.waitUntil).

import { TICKET_STATUS as S } from '../shared/constants.js';
import { ITEM_ID_RE, newReferenceId, randomBase32 } from '../shared/ids.js';
import { CUSTOM_GAME_ID, GIFTING_SERVICE_ID, findOrderService, gameOrderValues, normalizeInGamePurchases, resolveGame, robuxFieldOf, ticketPricingFields } from '../shared/inGamePurchases.js';
import { validateOrder } from '../shared/validation.js';
import { createUi, SYSTEM_FIELD } from '../bot/discord/ui.js';
import { decodeFooter, emptyFlow, encodeTopic } from '../bot/discord/ticketState.js';
import { actorScopes, canActAsStaff } from '../bot/discord/permissions.js';
import { djsLite, modalData, toApi } from './djsLite.js';
import { deferEphemeral, deferUpdate, ephemeral, say, showModal, updateMessage } from './interactions.js';

export const UNPAID_CLOSE_DEFAULT_MS = 30 * 60_000; // how long a ticket may sit without any payment proof before the cron closes it
const LOCK_TTL_MS = 30_000; // a click lock that is never released (a crash) frees itself after this
const DRAFT_TTL_MS = 15 * 60_000;
const DONE_DRAFT_TTL_MS = 10 * 60_000;
const TIMER_LEASE_MS = 2 * 60_000; // a timer being worked on is hidden for this long; if the run dies it simply comes due again
const MAX_TIMERS_PER_RUN = 6; // keeps one cron run inside the free plan's subrequest limit
const SNAPSHOT_GRACE_MS = 24 * 60 * 60_000;
const PROOF_SCAN = 15; // recent channel messages read when looking for the customer's receipt (GET /channels/{id}/messages?limit=15)
const MAX_QR_BYTES = 5 * 1024 * 1024;
const MESSAGE_CONTENT_FLAGS = (1 << 18) | (1 << 19); // GATEWAY_MESSAGE_CONTENT | GATEWAY_MESSAGE_CONTENT_LIMITED, as reported by /applications/@me
const NO_MENTIONS = { parse: [] };
const P = { manageChannels: 1 << 4, addReactions: 1 << 6, view: 1 << 10, send: 1 << 11, embed: 1 << 14, attach: 1 << 15, history: 1 << 16 };
const bits = (...b) => String(b.reduce((a, x) => a | x, 0));

// Which permission each step needs. Completing or cancelling an order writes the permanent record, so it always needs
// `transactions.resolve` (the owner holds it; a role only if the owner granted it): claiming it does not replace that.
const ACTION_SCOPE = { claim: 'tickets.manage', review: 'tickets.manage', verify: 'tickets.manage', reject: 'tickets.manage', startful: 'tickets.manage', success: 'transactions.resolve', fail: 'transactions.resolve', force: 'transactions.resolve', already: 'transactions.resolve' };
const CUSTOMER_ACTIONS = new Set(['pay', 'submitproof']);
const CLAIM_GATED = new Set(['review', 'verify', 'reject', 'startful']); // once claimed, only the claimer takes these ticket-handling steps
const LEGACY_ACTIONS = new Set(['paid', 'unpaid', 'proof']);
const STAGE_PINGS = { proof: { staff: true }, verified: { customer: true }, fulfilling: { customer: true }, delivered: { customer: true }, rejected: { customer: true }, cancelled: { customer: true } };

function claimBlock(row, userId, action) {
  if (!CLAIM_GATED.has(action)) return null;
  if (row.claimerId) return row.claimerId === userId ? null : `This order was claimed by <@${row.claimerId}>. Only they can handle it.`;
  return 'Press Claim Order first. Only the staff member who claims an order can handle it.';
}

class OrderRefused extends Error {}

/** The CURRENT owner according to Discord, or null when Discord cannot be asked. The cached snapshot is never used for this. */
export async function liveOwnerId(rest, guildId) {
  try { return (await rest.getGuild(guildId))?.owner_id ?? null; } catch { return null; }
}

const isImage = (a) => /^image\//.test(String(a?.content_type ?? '').split(';')[0]) || /\.(png|jpe?g|gif|webp)$/i.test(String(a?.filename ?? ''));
const modalValues = (i) => Object.fromEntries((i.data?.components ?? []).flatMap((row) => row.components ?? []).map((c) => [c.custom_id, c.value ?? '']));

export function createTicketService({ db, rest, logger, roblox, config, notifier = null, fetchImpl = globalThis.fetch, now = () => Date.now(), options = {} }) {
  const ui = createUi(djsLite);
  const iso = (ms = now()) => new Date(ms).toISOString();
  const allowSelf = options.allowOwnerSelfResolve ?? config?.allowOwnerSelfResolve === true;
  const userOf = (i) => i.member?.user?.id ?? null;
  const app = (i) => i.application_id;
  const edit = (i, content, extra = {}) => rest.editOriginal(app(i), i.token, { content, embeds: [], components: [], allowed_mentions: NO_MENTIONS, ...extra });
  const tell = (i, content) => rest.followup(app(i), i.token, { content, flags: 64, allowed_mentions: NO_MENTIONS });
  const unpaidMs = (cfg) => { const m = Number(cfg?.ticket?.unpaidCloseMinutes); return Number.isFinite(m) && m >= 5 && m <= 1440 ? m * 60_000 : UNPAID_CLOSE_DEFAULT_MS; };
  const orderCode = (row) => row.ticketId.slice(-5).toUpperCase();
  const linkTo = (row, messageId) => `https://discord.com/channels/${row.guildId}/${row.channelId}/${messageId}`;

  // ---------------------------------------------------------------- ticket objects (D1 row + the control message) for ui.js
  function toTicket(row, message, cfg) {
    const embed = message?.embeds?.[0];
    const flow = { ...emptyFlow(), ...(decodeFooter(embed?.footer?.text)?.flow ?? {}), claimerId: row.claimerId, reviewerId: row.reviewerId, fulfillerId: row.fulfillerId, proofMessageId: row.proofMessageId, rejections: row.rejections };
    flow.methodLabel = cfg?.paymentMethods?.find((m) => m.id === flow.methodId)?.label ?? null;
    const embedBase = {
      title: embed?.title ?? 'Order', description: embed?.description ?? '', thumbnailUrl: embed?.thumbnail?.url ?? null,
      fields: (embed?.fields ?? []).filter((f) => !String(f.name).startsWith(SYSTEM_FIELD)).map((f) => ({ name: f.name, value: f.value, inline: f.inline === true })),
    };
    return { ticketId: row.ticketId, guildId: row.guildId, channelId: row.channelId, messageId: row.messageId, customerId: row.customerId, serviceId: row.serviceId, status: row.status, resolution: row.resolution, notice: null, flow, embedBase, hasCard: Boolean(embed) };
  }
  const controlMessage = async (row, i) => (i?.message?.id && i.message.id === row.messageId ? i.message : rest.getMessage(row.channelId, row.messageId));
  const persist = async (ticket) => {
    if (ticket.hasCard === false) throw new Error('the ticket message could not be read, so it was left as it is'); // never overwrite a card with a blank one
    await rest.editMessage(ticket.channelId, ticket.messageId, toApi(ui.ticketMessage(ticket)));
  };

  async function postStage(ticket, cfg, stage, data = {}) {
    const { customer = false, staff = false } = STAGE_PINGS[stage] ?? {};
    const roles = staff ? (cfg?.ticket?.staffRoleIds ?? []) : [];
    const pings = [customer ? `<@${ticket.customerId}>` : '', ...roles.map((id) => `<@&${id}>`)].filter(Boolean).join(' ');
    const embed = ui.stageCard(stage, { code: ticket.ticketId.slice(-5).toUpperCase(), customerId: ticket.customerId, at: Math.floor(now() / 1000), ...data });
    const payload = { embeds: [embed], allowedMentions: pings ? { users: customer ? [ticket.customerId] : [], roles } : NO_MENTIONS };
    if (pings) payload.content = pings;
    try { return await rest.createMessage(ticket.channelId, toApi(payload)); } catch (e) { logger.warn('could not post a stage card', { error: e }); return null; }
  }

  // ---------------------------------------------------------------- click locks
  /** Runs fn while holding the lock; false (and fn not run) when someone else holds it. */
  async function withLock(key, holder, fn) {
    if (!(await db.tickets.acquireLock(key, holder, iso(), iso(now() + LOCK_TTL_MS)))) return false;
    try { await fn(); } finally { await db.tickets.releaseLock(key, holder).catch((e) => logger.warn('could not release a click lock', { error: e })); }
    return true;
  }
  const BUSY = 'Another action on this is still running. Please wait a few seconds and try again.';

  // ---------------------------------------------------------------- permissions
  // One live owner lookup per interaction: a step that checks permission twice (button, then again under the lock) asks Discord once.
  const ownerLookups = new WeakMap();
  const ownerOf = (i) => { if (!ownerLookups.has(i)) ownerLookups.set(i, liveOwnerId(rest, i.guild_id)); return ownerLookups.get(i); };
  /** Roles in the payload decide first (no Discord call). Only when they do not grant the step is the owner asked, live. */
  async function authorize(i, cfg, row, scope) {
    const actor = { userId: userOf(i), roleIds: i.member?.roles ?? [] };
    const can = (ownerId) => canActAsStaff(actor, { ownerId }, cfg, row, scope, { allowOwnerSelfResolve: allowSelf });
    if (can(null)) return { ok: true };
    const ownerId = await ownerOf(i);
    if (ownerId === null) return { ok: false, message: 'Could not confirm your permissions right now. Nothing was changed. Please try again in a moment.' };
    if (can(ownerId)) return { ok: true };
    const own = actor.userId === row.customerId && actorScopes(actor, { ownerId }, cfg).has(scope);
    return { ok: false, message: own ? 'You cannot manage your own order. Another staff member must do this.' : 'You are not allowed to use this button.' };
  }

  // ================================================================ ORDER FLOW
  const pricingLines = (cfg, service, order) => ticketPricingFields({ settings: cfg.inGamePurchases, ready: true, amountText: order.values.find((v) => v.id === robuxFieldOf(service))?.value });

  /** The shop panel button / service menu. Answers with the form (or the game list) straight away. */
  async function startOrder(i, serviceId) {
    if (!i.guild_id) return say('Use this in a server.');
    const [shop, open] = await Promise.all([db.getShop(i.guild_id), db.tickets.listOpenByCustomer(i.guild_id, userOf(i))]);
    const cfg = shop?.config;
    const service = cfg ? findOrderService(cfg, serviceId) : null;
    if (!service) return say('This service is not available right now.');
    if (open.length >= cfg.ticket.maxOpenPerUser) return say(`You already have an open order: <#${open[0]}>. Please finish or cancel it first.`);
    if (service.builtIn) { // In-Game Gifting: the buyer picks the game first (a form cannot hold a menu)
      const ig = normalizeInGamePurchases(cfg.inGamePurchases);
      if (ig.games.length === 0 && !ig.allowCustomGame) return say('No games are set up for In-Game Gifting yet. Please check back later.');
      if (ig.games.length === 0) return showModal(modalData(ui.orderModal(findOrderService(cfg, serviceId, { custom: true }), CUSTOM_GAME_ID)));
      return ephemeral(toApi(ui.gamePicker(ig)));
    }
    return showModal(modalData(ui.orderModal(service)));
  }

  async function selectGame(i, gameKey) {
    const shop = await db.getShop(i.guild_id);
    const cfg = shop?.config;
    const service = cfg ? findOrderService(cfg, GIFTING_SERVICE_ID, { custom: gameKey === CUSTOM_GAME_ID }) : null;
    if (!service || !service.builtIn || !resolveGame(cfg.inGamePurchases, gameKey, 'x')) return say('That game is not available any more. Press the order button to start again.');
    return showModal(modalData(ui.orderModal(service, gameKey)));
  }

  /** Look the Roblox account up and show the result. The ticket itself is NOT created here. */
  async function presentLookup(i, draft, service) {
    const view = (state, note) => toApi(ui.confirmMessage({ draftId: draft.draftId, service, order: draft.payload.order, profile: draft.payload.profile ?? null, state, note, extra: draft.payload.extra }));
    const field = service.fields.find((f) => f.type === 'roblox_username');
    if (!field) { // nothing to look up; the customer still confirms the details
      await db.tickets.saveDraftPayload(draft.draftId, 'confirm', draft.payload);
      return rest.editOriginal(app(i), i.token, view('ready'));
    }
    const username = draft.payload.order.values.find((v) => v.id === field.id)?.value ?? '';
    let result;
    try { result = await roblox.lookup(username); } catch (e) { logger.warn('roblox lookup threw', { error: e }); result = { status: 'unavailable' }; }
    if (result.status === 'invalid' || result.status === 'not_found') {
      await db.tickets.deleteDraft(draft.draftId);
      return edit(i, `No Roblox account named "${username}" was found. Check the spelling, then press the order button again. Nothing was ordered.`);
    }
    if (result.status !== 'found') {
      draft.payload.lookupFailed = true;
      await db.tickets.saveDraftPayload(draft.draftId, 'confirm', draft.payload);
      return rest.editOriginal(app(i), i.token, view('lookup_failed', 'Roblox could not be reached to check this account, so your order has NOT been placed. Press Try Again in a moment.'));
    }
    draft.payload.profile = result.profile; draft.payload.lookupFailed = false;
    await db.tickets.saveDraftPayload(draft.draftId, 'confirm', draft.payload);
    return rest.editOriginal(app(i), i.token, view('ready'));
  }

  function submitOrder(i, { background }) {
    if (!i.guild_id) return say('Use this in a server.');
    background(runSubmit(i));
    return deferEphemeral();
  }

  async function runSubmit(i) {
    try {
      const [serviceId, gameKey = null] = i.data.custom_id.slice('rs:modal:'.length).split(':');
      const shop = await db.getShop(i.guild_id);
      const cfg = shop?.config;
      const service = cfg ? findOrderService(cfg, serviceId, { custom: gameKey === CUSTOM_GAME_ID }) : null;
      if (!service) return void (await edit(i, 'This service is not available right now.'));
      if (service.builtIn && !gameKey) return void (await edit(i, 'Please press the order button again and choose a game first.'));
      const raw = modalValues(i);
      const order = validateOrder(service, Object.fromEntries(service.fields.map((f) => [f.id, raw[f.id] ?? ''])));
      if (order.ok && service.builtIn) {
        const game = resolveGame(cfg.inGamePurchases, gameKey, order.values.find((v) => v.id === 'game_name')?.value);
        if (!game) return void (await edit(i, 'That game is not available any more. Press the order button to start again.'));
        order.values = [...gameOrderValues(game), ...order.values.filter((v) => v.id !== 'game_name')];
      }
      if (!order.ok) return void (await edit(i, `Your order has some problems:\n${Object.values(order.errors).map((m) => `• ${m}`).join('\n')}\nPlease press the order button again and fix them.`));
      const open = await db.tickets.listOpenByCustomer(i.guild_id, userOf(i));
      if (open.length >= cfg.ticket.maxOpenPerUser) return void (await edit(i, `You already have an open order: <#${open[0]}>.`));
      const draft = {
        draftId: randomBase32(10).toLowerCase(), guildId: i.guild_id, userId: userOf(i), serviceId, gameKey, state: 'looking_up', at: iso(), expiresAt: iso(now() + DRAFT_TTL_MS),
        payload: { order, profile: null, lookupFailed: false, channelId: null, extra: service.builtIn ? pricingLines(cfg, service, order) : [] },
      };
      await db.tickets.putDraft(draft); // an older unconfirmed draft of this customer is replaced in the same transaction
      await presentLookup(i, draft, service);
    } catch (e) {
      logger.error('order submission failed', { error: e });
      await edit(i, 'Sorry, your order could not be processed. Nothing was ordered. Please try again in a moment.').catch(() => {});
    }
  }

  /** Buttons on the private confirmation card: rs:c:(ok|no|retry):<draftId>. Answered at once; the draft is checked afterwards. */
  function draftButton(i, action, draftId, { background }) {
    if (action === 'no') {
      background(runDraftCancel(i, draftId));
      return updateMessage({ content: 'Order cancelled. Nothing was ordered. Press the order button to start again.', embeds: [], components: [] });
    }
    if (action === 'ok' || action === 'retry') { background(runDraftAction(i, action, draftId)); return deferUpdate(); }
    return say('Unknown action.');
  }

  async function runDraftCancel(i, draftId) {
    const draft = await db.tickets.getDraft(draftId);
    if (draft && draft.userId === userOf(i) && draft.state !== 'done') await db.tickets.deleteDraft(draftId); // only the customer's own, unfinished draft
  }

  async function runDraftAction(i, action, draftId) {
    try {
      const draft = await db.tickets.getDraft(draftId);
      if (!draft || draft.guildId !== i.guild_id || draft.expiresAt <= iso()) return void (await tell(i, 'This confirmation has expired. Press the order button to start again. Nothing was ordered.'));
      if (draft.userId !== userOf(i)) return void (await tell(i, 'This confirmation belongs to someone else.'));
      if (draft.state === 'done') return void (await tell(i, `Your order was already submitted: <#${draft.payload.channelId}>.`));
      if (draft.state === 'creating' || draft.state === 'looking_up') return void (await tell(i, 'This is already being processed. Please wait a moment.'));
      if (action === 'retry') {
        if (!draft.payload.lookupFailed) return void (await tell(i, 'That step is no longer available.'));
        return void (await runRetry(i, draft));
      }
      if (draft.payload.lookupFailed) return void (await tell(i, 'That step is no longer available.'));
      await runConfirm(i, draft);
    } catch (e) {
      logger.error('confirmation button failed', { action, error: e });
      await tell(i, 'Something went wrong. Nothing was ordered; please try again.').catch(() => {});
    }
  }

  async function runRetry(i, draft) {
    try {
      if (!(await db.tickets.moveDraft(draft.draftId, draft.userId, 'confirm', 'looking_up', iso()))) return void (await tell(i, 'This is already being processed. Please wait a moment.'));
      const shop = await db.getShop(i.guild_id);
      const service = shop ? findOrderService(shop.config, draft.serviceId, { custom: draft.gameKey === CUSTOM_GAME_ID }) : null;
      if (!service) return void (await edit(i, 'This service is not available right now. Nothing was ordered.'));
      await presentLookup(i, draft, service);
    } catch (e) {
      logger.error('roblox lookup retry failed', { error: e });
      await db.tickets.saveDraftPayload(draft.draftId, 'confirm', { ...draft.payload, lookupFailed: true }).catch(() => {});
      await tell(i, 'Could not check the Roblox account. Nothing was ordered. Please try again.').catch(() => {});
    }
  }

  /** Confirm pressed. The customer lock plus the draft's compare-and-set make a double click create exactly one ticket. */
  async function runConfirm(i, draft) {
    const holder = i.id;
    const ran = await withLock(`order:${i.guild_id}:${draft.userId}`, holder, async () => {
      if (!(await db.tickets.moveDraft(draft.draftId, draft.userId, 'confirm', 'creating', iso()))) {
        const now2 = await db.tickets.getDraft(draft.draftId);
        return void (await tell(i, now2?.state === 'done' ? `Your order was already submitted: <#${now2.payload.channelId}>.` : 'This is already being processed, or has expired. Please wait a moment.'));
      }
      const shop = await db.getShop(i.guild_id);
      const service = shop ? findOrderService(shop.config, draft.serviceId, { custom: draft.gameKey === CUSTOM_GAME_ID }) : null;
      try {
        if (!service) throw new OrderRefused('This service is not available right now. Nothing was ordered.');
        const channelId = await createTicket({ i, draft, cfg: shop.config, service });
        await edit(i, `Your order was submitted: <#${channelId}>\nNext: choose how you will pay in that channel.`);
      } catch (e) {
        if (e instanceof OrderRefused) { await db.tickets.deleteDraft(draft.draftId).catch(() => {}); return void (await edit(i, e.message)); }
        logger.error('ticket creation failed', { error: e });
        await db.tickets.moveDraft(draft.draftId, draft.userId, 'creating', 'confirm', iso()).catch(() => {}); // nothing was created, so Confirm may be pressed again
        const view = ui.confirmMessage({ draftId: draft.draftId, service, order: draft.payload.order, profile: draft.payload.profile, state: 'ready', extra: draft.payload.extra });
        await rest.editOriginal(app(i), i.token, { ...toApi(view), content: 'Sorry, your order could not be created. Nothing was ordered; you can press Confirm again.' }).catch(() => {});
      }
    }).catch(async (e) => { logger.error('order confirmation failed', { error: e }); });
    if (ran === false) await tell(i, 'Your order is already being processed. Please wait a moment.').catch(() => {});
  }

  /** Creates the private channel and its first message, then records the ticket, its timer and the used draft in ONE batch. */
  async function createTicket({ i, draft, cfg, service }) {
    const customerId = draft.userId;
    const open = await db.tickets.listOpenByCustomer(i.guild_id, customerId);
    if (open.length >= cfg.ticket.maxOpenPerUser) throw new OrderRefused(`You already have an open order: <#${open[0]}>.`);
    const snapshot = await db.snapshots.get(i.guild_id).catch(() => null);
    const known = new Set((snapshot?.roles ?? []).map((r) => r?.id ?? r));
    const staffRoles = cfg.ticket.staffRoleIds.filter((id) => known.size === 0 || known.has(id)); // a deleted role must not break ordering
    const ticketId = `tk_${randomBase32(10).toLowerCase()}`;
    const profile = draft.payload.profile;
    const row = { ticketId, guildId: i.guild_id, channelId: null, messageId: null, customerId, serviceId: draft.serviceId, status: S.AWAITING_PAYMENT, claimerId: null, reviewerId: null, fulfillerId: null, proofMessageId: null, rejections: 0, resolution: null };
    const ticket = {
      ...row, notice: cfg.paymentMethods.filter((m) => m.enabled).length === 0 ? 'No payment method is set up yet. Please wait for the seller.' : null, flow: emptyFlow(),
      embedBase: {
        title: `Order · ${service.name}`.slice(0, 256), description: `Customer: <@${customerId}>`, thumbnailUrl: profile?.avatarUrl ?? null,
        fields: [
          ...(profile ? [{ name: 'Confirmed Roblox Account', value: `[${profile.name}](${profile.profileUrl}) · ID ${profile.id}`.slice(0, 1024), inline: false }] : []),
          ...draft.payload.order.values.map((v) => ({ name: v.label.slice(0, 256), value: (v.value || '—').slice(0, 1024), inline: true })),
          ...pricingLines(cfg, service, draft.payload.order), // worked out once, here: later rate changes never alter an open ticket
        ],
      },
    };
    const staffAllow = bits(P.view, P.send, P.attach, P.history);
    const channel = await rest.createChannel(i.guild_id, {
      name: `order-${ticketId.slice(-5)}`, type: 0, ...(cfg.ticket.categoryId ? { parent_id: cfg.ticket.categoryId } : {}), topic: encodeTopic({ customerId, serviceId: draft.serviceId }),
      permission_overwrites: [
        { id: i.guild_id, type: 0, allow: '0', deny: bits(P.view) },
        { id: config.discordClientId, type: 1, allow: bits(P.view, P.send, P.embed, P.attach, P.history, P.manageChannels), deny: '0' },
        { id: customerId, type: 1, allow: staffAllow, deny: '0' },
        ...staffRoles.map((id) => ({ id, type: 0, allow: staffAllow, deny: '0' })),
      ],
    }, 'RoShop order');
    try {
      ticket.channelId = row.channelId = channel.id;
      const pings = [`<@${customerId}>`, ...staffRoles.map((id) => `<@&${id}>`)].join(' ');
      const control = await rest.createMessage(channel.id, toApi(ui.ticketMessage(ticket, { mentions: { text: pings, allowed: { users: [customerId], roles: staffRoles } } })));
      ticket.messageId = row.messageId = control.id;
      await db.tickets.create({ ticket: row, timer: { kind: 'unpaid_close', dueAt: iso(now() + unpaidMs(cfg)) }, draftId: draft.draftId, draftPayload: { ...draft.payload, channelId: channel.id }, draftExpiresAt: iso(now() + DONE_DRAFT_TTL_MS), at: iso() });
    } catch (e) {
      await rest.deleteChannel(channel.id, 'RoShop: ticket creation failed').catch(() => {});
      throw e;
    }
    await postStage(ticket, cfg, 'created', { thumbnailUrl: profile?.avatarUrl ?? null });
    if (notifier) notifier.notify(i.guild_id, { type: 'order_created', serviceId: draft.serviceId, channelId: channel.id }).catch(() => {});
    return channel.id;
  }

  // ================================================================ PAYMENT
  /** rs:t:pay. The picker is shown by editing the private reply that was already sent. */
  async function runPay(i) {
    try {
      const { ticket: row, config: cfg } = await db.tickets.contextByChannel(i.channel_id, i.guild_id);
      if (!row || row.status === S.CLOSED) return void (await edit(i, 'This ticket is no longer active.'));
      if (userOf(i) !== row.customerId) return void (await edit(i, 'Only the customer who placed this order can press this.'));
      if (row.status !== S.AWAITING_PAYMENT || row.resolution) return void (await edit(i, 'That step is no longer available.'));
      const methods = (cfg?.paymentMethods ?? []).filter((m) => m.enabled); // the shop's CURRENT methods: D1 is always live
      if (methods.length === 0) return void (await edit(i, 'This shop has no payment method set up yet. Please wait for the seller.'));
      await rest.editOriginal(app(i), i.token, toApi(ui.paymentPicker(methods)));
    } catch (e) {
      logger.error('payment picker failed', { error: e });
      await edit(i, 'Could not show the payment methods. Please try again.').catch(() => {});
    }
  }

  async function qrFile(method) {
    if (!method.qr) return null;
    try {
      const m = await rest.getMessage(method.qr.channelId, method.qr.messageId);
      const att = (m.attachments ?? []).find(isImage);
      if (!att) return null;
      const res = await fetchImpl(att.url, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      return bytes.length > 0 && bytes.length <= MAX_QR_BYTES ? { name: String(att.filename ?? 'qr.png').slice(0, 100), type: String(att.content_type ?? 'image/png').split(';')[0], bytes } : null;
    } catch { return null; } // the instructions are still posted without the picture
  }

  /** rs:pay (private menu): the customer picked a method. */
  function selectPayment(i, { background }) {
    background(runSelectPayment(i));
    return deferUpdate();
  }

  async function runSelectPayment(i) {
    try {
      const { ticket: row, config: cfg } = await db.tickets.contextByChannel(i.channel_id, i.guild_id);
      if (!row || row.status === S.CLOSED) return void (await edit(i, 'This ticket is no longer active.'));
      if (userOf(i) !== row.customerId) return void (await edit(i, 'Only the customer who placed this order can choose how to pay.'));
      if (row.status !== S.AWAITING_PAYMENT || row.resolution) return void (await edit(i, 'That step is no longer available.'));
      const methodId = i.data.values?.[0];
      const method = ITEM_ID_RE.test(methodId ?? '') ? cfg?.paymentMethods.find((m) => m.id === methodId && m.enabled) : null;
      if (!method) return void (await edit(i, 'That payment method is no longer available. Press Choose Payment Method again.'));
      const ran = await withLock(row.ticketId, i.id, async () => {
        const message = await controlMessage(row, null);
        const ticket = toTicket(row, message, cfg);
        if (ticket.flow.methodId === method.id && ticket.flow.methodMsgId) return void (await edit(i, `You already chose **${method.label}**. Its instructions are in this channel.`));
        const file = await qrFile(method);
        const body = toApi(ui.paymentMessage(method, file ? { name: file.name } : null));
        const posted = file ? await rest.createMessageWithFiles(row.channelId, body, [file]) : await rest.createMessage(row.channelId, body);
        const previous = ticket.flow.methodMsgId;
        ticket.flow = { ...ticket.flow, methodId: method.id, methodLabel: method.label, methodMsgId: posted.id };
        try { await persist(ticket); } catch (e) { await rest.deleteMessage(row.channelId, posted.id).catch(() => {}); throw e; }
        if (previous) await rest.deleteMessage(row.channelId, previous).catch(() => {});
        await edit(i, `Payment method: **${method.label}**. Follow the instructions posted in this channel, then upload your payment proof here and press Submit Payment Proof.`);
      });
      if (ran === false) await edit(i, BUSY);
    } catch (e) {
      logger.error('could not set the payment method', { error: e });
      await edit(i, 'Could not set the payment method. Nothing was changed; please try again.').catch(() => {});
    }
  }

  let intentCache = { at: 0, value: null };
  /** Is the Message Content intent switched on for this application? Without it a message's attachments are hidden from the bot. */
  async function messageContentOn({ fresh = false } = {}) {
    if (!fresh && intentCache.value !== null && now() - intentCache.at < 5 * 60_000) return intentCache.value;
    try {
      const value = (Number((await rest.getApplication())?.flags ?? 0) & MESSAGE_CONTENT_FLAGS) !== 0;
      intentCache = { at: now(), value };
      return value;
    } catch { return false; }
  }

  function newestProof(messages, customerId, afterId, used) {
    let best = null;
    for (const m of messages) {
      if (m.author?.id !== customerId || used.includes(m.id) || (afterId && BigInt(m.id) <= BigInt(afterId))) continue;
      if (!(m.attachments ?? []).some(isImage)) continue;
      if (!best || BigInt(m.id) > BigInt(best.id)) best = m;
    }
    return best;
  }

  /** Customer pressed Submit Payment Proof. Only attachment metadata is read; this never marks the order paid. */
  async function runSubmitProof(i) {
    try {
      const { ticket: row0, config: cfg } = await db.tickets.contextByChannel(i.channel_id, i.guild_id);
      if (!row0 || row0.status === S.CLOSED) return void (await edit(i, 'This ticket is no longer active.'));
      if (userOf(i) !== row0.customerId) return void (await edit(i, 'Only the customer who placed this order can press this.'));
      if (row0.status !== S.AWAITING_PAYMENT || row0.resolution) return void (await edit(i, 'That step is no longer available. Your payment proof may already have been submitted.'));
      if (!(await messageContentOn())) return void (await edit(i, 'Payment proof detection is unavailable because the Message Content intent is not enabled for this bot. Please tell the seller.'));
      const ran = await withLock(row0.ticketId, i.id, async () => {
        const row = await db.tickets.getById(row0.ticketId);
        if (!row || row.status !== S.AWAITING_PAYMENT || row.resolution) return void (await edit(i, 'That step is no longer available.'));
        const ticket = toTicket(row, await controlMessage(row, i), cfg);
        if (!ticket.flow.methodId) return void (await edit(i, 'Choose a payment method first, then upload your proof.'));
        let proof;
        try { proof = newestProof(await rest.listMessages(row.channelId, PROOF_SCAN), row.customerId, ticket.flow.methodMsgId, ticket.flow.usedProofIds); } catch (e) {
          logger.warn('payment proof check failed', { error: e });
          return void (await edit(i, 'Could not check the channel for your upload right now. Please try again.'));
        }
        if (!proof) return void (await edit(i, 'No new payment proof found. Upload your payment screenshot (an image) in this channel, after choosing your payment method, then press Submit Payment Proof again.'));
        const applied = await db.tickets.update(row.ticketId, row.version, { status: S.PROOF_SUBMITTED, proofMessageId: proof.id }, iso(), { clearTimerKinds: ['unpaid_close'] });
        if (!applied) return void (await edit(i, 'That step is no longer available.'));
        ticket.status = S.PROOF_SUBMITTED; ticket.flow = { ...ticket.flow, proofMessageId: proof.id, usedProofIds: [...ticket.flow.usedProofIds, proof.id] };
        await persist(ticket).catch((e) => logger.warn('could not refresh the ticket message', { error: e }));
        await postStage(ticket, cfg, 'proof', { methodLabel: ticket.flow.methodLabel ?? ticket.flow.methodId, proofUrl: linkTo(row, proof.id) });
        await edit(i, 'Your payment proof was submitted. It is NOT confirmed yet: staff will review it and you will be told the result here.');
      });
      if (ran === false) await edit(i, BUSY);
    } catch (e) {
      logger.error('could not save the payment proof submission', { error: e });
      await edit(i, 'Could not save your submission. Nothing was changed; please try again.').catch(() => {});
    }
  }

  // ================================================================ STAFF STEPS
  /**
   * Every ticket button, routed by `rs:t:<action>`. Discord gets its answer before anything is read: a private placeholder for
   * the customer's buttons, a deferred update for staff steps, or the reason form. The ticket, the permission check and the
   * step itself all happen afterwards (denials arrive as a private follow-up message). The reason forms are checked again,
   * against the current ticket and permissions, when they are submitted.
   */
  function ticketButton(i, action, { background }) {
    if (!i.guild_id) return say('Use this in a server.');
    if (action === 'reject') return showModal(modalData(ui.reasonModal('reject')));
    if (action === 'fail') return showModal(modalData(ui.reasonModal('cancel')));
    if (action === 'pay') { background(runPay(i)); return deferEphemeral(); }
    if (action === 'submitproof') { background(runSubmitProof(i)); return deferEphemeral(); }
    background(runTicketAction(i, action));
    return deferUpdate();
  }

  async function runTicketAction(i, action) {
    try {
      if (LEGACY_ACTIONS.has(action)) return void (await tell(i, 'This order uses the updated steps. Please use the buttons on the order message.'));
      const scope = ACTION_SCOPE[action];
      if (!scope) return void (await tell(i, 'Unknown action.'));
      const { ticket: row, config: cfg } = await db.tickets.contextByChannel(i.channel_id, i.guild_id);
      if (!row || row.status === S.CLOSED) return void (await tell(i, 'This ticket is no longer active.'));
      if (!cfg) return void (await tell(i, 'The shop configuration is not available right now. Try again shortly.'));
      const auth = await authorize(i, cfg, row, scope);
      if (!auth.ok) return void (await tell(i, auth.message));
      if (row.resolution && !['force', 'already'].includes(action)) return void (await tell(i, 'This ticket is already being resolved.'));
      const blocked = claimBlock(row, userOf(i), action);
      if (blocked) return void (await tell(i, blocked));
      if (action === 'success' && row.status !== S.FULFILLING) return void (await tell(i, 'Start fulfillment first. An order can only be marked completed once delivery has started.'));
      await runStaffAction(i, action);
    } catch (e) {
      logger.error('ticket button failed', { action, error: e });
      await tell(i, 'Something went wrong. Please check the ticket and try again.').catch(() => {});
    }
  }

  /** Runs under the ticket's click lock, re-reading the ticket so a click that lost a race changes nothing. */
  async function runStaffAction(i, action) {
    try {
      const { ticket: row0 } = await db.tickets.contextByChannel(i.channel_id, i.guild_id);
      if (!row0) return void (await tell(i, 'This ticket is no longer active.'));
      const ran = await withLock(row0.ticketId, i.id, async () => {
        const { ticket: row, config: cfg } = await db.tickets.contextByChannel(i.channel_id, i.guild_id);
        if (!row || row.status === S.CLOSED) return void (await tell(i, 'This ticket is no longer active.'));
        if (['success', 'force', 'already'].includes(action)) { // a permanent record: the permission is re-checked against the CURRENT config
          const auth = await authorize(i, cfg, row, ACTION_SCOPE[action]);
          if (!auth.ok) return void (await tell(i, auth.message));
        }
        if (row.resolution && !['force', 'already'].includes(action)) return void (await tell(i, 'This ticket is already being resolved.'));
        const blocked = claimBlock(row, userOf(i), action);
        if (blocked) return void (await tell(i, blocked));
        const by = userOf(i);
        switch (action) {
          case 'claim':
            if (row.claimerId) return void (await tell(i, row.claimerId === by ? 'You already claimed this order.' : `This order was already claimed by <@${row.claimerId}>.`));
            return void (await step(i, row, cfg, { from: Object.values(S).filter((s) => s !== S.CLOSED), to: row.status, patch: { claimerId: by } }));
          case 'review': {
            const t = await step(i, row, cfg, { from: [S.PROOF_SUBMITTED], to: S.UNDER_REVIEW, patch: { reviewerId: by }, stage: 'review' });
            if (t?.flow.proofMessageId) await tell(i, `Payment proof: ${linkTo(row, t.flow.proofMessageId)}`).catch(() => {});
            return undefined;
          }
          case 'verify': {
            if (!row.proofMessageId) return void (await tell(i, 'There is no submitted payment proof to verify.'));
            const t = await step(i, row, cfg, { from: [S.UNDER_REVIEW], to: S.AWAITING_FULFILLMENT, patch: {}, stage: 'verified' });
            if (t?.flow.methodMsgId) await rest.deleteMessage(row.channelId, t.flow.methodMsgId).catch(() => {}); // the payment instructions are no longer needed
            return undefined;
          }
          case 'startful': return void (await step(i, row, cfg, { from: [S.AWAITING_FULFILLMENT], to: S.FULFILLING, patch: { fulfillerId: by }, stage: 'fulfilling' }));
          case 'success':
            if (row.status !== S.FULFILLING) return void (await tell(i, 'Start fulfillment first. An order can only be marked completed once delivery has started.'));
            return void (await beginResolution(row, cfg, 'successful', { by }).then((r) => (r.started ? undefined : tell(i, r.message))));
          case 'force': case 'already': {
            const r = await decideAmbiguous(row, cfg, action);
            return void (r.ok ? undefined : await tell(i, 'Nothing to decide on this ticket.'));
          }
          default: return void (await tell(i, 'Unknown action.'));
        }
      });
      if (ran === false) await tell(i, BUSY);
    } catch (e) {
      logger.error('ticket action failed', { action, error: e });
      await tell(i, 'Something went wrong. Please check the ticket and try again.').catch(() => {});
    }
  }

  /**
   * One status change: D1 first (compare-and-set on the version, so only one of two racing clicks wins), then the ticket
   * message, then the stage card. Returns the updated ticket object, or null when the step was not possible.
   */
  async function step(i, row, cfg, { from, to, patch, stage = null, setTimers = [], clearTimerKinds = [] }) {
    if (!from.includes(row.status) || row.resolution) { await tell(i, 'That step is no longer available.'); return null; }
    const leaving = to !== S.AWAITING_PAYMENT && row.status === S.AWAITING_PAYMENT ? ['unpaid_close'] : [];
    if (!(await db.tickets.update(row.ticketId, row.version, { status: to, ...patch }, iso(), { setTimers, clearTimerKinds: [...new Set([...leaving, ...clearTimerKinds])] }))) {
      await tell(i, 'This ticket just changed. Please check it and try again.');
      return null;
    }
    const next = { ...row, status: to, ...patch, version: row.version + 1 };
    const ticket = toTicket(next, await controlMessage(row, i), cfg);
    await persist(ticket).catch((e) => logger.warn('could not refresh the ticket message', { error: e }));
    if (stage) await postStage(ticket, cfg, stage, { by: userOf(i) });
    return ticket;
  }

  /** The reason forms (reject a payment / cancel an order): rs:r:reject | rs:r:cancel */
  function reasonSubmit(i, kind, { background }) {
    if (!i.guild_id) return say('Use this in a server.');
    background(runReason(i, kind));
    return deferEphemeral();
  }

  async function runReason(i, kind) {
    try {
      const reason = String(modalValues(i).reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (reason.length < 5) return void (await edit(i, 'Please give a reason of at least 5 characters. Nothing was changed.'));
      const { ticket: row0 } = await db.tickets.contextByChannel(i.channel_id, i.guild_id);
      if (!row0 || row0.status === S.CLOSED) return void (await edit(i, 'This ticket is no longer active.'));
      const ran = await withLock(row0.ticketId, i.id, async () => {
        const { ticket: row, config: cfg } = await db.tickets.contextByChannel(i.channel_id, i.guild_id);
        if (!row || row.status === S.CLOSED) return void (await edit(i, 'This ticket is no longer active.'));
        const action = kind === 'reject' ? 'reject' : 'fail';
        const auth = await authorize(i, cfg, row, ACTION_SCOPE[action]); // both are decisions about money: checked against the CURRENT config
        if (!auth.ok) return void (await edit(i, auth.message));
        if (row.resolution) return void (await edit(i, 'This ticket is already being resolved.'));
        const blocked = claimBlock(row, userOf(i), action);
        if (blocked) return void (await edit(i, blocked));
        if (kind === 'reject') {
          if (row.status !== S.UNDER_REVIEW) return void (await edit(i, 'That step is no longer available.'));
          const patch = { status: S.AWAITING_PAYMENT, proofMessageId: null, reviewerId: null, rejections: row.rejections + 1 };
          if (!(await db.tickets.update(row.ticketId, row.version, patch, iso(), { setTimers: [{ kind: 'unpaid_close', dueAt: iso(now() + unpaidMs(cfg)) }] }))) return void (await edit(i, 'This ticket just changed. Please check it and try again.'));
          const ticket = toTicket({ ...row, ...patch, version: row.version + 1 }, await controlMessage(row, i), cfg);
          await persist(ticket).catch((e) => logger.warn('could not refresh the ticket message', { error: e }));
          await postStage(ticket, cfg, 'rejected', { by: userOf(i), reason });
          return void (await edit(i, 'Payment rejected. The customer was told why and can submit new proof.'));
        }
        const r = await beginResolution(row, cfg, 'failed', { by: userOf(i), reason });
        await edit(i, r.started ? 'Order cancelled. The result is being saved.' : r.message);
      });
      if (ran === false) await edit(i, BUSY);
    } catch (e) {
      logger.error('reason form failed', { kind, error: e });
      await edit(i, 'Something went wrong. Nothing was changed; please try again.').catch(() => {});
    }
  }

  // ================================================================ RESOLUTION (success / cancel) -> permanent record -> close
  /**
   * The reference ID and time are saved to D1 BEFORE anything is recorded, and reused by every retry. The ticket only closes
   * once the record is stored. A record that cannot be stored yet is retried by the cron trigger.
   */
  async function beginResolution(row, cfg, outcome, { by, reason = null, ownerOverride = false }) {
    if (row.status === S.CLOSED || row.resolution) return { started: false, message: 'This ticket is already being resolved.' };
    const resolution = { referenceId: newReferenceId(), processedAt: iso(), outcome, ambiguous: false, force: false, done: false };
    const saved = await db.tickets.update(row.ticketId, row.version, { resolution }, iso(), { setTimers: [{ kind: 'resolution_retry', dueAt: iso(now() + 3 * 60_000) }], clearTimerKinds: ['unpaid_close'] });
    if (!saved) return { started: false, message: 'This ticket just changed. Please check it and try again.' };
    const next = { ...row, resolution, version: row.version + 1 };
    if (outcome === 'failed') {
      const ticket = toTicket(next, await controlMessage(row, null), cfg);
      await postStage(ticket, cfg, 'cancelled', { by, reason, reference: resolution.referenceId, ownerOverride });
    }
    await attemptRecord(next, cfg, { by });
    return { started: true, referenceId: resolution.referenceId };
  }

  /** One attempt to store the record. Never throws. */
  async function attemptRecord(row, cfg, { by = null, repeat = false } = {}) {
    const r = row.resolution;
    if (!r || r.done || r.ambiguous) return;
    let status;
    try { ({ status } = await db.recordTransaction({ guildId: row.guildId, referenceId: r.referenceId, outcome: r.outcome, processedAt: r.processedAt, ...(r.force ? { force: true } : {}) })); } catch (e) {
      logger.warn('could not store the transaction record', { error: e });
      status = 'unavailable';
    }
    const notice = async (kind, text, shown = row) => {
      try { const t = toTicket(shown, await controlMessage(shown, null), cfg); t.notice = text; await persist(t); } catch (e) { logger.warn('could not update ticket message', { kind, error: e }); }
    };
    switch (status) {
      case 'recorded': case 'already_recorded':
        if (status === 'recorded') {
          db.prepareArchive(row.guildId).catch((e) => logger.warn('archive preparation failed', { error: e }));
          if (notifier) notifier.notify(row.guildId, { type: 'transaction_resolved', referenceId: r.referenceId, outcome: r.outcome }).catch(() => {});
        }
        return finalize(row, cfg, { by });
      case 'possibly_archived': {
        const resolution = { ...r, ambiguous: true };
        if (await db.tickets.update(row.ticketId, row.version, { resolution }, iso(), { clearTimerKinds: ['resolution_retry'] })) {
          await notice('ambiguous', 'This transaction ID may already have been recorded and archived. Press "Already Recorded" if it is in your archive file, or "Record Anyway" to store it again.', { ...row, resolution, version: row.version + 1 });
        }
        return undefined;
      }
      case 'conflict': case 'unknown_shop':
        logger.error('the record was refused; staff attention needed', { status, referenceId: r.referenceId });
        await db.tickets.deleteTimer(row.ticketId, 'resolution_retry').catch(() => {}); // retrying cannot fix this
        return notice('attention', 'The dashboard refused this record, so it was not saved. Staff attention is needed; the ticket stays open.');
      default: // unavailable: the resolution_retry timer brings it back
        if (repeat) return undefined; // the "saving…" notice is already on the ticket from the first attempt: a timer retry does not re-read and re-edit the message every few minutes
        return notice('pending', 'Saving the transaction record… the ticket will close automatically once it is stored. Retrying if the database is unreachable.');
    }
  }

  async function finalize(row, cfg, { by = null } = {}) {
    const resolution = { ...row.resolution, ambiguous: false, done: true };
    const delayMs = (cfg?.ticket?.closeDelaySeconds ?? 30) * 1000;
    const fresh = (await db.tickets.getById(row.ticketId)) ?? row;
    const patch = { status: S.CLOSED, resolution, closedAt: iso() };
    if (!(await db.tickets.update(row.ticketId, fresh.version, patch, iso(), { setTimers: [{ kind: 'close_delete', dueAt: iso(now() + delayMs) }], clearTimerKinds: ['resolution_retry', 'unpaid_close'] }))) return;
    const ticket = toTicket({ ...fresh, ...patch, version: fresh.version + 1 }, await controlMessage(row, null).catch(() => null), cfg);
    await persist(ticket).catch((e) => logger.warn('could not update ticket message', { error: e }));
    const done = resolution.outcome === 'successful';
    await postStage(ticket, cfg, done ? 'delivered' : 'closed', { by: done ? (by ?? fresh.fulfillerId) : null, reference: resolution.referenceId, outcome: resolution.outcome, thumbnailUrl: done ? ticket.embedBase.thumbnailUrl : null });
  }

  /** Staff answer after a "possibly archived" warning. */
  async function decideAmbiguous(row, cfg, decision) {
    const r = row.resolution;
    if (!r || !r.ambiguous || r.done) return { ok: false };
    if (decision === 'already') { await finalize(row, cfg); return { ok: true }; }
    const resolution = { ...r, ambiguous: false, force: true };
    if (!(await db.tickets.update(row.ticketId, row.version, { resolution }, iso(), { setTimers: [{ kind: 'resolution_retry', dueAt: iso(now() + 3 * 60_000) }] }))) return { ok: false };
    await attemptRecord({ ...row, resolution, version: row.version + 1 }, cfg);
    return { ok: true };
  }

  // ================================================================ /cancel (server owner override)
  function cancelCommand(i, { background }) {
    if (!i.guild_id) return say('Use this in a server.');
    background(runCancel(i));
    return deferEphemeral();
  }

  async function runCancel(i) {
    try {
      const { ticket: row0 } = await db.tickets.contextByChannel(i.channel_id, i.guild_id);
      if (!row0 || row0.status === S.CLOSED) return void (await edit(i, 'Use /cancel inside an active order ticket.'));
      const owner = await ownerOf(i);
      if (owner === null) return void (await edit(i, 'Could not confirm who owns this server right now. Nothing was changed. Please try again in a moment.'));
      if (owner !== userOf(i)) return void (await edit(i, 'Only the server owner can use /cancel.'));
      const reason = String(i.data.options?.find((o) => o.name === 'reason')?.value ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (reason.length < 5) return void (await edit(i, 'Please give a reason of at least 5 characters. Nothing was changed.'));
      const ran = await withLock(row0.ticketId, i.id, async () => {
        const { ticket: row, config: cfg } = await db.tickets.contextByChannel(i.channel_id, i.guild_id);
        if (!row || row.status === S.CLOSED) return void (await edit(i, 'This ticket is no longer active.'));
        if (row.resolution) return void (await edit(i, 'This ticket is already being resolved.'));
        const r = await beginResolution(row, cfg, 'failed', { by: userOf(i), reason, ownerOverride: true }); // also cancels the unpaid auto-close timer
        await edit(i, r.started ? 'Order cancelled. The result is being saved and the channel will close shortly.' : r.message);
      });
      if (ran === false) await edit(i, BUSY);
    } catch (e) {
      logger.error('/cancel failed', { error: e });
      await edit(i, 'Something went wrong. Nothing was changed; please try again.').catch(() => {});
    }
  }

  // ================================================================ CRON: due timers and clean-up
  async function closeChannel(row, cfg) {
    if ((cfg?.ticket?.closeAction ?? 'delete') === 'lock') {
      await rest.setOverwrite(row.channelId, row.customerId, { type: 1, allow: bits(P.view, P.history), deny: bits(P.send, P.addReactions, P.attach) }, 'RoShop: ticket closed');
    } else {
      await rest.deleteChannel(row.channelId, 'RoShop: ticket closed');
    }
  }
  const gone = (e) => e?.status === 404 || e?.code === 10003; // the channel no longer exists

  async function closeUnpaid(row, cfg) {
    const patch = { status: S.CLOSED, closedAt: iso() };
    if (!(await db.tickets.update(row.ticketId, row.version, patch, iso(), { clearTimerKinds: ['unpaid_close'] }))) return;
    const ticket = toTicket({ ...row, ...patch, version: row.version + 1 }, await controlMessage(row, null).catch(() => null), cfg);
    await persist(ticket).catch(() => {});
    await postStage(ticket, cfg, 'cancelled', { by: null, reason: `No payment proof was submitted within ${Math.round(unpaidMs(cfg) / 60_000)} minutes.` });
    await closeChannel(row, cfg).catch((e) => { if (!gone(e)) logger.warn('could not close the unpaid ticket channel', { error: e }); });
  }

  async function processTimer(t, run = {}) {
    const row = await db.tickets.getById(t.ticketId);
    if (!row) return void (await db.tickets.deleteTimer(t.ticketId, t.kind));
    const shop = await db.getShop(row.guildId);
    const cfg = shop?.config ?? null;
    if (t.kind === 'unpaid_close') {
      if (row.status !== S.AWAITING_PAYMENT || row.resolution) return void (await db.tickets.deleteTimer(t.ticketId, t.kind));
      run.intent ??= messageContentOn({ fresh: true }); // read live once per run, shared by every due ticket in it
      if (!(await run.intent)) return; // without the Message Content intent a receipt cannot be seen, so nothing is closed (checked live, never from the cache)
      let messages;
      try { messages = await rest.listMessages(row.channelId, PROOF_SCAN); } catch (e) {
        if (gone(e)) { await db.tickets.update(row.ticketId, row.version, { status: S.CLOSED, closedAt: iso() }, iso(), { clearTimerKinds: ['unpaid_close'] }); return; }
        throw e;
      }
      if (messages.some((m) => m.author?.id === row.customerId && (m.attachments ?? []).some(isImage))) return void (await db.tickets.deleteTimer(t.ticketId, t.kind)); // the customer is paying: leave the ticket to staff
      return void (await closeUnpaid(row, cfg));
    }
    if (t.kind === 'close_delete') {
      try { await closeChannel(row, cfg); } catch (e) { if (!gone(e) && t.attempts < 5) throw e; }
      return void (await db.tickets.deleteTimer(t.ticketId, t.kind));
    }
    if (t.kind === 'resolution_retry') {
      if (!row.resolution || row.resolution.done || row.resolution.ambiguous) return void (await db.tickets.deleteTimer(t.ticketId, t.kind));
      await attemptRecord(row, cfg, { repeat: true });
      const after = await db.tickets.getById(t.ticketId);
      if (after?.resolution?.done || after?.resolution?.ambiguous) await db.tickets.deleteTimer(t.ticketId, t.kind);
    }
  }

  /** Cron: act on every timer whose time has come (a few per run, to stay inside the free plan's subrequest limit). */
  async function runDueTimers({ limit = MAX_TIMERS_PER_RUN } = {}) {
    const due = await db.tickets.dueTimers(iso(), limit);
    let done = 0; let failed = 0;
    const run = {};
    for (const t of due) {
      if (!(await db.tickets.claimTimer(t, iso(now() + TIMER_LEASE_MS)))) continue; // another run has it
      try { await processTimer(t, run); done += 1; } catch (e) { failed += 1; logger.warn('ticket timer failed; it will be tried again', { kind: t.kind, error: e }); }
    }
    return { due: due.length, done, failed };
  }

  /** Cron: remove rows that can never be used again. */
  async function cleanup() {
    const at = iso();
    const [locks, drafts, snapshots] = await Promise.all([db.tickets.purgeLocks(at), db.tickets.purgeDrafts(at), db.tickets.purgeSnapshots(iso(now() - SNAPSHOT_GRACE_MS))]);
    return { locks, drafts, snapshots };
  }

  // ================================================================ routing
  function component(i, tools) {
    const id = String(i.data?.custom_id ?? '');
    if (id.startsWith('rs:order:')) return startOrder(i, id.slice('rs:order:'.length));
    if (id === 'rs:svc') return startOrder(i, i.data.values?.[0]);
    if (id === 'rs:game') return selectGame(i, i.data.values?.[0]);
    if (id === 'rs:pay') return selectPayment(i, tools);
    if (id.startsWith('rs:c:')) { const [, , action, draftId] = id.split(':'); return draftButton(i, action, draftId, tools); }
    if (id.startsWith('rs:t:')) return ticketButton(i, id.slice('rs:t:'.length), tools);
    return say('Unknown action.');
  }

  function modal(i, tools) {
    const id = String(i.data?.custom_id ?? '');
    if (id.startsWith('rs:modal:')) return submitOrder(i, tools);
    if (id === 'rs:r:reject') return reasonSubmit(i, 'reject', tools);
    if (id === 'rs:r:cancel') return reasonSubmit(i, 'cancel', tools);
    return say('Unknown action.');
  }

  return { component, modal, cancelCommand, runDueTimers, cleanup, messageContentOn, unpaidMs };
}
