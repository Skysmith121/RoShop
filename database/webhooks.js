// RoShop-managed notification webhooks (at most one per shop). The token is stored encrypted; the
// encrypted columns never leave the backend. Only `describe` output may be shown to the dashboard.

export function createWebhookStore(q, { now = () => new Date().toISOString() } = {}) {
  const fromRow = (r) => r && {
    guildId: r.guild_id, channelId: r.channel_id, webhookId: r.webhook_id, status: r.status,
    secret: { ciphertext: r.secret_ciphertext, iv: r.secret_iv, keyVersion: Number(r.key_version) },
    createdAt: r.created_at, updatedAt: r.updated_at,
  };

  /** Full row INCLUDING the encrypted secret. Backend use only. */
  async function getInternal(guildId) {
    const { rows } = await q('SELECT * FROM shop_webhooks WHERE guild_id = ?1', [guildId]);
    return fromRow(rows[0]);
  }

  /** Safe to show: no webhook id, no token, no URL. */
  async function describe(guildId) {
    const { rows } = await q('SELECT channel_id, status, updated_at FROM shop_webhooks WHERE guild_id = ?1', [guildId]);
    const r = rows[0];
    return r ? { configured: true, channelId: r.channel_id, status: r.status, updatedAt: r.updated_at } : { configured: false, channelId: null, status: null, updatedAt: null };
  }

  /** Idempotent: repeating the same ack stores the same row again. A new channel replaces the old webhook. */
  async function upsert({ guildId, channelId, webhookId, secret }) {
    const t = now();
    await q(
      `INSERT INTO shop_webhooks (guild_id, channel_id, webhook_id, secret_ciphertext, secret_iv, key_version, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', ?7, ?7)
       ON CONFLICT (guild_id) DO UPDATE SET channel_id = excluded.channel_id, webhook_id = excluded.webhook_id,
         secret_ciphertext = excluded.secret_ciphertext, secret_iv = excluded.secret_iv, key_version = excluded.key_version,
         status = 'active', updated_at = excluded.updated_at`,
      [guildId, channelId, webhookId, secret.ciphertext, secret.iv, secret.keyVersion, t],
    );
  }

  async function markStale(guildId, webhookId) {
    const { changes } = await q("UPDATE shop_webhooks SET status = 'stale', updated_at = ?3 WHERE guild_id = ?1 AND webhook_id = ?2", [guildId, webhookId, now()]);
    return changes === 1;
  }

  /** Remove the stored credential. Only matches the exact webhook that was removed in Discord. */
  async function remove(guildId, webhookId) {
    const { changes } = await q('DELETE FROM shop_webhooks WHERE guild_id = ?1 AND webhook_id = ?2', [guildId, webhookId]);
    return changes === 1;
  }

  return { getInternal, describe, upsert, markStale, remove };
}
