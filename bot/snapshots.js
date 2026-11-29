// Publishes channel/role NAMES and IDs to the dashboard for its pickers. Read-only: nothing here changes
// anything in Discord, and the data is never used for authorization.
const DEBOUNCE_MS = 5000;

export function createSnapshotPublisher({ client, djs, guilds, dashboard, logger, timers = { setTimeout, clearTimeout } }) {
  const pending = new Map(); // guildId -> timer

  async function publish(guildId) {
    const guild = client.guilds.cache.get(guildId);
    const info = guild ? await guilds.getGuildInfo(guildId) : { present: false, channels: [], roles: [] };
    await dashboard.publishSnapshot({ guildId, botPresent: Boolean(guild) && info.present, channels: info.channels, roles: info.roles });
  }

  /** Coalesce bursts of channel/role events into one upload. */
  function schedule(guildId) {
    if (pending.has(guildId)) return;
    const handle = timers.setTimeout(() => {
      pending.delete(guildId);
      publish(guildId).catch((e) => logger.warn('could not publish a server snapshot', { guildId, error: e }));
    }, DEBOUNCE_MS);
    handle.unref?.();
    pending.set(guildId, handle);
  }

  async function publishAll() {
    for (const guildId of client.guilds.cache.keys()) {
      await publish(guildId).catch((e) => logger.warn('could not publish a server snapshot', { guildId, error: e }));
    }
  }

  function attach() {
    const E = djs.Events;
    const byGuild = (x) => x?.guild?.id ?? x?.guildId;
    client.on(E.GuildCreate, (g) => schedule(g.id));
    client.on(E.GuildDelete, (g) => { if (g.available !== false) { // an outage is not a removal
      publish(g.id).catch((e) => logger.warn('could not publish a server snapshot', { guildId: g.id, error: e })); } });
    for (const ev of [E.ChannelCreate, E.ChannelDelete, E.RoleCreate, E.RoleDelete]) client.on(ev, (x) => { const id = byGuild(x); if (id) schedule(id); });
    client.on(E.ChannelUpdate, (_old, x) => { const id = byGuild(x); if (id) schedule(id); });
    client.on(E.RoleUpdate, (_old, x) => { const id = byGuild(x); if (id) schedule(id); });
  }

  function stop() { for (const h of pending.values()) timers.clearTimeout(h); pending.clear(); }

  return { publish, publishAll, schedule, attach, stop };
}
