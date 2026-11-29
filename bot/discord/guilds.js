// Server-level operations: setup (private channels), config sync, panel publishing and QR codes.
import { HttpError } from '../../shared/http.js';
import { isSnowflake, validateShopConfig } from '../../shared/validation.js';

const CATEGORY_NAME = 'RoShop Orders';
const PAYMENT_CHANNEL_NAME = 'roshop-payment-config';
const MAX_QR_BYTES = 8 * 1024 * 1024;
// Permission overwrites carry an explicit type so discord.js never has to look the id up in a cache.
export const OVERWRITE = Object.freeze({ role: 0, member: 1 });
const EXT_BY_TYPE = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

export function createGuildService({ client, djs, runtime, ui, logger, fetchImpl = globalThis.fetch }) {
  const P = djs.PermissionFlagsBits;
  const T = djs.ChannelType;
  const BOT_ALLOW = [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.ManageChannels];

  /** Discord permission errors become a readable message for the dashboard. */
  const wrap = async (fn) => {
    try { return await fn(); } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e?.code === 50013 || e?.code === 50001) {
        throw new HttpError(403, 'missing_permissions', 'The bot is missing permissions. Give it Manage Channels, Manage Roles, View Channels, Send Messages, Embed Links, Attach Files and Read Message History.');
      }
      logger.error('discord operation failed', { error: e });
      throw new HttpError(502, 'discord_error', 'Discord rejected the request.');
    }
  };

  const guildOf = (guildId) => {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) throw new HttpError(404, 'guild_not_found', 'The bot is not in this server.');
    return guild;
  };

  function privateOverwrites(guild, staffRoleIds, { staffCanSend }) {
    return [
      { id: guild.id, type: OVERWRITE.role, deny: [P.ViewChannel] },
      { id: client.user.id, type: OVERWRITE.member, allow: BOT_ALLOW },
      ...staffRoleIds.map((id) => ({ id, type: OVERWRITE.role, allow: staffCanSend ? [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles] : [P.ViewChannel, P.ReadMessageHistory] })),
    ];
  }

  async function getGuildInfo(guildId) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) return { present: false, channels: [], roles: [] };
    const channels = [...guild.channels.cache.values()].filter((c) => c.type === T.GuildText).map((c) => ({ id: c.id, name: c.name, type: 'text' }));
    const roles = [...guild.roles.cache.values()].filter((r) => r.id !== guild.id && !r.managed).map((r) => ({ id: r.id, name: r.name }));
    const byName = (a, b) => a.name.localeCompare(b.name);
    return { present: true, channels: channels.sort(byName).slice(0, 200), roles: roles.sort(byName).slice(0, 200) };
  }

  /** Creates (or finds) the private orders category and payment configuration channel. Safe to repeat. */
  async function setupGuild(guildId) {
    return wrap(async () => {
      const guild = guildOf(guildId);
      await guild.channels.fetch();
      const find = (type, name) => [...guild.channels.cache.values()].find((c) => c.type === type && c.name === name);
      let category = find(T.GuildCategory, CATEGORY_NAME.toLowerCase()) ?? find(T.GuildCategory, CATEGORY_NAME);
      if (!category) {
        category = await guild.channels.create({ name: CATEGORY_NAME, type: T.GuildCategory, permissionOverwrites: privateOverwrites(guild, [], { staffCanSend: false }), reason: 'RoShop setup' });
      }
      let payment = find(T.GuildText, PAYMENT_CHANNEL_NAME);
      if (!payment) {
        payment = await guild.channels.create({
          name: PAYMENT_CHANNEL_NAME, type: T.GuildText, parent: category.id, topic: 'Private RoShop payment configuration. Managed by the bot.',
          permissionOverwrites: privateOverwrites(guild, [], { staffCanSend: false }), reason: 'RoShop setup',
        });
        await payment.send({
          content: 'This private channel is managed by RoShop. Payment QR codes you add with `/roshop-qr` are stored here as bot messages. Please do not delete them, or customers will not see the QR code.',
          allowedMentions: { parse: [] },
        });
      }
      return { categoryId: category.id, paymentChannelId: payment.id };
    });
  }

  async function applyStaffAccess(guild, config) {
    const channel = guild.channels.cache.get(config.ticket.paymentChannelId);
    if (!channel) return;
    await channel.permissionOverwrites.set(privateOverwrites(guild, config.ticket.staffRoleIds, { staffCanSend: false }));
  }

  /** Posts the shop panel, or edits the existing one in place. */
  /** The newest panel message this bot posted in the channel (it carries the order button or service menu). */
  async function findOwnPanel(channel) {
    const recent = await channel.messages.fetch({ limit: 50 }).catch(() => null);
    if (!recent) return null;
    const isPanel = (m) => m.author?.id === client.user.id && (m.components ?? []).some((row) => (row.components ?? []).some((c) => /^rs:(order|svc)/.test(c.customId ?? c.custom_id ?? '')));
    return [...recent.values()].filter(isPanel).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1))[0] ?? null;
  }

  async function publishPanel(guild, config, channelId) {
    const channel = guild.channels.cache.get(channelId);
    if (!channel || channel.type !== T.GuildText) throw new HttpError(400, 'bad_channel', 'Choose a text channel in this server.');
    const payload = ui.panelMessage(config);
    if (config.panel?.channelId === channelId && isSnowflake(config.panel.messageId)) {
      const existing = await channel.messages.fetch(config.panel.messageId).catch(() => null);
      if (existing && existing.author?.id === client.user.id) {
        await existing.edit(payload);
        return { channelId, messageId: existing.id };
      }
    }
    // The stored message id may be missing even though a panel was posted (the acknowledgement was lost, or the
    // bot restarted). Reuse the bot's own panel in this channel instead of posting a duplicate.
    const own = await findOwnPanel(channel);
    if (own) { await own.edit(payload); return { channelId, messageId: own.id }; }
    const sent = await channel.send(payload);
    return { channelId, messageId: sent.id };
  }

  /** Update the in-memory config, refresh staff access to the payment channel, optionally publish the panel. */
  async function syncShop(guildId, input, { publish = false, channelId } = {}) {
    const checked = validateShopConfig(input, input); // the bot re-checks the shape defensively
    if (!checked.ok) throw new HttpError(400, 'invalid_config', 'The configuration is not valid.');
    const config = checked.value; // server-managed values (channels, panel, QR references) are carried over from the input
    const guild = guildOf(guildId);
    runtime.shops.set(guildId, config);
    await applyStaffAccess(guild, config).catch((e) => logger.warn('could not update staff access', { error: e }));
    if (!publish) return { ok: true };
    return wrap(() => publishPanel(guild, config, channelId ?? config.panel?.channelId));
  }

  /** Download the QR image from the bot's own message in the private channel. Returns null if unavailable. */
  async function fetchQrFile(guild, qr) {
    if (!qr) return null;
    try {
      const channel = guild.channels.cache.get(qr.channelId) ?? (await guild.channels.fetch(qr.channelId));
      const message = await channel.messages.fetch(qr.messageId);
      const attachment = message.attachments.first();
      if (!attachment) return null;
      const res = await fetchImpl(attachment.url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length === 0 || buffer.length > MAX_QR_BYTES) return null;
      const ext = EXT_BY_TYPE[(res.headers.get('content-type') ?? attachment.contentType ?? '').split(';')[0]] ?? 'png';
      const name = `qr.${ext}`;
      return { name, attachment: new djs.AttachmentBuilder(buffer, { name }) };
    } catch (e) {
      logger.warn('could not load QR code', { error: e });
      return null;
    }
  }

  return { getGuildInfo, setupGuild, syncShop, publishPanel, fetchQrFile, applyStaffAccess, privateOverwrites };
}
