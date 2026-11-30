// Server-level operations: setup (private channels), config sync, panel publishing and QR codes.
import { HttpError } from '../../shared/http.js';
import { isSnowflake, validateShopConfig } from '../../shared/validation.js';

const CATEGORY_NAME = 'RoShop Orders';
const PAYMENT_CHANNEL_NAME = 'roshop-payment-config';
const MAX_QR_BYTES = 8 * 1024 * 1024;
// Permission overwrites carry an explicit type so discord.js never has to look the id up in a cache.
export const OVERWRITE = Object.freeze({ role: 0, member: 1 });
const EXT_BY_TYPE = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

export function createGuildService({ client, djs, runtime, ui, logger, fetchImpl = globalThis.fetch, stepTimeoutMs = 30_000 }) {
  const P = djs.PermissionFlagsBits;
  const T = djs.ChannelType;
  const BOT_ALLOW = [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.ManageChannels];

  // Codes that will never succeed on a retry (bad request shape, server limits). Everything else unknown is retried.
  const NEVER_RETRY = new Set([50035, 30013, 30005, 50024, 10003, 10004]);
  const detailOf = (e) => {
    const text = String(e?.rawError?.message ?? e?.message ?? 'unknown error').replace(/\s+/g, ' ').slice(0, 160);
    return e?.code ? `${text} (Discord code ${e.code})` : e?.status ? `${text} (HTTP ${e.status})` : text;
  };

  /** Where a Discord REST failure happened, for the logs and the message (never contains tokens or request bodies). */
  const pathOf = (e) => (typeof e?.url === 'string' ? e.url.replace(/^https?:\/\/[^/]+/, '').replace(/\/webhooks\/\d+\/[\w-]+/, '/webhooks/<redacted>') : undefined);

  /** Turn whatever Discord (or a stalled request) threw into an error the dashboard can show, saying what was being done. */
  const explain = (e, doing = 'talking to Discord') => {
    if (e instanceof HttpError) return e;
    if (e?.code === 50013 || e?.code === 50001) {
      // Log what Discord actually said. 50013 (Missing Permissions) and 50001 (Missing Access) are different problems, and
      // neither proves a permission is unticked: a role-hierarchy limit or an overwrite on one channel gives the same code.
      logger.error('discord denied a bot request', { doing, code: e.code, status: e.status, method: e.method, path: pathOf(e), discordMessage: e?.rawError?.message ?? e?.message });
      const where = `while ${doing}: ${detailOf(e)}${e.method && pathOf(e) ? ` [${e.method} ${pathOf(e)}]` : ''}`;
      return e.code === 50001
        ? new HttpError(403, 'missing_access', `Discord says the bot cannot see or reach something it needs ${where}. Check the bot's access to this server, category and channels.`)
        : new HttpError(403, 'missing_permissions', `Discord refused a bot action ${where}. The bot needs Manage Channels, Manage Roles, View Channels, Send Messages, Embed Links, Attach Files and Read Message History, and its role must sit above anything it changes.`);
    }
    if (e?.status === 429) return e; // the queue worker turns this into a timed retry
    if (NEVER_RETRY.has(e?.code)) return new HttpError(400, 'discord_rejected', `Discord refused the request while ${doing}: ${detailOf(e)}`);
    logger.error('discord operation failed', { doing, code: e?.code, status: e?.status, method: e?.method, path: pathOf(e), error: e });
    return new HttpError(502, 'discord_error', `Discord returned an error while ${doing}: ${detailOf(e)}`);
  };
  const wrap = async (fn, doing) => {
    try { return await fn(); } catch (e) { throw explain(e, doing); }
  };

  /** Give one Discord call a deadline so a stalled request surfaces as a clear, retryable error instead of hanging. */
  function within(doing, work, ms = stepTimeoutMs) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new HttpError(504, 'discord_timeout', `Discord did not answer while ${doing}. This is usually a temporary Discord rate limit, so the bot will try again.`)), ms);
    });
    return Promise.race([Promise.resolve(work), deadline]).finally(() => clearTimeout(timer));
  }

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
    let doing = 'reading the server';
    try {
      const guild = guildOf(guildId);
      logger.info('setup: reading channels', { guildId });
      await within(doing, guild.channels.fetch());
      const find = (type, name) => [...guild.channels.cache.values()].find((c) => c.type === type && c.name === name);
      let category = find(T.GuildCategory, CATEGORY_NAME.toLowerCase()) ?? find(T.GuildCategory, CATEGORY_NAME);
      if (!category) {
        doing = 'creating the "RoShop Orders" category';
        logger.info('setup: creating category', { guildId });
        category = await within(doing, guild.channels.create({ name: CATEGORY_NAME, type: T.GuildCategory, permissionOverwrites: privateOverwrites(guild, [], { staffCanSend: false }), reason: 'RoShop setup' }));
      }
      let payment = find(T.GuildText, PAYMENT_CHANNEL_NAME);
      if (!payment) {
        doing = 'creating the payment configuration channel';
        logger.info('setup: creating payment channel', { guildId });
        payment = await within(doing, guild.channels.create({
          name: PAYMENT_CHANNEL_NAME, type: T.GuildText, parent: category.id, topic: 'Private RoShop payment configuration. Managed by the bot.',
          permissionOverwrites: privateOverwrites(guild, [], { staffCanSend: false }), reason: 'RoShop setup',
        }));
        doing = 'posting the welcome message in the payment channel';
        await within(doing, payment.send({
          content: 'This private channel is managed by RoShop. Payment QR codes you add with `/roshop-qr` are stored here as bot messages. Please do not delete them, or customers will not see the QR code.',
          allowedMentions: { parse: [] },
        }));
      }
      logger.info('setup: channels ready', { guildId });
      return { categoryId: category.id, paymentChannelId: payment.id };
    } catch (e) {
      throw explain(e, doing);
    }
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
    return wrap(() => publishPanel(guild, config, channelId ?? config.panel?.channelId), 'publishing the shop panel');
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
