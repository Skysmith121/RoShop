// Shop Templates: reusable service setups (name, description, price text and order form) that an owner can browse, change,
// save as their own and apply to one Shop Panel slot. A template is only a *draft*: nothing here touches the bot. A template
// reaches the bot only when it is applied to a slot, as one ordinary shop configuration save (see applyToSlot and the Worker).
// Pure functions: no database, no Discord, no DOM.

import { ITEM_ID_RE, newItemId } from './ids.js';
import { createDefaultConfig, validateShopConfig } from './validation.js';

export const TEMPLATE_LIMITS = Object.freeze({ templates: 30, name: 60, note: 200, slots: 10 });

const field = (id, label, type, { required = true, style = 'short', placeholder = '', min, max } = {}) => ({
  id, label, type, required, style, placeholder, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }),
});
const USERNAME = () => field('roblox_username', 'Roblox Username', 'roblox_username', { placeholder: 'YourUsername' });
const REMARKS = () => field('remarks', 'Additional Remarks', 'text', { required: false, style: 'paragraph', max: 500 });
const deepFreeze = (v) => { if (v && typeof v === 'object') { Object.values(v).forEach(deepFreeze); Object.freeze(v); } return v; };

/** Ready-made templates, one per kind of service a shop usually sells. They ship with the app and are read-only. */
export const BUILT_IN_TEMPLATES = deepFreeze([
  { id: 'std_robux', builtIn: true, name: 'Robux Top-up', note: 'Sell Robux delivered to a Roblox account.',
    service: { name: 'Robux Top-up', description: 'Buy Robux for your Roblox account. Staff confirm the final price before you pay.', priceText: '', fields: [
      USERNAME(), field('amount', 'Amount of Robux', 'integer', { min: 1, max: 10000000, placeholder: '1000' }), REMARKS()] } },
  { id: 'std_gifting', builtIn: true, name: 'In-Game Gifting', note: 'Gift an item or gamepass inside a Roblox game. Prices follow your In-Game Purchases rate.',
    service: { name: 'In-Game Gifting', description: 'Gift an item or gamepass inside a Roblox game.', priceText: '', fields: [
      USERNAME(), field('game_name', 'Game Name', 'text', { max: 80 }), field('item_name', 'Item / Gamepass Name', 'text', { max: 100 }),
      field('amount', 'Amount of Robux', 'integer', { min: 1, max: 10000000, placeholder: '1000' }), REMARKS()] } },
  { id: 'std_gamepass', builtIn: true, name: 'Gamepass Purchase', note: 'The buyer sends the link of the gamepass to buy.',
    service: { name: 'Gamepass Purchase', description: 'We buy the gamepass for you. Send the link and its Robux price.', priceText: '', fields: [
      USERNAME(), field('gamepass_link', 'Gamepass Link', 'text', { max: 200, placeholder: 'https://www.roblox.com/game-pass/…' }),
      field('amount', 'Gamepass Price in Robux', 'integer', { min: 1, max: 10000000, placeholder: '500' }), REMARKS()] } },
  { id: 'std_limited', builtIn: true, name: 'Limited / UGC Item', note: 'Limited items and UGC from the Roblox catalog.',
    service: { name: 'Limited / UGC Item', description: 'Tell us which catalog item you want. Staff confirm availability and price.', priceText: '', fields: [
      USERNAME(), field('item_name', 'Item Name', 'text', { max: 100 }), field('item_link', 'Item Link', 'text', { required: false, max: 200, placeholder: 'https://www.roblox.com/catalog/…' }),
      field('offer', 'Your Budget', 'decimal', { required: false, min: 1, max: 1000000, placeholder: '350' }), REMARKS()] } },
  { id: 'std_premium', builtIn: true, name: 'Roblox Premium', note: 'Premium subscription plans.',
    service: { name: 'Roblox Premium', description: 'Roblox Premium for your account. Choose your plan.', priceText: '', fields: [
      USERNAME(), field('plan', 'Plan', 'text', { max: 60, placeholder: '450 / 1000 / 2200' }), REMARKS()] } },
  { id: 'std_custom', builtIn: true, name: 'Custom Order', note: 'A flexible form for anything else.',
    service: { name: 'Custom Order', description: 'Describe what you need and staff will get back to you.', priceText: '', fields: [
      USERNAME(), field('details', 'What do you need?', 'text', { style: 'paragraph', max: 500 }), field('budget', 'Budget (optional)', 'decimal', { required: false, min: 1, max: 1000000, placeholder: '350' })] } },
]);

const clean = (v) => (typeof v === 'string' ? v.normalize('NFC').replace(/[\u0000-\u0009\u000B-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').trim() : null);

/**
 * The service part of a template, checked with exactly the rules a shop's services follow (it is validated as a one-service shop
 * configuration, so the two can never drift apart). Returns { ok, value: { name, description, priceText, fields } } or { ok: false, errors }.
 * Service IDs and the enabled state are not part of a template: they belong to the slot it is applied to.
 */
export function validateTemplateService(service) {
  if (!service || typeof service !== 'object' || Array.isArray(service)) return { ok: false, errors: [{ path: 'service', message: 'Invalid service.' }] };
  const draft = createDefaultConfig({ shopName: 'Template check' });
  draft.services = [{ name: service.name, description: service.description, priceText: service.priceText, fields: service.fields, enabled: false }];
  const r = validateShopConfig(draft, null);
  if (!r.ok) return { ok: false, errors: r.errors.map((e) => ({ path: e.path.replace(/^services\[0\]/, 'service'), message: e.message })) };
  const { name, description, priceText, fields } = r.value.services[0];
  return { ok: true, value: { name, description, priceText, fields } };
}

/** A saved template: { id, name, note, service }. `id` is kept when given (an edit) and made otherwise (a new template). */
export function validateTemplate(raw, { id = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: [{ path: '', message: 'Invalid template.' }] };
  const errors = [];
  const name = clean(raw.name);
  if (!name || name.length > TEMPLATE_LIMITS.name) errors.push({ path: 'name', message: `Template name is required (max ${TEMPLATE_LIMITS.name} characters).` });
  const note = raw.note === undefined || raw.note === null ? '' : clean(raw.note);
  if (note === null || note.length > TEMPLATE_LIMITS.note) errors.push({ path: 'note', message: `Note must be at most ${TEMPLATE_LIMITS.note} characters.` });
  const svc = validateTemplateService(raw.service);
  if (!svc.ok) errors.push(...svc.errors);
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { id: id ?? newItemId('tpl'), name, note, service: svc.value } };
}

/**
 * A template name that is not taken (ignoring capitals): "Robux via Plus", then "Robux via Plus (2)", "(3)"... The base name is
 * trimmed first, so the numbered suffix always fits inside the length limit and is never clipped.
 */
export function uniqueTemplateName(name, taken) {
  const lower = new Set(taken.map((n) => String(n).toLowerCase()));
  const base = clean(name)?.slice(0, TEMPLATE_LIMITS.name).trimEnd() || 'Untitled template';
  if (!lower.has(base.toLowerCase())) return base;
  for (let n = 2; ; n += 1) {
    const suffix = ` (${n})`;
    const candidate = `${base.slice(0, TEMPLATE_LIMITS.name - suffix.length).trimEnd()}${suffix}`;
    if (!lower.has(candidate.toLowerCase())) return candidate;
  }
}

/** Stored templates as a clean list (invalid or duplicate entries dropped, capped). Never throws. */
export function normalizeTemplates(list) {
  if (!Array.isArray(list)) return [];
  const out = []; const ids = new Set();
  for (const raw of list) {
    if (!raw || typeof raw.id !== 'string' || !ITEM_ID_RE.test(raw.id) || ids.has(raw.id)) continue;
    const r = validateTemplate(raw, { id: raw.id });
    if (!r.ok) continue;
    ids.add(r.value.id); out.push(r.value);
    if (out.length >= TEMPLATE_LIMITS.templates) break;
  }
  return out;
}

/**
 * Put a service into ONE Shop Panel slot (1-10 = position in the services list) and change nothing else.
 *   - an occupied slot is replaced only when confirmReplace is true (it keeps its service ID, so open orders still find it);
 *   - an empty slot gets a new service, but only the next free one (the list has no gaps);
 *   - expectedServiceId is what the dashboard saw in that slot (null = empty): if the slot changed meanwhile, nothing is applied.
 * Returns { ok: true, services, slot, replaced, serviceId } with a new services list, or { ok: false, status, code, message }.
 */
export function applyToSlot(services, { slot, service, expectedServiceId = null, confirmReplace = false, enabled }) {
  const fail = (status, code, message) => ({ ok: false, status, code, message });
  if (!Number.isInteger(slot) || slot < 1 || slot > TEMPLATE_LIMITS.slots) return fail(400, 'bad_slot', `Choose a service slot from 1 to ${TEMPLATE_LIMITS.slots}.`);
  const i = slot - 1;
  if (i > services.length) return fail(409, 'slot_not_ready', `Service ${services.length + 1} is the next free slot. Fill the slots before it first.`);
  const current = services[i] ?? null;
  if ((current?.id ?? null) !== expectedServiceId) return fail(409, 'slot_changed', `Service ${slot} was changed by someone else. Reload and check it again.`);
  if (current && confirmReplace !== true) return fail(409, 'confirm_required', `Service ${slot} is in use. Confirm that you want to replace it.`);
  const next = {
    id: current?.id ?? newItemId('svc'), name: service.name, description: service.description, priceText: service.priceText,
    enabled: typeof enabled === 'boolean' ? enabled : (current?.enabled ?? false), fields: structuredClone(service.fields),
  };
  return { ok: true, services: current ? services.map((s, j) => (j === i ? next : s)) : [...services, next], slot, replaced: Boolean(current), serviceId: next.id };
}
