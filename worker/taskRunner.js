// Runs the dashboard's queued jobs (setup, sync, publish panel, refresh server info, notification webhook) inside the Worker,
// calling Discord's REST API directly. This replaces the Render bot's poll-and-acknowledge loop: the same task ledger
// (bot_tasks), the same payload checks, the same live re-authorisation of the person who asked, and the same effects on
// the shop configuration (applied by botApi.ack, so nothing about WHAT a finished task changes is duplicated here).

import { TASK_POLICY } from '../shared/constants.js';
import { isSnowflake } from '../shared/validation.js';
import { scopesFor } from '../shared/rbac.js';
import { validateTaskPayload } from '../shared/validation.js';
import { classify, TaskError } from '../bot/taskError.js';
import { createUi } from '../bot/discord/ui.js';
import { djsLite, toApi } from './djsLite.js';

const CATEGORY_NAME = 'RoShop Orders';
const PAYMENT_CHANNEL_NAME = 'roshop-payment-config';
const HOOK_NAME = 'RoShop';
const TEXT = 0; const CATEGORY = 4; const INCOMING_HOOK = 1;
const P = { manageChannels: 1 << 4, view: 1 << 10, send: 1 << 11, embed: 1 << 14, attach: 1 << 15, history: 1 << 16 };
const bits = (...b) => String(b.reduce((a, x) => a | x, 0));
const NO_MENTIONS = { parse: [] };
const byName = (a, b) => a.name.localeCompare(b.name);
const gone = (e) => e?.status === 404 || e?.code === 10003 || e?.code === 10004;

export const MAX_TASKS_PER_RUN = 3; // keeps one invocation inside the free plan's subrequest limit

export function createTaskRunner({ db, rest, botApi, logger, config, now = () => Date.now() }) {
  const ui = createUi(djsLite);
  const botId = config.discordClientId;

  const privateOverwrites = (guildId, staffRoleIds, { staffCanSend = false } = {}) => [
    { id: guildId, type: 0, allow: '0', deny: bits(P.view) },
    { id: botId, type: 1, allow: bits(P.view, P.send, P.embed, P.attach, P.history, P.manageChannels), deny: '0' },
    ...staffRoleIds.map((id) => ({ id, type: 0, allow: staffCanSend ? bits(P.view, P.send, P.history, P.attach) : bits(P.view, P.history), deny: '0' })),
  ];

  /** The person who asked is re-checked NOW with current ownership and roles; anything uncertain fails closed. */
  async function authorize({ guildId, userId, ownerOnly = false, scope = null, needConfig = true }) {
    let guild;
    try { guild = await rest.getGuild(guildId); } catch (e) {
      if (gone(e) || e?.status === 403) throw new TaskError('guild_not_found', 'The bot is not in this server.');
      throw e;
    }
    const isOwner = guild.owner_id === userId;
    if (ownerOnly && !isOwner) throw new TaskError('not_authorized', 'Only the server owner can do this.');
    let cfg = null;
    if (needConfig) {
      cfg = (await db.getShop(guildId))?.config ?? null;
      if (!cfg) throw new TaskError('not_setup', 'This server has not been set up yet.');
    }
    if (!isOwner && scope) {
      let roleIds;
      try { roleIds = (await rest.getMember(guildId, userId)).roles ?? []; } catch (e) {
        if (e?.code === 10007 || e?.code === 10013 || e?.status === 404) throw new TaskError('not_authorized', 'The person who asked is no longer in this server.');
        throw new TaskError('member_lookup_failed', 'Could not confirm permissions right now. Retrying.', { permanent: false });
      }
      if (!scopesFor({ isOwner: false, roleIds, config: cfg }).has(scope)) throw new TaskError('not_authorized', 'You no longer have permission to do this.');
    }
    return { guild, config: cfg, isOwner };
  }

  // ------------------------------------------------------------------ server info (the dashboard's pickers)
  /** Reads channels and roles from Discord and caches them in D1. Read-only: nothing in Discord changes. */
  async function refreshGuild(guildId) {
    let guild; let channels; let roles;
    try {
      [guild, channels, roles] = await Promise.all([rest.getGuild(guildId), rest.listGuildChannels(guildId), rest.listGuildRoles(guildId)]);
    } catch (e) {
      if (!(gone(e) || e?.status === 403)) throw e;
      await db.snapshots.upsert({ guildId, botPresent: false, channels: [], roles: [] }); // the bot is not in this server (any more)
      return { present: false };
    }
    await db.snapshots.upsert({
      guildId, botPresent: true, ownerId: guild.owner_id ?? null,
      channels: channels.filter((c) => c.type === TEXT).map((c) => ({ id: c.id, name: c.name, type: 'text' })).sort(byName).slice(0, 200),
      roles: roles.filter((r) => r.id !== guildId && !r.managed).map((r) => ({ id: r.id, name: r.name })).sort(byName).slice(0, 200),
    });
    return { present: true };
  }

  // ------------------------------------------------------------------ the six task types
  const handlers = {
    /** Creates (or finds) the private orders category and payment configuration channel. Safe to repeat. */
    async setup_guild({ guildId }) {
      const channels = await rest.listGuildChannels(guildId);
      const find = (type, name) => channels.find((c) => c.type === type && c.name === name);
      let category = find(CATEGORY, CATEGORY_NAME.toLowerCase()) ?? find(CATEGORY, CATEGORY_NAME);
      if (!category) category = await rest.createChannel(guildId, { name: CATEGORY_NAME, type: CATEGORY, permission_overwrites: privateOverwrites(guildId, []) }, 'RoShop setup');
      let payment = find(TEXT, PAYMENT_CHANNEL_NAME);
      if (!payment) {
        payment = await rest.createChannel(guildId, { name: PAYMENT_CHANNEL_NAME, type: TEXT, parent_id: category.id, topic: 'Private RoShop payment configuration. Managed by the bot.', permission_overwrites: privateOverwrites(guildId, []) }, 'RoShop setup');
        await rest.createMessage(payment.id, { content: 'This private channel is managed by RoShop. Payment QR codes you add with `/roshop-qr` are stored here as bot messages. Please do not delete them, or customers will not see the QR code.', allowed_mentions: NO_MENTIONS });
      }
      return { result: { categoryId: category.id, paymentChannelId: payment.id } };
    },

    /** Staff access to the payment channel follows the shop's staff roles. (The configuration itself lives in D1, so there is nothing else to copy.) */
    async sync_shop({ guildId }) {
      const cfg = (await db.getShop(guildId))?.config;
      if (!cfg) return { result: null };
      try { await rest.modifyChannel(cfg.ticket.paymentChannelId, { permission_overwrites: privateOverwrites(guildId, cfg.ticket.staffRoleIds) }, 'RoShop staff access'); } catch (e) {
        logger.warn('could not update staff access', { error: e }); // not fatal: the shop still works, and the next sync tries again
      }
      return { result: null };
    },

    /** Posts the shop panel, or edits the existing one in place. */
    async publish_panel({ guildId, channelId }, { config: cfg }) {
      let channel;
      try { channel = await rest.getChannel(channelId); } catch (e) { if (gone(e)) channel = null; else throw e; }
      if (!channel || channel.guild_id !== guildId || channel.type !== TEXT) throw new TaskError('bad_channel', 'Choose a text channel in this server.');
      const payload = toApi(ui.panelMessage(cfg));
      if (cfg.panel?.channelId === channelId && isSnowflake(cfg.panel.messageId)) {
        const existing = await rest.getMessage(channelId, cfg.panel.messageId).catch(() => null);
        if (existing && existing.author?.id === botId) { await rest.editMessage(channelId, existing.id, payload); return { result: { channelId, messageId: existing.id } }; }
      }
      // The stored message id may be missing even though a panel was posted: reuse the bot's own newest panel instead of posting a duplicate.
      const recent = await rest.listMessages(channelId, 50).catch(() => []);
      const own = recent.filter((m) => m.author?.id === botId && (m.components ?? []).some((row) => (row.components ?? []).some((c) => /^rs:(order|svc)/.test(c.custom_id ?? '')))).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1))[0];
      if (own) { await rest.editMessage(channelId, own.id, payload); return { result: { channelId, messageId: own.id } }; }
      const sent = await rest.createMessage(channelId, payload);
      return { result: { channelId, messageId: sent.id } };
    },

    async refresh_guild_info({ guildId }) { await refreshGuild(guildId); return { result: null }; },

    /** Reuses the oldest RoShop-created webhook in the channel; creates one only when none exists, so a retry never makes a second. */
    async ensure_webhook({ guildId, channelId }) {
      let channel;
      try { channel = await rest.getChannel(channelId); } catch (e) { if (gone(e)) channel = null; else throw e; }
      if (!channel || channel.guild_id !== guildId || channel.type !== TEXT) throw new TaskError('bad_channel', 'Choose a text channel in this server.');
      let hooks;
      try { hooks = await rest.listChannelWebhooks(channelId); } catch (e) {
        if (e?.code === 50013 || e?.status === 403) throw new TaskError('missing_permissions', 'The bot needs the Manage Webhooks permission in that channel.');
        throw e;
      }
      const mine = hooks.filter((h) => (h.type ?? INCOMING_HOOK) === INCOMING_HOOK && h.application_id === botId && typeof h.token === 'string' && h.token).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      let hook = mine[0];
      const reused = Boolean(hook);
      if (!hook) { hook = await rest.createWebhook(channelId, { name: HOOK_NAME }, 'RoShop notification webhook'); logger.info('webhook created', { guildId, channelId }); }
      if (!hook?.token) throw new TaskError('webhook_unusable', 'Discord did not return a usable webhook. Try again.', { permanent: false });
      const hidden = (channel.permission_overwrites ?? []).some((o) => o.id === guildId && (BigInt(o.deny ?? 0) & BigInt(P.view)) !== 0n);
      return { result: { channelId, reused, ...(hidden ? {} : { warning: 'channel_visible_to_everyone' }) }, secret: { webhookId: hook.id, token: hook.token, channelId } };
    },

    /** Deletes ONLY a webhook this bot created, and only the one the dashboard says it stored. */
    async remove_webhook({ guildId, channelId, webhookId }) {
      let hook;
      try { hook = await rest.getWebhook(webhookId); } catch (e) { if (e?.code === 10015 || e?.status === 404) return { result: { alreadyGone: true } }; throw e; }
      if (hook.application_id !== botId) throw new TaskError('not_managed', 'That webhook was not created by RoShop, so it was left alone.');
      if (hook.guild_id !== guildId || hook.channel_id !== channelId) throw new TaskError('mismatch', 'That webhook does not belong to this server and channel.');
      await rest.deleteWebhook(webhookId, 'RoShop notification webhook removed');
      return { result: { alreadyGone: false } };
    },
  };

  /** One task: validate, re-authorise (inside the handler), run, and say what to record. Never throws. */
  async function execute(task) {
    const check = validateTaskPayload(task.type, task.payload);
    if (!check.ok || check.value.guildId !== task.guildId || !handlers[task.type]) return { outcome: 'fail', errorCode: 'invalid_task', errorMessage: 'The task was not valid and was not run.' };
    const policy = TASK_POLICY[task.type];
    try {
      // Tasks that act for a person are re-authorised NOW, with current ownership and roles. System tasks (sync, refresh) only copy stored state or read Discord.
      const auth = policy.ownerOnly || policy.scope
        ? await authorize({ guildId: task.guildId, userId: check.value.requestedBy, ownerOnly: policy.ownerOnly, scope: policy.scope, needConfig: task.type !== 'setup_guild' })
        : null;
      const out = await handlers[task.type](check.value, auth);
      return { outcome: 'success', result: out?.result ?? null, secret: out?.secret };
    } catch (e) {
      const err = classify(e);
      if (!(e instanceof TaskError)) logger.warn('task failed', { type: task.type, code: e?.code, status: e?.status, error: e });
      return err.permanent
        ? { outcome: 'fail', errorCode: err.code, errorMessage: err.message }
        : { outcome: 'retry', errorCode: err.code, errorMessage: err.message, retryAfterMs: err.retryAfterMs };
    }
  }

  async function runTask(task) {
    const outcome = await execute(task);
    try { await botApi.ack(task.taskId, { leaseId: task.leaseId, ...outcome }); } catch (e) {
      // Another run took the lease, or D1 was unreachable: the lease expires and the task is offered again. Handlers are idempotent.
      logger.warn('could not record a task result; it will be offered again', { type: task.type, error: e });
    }
    return outcome.outcome;
  }

  /** Claims up to a few due tasks (per server, in order) and runs them. Called right after the dashboard queues work, and by the cron. */
  async function drain({ limit = MAX_TASKS_PER_RUN } = {}) {
    const tasks = await db.tasks.claim({ limit });
    const outcomes = [];
    for (const task of tasks) outcomes.push(await runTask(task));
    return { ran: tasks.length, outcomes };
  }

  return { drain, execute, runTask, refreshGuild, authorize, TASK_POLICY };
}
