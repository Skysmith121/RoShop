// Channel/role names published by the bot (display data for pickers) and the bot's heartbeat.
// Nothing here is ever used to decide who may do what.

export function createSnapshotStore(q, { now = () => new Date().toISOString() } = {}) {
  async function upsert({ guildId, botPresent, channels, roles }) {
    await q(
      `INSERT INTO guild_snapshots (guild_id, bot_present, channels, roles, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (guild_id) DO UPDATE SET bot_present = excluded.bot_present, channels = excluded.channels, roles = excluded.roles, updated_at = excluded.updated_at`,
      [guildId, botPresent ? 1 : 0, JSON.stringify(channels), JSON.stringify(roles), now()],
    );
  }

  async function get(guildId) {
    const { rows } = await q('SELECT bot_present, channels, roles, updated_at FROM guild_snapshots WHERE guild_id = ?1', [guildId]);
    const r = rows[0];
    return r ? { botPresent: Number(r.bot_present) === 1, channels: JSON.parse(r.channels), roles: JSON.parse(r.roles), updatedAt: r.updated_at } : null;
  }

  async function touchHeartbeat({ discordState = null, botVersion = null }) {
    await q(
      `INSERT INTO heartbeat (id, last_seen_at, discord_state, bot_version) VALUES (1, ?1, ?2, ?3)
       ON CONFLICT (id) DO UPDATE SET last_seen_at = excluded.last_seen_at, discord_state = excluded.discord_state, bot_version = excluded.bot_version`,
      [now(), discordState, botVersion],
    );
  }

  async function getHeartbeat() {
    const { rows } = await q('SELECT last_seen_at, discord_state, bot_version FROM heartbeat WHERE id = 1', []);
    const r = rows[0];
    return r ? { lastSeenAt: r.last_seen_at, discordState: r.discord_state ?? null, botVersion: r.bot_version ?? null } : null;
  }

  return { upsert, get, touchHeartbeat, getHeartbeat };
}
