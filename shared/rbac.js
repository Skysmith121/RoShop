// Permission model. Pure functions, no Discord or database code.
// Rules: the server owner holds every scope; a role holds exactly the scopes the owner granted it;
// ticket-staff roles carry only `tickets.manage`; Discord's Administrator permission grants nothing.

import { MAX_RBAC_GRANTS, SCOPES } from './constants.js';

const ALL = new Set(SCOPES);
export const isScope = (v) => typeof v === 'string' && ALL.has(v);

export function emptyRbac() { return { grants: [] }; }

/** Normalise a stored rbac value, dropping anything malformed (fail closed). */
export function normalizeRbac(value) {
  const grants = [];
  const seen = new Set();
  for (const g of Array.isArray(value?.grants) ? value.grants : []) {
    if (!g || typeof g.roleId !== 'string' || seen.has(g.roleId)) continue;
    const scopes = [...new Set((Array.isArray(g.scopes) ? g.scopes : []).filter(isScope))];
    if (scopes.length === 0) continue;
    seen.add(g.roleId);
    grants.push({ roleId: g.roleId, scopes });
  }
  return { grants: grants.slice(0, MAX_RBAC_GRANTS) };
}

/** The set of scopes a person holds in a server right now. */
export function scopesFor({ isOwner, roleIds = [], config }) {
  if (isOwner) return new Set(SCOPES);
  const held = new Set();
  const roles = new Set(roleIds);
  for (const g of normalizeRbac(config?.rbac).grants) if (roles.has(g.roleId)) g.scopes.forEach((s) => held.add(s));
  if ((config?.ticket?.staffRoleIds ?? []).some((id) => roles.has(id))) held.add('tickets.manage');
  return held;
}

export const hasAny = (held, required) => required.some((s) => held.has(s));
