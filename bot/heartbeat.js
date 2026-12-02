// Sends the bot's heartbeat to the dashboard on its own timer. It is deliberately isolated: it only reads the in-memory Discord
// state, never calls Discord, never awaits anything else, and swallows every error, so a slow or failing dashboard can never
// delay a command, a ticket, an order or the task queue.
import { BOT_HEARTBEAT_MS } from '../shared/constants.js';

export function createHeartbeat({ dashboard, runtime, logger, config, intervalMs = BOT_HEARTBEAT_MS, timers = { setInterval, clearInterval } }) {
  let timer = null;
  let inFlight = false;
  let failing = false;

  /** One heartbeat. Never throws; skipped when the previous one is still on its way. Resolves true when recorded. */
  async function beat() {
    if (inFlight) return false;
    inFlight = true;
    try {
      const ok = (await dashboard.heartbeat({ discordState: runtime.discord.state, botVersion: config.botVersion })) === true;
      if (!ok && !failing) logger.warn('could not send a heartbeat to the dashboard; will keep trying quietly');
      if (ok && failing) logger.info('heartbeats to the dashboard are working again');
      failing = !ok;
      return ok;
    } catch (e) {
      if (!failing) logger.warn('could not send a heartbeat to the dashboard; will keep trying quietly', { error: e });
      failing = true;
      return false;
    } finally { inFlight = false; }
  }

  return {
    beat,
    start() {
      if (timer) return;
      beat().catch(() => {}); // right away, so the dashboard learns the bot is up while Discord is still connecting
      timer = timers.setInterval(() => { beat().catch(() => {}); }, intervalMs);
      timer?.unref?.();
    },
    stop() { if (timer) { timers.clearInterval(timer); timer = null; } },
  };
}
