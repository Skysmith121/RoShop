// Builds the whole Worker app on fakes: a SQLite-backed fake D1 binding and a fake Discord REST API.
// This is a SIMULATION. It proves logic and wiring, not real Cloudflare or Discord behaviour.
import { createD1BindingClient } from '../../database/d1Binding.js';
import { createDatabase } from '../../database/index.js';
import { loadWorkerConfig } from '../../shared/config.js';
import { createVault } from '../../shared/crypto.js';
import { silentLogger } from '../../shared/logger.js';
import { signRequest } from '../../shared/signing.js';
import { createWorkerApp } from '../../worker/app.js';
import { createAuth } from '../../worker/auth.js';
import { createDiscordUserClient } from '../../worker/discord.js';
import { createNotifier } from '../../worker/notify.js';
import { createFakeD1Binding } from './fakeD1Binding.js';

export const BASE = 'https://dash.test';
export const BOT_SECRET = 'b'.repeat(40);
export const ENC_KEY = 'k'.repeat(48);
export const API = 'https://discord.test/api/v10';
export const G = '111111111111111111';
export const G2 = '222222222222222222';
export const OWNER = '700000000000000001';
export const STAFF = '700000000000000002';
export const ADMIN = '700000000000000003';
export const STRANGER = '700000000000000004';
export const ROLE_STAFF = '800000000000000001';
export const ROLE_HISTORY = '800000000000000002';
export const ROLE_OTHER = '800000000000000003';
export const CH_TEXT = '555555555555555551';
export const CH_HOOK = '555555555555555552';

const console_logger = { debug() {}, info() {}, warn: (...a) => console.error('WARN', ...a), error: (...a) => console.error('ERROR', ...a) };
const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export function createFakeDiscord() {
  const f = {
    codes: new Map(), // code -> userId
    tokenUser: new Map(), // token -> userId
    users: new Map([[OWNER, 'Owner'], [STAFF, 'Staffer'], [ADMIN, 'Admin'], [STRANGER, 'Stranger']]),
    guilds: new Map(), // userId -> [{ id, name, owner, permissions, icon }]
    members: new Map(), // `${userId}:${guildId}` -> { roles }
    outage: false, revoked: [], revokeFails: false, calls: [], webhookCalls: [], webhookStatuses: [], tokenCounter: 0,
  };
  f.fetchImpl = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const path = url.pathname.replace('/api/v10', '');
    f.calls.push(`${init.method ?? 'GET'} ${path}${url.search}`);
    if (f.outage && !path.startsWith('/webhooks') && path !== '/oauth2/token' && path !== '/oauth2/token/revoke') return reply(503, {});
    if (path === '/oauth2/token' && init.method === 'POST') {
      const code = new URLSearchParams(init.body).get('code');
      const userId = f.codes.get(code);
      if (!userId) return reply(400, { error: 'invalid_grant' });
      const token = `tok-${userId}-${f.tokenCounter += 1}`;
      f.tokenUser.set(token, userId);
      return reply(200, { access_token: token, refresh_token: 'refresh-secret', token_type: 'Bearer', expires_in: f.tokenLifeSeconds ?? 604800 }); // Discord's real answer: 7 days
    }
    if (path === '/oauth2/token/revoke') {
      const token = new URLSearchParams(init.body).get('token');
      if (f.revokeFails) return reply(500, {});
      f.revoked.push(token);
      f.tokenUser.delete(token);
      return reply(200, {});
    }
    if (path.startsWith('/webhooks/')) {
      f.webhookCalls.push({ path, body: JSON.parse(init.body) });
      const status = f.webhookStatuses.length ? f.webhookStatuses.shift() : 204;
      const headers = status === 429 ? { 'retry-after': '1' } : {};
      return new Response(status === 429 ? JSON.stringify({ retry_after: 1 }) : null, { status, headers });
    }
    const token = (init.headers?.authorization ?? '').replace('Bearer ', '');
    const userId = f.tokenUser.get(token);
    if (!userId) return reply(401, {});
    if (path === '/users/@me') return reply(200, { id: userId, username: f.users.get(userId), global_name: f.users.get(userId), avatar: null });
    const m = /^\/users\/@me\/guilds\/(\d+)\/member$/.exec(path);
    if (m) { const mem = f.members.get(`${userId}:${m[1]}`); return mem ? reply(200, { roles: mem.roles, user: { id: userId } }) : reply(404, {}); }
    if (path === '/users/@me/guilds') {
      let list = [...(f.guilds.get(userId) ?? [])].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      const after = url.searchParams.get('after');
      if (after) list = list.filter((g) => BigInt(g.id) > BigInt(after));
      return reply(200, list.slice(0, Number(url.searchParams.get('limit') ?? 200)));
    }
    return reply(404, {});
  };
  return f;
}

export async function makeWorker({ schema = true, nowMs = Date.UTC(2026, 10, 27, 12, 0, 0), baseUrl = BASE, assets: assetsOverride, env: extraEnv = {}, runner = null } = {}) {
  const binding = createFakeD1Binding({ schema });
  const clock = { t: nowMs };
  const iso = () => new Date(clock.t).toISOString();
  const db = createDatabase(createD1BindingClient(binding, { retryDelaysMs: [0], sleep: async () => {} }), { now: iso, logger: silentLogger });
  const config = loadWorkerConfig({
    NODE_ENV: 'test', BASE_URL: baseUrl, DISCORD_CLIENT_ID: '900000000000000001', DISCORD_CLIENT_SECRET: 's'.repeat(32),
    BOT_TO_DASHBOARD_SECRET: BOT_SECRET, ENCRYPTION_KEY: ENC_KEY, DISCORD_API_BASE: API, ...extraEnv,
  });
  const vault = createVault({ secret: ENC_KEY });
  const fake = createFakeDiscord();
  const discord = createDiscordUserClient({ apiBase: API, clientId: config.discordClientId, clientSecret: config.discordClientSecret, fetchImpl: fake.fetchImpl });
  const now = () => clock.t;
  const auth = createAuth({ config, db, vault, discord, logger: silentLogger, now });
  const sleeps = [];
  const notifier = createNotifier({ db, vault, apiBase: API, logger: silentLogger, fetchImpl: fake.fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
  const assets = assetsOverride ?? { fetch: async (req) => new Response(`asset:${new URL(req.url).pathname}`, { status: 200, headers: { 'content-type': 'text/html' } }) };
  const taskRunner = runner ? runner({ db, config, vault, notifier }) : undefined; // optional: the Worker's own task runner, for tests of that path
  const app = createWorkerApp({ config, db, vault, discord, auth, notifier, logger: process.env.DEBUG_WORKER ? console_logger : silentLogger, assets, taskRunner, now });

  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(Promise.resolve(p).catch(() => {})) };
  const flush = async () => { while (pending.length) await Promise.all(pending.splice(0)); };

  const send = (method, path, { cookie, headers = {}, body } = {}) => app.handle(new Request(`${baseUrl}${path}`, { method, headers, body }), ctx);

  /** Log a user in through the real /auth flow. */
  async function login(userId) {
    fake.codes.set(`code-${userId}`, userId);
    const start = await send('GET', '/auth/login');
    const location = new URL(start.headers.get('location'));
    const stateCookie = start.headers.getSetCookie().find((c) => c.includes('rs_oauth')).split(';')[0];
    const cb = await send('GET', `/auth/callback?code=code-${userId}&state=${location.searchParams.get('state')}`, { headers: { cookie: stateCookie } });
    const session = cb.headers.getSetCookie().find((c) => c.includes('rs_session=') && !c.includes('Max-Age=0'))?.split(';')[0];
    if (!session) throw new Error(`login failed: ${cb.headers.get('location')}`);
    const me = await (await send('GET', '/api/me', { headers: { cookie: session } })).json();
    return { cookie: session, csrf: me.csrfToken };
  }

  async function api(method, path, { session, body, origin = baseUrl, csrf } = {}) {
    const headers = { cookie: session.cookie };
    let raw;
    if (method !== 'GET') {
      headers.origin = origin; headers['x-csrf-token'] = csrf ?? session.csrf;
      if (method !== 'DELETE') headers['content-type'] = 'application/json';
      raw = body === undefined ? '{}' : JSON.stringify(body);
      if (method === 'DELETE') raw = undefined;
    }
    const res = await send(method, path, { headers, body: raw });
    let json = null;
    try { json = await res.clone().json(); } catch { /* not json */ }
    return { status: res.status, json, res };
  }

  async function bot(method, path, body, { secret = BOT_SECRET, nonce, signAt } = {}) {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const headers = { ...signRequest({ secret, method, pathWithQuery: path, body: raw, now: signAt ?? clock.t, ...(nonce ? { nonce } : {}) }), ...(raw ? { 'content-type': 'application/json' } : {}) };
    const res = await send(method, path, { headers, body: raw || undefined });
    let json = null;
    try { json = await res.clone().json(); } catch { /* not json */ }
    return { status: res.status, json, headers };
  }

  return { app, db, binding, vault, fake, clock, config, ctx, flush, send, login, api, bot, sleeps, baseUrl };
}

/** Seed one shop with a snapshot and the standard people. */
export async function seedShop(w, { rbac, staffRoleIds = [], notifications } = {}) {
  const { createDefaultConfig } = await import('../../shared/validation.js');
  const cfg = createDefaultConfig({ shopName: 'Test Shop', categoryId: '333333333333333333', paymentChannelId: '444444444444444444' });
  if (rbac) cfg.rbac = rbac;
  cfg.ticket.staffRoleIds = staffRoleIds;
  if (notifications) cfg.notifications = notifications;
  await w.db.createShop(G, cfg);
  await w.db.snapshots.upsert({
    guildId: G, botPresent: true,
    channels: [{ id: CH_TEXT, name: 'general', type: 'text' }, { id: CH_HOOK, name: 'staff-alerts', type: 'text' }],
    roles: [{ id: ROLE_STAFF, name: 'Staff' }, { id: ROLE_HISTORY, name: 'Bookkeeper' }, { id: ROLE_OTHER, name: 'Other' }],
  });
  w.fake.guilds.set(OWNER, [{ id: G, name: 'Test Guild', owner: true, permissions: '8', icon: null }]);
  w.fake.guilds.set(STAFF, [{ id: G, name: 'Test Guild', owner: false, permissions: '0', icon: null }]);
  w.fake.guilds.set(ADMIN, [{ id: G, name: 'Test Guild', owner: false, permissions: '8', icon: null }]); // Administrator permission
  w.fake.members.set(`${OWNER}:${G}`, { roles: [] });
  w.fake.members.set(`${STAFF}:${G}`, { roles: [ROLE_STAFF] });
  w.fake.members.set(`${ADMIN}:${G}`, { roles: [] });
  return cfg;
}
