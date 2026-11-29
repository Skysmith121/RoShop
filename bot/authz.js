// Re-authorises the PERSON who asked for a queued task, using CURRENT information, at the moment the bot
// runs it (not when the dashboard queued it). Anything uncertain fails closed.
import { scopesFor } from '../shared/rbac.js';
import { TaskError } from './taskError.js';

export function createRequesterAuthorizer({ client, dashboard, runtime, logger }) {
  /**
   * ownerOnly: only the current server owner. scope: a scope the requester must hold now.
   * needConfig: load the shop config fresh from the dashboard (false for the first-time setup).
   * Returns { guild, config, isOwner } or throws a TaskError.
   */
  async function authorize({ guildId, userId, ownerOnly = false, scope = null, needConfig = true }) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) throw new TaskError('guild_not_found', 'The bot is not in this server.');
    const isOwner = guild.ownerId === userId;
    if (ownerOnly && !isOwner) throw new TaskError('not_authorized', 'Only the server owner can do this.');

    let config = null;
    if (needConfig) {
      try { config = await dashboard.fetchShop(guildId); } catch (e) {
        logger.warn('could not load the shop configuration to authorise a task', { error: e });
        throw new TaskError('dashboard_unavailable', 'Could not confirm permissions right now. Retrying.', { permanent: false });
      }
      if (!config) throw new TaskError('not_setup', 'This server has not been set up yet.');
      runtime.shops.set(guildId, config);
    }

    if (!isOwner && scope) {
      let roleIds;
      try {
        const member = await guild.members.fetch(userId); // a single-member REST lookup
        roleIds = [...member.roles.cache.keys()];
      } catch (e) {
        if (e?.code === 10007 || e?.code === 10013) throw new TaskError('not_authorized', 'The person who asked is no longer in this server.');
        throw new TaskError('member_lookup_failed', 'Could not confirm permissions right now. Retrying.', { permanent: false });
      }
      if (!scopesFor({ isOwner: false, roleIds, config }).has(scope)) throw new TaskError('not_authorized', 'You no longer have permission to do this.');
    }
    return { guild, config, isOwner };
  }

  return { authorize };
}
