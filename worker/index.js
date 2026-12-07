// Cloudflare Worker entry point: the dashboard, its API, Discord login and the bot's signed API.
import { createDatabase } from '../database/index.js';
import { createD1BindingClient } from '../database/d1Binding.js';
import { loadWorkerConfig } from '../shared/config.js';
import { createVault } from '../shared/crypto.js';
import { createLogger } from '../shared/logger.js';
import { createWorkerApp } from './app.js';
import { createAuth } from './auth.js';
import { runScheduled } from './cron.js';
import { createDiscordUserClient } from './discord.js';
import { createDiscordHandlers } from './discordHandlers.js';
import { createDiscordBotClient } from './discordRest.js';
import { createInteractionEndpoint } from './interactions.js';
import { createNotifier } from './notify.js';
import { createBotApi } from './botApi.js';
import { createTaskRunner } from './taskRunner.js';
import { createTicketService } from './tickets.js';
import { createRobloxClient } from '../bot/roblox.js';
import { instrument } from './timing.js';

const cache = new WeakMap(); // env -> built app (one per isolate)

function build(env) {
  const config = loadWorkerConfig(env);
  const logger = createLogger('worker', config.logLevel);
  const db = createDatabase(instrument(createD1BindingClient(env.DB), 'd1')); // timed, for the Server-Timing header
  const vault = createVault({
    secret: config.encryptionKey, version: config.encryptionKeyVersion,
    previous: config.encryptionKeyPrevious ? { secret: config.encryptionKeyPrevious, version: config.encryptionKeyPreviousVersion } : null,
  });
  const discord = instrument(createDiscordUserClient({ apiBase: config.discordApiBase, clientId: config.discordClientId, clientSecret: config.discordClientSecret }), 'discord');
  const rest = instrument(createDiscordBotClient({ apiBase: config.discordApiBase, token: config.discordToken }), 'discord');
  const auth = createAuth({ config, db, vault, discord, logger });
  const notifier = createNotifier({ db, vault, apiBase: config.discordApiBase, logger });
  const tickets = createTicketService({ db, rest, logger, roblox: createRobloxClient(), config, notifier });
  const interactions = createInteractionEndpoint({ config, db, rest, logger, handlers: createDiscordHandlers({ db, rest, logger, tickets }) });
  const taskRunner = createTaskRunner({ db, rest, botApi: createBotApi({ db, config, vault, notifier, logger }), logger, config });
  const app = createWorkerApp({ config, db, vault, discord, auth, notifier, logger, assets: env.ASSETS, interactions, taskRunner, externalLimiters: { api: env.API_LIMITER, auth: env.AUTH_LIMITER } });
  return { app, db, vault, discord, logger, tickets, taskRunner };
}

const get = (env) => { if (!cache.has(env)) cache.set(env, build(env)); return cache.get(env); };

export default {
  async fetch(request, env, ctx) {
    try {
      return await get(env).app.handle(request, ctx);
    } catch {
      // Misconfiguration (for example a missing secret): say so without leaking values.
      return new Response(JSON.stringify({ error: 'misconfigured', message: 'The service is not configured correctly. Check the Worker settings.' }), { status: 500, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
  },
  async scheduled(event, env, ctx) {
    const { db, vault, discord, logger, tickets, taskRunner } = get(env);
    ctx.waitUntil(runScheduled({ db, vault, discord, logger, tickets, tasks: taskRunner }));
  },
};
