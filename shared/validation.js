import { IN_GAME_PURCHASES_DEFAULTS, MAX_GAMES, normalizeGame, normalizeInGamePurchases } from './inGamePurchases.js';
import { EVENT_TYPES, FIELD_TYPES, LIMITS, MAX_RBAC_GRANTS, OUTCOMES, SCOPES, TASK_TYPES } from './constants.js';
import { emptyRbac, normalizeRbac } from './rbac.js';
import { ITEM_ID_RE, REFERENCE_ID_RE, SNOWFLAKE_RE, newItemId } from './ids.js';

export const isSnowflake = (v) => typeof v === 'string' && SNOWFLAKE_RE.test(v);

const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/** Trim and strip control/invisible characters. Returns null when the value is not a string. */
export function cleanText(value, { multiline = false } = {}) {
  if (typeof value !== 'string') return null;
  const controls = multiline ? /[\u0000-\u0009\u000B-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g;
  return value.normalize('NFC').replace(controls, '').replace(INVISIBLE, '').trim();
}

/** Accepts ISO-8601 UTC timestamps and returns the canonical `...sss Z` form, or null. */
export function normalizeIsoTimestamp(value) {
  if (typeof value !== 'string') return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const asInt = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : null);

// ---------------------------------------------------------------- shop configuration

export function createDefaultConfig({ shopName, description = '', categoryId = null, paymentChannelId = null }) {
  return {
    version: 1,
    shopName,
    description,
    ticket: { categoryId, paymentChannelId, staffRoleIds: [], maxOpenPerUser: 1, closeAction: 'delete', closeDelaySeconds: 30 },
    panel: null,
    rbac: emptyRbac(),
    inGamePurchases: { ...IN_GAME_PURCHASES_DEFAULTS, games: [] },
    notifications: { events: { orderCreated: false, transactionResolved: false } },
    services: [
      {
        id: 'robux_plus',
        name: 'Robux via Plus',
        description: 'Seller-defined service. Delivery is handled manually by the seller.',
        priceText: '',
        enabled: true,
        fields: [
          { id: 'roblox_username', label: 'Roblox Username', type: 'roblox_username', required: true, style: 'short', placeholder: 'YourUsername' },
          { id: 'display_name', label: 'Display Name', type: 'text', required: true, style: 'short', max: 50, placeholder: '' },
          { id: 'amount', label: 'Amount of Robux', type: 'integer', required: true, style: 'short', min: 1, max: 10000000, placeholder: '1000' },
          { id: 'price', label: 'Price', type: 'decimal', required: true, style: 'short', min: 1, max: 1000000, placeholder: '350' },
          { id: 'remarks', label: 'Additional Remarks', type: 'text', required: false, style: 'paragraph', max: 500, placeholder: '' },
        ],
      },
    ],
    paymentMethods: [],
  };
}

/**
 * Validate and normalise a shop configuration coming from the dashboard.
 * Server-managed values (channel/category IDs, panel message, QR message references) are always
 * carried over from `previous` and can never be set by the client.
 */
export function validateShopConfig(input, previous = null) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: [{ path: '', message: 'Configuration must be an object.' }] };
  }
  const prev = previous ?? {};
  const out = { version: 1 };

  const shopName = cleanText(input.shopName);
  if (!shopName || shopName.length > LIMITS.shopName) err('shopName', `Shop name is required (max ${LIMITS.shopName} characters).`);
  out.shopName = shopName ?? '';
  const description = input.description === undefined ? '' : cleanText(input.description, { multiline: true });
  if (description === null || description.length > LIMITS.shopDescription) err('description', `Description must be at most ${LIMITS.shopDescription} characters.`);
  out.description = description ?? '';

  // ---- ticket settings
  const t = input.ticket && typeof input.ticket === 'object' ? input.ticket : {};
  const roles = Array.isArray(t.staffRoleIds) ? t.staffRoleIds : [];
  if (roles.length > LIMITS.staffRoles || !roles.every(isSnowflake) || new Set(roles).size !== roles.length) {
    err('ticket.staffRoleIds', `Staff roles must be unique Discord role IDs (max ${LIMITS.staffRoles}).`);
  }
  const maxOpen = asInt(t.maxOpenPerUser ?? prev.ticket?.maxOpenPerUser ?? 1, 1, LIMITS.maxOpenTicketsPerUser);
  if (maxOpen === null) err('ticket.maxOpenPerUser', `Open tickets per customer must be 1-${LIMITS.maxOpenTicketsPerUser}.`);
  const closeAction = t.closeAction ?? prev.ticket?.closeAction ?? 'delete';
  if (!['delete', 'lock'].includes(closeAction)) err('ticket.closeAction', 'Close action must be "delete" or "lock".');
  const delay = asInt(t.closeDelaySeconds ?? prev.ticket?.closeDelaySeconds ?? 30, 0, LIMITS.closeDelaySeconds);
  if (delay === null) err('ticket.closeDelaySeconds', `Close delay must be 0-${LIMITS.closeDelaySeconds} seconds.`);
  out.ticket = {
    categoryId: prev.ticket?.categoryId ?? null,
    paymentChannelId: prev.ticket?.paymentChannelId ?? null,
    staffRoleIds: roles.every(isSnowflake) ? [...roles] : [],
    maxOpenPerUser: maxOpen ?? 1,
    closeAction,
    closeDelaySeconds: delay ?? 30,
  };
  out.panel = prev.panel ?? null;
  out.rbac = normalizeRbac(prev.rbac); // server-managed: only the owner's Access endpoint can change it

  // ---- notification events (the webhook itself is managed separately)
  const ev = input.notifications?.events ?? {};
  const prevEv = prev.notifications?.events ?? {};
  const flag = (key) => {
    const v = ev[key] === undefined ? prevEv[key] : ev[key];
    if (v !== undefined && typeof v !== 'boolean') { err(`notifications.events.${key}`, 'Must be true or false.'); return false; }
    return v === true;
  };
  out.notifications = { events: { orderCreated: flag('orderCreated'), transactionResolved: flag('transactionResolved') } };

  // ---- in-game purchases (the Gamepass Price Calculator's settings). A missing key keeps what is saved, so older clients are safe.
  {
    const base = normalizeInGamePurchases(prev.inGamePurchases);
    const raw = input.inGamePurchases;
    if (raw === undefined) out.inGamePurchases = base;
    else if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { err('inGamePurchases', 'In-game purchase settings must be an object.'); out.inGamePurchases = base; } else {
      const bool = (key) => { if (raw[key] === undefined) return base[key]; if (typeof raw[key] !== 'boolean') { err(`inGamePurchases.${key}`, 'Must be true or false.'); return base[key]; } return raw[key]; };
      let rate = base.pricePerRobux;
      if (raw.pricePerRobux !== undefined) {
        const v = raw.pricePerRobux;
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) rate = v === 0 ? 0 : v; // no upper limit: the seller chooses the rate
        else err('inGamePurchases.pricePerRobux', 'Price per Robux must be a number that is 0 or more.');
      }
      // In-Game Gifting games: automatically fetched and hand-typed games are stored in exactly the same shape.
      let games = base.games;
      if (raw.games !== undefined) {
        games = [];
        if (!Array.isArray(raw.games)) err('inGamePurchases.games', 'Games must be a list.');
        else {
          if (raw.games.length > MAX_GAMES) err('inGamePurchases.games', `At most ${MAX_GAMES} games.`);
          const ids = new Set(); const places = new Set();
          raw.games.slice(0, MAX_GAMES).forEach((g, i) => {
            const p = `inGamePurchases.games[${i}]`;
            const r = normalizeGame(g, { makeId: () => newItemId('game') });
            if (!r.ok) { for (const e of r.errors) err(e.field ? `${p}.${e.field}` : p, e.message); return; }
            if (ids.has(r.value.id)) return err(`${p}.id`, 'Duplicate game ID.');
            if (r.value.placeId && places.has(r.value.placeId)) return err(`${p}.placeId`, 'This game was already added.');
            ids.add(r.value.id); if (r.value.placeId) places.add(r.value.placeId);
            games.push(r.value);
          });
        }
      }
      out.inGamePurchases = { enabled: bool('enabled'), pricePerRobux: rate, showRegionalPricingDisclaimer: bool('showRegionalPricingDisclaimer'), requireStaffPriceConfirmation: bool('requireStaffPriceConfirmation'), allowCustomGame: bool('allowCustomGame'), games };
    }
  }

  // ---- services
  const services = Array.isArray(input.services) ? input.services : null;
  if (!services) err('services', 'Services must be a list.');
  out.services = [];
  const serviceIds = new Set();
  (services ?? []).slice(0, LIMITS.services + 1).forEach((s, i) => {
    const p = `services[${i}]`;
    if (!s || typeof s !== 'object') return err(p, 'Invalid service.');
    let id = s.id ?? newItemId('svc');
    if (typeof id !== 'string' || !ITEM_ID_RE.test(id)) { err(`${p}.id`, 'Invalid service ID.'); id = newItemId('svc'); }
    if (serviceIds.has(id)) err(`${p}.id`, 'Duplicate service ID.');
    serviceIds.add(id);
    const name = cleanText(s.name);
    if (!name || name.length > LIMITS.serviceName) err(`${p}.name`, `Service name is required (max ${LIMITS.serviceName} characters).`);
    const desc = s.description === undefined ? '' : cleanText(s.description, { multiline: true });
    if (desc === null || desc.length > LIMITS.serviceDescription) err(`${p}.description`, `Description must be at most ${LIMITS.serviceDescription} characters.`);
    const price = s.priceText === undefined ? '' : cleanText(s.priceText);
    if (price === null || price.length > LIMITS.servicePrice) err(`${p}.priceText`, `Price text must be at most ${LIMITS.servicePrice} characters.`);
    if (typeof s.enabled !== 'boolean') err(`${p}.enabled`, 'Enabled must be true or false.');

    const fields = Array.isArray(s.fields) ? s.fields : null;
    if (!fields || fields.length < 1 || fields.length > LIMITS.fieldsPerService) {
      err(`${p}.fields`, `Each service needs 1-${LIMITS.fieldsPerService} order fields.`);
    }
    const outFields = [];
    const fieldIds = new Set();
    (fields ?? []).slice(0, LIMITS.fieldsPerService).forEach((f, j) => {
      const fp = `${p}.fields[${j}]`;
      if (!f || typeof f !== 'object') return err(fp, 'Invalid field.');
      let fid = f.id ?? newItemId('fld');
      if (typeof fid !== 'string' || !ITEM_ID_RE.test(fid)) { err(`${fp}.id`, 'Invalid field ID.'); fid = newItemId('fld'); }
      if (fieldIds.has(fid)) err(`${fp}.id`, 'Duplicate field ID.');
      fieldIds.add(fid);
      const label = cleanText(f.label);
      if (!label || label.length > LIMITS.fieldLabel) err(`${fp}.label`, `Field label is required (max ${LIMITS.fieldLabel} characters).`);
      if (!FIELD_TYPES.includes(f.type)) err(`${fp}.type`, `Field type must be one of: ${FIELD_TYPES.join(', ')}.`);
      const style = f.style ?? 'short';
      if (!['short', 'paragraph'].includes(style) || (style === 'paragraph' && f.type !== 'text')) err(`${fp}.style`, 'Only text fields can be paragraph style.');
      if (typeof f.required !== 'boolean') err(`${fp}.required`, 'Required must be true or false.');
      const placeholder = f.placeholder === undefined ? '' : cleanText(f.placeholder);
      if (placeholder === null || placeholder.length > LIMITS.fieldPlaceholder) err(`${fp}.placeholder`, `Placeholder must be at most ${LIMITS.fieldPlaceholder} characters.`);
      const field = { id: fid, label: label ?? '', type: f.type, required: f.required === true, style, placeholder: placeholder ?? '' };
      for (const key of ['min', 'max']) {
        if (f[key] === undefined || f[key] === null || f[key] === '') continue;
        const limit = f.type === 'text' ? 4000 : 1e12;
        if (typeof f[key] !== 'number' || !Number.isFinite(f[key]) || f[key] < 0 || f[key] > limit) err(`${fp}.${key}`, `${key} must be a number between 0 and ${limit}.`);
        else field[key] = f[key];
      }
      if (field.min !== undefined && field.max !== undefined && field.min > field.max) err(fp, 'Minimum cannot be greater than maximum.');
      outFields.push(field);
    });
    out.services.push({ id, name: name ?? '', description: desc ?? '', priceText: price ?? '', enabled: s.enabled === true, fields: outFields });
  });
  if (services && services.length > LIMITS.services) err('services', `At most ${LIMITS.services} services.`);

  // ---- payment methods (QR references are server-managed)
  const methods = input.paymentMethods === undefined ? [] : input.paymentMethods;
  if (!Array.isArray(methods) || methods.length > LIMITS.paymentMethods) err('paymentMethods', `At most ${LIMITS.paymentMethods} payment methods.`);
  const prevById = new Map((prev.paymentMethods ?? []).map((m) => [m.id, m]));
  out.paymentMethods = [];
  const methodIds = new Set();
  (Array.isArray(methods) ? methods : []).slice(0, LIMITS.paymentMethods).forEach((m, i) => {
    const p = `paymentMethods[${i}]`;
    if (!m || typeof m !== 'object') return err(p, 'Invalid payment method.');
    let id = m.id ?? newItemId('pm');
    if (typeof id !== 'string' || !ITEM_ID_RE.test(id)) { err(`${p}.id`, 'Invalid payment method ID.'); id = newItemId('pm'); }
    if (methodIds.has(id)) err(`${p}.id`, 'Duplicate payment method ID.');
    methodIds.add(id);
    const label = cleanText(m.label);
    if (!label || label.length > LIMITS.paymentLabel) err(`${p}.label`, `Label is required (max ${LIMITS.paymentLabel} characters).`);
    const instructions = m.instructions === undefined ? '' : cleanText(m.instructions, { multiline: true });
    if (instructions === null || instructions.length > LIMITS.paymentInstructions) err(`${p}.instructions`, `Instructions must be at most ${LIMITS.paymentInstructions} characters.`);
    if (typeof m.enabled !== 'boolean') err(`${p}.enabled`, 'Enabled must be true or false.');
    out.paymentMethods.push({ id, label: label ?? '', instructions: instructions ?? '', enabled: m.enabled === true, qr: prevById.get(id)?.qr ?? null });
  });

  // Saved Shop Templates are never set through the shop configuration: they are carried over untouched (see shared/shopTemplates.js).
  if (Array.isArray(prev.shopTemplates) && prev.shopTemplates.length) out.shopTemplates = prev.shopTemplates;
  return { ok: errors.length === 0, value: out, errors };
}

// ---------------------------------------------------------------- customer orders

/**
 * Validate the customer's modal answers against the service's field definitions.
 * Unknown keys are ignored; missing ones are treated as empty.
 */
export function validateOrder(service, raw) {
  const errors = {};
  const values = [];
  const source = raw && typeof raw === 'object' ? raw : {};
  for (const field of service.fields) {
    const given = cleanText(typeof source[field.id] === 'string' ? source[field.id] : '', { multiline: field.style === 'paragraph' }) ?? '';
    if (given === '') {
      if (field.required) errors[field.id] = `${field.label} is required.`;
      else values.push({ id: field.id, label: field.label, value: '' });
      continue;
    }
    let value = given;
    if (field.type === 'integer' || field.type === 'decimal') {
      value = given.replace(/[,\s]/g, '');
      const ok = field.type === 'integer' ? /^\d{1,12}$/.test(value) : /^\d{1,9}(\.\d{1,2})?$/.test(value);
      if (!ok) { errors[field.id] = `${field.label} must be a ${field.type === 'integer' ? 'whole number' : 'number'} (digits only).`; continue; }
      const n = Number(value);
      if (field.min !== undefined && n < field.min) { errors[field.id] = `${field.label} must be at least ${field.min}.`; continue; }
      if (field.max !== undefined && n > field.max) { errors[field.id] = `${field.label} must be at most ${field.max}.`; continue; }
    } else if (field.type === 'roblox_username') {
      if (!/^[A-Za-z0-9_]{3,35}$/.test(given)) { errors[field.id] = `${field.label} must be 3-35 letters, numbers or underscores.`; continue; }
    } else {
      const min = field.min ?? 0;
      const max = field.max ?? (field.style === 'paragraph' ? 1000 : 200);
      if (given.length < min) { errors[field.id] = `${field.label} must be at least ${min} characters.`; continue; }
      if (given.length > max) { errors[field.id] = `${field.label} must be at most ${max} characters.`; continue; }
    }
    values.push({ id: field.id, label: field.label, value });
  }
  return { ok: Object.keys(errors).length === 0, values, errors };
}

// ---------------------------------------------------------------- internal API payloads

export function validateTransactionPayload(body) {
  const errors = [];
  if (!isSnowflake(body.guildId)) errors.push('guildId');
  if (typeof body.referenceId !== 'string' || !REFERENCE_ID_RE.test(body.referenceId)) errors.push('referenceId');
  if (!OUTCOMES.includes(body.outcome)) errors.push('outcome');
  const processedAt = normalizeIsoTimestamp(body.processedAt);
  if (!processedAt) errors.push('processedAt');
  else if (Date.parse(processedAt) > Date.now() + 5 * 60 * 1000) errors.push('processedAt');
  if (body.force !== undefined && typeof body.force !== 'boolean') errors.push('force');
  return errors.length
    ? { ok: false, errors }
    : { ok: true, value: { guildId: body.guildId, referenceId: body.referenceId, outcome: body.outcome, processedAt, force: body.force === true } };
}

// ---------------------------------------------------------------- access control (owner-managed)

/** Validate the owner's role grants. knownRoleIds (optional) rejects roles that do not exist. */
export function validateRbacInput(input, { knownRoleIds = null } = {}) {
  const errors = [];
  const grantsIn = Array.isArray(input?.grants) ? input.grants : null;
  if (!grantsIn) return { ok: false, errors: [{ path: 'grants', message: 'Grants must be a list.' }] };
  if (grantsIn.length > MAX_RBAC_GRANTS) errors.push({ path: 'grants', message: `At most ${MAX_RBAC_GRANTS} roles can be granted access.` });
  const seen = new Set();
  const grants = [];
  grantsIn.slice(0, MAX_RBAC_GRANTS).forEach((g, i) => {
    const p = `grants[${i}]`;
    if (!g || !isSnowflake(g.roleId)) return errors.push({ path: `${p}.roleId`, message: 'Choose a Discord role.' });
    if (seen.has(g.roleId)) return errors.push({ path: `${p}.roleId`, message: 'This role is listed twice.' });
    seen.add(g.roleId);
    if (knownRoleIds && !knownRoleIds.has(g.roleId)) errors.push({ path: `${p}.roleId`, message: 'This role does not exist in the server.' });
    const scopes = Array.isArray(g.scopes) ? g.scopes : [];
    if (scopes.length === 0 || !scopes.every((x) => SCOPES.includes(x)) || new Set(scopes).size !== scopes.length) {
      return errors.push({ path: `${p}.scopes`, message: 'Choose at least one valid permission.' });
    }
    grants.push({ roleId: g.roleId, scopes: [...scopes] });
  });
  return { ok: errors.length === 0, value: { grants }, errors };
}

// ---------------------------------------------------------------- bot task payloads
// Strict: exactly these keys, nothing else. Used when a task is created AND when the bot runs it.

const exact = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length === keys.length && keys.every((k) => k in obj);

export function validateTaskPayload(type, p) {
  const bad = (field) => ({ ok: false, error: field });
  if (!TASK_TYPES.includes(type)) return bad('type');
  switch (type) {
    case 'sync_shop':
    case 'refresh_guild_info':
      return exact(p, ['guildId']) && isSnowflake(p.guildId) ? { ok: true, value: { guildId: p.guildId } } : bad('payload');
    case 'setup_guild': {
      if (!exact(p, ['guildId', 'shopName', 'description', 'requestedBy'])) return bad('payload');
      const shopName = cleanText(p.shopName);
      const description = cleanText(p.description, { multiline: true });
      if (!isSnowflake(p.guildId) || !isSnowflake(p.requestedBy)) return bad('ids');
      if (!shopName || shopName.length > LIMITS.shopName) return bad('shopName');
      if (description === null || description.length > LIMITS.shopDescription) return bad('description');
      return { ok: true, value: { guildId: p.guildId, shopName, description, requestedBy: p.requestedBy } };
    }
    case 'publish_panel':
    case 'ensure_webhook':
      return exact(p, ['guildId', 'channelId', 'requestedBy']) && isSnowflake(p.guildId) && isSnowflake(p.channelId) && isSnowflake(p.requestedBy)
        ? { ok: true, value: { guildId: p.guildId, channelId: p.channelId, requestedBy: p.requestedBy } } : bad('payload');
    case 'remove_webhook':
      return exact(p, ['guildId', 'channelId', 'webhookId', 'requestedBy']) && ['guildId', 'channelId', 'webhookId', 'requestedBy'].every((k) => isSnowflake(p[k]))
        ? { ok: true, value: { guildId: p.guildId, channelId: p.channelId, webhookId: p.webhookId, requestedBy: p.requestedBy } } : bad('payload');
    default: return bad('type');
  }
}

/** Bot -> Worker: channel and role names for dashboard pickers (display data only). */
export function validateSnapshotPayload(body) {
  if (!body || typeof body !== 'object' || !isSnowflake(body.guildId) || typeof body.botPresent !== 'boolean') return { ok: false };
  const list = (items, withType) => {
    if (!Array.isArray(items) || items.length > 200) return null;
    const out = [];
    for (const it of items) {
      const name = cleanText(it?.name);
      if (!isSnowflake(it?.id) || !name || name.length > 100) return null;
      out.push(withType ? { id: it.id, name, type: 'text' } : { id: it.id, name });
    }
    return out;
  };
  const channels = list(body.channels ?? [], true);
  const roles = list(body.roles ?? [], false);
  return channels && roles ? { ok: true, value: { guildId: body.guildId, botPresent: body.botPresent, channels, roles } } : { ok: false };
}

/** Bot -> Worker shop events. Only IDs are accepted; the Worker looks up names itself. */
export function validateEventPayload(body) {
  if (!body || typeof body !== 'object' || !EVENT_TYPES.includes(body.type) || !isSnowflake(body.guildId)) return { ok: false };
  if (body.type === 'order_created') {
    return typeof body.serviceId === 'string' && ITEM_ID_RE.test(body.serviceId) && isSnowflake(body.channelId)
      ? { ok: true, value: { type: body.type, guildId: body.guildId, serviceId: body.serviceId, channelId: body.channelId } } : { ok: false };
  }
  return { ok: false };
}

export const WEBHOOK_TOKEN_RE = /^[A-Za-z0-9_-]{20,120}$/;
