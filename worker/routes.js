// Dashboard API (session required). Every route authorises against CURRENT Discord membership and the
// owner's stored role grants (see auth.forRequest().access). Anything uncertain fails closed.

import { evaluateBotStatus, evaluateEndpointStatus } from '../shared/botStatus.js';
import { BOT_PERMISSION_BITS, SCOPES, SCOPE_LABELS, TASK_POLICY } from '../shared/constants.js';
import { createRateLimiter } from '../shared/http.js';
import { ARCHIVE_ID_RE, ITEM_ID_RE } from '../shared/ids.js';
import { scopesFor } from '../shared/rbac.js';
import { applyToSlot, BUILT_IN_TEMPLATES, normalizeTemplates, TEMPLATE_LIMITS, uniqueTemplateName, validateTemplate, validateTemplateService } from '../shared/shopTemplates.js';
import { createDefaultConfig, isSnowflake, validateRbacInput, validateShopConfig, validateTaskPayload } from '../shared/validation.js';
import { HttpError } from './http.js';
import { createRobloxGameLookup } from './roblox.js';

const BOT_PERMISSIONS = Object.values(BOT_PERMISSION_BITS).reduce((a, b) => a | b, 0n).toString();
const ANY_SHELL = ['view', 'panel.publish', 'webhooks.manage', 'settings.edit'];
const MAX_EVALUATED_GUILDS = 40;
const BOT_ONLINE_MS = 90_000;

const need = (cond, status, code, message) => { if (!cond) throw new HttpError(status, code, message); };
const sameSet = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const iconUrl = (kind, id, hash) => (hash ? `https://cdn.discordapp.com/${kind}/${id}/${hash}.png?size=64` : null);
const summarizeBatch = (b) => b && { archiveId: b.archiveId, status: b.status, recordCount: b.recordCount, successfulCount: b.successfulCount, failedCount: b.failedCount, createdAt: b.createdAt };
/** Server-managed access settings are never sent to non-owner views. */
const publicConfig = (config) => { const { rbac, shopTemplates, ...rest } = config; return rest; }; // saved templates have their own routes

export function registerApiRoutes({ router, db, config, auth, notifier, logger, now, robloxFetch, refreshGuild = null, onTaskQueued = () => {} }) {
  // Once the Discord public key is set RoShop runs on HTTP Interactions: the status indicator reads the endpoint, not a bot heartbeat.
  const httpMode = Boolean(config.discordPublicKey);
  const endpointStatus = async () => evaluateEndpointStatus(await db.endpoint.get(), { configured: Boolean(config.discordPublicKey && config.discordToken) }, now());
  const testLimiter = createRateLimiter({ windowMs: 60_000, max: 3 });
  const robloxLimiter = createRateLimiter({ windowMs: 60_000, max: 20 });
  const robloxGames = createRobloxGameLookup({ fetchImpl: robloxFetch });
  const add = (method, pattern, handler) => router.add(method, pattern, handler);

  const inviteUrl = (guildId) => {
    const u = new URL('https://discord.com/oauth2/authorize');
    u.search = new URLSearchParams({ client_id: config.discordClientId, scope: 'bot applications.commands', permissions: BOT_PERMISSIONS, guild_id: guildId, disable_guild_select: 'true' }).toString();
    return u.toString();
  };

  const gid = (c) => { need(isSnowflake(c.params.guild), 400, 'bad_guild'); return c.params.guild; };

  /** Load the shop and authorise in one step. A person without access never learns whether the shop exists. */
  async function shopAccess(c, guildId, opts) {
    const shop = await db.getShop(guildId);
    if (!shop) { await c.az.access(guildId, { ownerOnly: true }); throw new HttpError(404, 'not_setup', 'This server has not been set up yet.'); }
    const { scopes } = await c.az.access(guildId, { ...opts, config: shop.config });
    return { shop, scopes };
  }

  /** Queue a task. The payload is validated with the same strict rules the bot applies when it runs it. */
  async function enqueue(type, guildId, payload) {
    const v = validateTaskPayload(type, payload);
    need(v.ok, 500, 'bad_task');
    const r = await db.tasks.enqueue({ guildId, type, payload: v.value });
    onTaskQueued();
    logger.info('task queued', { type, guildId, deduped: r.deduped });
    return r;
  }

  async function snapshotOrFail(guildId) {
    let snap = await db.snapshots.get(guildId);
    // The cached copy is read from Discord on demand: when it is missing or past its time, refresh it now (3 reads) instead of showing stale names.
    if (refreshGuild && (!snap || Date.parse(snap.expiresAt ?? '') <= now())) {
      await refreshGuild(guildId).catch((e) => logger.warn('could not refresh the server info', { guildId, error: e }));
      snap = await db.snapshots.get(guildId);
    }
    need(snap?.botPresent, 409, 'bot_not_in_guild', 'The bot is not in this server yet.');
    return snap;
  }

  // ------------------------------------------------------------------ the shared session
  // Is the one dashboard session still valid? Answers from the stored session only (no Discord call), so pages and returning tabs can
  // check cheaply. Roles and permissions are NOT read from here: every protected operation still authorises itself live.
  add('GET', '/api/session', async (c) => ({ user: { id: c.session.user.id, name: c.session.user.name }, csrfToken: c.session.csrf, expiresAt: c.session.expiresAt, serverTime: new Date(now()).toISOString() }));

  // ------------------------------------------------------------------ who am I
  add('GET', '/api/me', async (c) => {
    const guilds = await auth.displayGuilds(c.session); // names and icons: display data, cached for 30 s
    const shops = guilds.length ? await db.getShopsByIds(guilds.map((g) => g.id)) : [];
    const byId = new Map(shops.map((s) => [s.guildId, s]));
    const out = [];
    let evaluated = 0;
    await Promise.all(guilds.map(async (g) => {
      const base = { id: g.id, name: g.name, iconUrl: iconUrl('icons', g.id, g.icon), owner: g.owner === true };
      const shop = byId.get(g.id);
      if (!shop) { if (g.owner) out.push({ ...base, registered: false, scopes: [] }); return; }
      if (g.owner) return void out.push({ ...base, registered: true, scopes: [...SCOPES] });
      if (evaluated >= MAX_EVALUATED_GUILDS) return;
      evaluated += 1;
      try {
        const m = await c.az.member(g.id);
        const held = m ? [...scopesFor({ isOwner: false, roleIds: m.roles ?? [], config: shop.config })] : [];
        if (held.length) out.push({ ...base, registered: true, scopes: held });
      } catch (e) { if (e.status === 401) throw e; /* otherwise skip this server: fail closed */ }
    }));
    out.sort((a, b) => a.name.localeCompare(b.name));
    return { user: { id: c.session.user.id, name: c.session.user.name, avatarUrl: iconUrl('avatars', c.session.user.id, c.session.user.avatar) }, csrfToken: c.session.csrf, recentLogin: c.az.recent(), guilds: out };
  });

  // In-Game Gifting: look a Roblox game up by place ID or link (for the Settings page). Signed-in people only, limited per session.
  // Any failure is a clean 400/404/502 so the page can fall back to manual entry.
  add('GET', '/api/roblox/game', async (c) => {
    need(robloxLimiter.take(c.session.hash), 429, 'rate_limited', 'Too many game lookups. Wait a moment or enter the game by hand.');
    return robloxGames.lookup(c.url.searchParams.get('query') ?? '');
  });

  add('GET', '/api/guilds/:guild/status', async (c) => {
    const guildId = gid(c);
    const shop = await db.getShop(guildId);
    const { scopes } = shop ? await c.az.access(guildId, { any: ['view'], config: shop.config }) : await c.az.access(guildId, { ownerOnly: true });
    // Whether the bot is in the server is only ever learned from Discord, then cached. A cached "not in this server" must not outlive the
    // person adding the bot, so it is re-read from Discord when asked for fresh (?fresh=1, the "check again" button), when it is missing or
    // past its time, and whenever the cached answer is "absent". A failed read is reported (refreshFailed), never shown as "not present".
    let snap = await db.snapshots.get(guildId);
    const wantFresh = c.url.searchParams.get('fresh') === '1';
    let refreshed = false; let refreshFailed = false;
    if (refreshGuild && (wantFresh || !snap || !snap.botPresent || Date.parse(snap.expiresAt ?? '') <= now())) {
      try { await refreshGuild(guildId); refreshed = true; snap = await db.snapshots.get(guildId); } catch (e) {
        refreshFailed = true;
        logger.warn('could not check whether the bot is in the server', { guildId, error: e });
      }
    }
    const [isOwner, hb] = await Promise.all([c.az.isOwner(guildId), httpMode ? null : db.snapshots.getHeartbeat()]);
    return {
      registered: Boolean(shop), isOwner, scopes: [...scopes], inviteUrl: inviteUrl(guildId),
      botPresent: snap ? snap.botPresent : null, refreshed, refreshFailed,
      botOnline: httpMode ? (await endpointStatus()).state === 'online' : (hb ? now() - Date.parse(hb.lastSeenAt) < BOT_ONLINE_MS : false),
    };
  });

  // The bot's health for the Home page. Same guild access check as /status; it only reads the single heartbeat row.
  add('GET', '/api/guilds/:guild/bot-status', async (c) => {
    const guildId = gid(c);
    const shop = await db.getShop(guildId);
    if (shop) await c.az.access(guildId, { any: ['view'], config: shop.config }); else await c.az.access(guildId, { ownerOnly: true });
    return httpMode ? endpointStatus() : evaluateBotStatus(await db.snapshots.getHeartbeat(), now());
  });

  add('GET', '/api/guilds/:guild/discord', async (c) => {
    const guildId = gid(c);
    const shop = await db.getShop(guildId);
    if (shop) await c.az.access(guildId, { any: ANY_SHELL, config: shop.config }); else await c.az.access(guildId, { ownerOnly: true });
    const snap = await snapshotOrFail(guildId);
    return { channels: snap.channels, roles: snap.roles, updatedAt: snap.updatedAt };
  });

  add('POST', '/api/guilds/:guild/refresh', async (c) => {
    const guildId = gid(c);
    const shop = await db.getShop(guildId);
    if (shop) await c.az.access(guildId, { any: ANY_SHELL, config: shop.config }); else await c.az.access(guildId, { ownerOnly: true });
    const recent = (await db.tasks.listRecent(guildId, 5)).find((t) => t.type === 'refresh_guild_info' && now() - Date.parse(t.createdAt) < 30_000);
    if (recent) return { status: 202, body: { taskId: recent.taskId, deduped: true } };
    const r = await enqueue('refresh_guild_info', guildId, { guildId });
    return { status: 202, body: { taskId: r.taskId, deduped: r.deduped } };
  });

  // ------------------------------------------------------------------ setup (owner only)
  add('POST', '/api/guilds/:guild/setup', async (c) => {
    const guildId = gid(c);
    await c.az.access(guildId, { ownerOnly: true, sensitive: true });
    need(!(await db.getShop(guildId)), 409, 'already_setup', 'This server is already set up.');
    const draft = createDefaultConfig({ shopName: typeof c.body.shopName === 'string' ? c.body.shopName : '', description: c.body.description ?? '' });
    const check = validateShopConfig(draft, null);
    if (!check.ok) throw new HttpError(400, 'invalid_config', check.errors.map((e) => e.message).join(' '));
    await snapshotOrFail(guildId);
    const r = await enqueue('setup_guild', guildId, { guildId, shopName: check.value.shopName, description: check.value.description, requestedBy: c.session.user.id });
    return { status: 202, body: { taskId: r.taskId, deduped: r.deduped } };
  });

  // ------------------------------------------------------------------ shop settings
  add('GET', '/api/guilds/:guild/shop', async (c) => {
    const guildId = gid(c);
    const { shop, scopes } = await shopAccess(c, guildId, { any: ['view'] });
    const [stats, openBatch] = await Promise.all([
      scopes.has('transactions.history') ? db.getStats(guildId) : null,
      scopes.has('archive.manage') ? db.getOpenBatch(guildId) : null,
    ]);
    return { config: publicConfig(shop.config), stats, openBatch: summarizeBatch(openBatch), inviteUrl: inviteUrl(guildId), scopes: [...scopes] };
  });

  add('PUT', '/api/guilds/:guild/shop', async (c) => {
    const guildId = gid(c);
    const { shop, scopes } = await shopAccess(c, guildId, { any: ['settings.edit'] });
    const before = shop.config;
    const result = validateShopConfig(c.body.config, before);
    if (!result.ok) return { status: 400, body: { error: 'invalid_config', message: 'Some settings are not valid.', details: result.errors } };
    const after = result.value;

    // Sensitive changes need extra rights and a recent login.
    if (!sameSet(after.ticket.staffRoleIds, before.ticket.staffRoleIds)) {
      await c.az.access(guildId, { ownerOnly: true, sensitive: true }); // ticket-staff roles: the real owner only
      const snap = await snapshotOrFail(guildId);
      const known = new Set(snap.roles.map((r) => r.id));
      if (after.ticket.staffRoleIds.some((id) => !known.has(id))) return { status: 400, body: { error: 'invalid_config', message: 'One or more staff roles do not exist in this server.', details: [{ path: 'ticket.staffRoleIds', message: 'Unknown role.' }] } };
    }
    if (!same(after.paymentMethods, before.paymentMethods)) c.az.requireRecent();
    if (!same(after.notifications, before.notifications)) await c.az.access(guildId, { any: ['webhooks.manage'], sensitive: true, config: before });

    need(await db.updateShopConfig(guildId, after), 404, 'not_setup');
    const sync = await enqueue('sync_shop', guildId, { guildId });
    const panelChanged = !same([after.shopName, after.description, after.services, after.inGamePurchases?.enabled === true], [before.shopName, before.description, before.services, before.inGamePurchases?.enabled === true]);
    let panelUpdateQueued = false;
    let panelStale = false;
    if (after.panel && panelChanged) {
      if (scopes.has('panel.publish')) { await enqueue('publish_panel', guildId, { guildId, channelId: after.panel.channelId, requestedBy: c.session.user.id }); panelUpdateQueued = true; } else panelStale = true;
    }
    return { config: publicConfig(after), syncTaskId: sync.taskId, panelUpdateQueued, panelStale };
  });

  // ------------------------------------------------------------------ shop templates
  // Reusable service templates are drafts kept in the shop's stored configuration under `shopTemplates`. Browsing, creating, editing,
  // duplicating and deleting them only touch that one key and NEVER queue a bot task. Only /templates/apply changes the live
  // configuration: it replaces one service slot and queues one sync (and the usual panel update). All of it needs `settings.edit`.
  const templatesView = (config) => {
    const services = config.services;
    return {
      builtIn: BUILT_IN_TEMPLATES, custom: normalizeTemplates(config.shopTemplates),
      slots: Array.from({ length: TEMPLATE_LIMITS.slots }, (_, i) => (services[i] ? { slot: i + 1, id: services[i].id, name: services[i].name, enabled: services[i].enabled } : { slot: i + 1, id: null, name: null, enabled: false, ready: i === services.length })),
      limits: TEMPLATE_LIMITS,
    };
  };
  const invalidTemplate = (errors) => ({ status: 400, body: { error: 'invalid_template', message: 'Some template settings are not valid.', details: errors } });

  add('GET', '/api/guilds/:guild/templates', async (c) => {
    const { shop } = await shopAccess(c, gid(c), { any: ['settings.edit'] });
    return templatesView(shop.config);
  });

  add('POST', '/api/guilds/:guild/templates', async (c) => {
    const guildId = gid(c);
    const { shop } = await shopAccess(c, guildId, { any: ['settings.edit'] });
    const list = normalizeTemplates(shop.config.shopTemplates);
    need(list.length < TEMPLATE_LIMITS.templates, 409, 'too_many_templates', `You can save up to ${TEMPLATE_LIMITS.templates} templates.`);
    const r = validateTemplate(c.body);
    if (!r.ok) return invalidTemplate(r.errors);
    // A new template is always a new entry. With autoRename (used by "Save as template" and "Duplicate") a taken name gets "(2)", "(3)"...
    const name = c.body.autoRename === true ? uniqueTemplateName(r.value.name, list.map((t) => t.name)) : r.value.name;
    const template = { ...r.value, name };
    need(await db.setShopTemplates(guildId, [...list, template]), 404, 'not_setup');
    return { status: 201, body: { template, renamed: name !== r.value.name } };
  });

  add('PUT', '/api/guilds/:guild/templates/:template', async (c) => {
    const guildId = gid(c);
    const { shop } = await shopAccess(c, guildId, { any: ['settings.edit'] });
    const list = normalizeTemplates(shop.config.shopTemplates);
    const i = ITEM_ID_RE.test(c.params.template) ? list.findIndex((t) => t.id === c.params.template) : -1;
    need(i >= 0, 404, 'no_such_template', 'That template does not exist.');
    const r = validateTemplate(c.body, { id: list[i].id });
    if (!r.ok) return invalidTemplate(r.errors);
    need(await db.setShopTemplates(guildId, list.map((t, j) => (j === i ? r.value : t))), 404, 'not_setup');
    return { template: r.value };
  });

  add('DELETE', '/api/guilds/:guild/templates/:template', async (c) => {
    const guildId = gid(c);
    const { shop } = await shopAccess(c, guildId, { any: ['settings.edit'] });
    const list = normalizeTemplates(shop.config.shopTemplates);
    need(ITEM_ID_RE.test(c.params.template) && list.some((t) => t.id === c.params.template), 404, 'no_such_template', 'That template does not exist.');
    need(await db.setShopTemplates(guildId, list.filter((t) => t.id !== c.params.template)), 404, 'not_setup');
    return { deleted: c.params.template };
  });

  // Apply the (possibly modified) service to ONE slot: { service, slot, expectedServiceId, confirmReplace, enabled? }.
  add('POST', '/api/guilds/:guild/templates/apply', async (c) => {
    const guildId = gid(c);
    const { shop, scopes } = await shopAccess(c, guildId, { any: ['settings.edit'] });
    const svc = validateTemplateService(c.body.service);
    if (!svc.ok) return invalidTemplate(svc.errors);
    const before = shop.config;
    const applied = applyToSlot(before.services, { slot: c.body.slot, service: svc.value, expectedServiceId: c.body.expectedServiceId ?? null, confirmReplace: c.body.confirmReplace === true, enabled: c.body.enabled });
    if (!applied.ok) return { status: applied.status, body: { error: applied.code, message: applied.message } };
    // The same checks as a normal save. Only the services list is written, and only if the shop has not changed since it was read.
    const after = validateShopConfig({ ...before, services: applied.services }, before);
    if (!after.ok) return { status: 400, body: { error: 'invalid_config', message: 'Some settings are not valid.', details: after.errors } };
    const written = await db.setShopServices(guildId, after.value.services, { ifUpdatedAt: shop.updatedAt });
    need(written.ok, 409, 'config_changed', 'The shop settings changed while you were working. Reload the page and apply the template again.');

    // One consolidated update to the bot: one sync task (plus the usual panel update). If it cannot be queued, the previous services are put back.
    let sync; let panelUpdateQueued = false; let panelStale = false;
    try {
      sync = await enqueue('sync_shop', guildId, { guildId });
      const panelChanged = !same(after.value.services, before.services);
      if (before.panel && panelChanged) {
        if (scopes.has('panel.publish')) { await enqueue('publish_panel', guildId, { guildId, channelId: before.panel.channelId, requestedBy: c.session.user.id }); panelUpdateQueued = true; } else panelStale = true;
      }
    } catch (e) {
      await db.setShopServices(guildId, before.services, { ifUpdatedAt: written.updatedAt }).catch((err) => logger.error('template rollback failed', { guildId, error: String(err?.message ?? err) }));
      logger.error('template apply could not be queued', { guildId, error: String(e?.message ?? e) });
      throw new HttpError(502, 'sync_failed', 'The update could not be sent to the bot, so nothing was changed. Your previous services are still active. Try again in a moment.');
    }
    const live = { ...before, services: after.value.services };
    return { applied: { slot: applied.slot, replaced: applied.replaced, serviceId: applied.serviceId }, config: publicConfig(live), ...templatesView(live), syncTaskId: sync.taskId, panelUpdateQueued, panelStale };
  });

  add('POST', '/api/guilds/:guild/panel/publish', async (c) => {
    const guildId = gid(c);
    const { shop } = await shopAccess(c, guildId, { any: ['panel.publish'] });
    need(shop.config.services.some((s) => s.enabled) || shop.config.inGamePurchases?.enabled === true, 400, 'no_enabled_services', 'Enable at least one service before publishing.');
    const snap = await snapshotOrFail(guildId);
    const channelId = c.body.channelId ?? shop.config.panel?.channelId;
    need(isSnowflake(channelId) && snap.channels.some((ch) => ch.id === channelId), 400, 'bad_channel', 'Choose a text channel in this server.');
    const r = await enqueue('publish_panel', guildId, { guildId, channelId, requestedBy: c.session.user.id });
    return { status: 202, body: { taskId: r.taskId, deduped: r.deduped } };
  });

  // ------------------------------------------------------------------ transactions and archive
  add('GET', '/api/guilds/:guild/stats', async (c) => { const g = gid(c); await shopAccess(c, g, { any: ['transactions.history'] }); return db.getStats(g); });

  add('GET', '/api/guilds/:guild/transactions', async (c) => {
    const guildId = gid(c);
    await shopAccess(c, guildId, { any: ['transactions.history'] });
    const limit = Number(c.url.searchParams.get('limit') ?? 50);
    const offset = Number(c.url.searchParams.get('offset') ?? 0);
    need(Number.isInteger(limit) && Number.isInteger(offset) && offset >= 0, 400, 'bad_paging');
    return { transactions: await db.listTransactions(guildId, { limit, offset }), limit: Math.min(Math.max(limit, 1), 200), offset };
  });

  add('GET', '/api/guilds/:guild/archive', async (c) => {
    const guildId = gid(c);
    await shopAccess(c, guildId, { any: ['archive.manage'] });
    await db.recoverArchives(guildId);
    const batch = await db.prepareArchive(guildId);
    return { threshold: 100, untagged: await db.countUntagged(guildId), openBatch: summarizeBatch(batch) };
  });

  add('GET', '/api/guilds/:guild/archive/:archiveId/download', async (c) => {
    const guildId = gid(c);
    await shopAccess(c, guildId, { any: ['archive.manage'] });
    need(ARCHIVE_ID_RE.test(c.params.archiveId), 400, 'bad_archive');
    const file = await db.buildArchiveFile(guildId, c.params.archiveId);
    return { raw: { status: 200, body: file.text, headers: { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="${c.params.archiveId}.json"`, 'x-content-sha256': file.sha256, 'cache-control': 'no-store' } } };
  });

  add('POST', '/api/guilds/:guild/archive/:archiveId/confirm', async (c) => {
    const guildId = gid(c);
    await shopAccess(c, guildId, { any: ['archive.manage'], sensitive: true }); // confirmation leads to deletion
    need(ARCHIVE_ID_RE.test(c.params.archiveId), 400, 'bad_archive');
    need(typeof c.body.sha256 === 'string', 400, 'missing_checksum', 'The checksum of the downloaded file is required.');
    const { batch, resumed } = await db.confirmArchive(guildId, c.params.archiveId, c.body.sha256);
    logger.info('archive confirmed', { guildId, archiveId: batch.archiveId, resumed });
    return { archive: summarizeBatch(batch), stats: await db.getStats(guildId) };
  });

  // ------------------------------------------------------------------ queued work
  add('GET', '/api/guilds/:guild/tasks', async (c) => {
    const guildId = gid(c);
    const shop = await db.getShop(guildId);
    if (shop) await c.az.access(guildId, { any: ['view'], config: shop.config }); else await c.az.access(guildId, { ownerOnly: true });
    return { tasks: await db.tasks.listRecent(guildId, 10) };
  });

  add('GET', '/api/guilds/:guild/tasks/:taskId', async (c) => {
    const guildId = gid(c);
    const shop = await db.getShop(guildId);
    if (shop) await c.az.access(guildId, { any: ['view'], config: shop.config }); else await c.az.access(guildId, { ownerOnly: true });
    const task = await db.tasks.getTask(guildId, c.params.taskId);
    need(task, 404, 'task_not_found');
    return { task };
  });

  // ------------------------------------------------------------------ access control (owner only)
  add('GET', '/api/guilds/:guild/access', async (c) => {
    const guildId = gid(c);
    await c.az.access(guildId, { ownerOnly: true });
    const shop = await db.getShop(guildId);
    need(shop, 404, 'not_setup');
    const snap = await db.snapshots.get(guildId);
    return { grants: shop.config.rbac.grants, staffRoleIds: shop.config.ticket.staffRoleIds, scopes: SCOPES.map((id) => ({ id, label: SCOPE_LABELS[id] })), roles: snap?.roles ?? [] };
  });

  add('PUT', '/api/guilds/:guild/access', async (c) => {
    const guildId = gid(c);
    await c.az.access(guildId, { ownerOnly: true, sensitive: true });
    const shop = await db.getShop(guildId);
    need(shop, 404, 'not_setup');
    const snap = await snapshotOrFail(guildId);
    const known = new Set(snap.roles.map((r) => r.id));
    const rbac = validateRbacInput(c.body, { knownRoleIds: known });
    const staff = Array.isArray(c.body.staffRoleIds) ? c.body.staffRoleIds : [];
    const errors = [...rbac.errors];
    if (staff.length > 10 || !staff.every((id) => isSnowflake(id) && known.has(id))) errors.push({ path: 'staffRoleIds', message: 'Choose up to 10 existing roles.' });
    if (errors.length) return { status: 400, body: { error: 'invalid_access', message: 'Some access settings are not valid.', details: errors } };
    const next = { ...shop.config, rbac: rbac.value, ticket: { ...shop.config.ticket, staffRoleIds: [...new Set(staff)] } };
    need(await db.updateShopConfig(guildId, next), 404, 'not_setup');
    await enqueue('sync_shop', guildId, { guildId });
    logger.info('access updated', { guildId, grants: rbac.value.grants.length });
    return { grants: next.rbac.grants, staffRoleIds: next.ticket.staffRoleIds };
  });

  // ------------------------------------------------------------------ notification webhook (webhooks.manage)
  add('GET', '/api/guilds/:guild/webhook', async (c) => {
    const guildId = gid(c);
    const { shop } = await shopAccess(c, guildId, { any: ['webhooks.manage'] });
    const [state, snap, tasks] = await Promise.all([db.webhooks.describe(guildId), db.snapshots.get(guildId), db.tasks.listRecent(guildId, 10)]);
    const channelName = snap?.channels.find((ch) => ch.id === state.channelId)?.name ?? null;
    const lastTask = tasks.find((t) => t.type === 'ensure_webhook' || t.type === 'remove_webhook') ?? null;
    return { ...state, channelName, events: shop.config.notifications.events, lastTask };
  });

  add('PUT', '/api/guilds/:guild/webhook', async (c) => {
    const guildId = gid(c);
    await shopAccess(c, guildId, { any: ['webhooks.manage'], sensitive: true });
    const snap = await snapshotOrFail(guildId);
    const channelId = c.body.channelId;
    need(isSnowflake(channelId) && snap.channels.some((ch) => ch.id === channelId), 400, 'bad_channel', 'Choose a text channel in this server.');
    const r = await enqueue('ensure_webhook', guildId, { guildId, channelId, requestedBy: c.session.user.id });
    return { status: 202, body: { taskId: r.taskId, deduped: r.deduped } };
  });

  add('DELETE', '/api/guilds/:guild/webhook', async (c) => {
    const guildId = gid(c);
    await shopAccess(c, guildId, { any: ['webhooks.manage'], sensitive: true });
    const row = await db.webhooks.getInternal(guildId);
    need(row, 404, 'no_webhook', 'No webhook is configured.');
    const r = await enqueue('remove_webhook', guildId, { guildId, channelId: row.channelId, webhookId: row.webhookId, requestedBy: c.session.user.id });
    return { status: 202, body: { taskId: r.taskId, deduped: r.deduped } };
  });

  add('PUT', '/api/guilds/:guild/webhook/events', async (c) => {
    const guildId = gid(c);
    const { shop } = await shopAccess(c, guildId, { any: ['webhooks.manage'], sensitive: true });
    const { orderCreated, transactionResolved } = c.body;
    need(typeof orderCreated === 'boolean' && typeof transactionResolved === 'boolean', 400, 'invalid_events', 'Each event must be on or off.');
    const next = { ...shop.config, notifications: { events: { orderCreated, transactionResolved } } };
    need(await db.updateShopConfig(guildId, next), 404, 'not_setup');
    await enqueue('sync_shop', guildId, { guildId });
    return { events: next.notifications.events };
  });

  add('POST', '/api/guilds/:guild/webhook/test', async (c) => {
    const guildId = gid(c);
    await shopAccess(c, guildId, { any: ['webhooks.manage'] }); // routine: no re-login needed
    need(testLimiter.take(guildId), 429, 'rate_limited', 'Wait a moment before sending another test.');
    const r = await notifier.sendTest(guildId);
    if (r.ok) return { ok: true };
    const status = r.reason === 'not_configured' || r.reason === 'stale' ? 409 : 502;
    const message = { not_configured: 'No webhook is configured.', stale: 'The webhook no longer exists. Set it up again.', rate_limited: 'Discord is rate limiting this webhook. Try again shortly.' }[r.reason] ?? 'Discord could not deliver the test message.';
    throw new HttpError(status, r.reason, message);
  });

  return { TASK_POLICY };
}
