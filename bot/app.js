// Wires the bot together. The Discord client and discord.js module are injected so the whole
// application can be exercised in tests without the real library or network.

import { TICKET_STATUS } from '../shared/constants.js';
import { createRequesterAuthorizer } from './authz.js';
import { createDashboardClient } from './dashboardClient.js';
import { registerCommands } from './discord/commands.js';
import { createGuildService } from './discord/guilds.js';
import { createInteractionHandler } from './discord/interactions.js';
import { createTicketService } from './discord/tickets.js';
import { createUi } from './discord/ui.js';
import { createWebhookService } from './discord/webhooks.js';
import { createRobloxClient } from './roblox.js';
import { createHeartbeat } from './heartbeat.js';
import { createQueueWorker } from './queueWorker.js';
import { createRuntime } from './runtime.js';
import { createBotServer } from './server.js';
import { createSnapshotPublisher } from './snapshots.js';

const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SWEEP_MS = 60_000; // retry unresolved transactions that have no attempt in flight
const RESCAN_MS = 15 * 60_000; // re-read tickets from Discord

export function createBotApp({ config, djs, client, logger, fetchImpl = globalThis.fetch, sleep = sleepDefault, timers, messageContent = true, background = true, roblox = null }) {
  const runtime = createRuntime();
  runtime.features.messageContent = messageContent;
  const ui = createUi(djs);
  const dashboard = createDashboardClient({ baseUrl: config.dashboardUrl, secret: config.botToDashboardSecret, fetchImpl, logger, sleep });
  const guilds = createGuildService({ client, djs, runtime, ui, logger, fetchImpl });
  const tickets = createTicketService({ client, djs, runtime, dashboard, guilds, ui, logger, roblox: roblox ?? createRobloxClient(), options: { allowOwnerSelfResolve: config.allowOwnerSelfResolve }, ...(timers ? { timers } : {}), fetchImpl });
  const authz = createRequesterAuthorizer({ client, dashboard, runtime, logger });
  const webhooks = createWebhookService({ client, djs, authz, logger });
  const snapshots = createSnapshotPublisher({ client, djs, guilds, dashboard, logger, ...(timers ? { timers } : {}) });
  const onInteraction = createInteractionHandler({ djs, tickets, runtime, logger });
  const server = createBotServer({ runtime, logger });
  const setIntervalFn = timers?.setInterval ?? setInterval;
  const clearIntervalFn = timers?.clearInterval ?? clearInterval;
  let intervals = [];
  let stopping = false;

  const backoff = [5_000, 15_000, 30_000, 60_000];

  /** What the dashboard can ask the bot to do. Each handler is idempotent (a task may be offered more than once). */
  const handlers = {
    async setup_guild(p) { return { result: await guilds.setupGuild(p.guildId) }; },
    async sync_shop(p) {
      const config = await dashboard.fetchShop(p.guildId); // always the latest authorised configuration from D1
      if (!config) return { result: null }; // the shop was removed: nothing to replicate
      tickets.pricing.observe(p.guildId, config); // identical settings are a silent no-op; only a real difference is noted
      await guilds.syncShop(p.guildId, config);
      return { result: null };
    },
    async publish_panel(p) {
      const { guild, config } = await authz.authorize({ guildId: p.guildId, userId: p.requestedBy, scope: 'panel.publish' });
      return { result: await guilds.publishPanel(guild, config, p.channelId) };
    },
    async refresh_guild_info(p) { await snapshots.publish(p.guildId); return { result: null }; }, // read-only
    ensure_webhook: (p) => webhooks.ensure(p),
    remove_webhook: (p) => webhooks.remove(p),
  };
  const heartbeat = createHeartbeat({ dashboard, runtime, logger, config, ...(timers?.setInterval ? { timers } : {}) });
  const queue = createQueueWorker({ dashboard, runtime, handlers, authz, logger, config, sleep, ...(timers?.setInterval ? { timers } : {}) });

  /** Load every registered shop from the dashboard, retrying while it is unreachable. */
  async function loadShops() {
    for (let attempt = 0; !stopping; attempt += 1) {
      try {
        const shops = await dashboard.fetchShops();
        for (const s of shops) runtime.shops.set(s.guildId, s.config);
        tickets.pricing.hydrate(shops); // from here on, price estimates can be trusted
        logger.info('shop configurations loaded', { count: shops.length });
        return true;
      } catch (e) {
        const wait = backoff[Math.min(attempt, backoff.length - 1)];
        logger.warn('could not load shops from the dashboard; will retry', { error: e, retryInMs: wait });
        await sleep(wait);
      }
    }
    return false;
  }

  /** Safety nets that make recovery independent of in-memory timers. */
  function startMaintenance() {
    if (intervals.length) return;
    intervals = [
      setIntervalFn(() => { try { tickets.resolution.sweep([...runtime.tickets.values()]); } catch (e) { logger.warn('resolution sweep failed', { error: e }); } }, SWEEP_MS),
      setIntervalFn(() => { tickets.rescan().catch((e) => logger.warn('ticket rescan failed', { error: e })); }, RESCAN_MS),
    ];
    for (const i of intervals) i.unref?.();
  }

  async function afterReady() {
    try { await registerCommands(client, djs); logger.info('slash commands registered'); } catch (e) { logger.error('could not register slash commands', { error: e }); }
    if (await loadShops()) await tickets.recover().catch((e) => logger.error('ticket recovery failed', { error: e }));
    snapshots.attach();
    await snapshots.publishAll().catch(() => {});
    if (background) { startMaintenance(); queue.start(); } // tests drive the queue and the sweeper by hand
  }

  /** After a dropped connection comes back, re-read tickets from Discord and retry anything unresolved. */
  async function afterResume() {
    if (!runtime.shops.size) return;
    await tickets.rescan().catch((e) => logger.warn('ticket rescan failed', { error: e }));
    tickets.resolution.sweep([...runtime.tickets.values()]);
  }

  function attach({ onFatal = () => {} } = {}) {
    const E = djs.Events;
    client.once(E.ClientReady, () => { runtime.setDiscordState('ready'); logger.info('discord ready'); afterReady(); });
    client.on(E.ShardReady, () => { runtime.setDiscordState('ready'); });
    client.on(E.ShardResume, () => { runtime.setDiscordState('ready'); logger.info('discord connection resumed'); afterResume(); });
    client.on(E.ShardReconnecting, () => { runtime.setDiscordState('reconnecting'); logger.warn('discord reconnecting'); });
    client.on(E.ShardDisconnect, (event) => { runtime.setDiscordState('disconnected', `closed (${event?.code ?? '?'})`); logger.warn('discord disconnected', { code: event?.code }); });
    client.on(E.ShardError, (error) => { runtime.setDiscordState('error', error); logger.error('discord shard error', { error }); });
    client.on(E.Error, (error) => { logger.error('discord client error', { error }); });
    client.on(E.Invalidated, () => { logger.error('discord session invalidated; exiting so the host restarts the bot'); onFatal(); });
    client.on(E.InteractionCreate, onInteraction);
    // A ticket channel deleted by hand (not by the bot) must stop counting as an open order.
    // It is also marked closed so any handler still holding it sees a closed ticket. A resolution that has not been stored yet is
    // left to finish its retries, so a decided transaction is never lost; otherwise its retry timer is cleared.
    client.on(E.ChannelDelete, (channel) => {
      const ticket = channel?.id ? runtime.tickets.get(channel.id) : null;
      if (!ticket) return;
      const pending = ticket.resolution && !ticket.resolution.done;
      if (!pending && ticket.retryTimer) { (timers?.clearTimeout ?? clearTimeout)(ticket.retryTimer); ticket.retryTimer = null; }
      ticket.status = TICKET_STATUS.CLOSED;
      runtime.tickets.delete(channel.id);
    });
  }

  /**
   * Log in, retrying with backoff. An invalid token is NOT retried. Returns true, false (fatal), or
   * 'disallowed_intents' when Discord refuses the Message Content intent (the caller restarts without it).
   */
  async function login() {
    if (background) heartbeat.start(); // before Discord is even connected, so the dashboard can tell "starting" from "offline"
    for (let attempt = 0; !stopping; attempt += 1) {
      try {
        await client.login(config.discordToken);
        return true;
      } catch (e) {
        if (e?.code === 'DisallowedIntents') { logger.warn('discord refused the Message Content intent'); return 'disallowed_intents'; }
        const fatal = e?.code === 'TokenInvalid' || /invalid token/i.test(String(e?.message));
        runtime.setDiscordState(fatal ? 'fatal' : 'error', fatal ? 'Discord rejected the bot token. Check DISCORD_BOT_TOKEN.' : e);
        logger.error(fatal ? 'discord rejected the bot token; fix DISCORD_BOT_TOKEN' : 'discord login failed; will retry', { error: e });
        if (fatal) return false;
        await sleep([10_000, 30_000, 60_000, 120_000, 300_000][Math.min(attempt, 4)]);
      }
    }
    return false;
  }

  async function stop() {
    stopping = true;
    for (const i of intervals) clearIntervalFn(i);
    intervals = [];
    heartbeat.stop();
    snapshots.stop();
    tickets.resolution.stopTimers([...runtime.tickets.values()]);
    await Promise.allSettled([queue.stop(), client.destroy?.(), server.close()]);
  }

  return { runtime, server, tickets, guilds, dashboard, heartbeat, queue, snapshots, webhooks, authz, attach, login, loadShops, afterReady, afterResume, stop, onInteraction };
}
