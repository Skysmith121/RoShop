// Channel/role names published by the bot (display data for pickers) and the bot's heartbeat.
// Nothing here is ever used to decide who may do what.

// A cached copy is considered stale after this long and is re-read from Discord the next time it is needed.
export const SNAPSHOT_TTL_MS = 10 * 60_000;

export function createSnapshotStore(q, { now = () => new Date().toISOString() } = {}) {
  async function upsert({ guildId, botPresent, channels, roles, ownerId = null, ttlMs = SNAPSHOT_TTL_MS }) {
    const at = now();
    await q(
      `INSERT INTO guild_snapshots (guild_id, bot_present, owner_id, channels, roles, updated_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT (guild_id) DO UPDATE SET bot_present = excluded.bot_present, owner_id = COALESCE(excluded.owner_id, guild_snapshots.owner_id), channels = excluded.channels, roles = excluded.roles, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
      [guildId, botPresent ? 1 : 0, ownerId, JSON.stringify(channels), JSON.stringify(roles), at, new Date(Date.parse(at) + ttlMs).toISOString()],
    );
  }

  async function get(guildId) {
    const { rows } = await q('SELECT bot_present, channels, roles, updated_at, expires_at FROM guild_snapshots WHERE guild_id = ?1', [guildId]);
    const r = rows[0];
    return r ? { botPresent: Number(r.bot_present) === 1, channels: JSON.parse(r.channels), roles: JSON.parse(r.roles), updatedAt: r.updated_at, expiresAt: r.expires_at } : null;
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
