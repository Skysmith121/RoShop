// RoShop Discord bot entry point.
import { pathToFileURL } from 'node:url';
import { ConfigError, loadBotConfig } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';
import { createBotApp } from './app.js';

const MESSAGE_CONTENT_FLAGS = (1 << 18) | (1 << 19); // GATEWAY_MESSAGE_CONTENT | GATEWAY_MESSAGE_CONTENT_LIMITED

/** Ask Discord whether the Message Content intent is switched on for this application. null = could not tell. */
export async function messageContentEnabled({ token, fetchImpl = globalThis.fetch }) {
  try {
    const res = await fetchImpl('https://discord.com/api/v10/applications/@me', { headers: { authorization: `Bot ${token}` }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const { flags } = await res.json();
    return typeof flags === 'number' ? (flags & MESSAGE_CONTENT_FLAGS) !== 0 : null;
  } catch { return null; }
}

/** Guilds for everything, GuildMessages + MessageContent so staff can check payment-proof attachments. */
export function intentsFor(djs, withMessageContent) {
  const I = djs.GatewayIntentBits;
  return withMessageContent ? [I.Guilds, I.GuildMessages, I.MessageContent] : [I.Guilds];
}

async function main() {
  let config;
  try {
    config = loadBotConfig();
  } catch (e) {
    if (e instanceof ConfigError) { console.error(e.message); process.exit(1); }
    throw e;
  }
  const logger = createLogger('bot', config.logLevel);
  if (config.allowOwnerSelfResolve) logger.warn('ALLOW_OWNER_SELF_RESOLVE is on: the server owner can resolve their own orders. Use this for testing only.');

  const djs = await import('discord.js');
  let withContent = config.requestMessageContent;
  if (withContent && (await messageContentEnabled({ token: config.discordToken })) === false) {
    logger.warn('the Message Content intent is not enabled for this application; payment-proof detection is unavailable until it is switched on in the Discord Developer Portal');
    withContent = false;
  }

  let app;
  const start = async (useContent) => {
    const client = new djs.Client({ intents: intentsFor(djs, useContent) });
    app = createBotApp({ config, djs, client, logger, messageContent: useContent });
    app.attach({ onFatal: () => process.exit(1) });
    // The health server starts first so the host sees the port open and /health answers immediately.
    const port = await app.server.listen(config.port);
    logger.info('http server listening', { port });
    const outcome = await app.login();
    if (outcome === 'disallowed_intents' && useContent) {
      logger.warn('restarting without the Message Content intent');
      await app.stop();
      return start(false);
    }
    return outcome;
  };

  let exiting = false;
  const shutdown = async (signal) => {
    if (exiting) return;
    exiting = true;
    logger.info('shutting down', { signal });
    setTimeout(() => process.exit(0), 8000).unref();
    await app?.stop();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => logger.error('unhandled rejection', { error: reason }));
  process.on('uncaughtException', (error) => { logger.error('uncaught exception', { error }); process.exit(1); });

  await start(withContent);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
