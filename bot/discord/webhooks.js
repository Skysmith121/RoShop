// RoShop-managed notification webhook: find an existing one or create one, and remove it again.
//
// Duplicate safety: a webhook is "RoShop-managed" when it is an incoming webhook created by THIS bot
// application. Discovery reuses the oldest such webhook in the channel and only creates one when none
// exists, and the queue runs one webhook task per server at a time. A retry after a lost reply or a
// restart therefore finds the webhook it created earlier instead of making a second one.
// The token is returned to the caller in memory only; it is never logged and never persisted by the bot.
import { TaskError } from '../taskError.js';

const INCOMING = 1;
const HOOK_NAME = 'RoShop';

export function createWebhookService({ client, djs, authz, logger }) {
  const P = djs.PermissionFlagsBits;
  const T = djs.ChannelType;

  async function ensure({ guildId, channelId, requestedBy }) {
    const { guild } = await authz.authorize({ guildId, userId: requestedBy, scope: 'webhooks.manage' });
    const channel = guild.channels.cache.get(channelId);
    if (!channel || channel.type !== T.GuildText) throw new TaskError('bad_channel', 'Choose a text channel in this server.');
    const me = guild.members.me ?? (await guild.members.fetchMe());
    if (!channel.permissionsFor(me)?.has(P.ManageWebhooks)) throw new TaskError('missing_permissions', 'The bot needs the Manage Webhooks permission in that channel.');

    const hooks = [...(await channel.fetchWebhooks()).values()];
    const mine = hooks
      .filter((h) => (h.type ?? INCOMING) === INCOMING && h.applicationId === client.application.id && typeof h.token === 'string' && h.token)
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    let hook = mine[0];
    const reused = Boolean(hook);
    if (!hook) {
      hook = await channel.createWebhook({ name: HOOK_NAME, reason: 'RoShop notification webhook' });
      logger.info('webhook created', { guildId, channelId });
    }
    if (!hook.token) throw new TaskError('webhook_unusable', 'Discord did not return a usable webhook. Try again.', { permanent: false });
    const visible = channel.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel) === true;
    return {
      result: { channelId, reused, ...(visible ? { warning: 'channel_visible_to_everyone' } : {}) },
      secret: { webhookId: hook.id, token: hook.token, channelId },
    };
  }

  /** Deletes ONLY a webhook this bot created, and only the one the dashboard says it stored. */
  async function remove({ guildId, channelId, webhookId, requestedBy }) {
    const { guild } = await authz.authorize({ guildId, userId: requestedBy, scope: 'webhooks.manage' });
    let hook;
    try { hook = await client.fetchWebhook(webhookId); } catch (e) {
      if (e?.code === 10015) return { result: { alreadyGone: true } }; // already deleted: success
      throw e;
    }
    if (hook.applicationId !== client.application.id) throw new TaskError('not_managed', 'That webhook was not created by RoShop, so it was left alone.');
    if (hook.guildId !== guild.id || hook.channelId !== channelId) throw new TaskError('mismatch', 'That webhook does not belong to this server and channel.');
    await hook.delete('RoShop notification webhook removed');
    return { result: { alreadyGone: false } };
  }

  return { ensure, remove };
}
