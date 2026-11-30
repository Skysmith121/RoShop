// In-memory runtime state for the bot. Nothing here is persisted: shop configs are reloaded from the
// dashboard backend and ticket state is rebuilt from Discord itself after a restart.
import { TICKET_STATUS } from '../shared/constants.js';

export function createRuntime({ now = () => Date.now() } = {}) {
  const discord = { state: 'starting', connected: false, lastReadyAt: null, lastDisconnectAt: null, lastError: null, startedAt: now() };
  const features = { messageContent: true }; // false when Discord does not allow the Message Content intent
  const shops = new Map(); // guildId -> shop config
  const tickets = new Map(); // channelId -> ticket
  const cooldowns = new Map(); // `${guildId}:${userId}` -> timestamp
  const seen = new Map(); // interaction id -> expiry
  const missing = new Map(); // guildId -> time of last failed config fetch
  const drafts = new Map(); // draftId -> an order waiting for the customer to confirm the Roblox account (never persisted)
  const submitting = new Set(); // `${guildId}:${userId}` with an order submission or lookup running right now

  return {
    discord, shops, tickets, missing, features, drafts, submitting,
    setDiscordState(state, error) {
      discord.state = state;
      discord.connected = state === 'ready';
      if (state === 'ready') discord.lastReadyAt = now();
      if (['disconnected', 'reconnecting', 'error'].includes(state)) discord.lastDisconnectAt = now();
      if (error) discord.lastError = String(error.message ?? error).slice(0, 200);
    },
    /** true if this interaction id was already handled (Discord can redeliver) */
    isDuplicate(id) {
      const t = now();
      for (const [k, exp] of seen) { if (exp > t) break; seen.delete(k); }
      if (seen.has(id)) return true;
      seen.set(id, t + 5 * 60_000);
      return false;
    },
    /** true if the user is still inside the cooldown; otherwise starts one */
    cooldown(guildId, userId, ms = 5000) {
      const key = `${guildId}:${userId}`;
      const t = now();
      if (cooldowns.size > 5000) for (const [k, exp] of cooldowns) if (exp <= t) cooldowns.delete(k);
      if ((cooldowns.get(key) ?? 0) > t) return true;
      cooldowns.set(key, t + ms);
      return false;
    },
    openTicketsOf(guildId, userId) {
      return [...tickets.values()].filter((t) => t.guildId === guildId && t.customerId === userId && t.status !== TICKET_STATUS.CLOSED);
    },
    status() {
      return { ...discord, uptimeSeconds: Math.round((now() - discord.startedAt) / 1000) };
    },
  };
}
