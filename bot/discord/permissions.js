// Who may do what in a ticket. Pure functions. The rules match the dashboard's RBAC:
//  - the server owner holds every scope
//  - a ticket-staff role carries ONLY `tickets.manage`
//  - any other scope must be granted by the owner to a role
//  - Discord's Administrator permission grants nothing
import { scopesFor } from '../../shared/rbac.js';

/** actor: { userId, roleIds: string[] }, guild: { ownerId }, config: shop config */
export const actorScopes = (actor, guild, config) => scopesFor({ isOwner: actor.userId === guild.ownerId, roleIds: actor.roleIds, config });

export const hasScope = (actor, guild, config, scope) => actorScopes(actor, guild, config).has(scope);

/** Anyone allowed to handle tickets. */
export const isStaff = (actor, guild, config) => hasScope(actor, guild, config, 'tickets.manage');

/**
 * A staff action on a ticket. A customer can never act on their own order, even when they also hold a
 * staff role. Only the server owner may, and only when the operator enabled ALLOW_OWNER_SELF_RESOLVE
 * (meant for testing with a single account).
 */
export function canActAsStaff(actor, guild, config, ticket, scope = 'tickets.manage', { allowOwnerSelfResolve = false } = {}) {
  if (!hasScope(actor, guild, config, scope)) return false;
  if (actor.userId !== ticket.customerId) return true;
  return allowOwnerSelfResolve && actor.userId === guild.ownerId;
}

export const isCustomer = (actor, ticket) => actor.userId === ticket.customerId;
