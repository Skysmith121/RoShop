import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256Hex } from '../shared/crypto.js';
import { ADMIN, BASE, CH_HOOK, CH_TEXT, G, OWNER, ROLE_HISTORY, ROLE_OTHER, ROLE_STAFF, STAFF, STRANGER, makeWorker, seedShop } from './helpers/workerHarness.js';

const grants = (...g) => ({ grants: g.map(([roleId, scopes]) => ({ roleId, scopes })) });

// ---------------------------------------------------------------- health, headers, static

test('health endpoints: database check reports a missing schema instead of crashing', async () => {
  const ok = await makeWorker();
  assert.equal((await ok.send('GET', '/health')).status, 200);
  const good = await ok.send('GET', '/health/database');
  assert.equal(good.status, 200);
  assert.equal((await good.json()).database, 'ok');
  const bad = await makeWorker({ schema: false });
  const res = await bad.send('GET', '/health/database');
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.database, 'schema_missing');
  assert.equal(body.missing.length, 13);
});

test('security headers on every response, and only allow-listed static paths are served', async () => {
  const w = await makeWorker();
  const page = await w.send('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal((await w.send('GET', '/src/main.js')).status, 200);
  assert.equal((await w.send('GET', '/package.json')).status, 404);
  assert.equal((await w.send('GET', '/dashboard/server/app.js')).status, 404);
  const nf = await w.send('GET', '/nope');
  assert.equal(nf.headers.get('x-content-type-options'), 'nosniff');
});

// ---------------------------------------------------------------- login and sessions

test('login: state is one-time, session id is stored only as a hash, token is stored encrypted', async () => {
  const w = await makeWorker();
  await seedShop(w);
  w.fake.codes.set('code-a', OWNER);
  const start = await w.send('GET', '/auth/login');
  const url = new URL(start.headers.get('location'));
  assert.equal(url.searchParams.get('scope'), 'identify guilds guilds.members.read');
  assert.equal(url.searchParams.get('prompt'), 'none');
  const state = url.searchParams.get('state');
  const stateCookie = start.headers.getSetCookie().find((c) => c.includes('rs_oauth')).split(';')[0];
  assert.match(start.headers.getSetCookie()[0], /^__Host-rs_oauth=.*HttpOnly.*Secure/);

  const first = await w.send('GET', `/auth/callback?code=code-a&state=${state}`, { headers: { cookie: stateCookie } });
  assert.equal(first.status, 302);
  assert.equal(first.headers.get('location'), '/');
  const sessionCookie = first.headers.getSetCookie().find((c) => c.includes('rs_session=') && !c.includes('Max-Age=0'));
  assert.match(sessionCookie, /HttpOnly/);
  // replaying the same state fails
  w.fake.codes.set('code-a', OWNER);
  const replay = await w.send('GET', `/auth/callback?code=code-a&state=${state}`, { headers: { cookie: stateCookie } });
  assert.match(replay.headers.get('location'), /login\?error=bad_state/);

  const raw = sessionCookie.split(';')[0].split('=')[1];
  const rows = w.binding.sqlite.prepare("SELECT * FROM sessions WHERE kind = 'user'").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].session_hash, await sha256Hex(raw));
  assert.notEqual(rows[0].session_hash, raw);
  const token = [...w.fake.tokenUser.keys()][0];
  assert.ok(!JSON.stringify(rows[0]).includes(token), 'the Discord token must not be stored in plaintext');
  assert.ok(!JSON.stringify(rows[0]).includes('refresh-secret'), 'the refresh token is discarded');
  assert.equal(rows[0].guilds, undefined, 'no guild list or role ids in the session');
});

test('login rejects a state that does not match the cookie', async () => {
  const w = await makeWorker();
  w.fake.codes.set('code-x', OWNER);
  const start = await w.send('GET', '/auth/login');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const res = await w.send('GET', `/auth/callback?code=code-x&state=${state}`, { headers: { cookie: '__Host-rs_oauth=other' } });
  assert.match(res.headers.get('location'), /error=bad_state/);
  assert.equal(w.binding.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'user'").get().n, 0);
});

test('sessions last 7 days from login, absolute', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const s = await w.login(OWNER);
  assert.equal((await w.api('GET', '/api/me', { session: s })).status, 200);
  w.clock.t += 4 * 60 * 60 * 1000 + 1000;
  assert.equal((await w.api('GET', '/api/me', { session: s })).status, 200, 'the old 4 hour limit no longer applies');
  w.clock.t += 6 * 24 * 60 * 60 * 1000; // 6 days and 4 hours after login
  assert.equal((await w.api('GET', '/api/me', { session: s })).status, 200);
  w.clock.t += 20 * 60 * 60 * 1000 + 2000; // just past 7 days
  assert.equal((await w.api('GET', '/api/me', { session: s })).status, 401);
});

test('the session cookie lasts 604,800 s and keeps its protections; activity changes neither the cookie nor the database', async () => {
  const w = await makeWorker();
  await seedShop(w);
  w.fake.codes.set('code-x', OWNER);
  const start = await w.send('GET', '/auth/login');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const stateCookie = start.headers.getSetCookie().find((c) => c.includes('rs_oauth')).split(';')[0];
  const cb = await w.send('GET', `/auth/callback?code=code-x&state=${state}`, { headers: { cookie: stateCookie } });
  const setCookie = cb.headers.getSetCookie().find((c) => c.includes('rs_session=') && !c.includes('Max-Age=0'));
  assert.match(setCookie, /Max-Age=604800/);
  assert.match(setCookie, /HttpOnly/); assert.match(setCookie, /Secure/); assert.match(setCookie, /SameSite=Lax/);
  const cookie = setCookie.split(';')[0];
  const rowOf = () => w.binding.sqlite.prepare("SELECT expires_at, created_at FROM sessions WHERE kind = 'user'").get();
  const before = rowOf();
  assert.equal(Date.parse(before.expires_at) - Date.parse(before.created_at), 604_800_000);
  w.clock.t += 3 * 24 * 60 * 60 * 1000;
  const res = await w.send('GET', '/api/me', { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.headers.getSetCookie(), [], 'a request does not re-issue the cookie');
  assert.deepEqual(rowOf(), before, 'and does not write to the session row');
});

test('a session never outlives the Discord access token it depends on', async () => {
  const w = await makeWorker();
  await seedShop(w);
  w.fake.tokenLifeSeconds = 2 * 60 * 60; // Discord says this token lasts 2 hours
  const s = await w.login(OWNER);
  assert.equal((await w.api('GET', '/api/me', { session: s })).status, 200);
  w.clock.t += 2 * 60 * 60 * 1000 + 1000;
  assert.equal((await w.api('GET', '/api/me', { session: s })).status, 401);
});

test('logout deletes the session and revokes its token', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const s = await w.login(OWNER);
  const token = [...w.fake.tokenUser.keys()][0];
  const res = await w.send('POST', '/auth/logout', { headers: { cookie: s.cookie, origin: BASE, 'x-csrf-token': s.csrf } });
  assert.equal(res.status, 200);
  await w.flush();
  assert.ok(w.fake.revoked.includes(token));
  assert.equal((await w.api('GET', '/api/me', { session: s })).status, 401);
});

test('CSRF and origin are enforced on every write', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const s = await w.login(OWNER);
  assert.equal((await w.api('PUT', `/api/guilds/${G}/shop`, { session: s, body: {}, origin: 'https://evil.test' })).json.error, 'bad_origin');
  assert.equal((await w.api('PUT', `/api/guilds/${G}/shop`, { session: s, body: {}, csrf: 'wrong' })).json.error, 'bad_csrf');
});

// ---------------------------------------------------------------- authorization

test('Administrator permission grants nothing; only the owner and granted roles get in', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grants([ROLE_HISTORY, ['view', 'transactions.history']]) });
  w.fake.members.set(`${STAFF}:${G}`, { roles: [ROLE_HISTORY] });
  const owner = await w.login(OWNER);
  const admin = await w.login(ADMIN);
  const staff = await w.login(STAFF);
  assert.equal((await w.api('GET', `/api/guilds/${G}/shop`, { session: owner })).status, 200);
  const denied = await w.api('GET', `/api/guilds/${G}/shop`, { session: admin });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, 'forbidden');
  assert.equal((await w.api('GET', `/api/guilds/${G}/shop`, { session: staff })).status, 200);
  assert.equal((await w.api('GET', `/api/guilds/${G}/transactions`, { session: admin })).status, 403);
});

test('a person who is not in the server, or who has no grant, is denied; non-owners never learn if a shop exists', async () => {
  const w = await makeWorker();
  await seedShop(w);
  w.fake.guilds.set(STRANGER, []);
  const stranger = await w.login(STRANGER);
  assert.equal((await w.api('GET', `/api/guilds/${G}/shop`, { session: stranger })).status, 403);
  assert.equal((await w.api('GET', `/api/guilds/${G2()}/shop`, { session: stranger })).status, 403);
});
const G2 = () => '999999999999999999';

test('scopes are isolated: history, settings, panel, archive and webhook rights do not imply each other', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grants([ROLE_HISTORY, ['view', 'transactions.history']], [ROLE_OTHER, ['view', 'panel.publish']]) });
  w.fake.members.set(`${STAFF}:${G}`, { roles: [ROLE_HISTORY] });
  const hist = await w.login(STAFF);
  assert.equal((await w.api('GET', `/api/guilds/${G}/transactions`, { session: hist })).status, 200);
  assert.equal((await w.api('GET', `/api/guilds/${G}/archive`, { session: hist })).status, 403);
  assert.equal((await w.api('PUT', `/api/guilds/${G}/shop`, { session: hist, body: { config: {} } })).status, 403);
  assert.equal((await w.api('GET', `/api/guilds/${G}/webhook`, { session: hist })).status, 403);
  assert.equal((await w.api('GET', `/api/guilds/${G}/access`, { session: hist })).status, 403);
  // a different role: panel only
  w.fake.members.set(`${STAFF}:${G}`, { roles: [ROLE_OTHER] });
  const panel = await w.login(STAFF);
  assert.equal((await w.api('GET', `/api/guilds/${G}/transactions`, { session: panel })).status, 403);
  assert.equal((await w.api('POST', `/api/guilds/${G}/panel/publish`, { session: panel, body: { channelId: CH_TEXT } })).status, 202);
});

test('ticket-staff roles carry only ticket handling, never dashboard or transaction rights', async () => {
  const w = await makeWorker();
  await seedShop(w, { staffRoleIds: [ROLE_STAFF] });
  const staff = await w.login(STAFF); // has ROLE_STAFF
  for (const path of ['shop', 'transactions', 'stats', 'archive', 'webhook', 'access']) {
    assert.equal((await w.api('GET', `/api/guilds/${G}/${path}`, { session: staff })).status, 403, path);
  }
});

test('revoking a grant takes effect on the very next request', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grants([ROLE_STAFF, ['view']]) });
  const staff = await w.login(STAFF);
  assert.equal((await w.api('GET', `/api/guilds/${G}/shop`, { session: staff })).status, 200);
  const owner = await w.login(OWNER);
  const put = await w.api('PUT', `/api/guilds/${G}/access`, { session: owner, body: { grants: [], staffRoleIds: [] } });
  assert.equal(put.status, 200);
  assert.equal((await w.api('GET', `/api/guilds/${G}/shop`, { session: staff })).status, 403);
});

test('a role removed in Discord loses access immediately (membership is checked live)', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grants([ROLE_STAFF, ['view']]) });
  const staff = await w.login(STAFF);
  assert.equal((await w.api('GET', `/api/guilds/${G}/shop`, { session: staff })).status, 200);
  w.fake.members.set(`${STAFF}:${G}`, { roles: [] });
  assert.equal((await w.api('GET', `/api/guilds/${G}/shop`, { session: staff })).status, 403);
  w.fake.members.delete(`${STAFF}:${G}`); // left the server
  assert.equal((await w.api('GET', `/api/guilds/${G}/shop`, { session: staff })).status, 403);
});

test('if Discord cannot confirm access, private data is NOT loaded (fails closed)', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const owner = await w.login(OWNER);
  w.fake.outage = true;
  const res = await w.api('GET', `/api/guilds/${G}/shop`, { session: owner });
  assert.equal(res.status, 503);
  assert.equal(res.json.error, 'authorization_unavailable');
  assert.ok(!JSON.stringify(res.json).includes('Test Shop'));
});

test('a token Discord no longer accepts ends the session', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const owner = await w.login(OWNER);
  w.fake.tokenUser.clear();
  assert.equal((await w.api('GET', `/api/guilds/${G}/shop`, { session: owner })).status, 401);
  assert.equal((await w.api('GET', '/api/me', { session: owner })).status, 401);
});

// ---------------------------------------------------------------- re-authentication

test('with REAUTH_WINDOW_MINUTES set, sensitive operations need a login within that window; routine ones do not', async () => {
  const w = await makeWorker({ env: { REAUTH_WINDOW_MINUTES: '10' } });
  await seedShop(w, { rbac: grants([ROLE_STAFF, ['view', 'settings.edit', 'webhooks.manage', 'archive.manage']]) });
  const s = await w.login(STAFF);
  w.clock.t += 11 * 60 * 1000;
  // routine: still fine
  assert.equal((await w.api('GET', `/api/guilds/${G}/shop`, { session: s })).status, 200);
  assert.equal((await w.api('POST', `/api/guilds/${G}/webhook/test`, { session: s })).json.error, 'not_configured');
  // sensitive: needs a fresh login
  const hook = await w.api('PUT', `/api/guilds/${G}/webhook`, { session: s, body: { channelId: CH_HOOK } });
  assert.equal(hook.status, 401);
  assert.equal(hook.json.error, 'reauth_required');
  const fresh = await w.login(STAFF);
  assert.equal((await w.api('PUT', `/api/guilds/${G}/webhook`, { session: fresh, body: { channelId: CH_HOOK } })).status, 202);
});

test('re-auth uses an explicit consent prompt and returns to the page', async () => {
  const w = await makeWorker();
  const start = await w.send('GET', '/auth/login?reauth=1&next=%23%2Fg%2F111%2Fsettings');
  assert.equal(new URL(start.headers.get('location')).searchParams.get('prompt'), 'consent');
  assert.ok(start.headers.getSetCookie().some((c) => c.includes('rs_next')));
});

test('with REAUTH_WINDOW_MINUTES set, payment-method changes and ticket-staff role changes need re-auth; ticket-staff roles are owner-only', async () => {
  const w = await makeWorker({ env: { REAUTH_WINDOW_MINUTES: '10' } });
  const cfg = await seedShop(w, { rbac: grants([ROLE_STAFF, ['view', 'settings.edit']]) });
  cfg.paymentMethods = [{ id: 'gcash', label: 'GCash', instructions: 'Send to 0917', enabled: true, qr: null }];
  await w.db.updateShopConfig(G, cfg);
  const staff = await w.login(STAFF);
  const owner = await w.login(OWNER);
  const body = (mut) => { const c = JSON.parse(JSON.stringify(cfg)); mut(c); return { config: c }; };
  // routine edit works for settings.edit
  assert.equal((await w.api('PUT', `/api/guilds/${G}/shop`, { session: staff, body: body((c) => { c.shopName = 'Renamed'; }) })).status, 200);
  // staff roles: settings.edit is not enough
  const roles = await w.api('PUT', `/api/guilds/${G}/shop`, { session: staff, body: body((c) => { c.ticket.staffRoleIds = [ROLE_STAFF]; }) });
  assert.equal(roles.status, 403);
  // owner needs a recent login for payment methods
  w.clock.t += 11 * 60 * 1000;
  const current = (await w.api('GET', `/api/guilds/${G}/shop`, { session: owner })).json.config;
  current.paymentMethods[0].label = 'Changed label';
  const stale = await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body: { config: current } });
  assert.equal(stale.json.error, 'reauth_required');
  const fresh = await w.login(OWNER);
  assert.equal((await w.api('PUT', `/api/guilds/${G}/shop`, { session: fresh, body: { config: current } })).status, 200);
});

test('with REAUTH_WINDOW_MINUTES set, archive confirmation (which leads to deletion) needs a recent login; downloading does not', async () => {
  const w = await makeWorker({ env: { REAUTH_WINDOW_MINUTES: '10' } });
  await seedShop(w);
  const owner = await w.login(OWNER);
  w.clock.t += 11 * 60 * 1000;
  const res = await w.api('POST', `/api/guilds/${G}/archive/ARCHIVE-AAAAAAAAAAAAAAAA/confirm`, { session: owner, body: { sha256: 'x' } });
  assert.equal(res.json.error, 'reauth_required');
  const dl = await w.api('GET', `/api/guilds/${G}/archive/ARCHIVE-AAAAAAAAAAAAAAAA/download`, { session: owner });
  assert.notEqual(dl.json?.error, 'reauth_required');
});

// ---------------------------------------------------------------- setup and the access page

test('only the real server owner can set up; the setup is queued, not done inline', async () => {
  const w = await makeWorker();
  w.fake.guilds.set(OWNER, [{ id: G, name: 'New Guild', owner: true, permissions: '8', icon: null }]);
  w.fake.guilds.set(ADMIN, [{ id: G, name: 'New Guild', owner: false, permissions: '8', icon: null }]);
  w.fake.members.set(`${OWNER}:${G}`, { roles: [] });
  w.fake.members.set(`${ADMIN}:${G}`, { roles: [] });
  await w.db.snapshots.upsert({ guildId: G, botPresent: true, channels: [], roles: [] });
  const admin = await w.login(ADMIN);
  assert.equal((await w.api('POST', `/api/guilds/${G}/setup`, { session: admin, body: { shopName: 'X' } })).status, 403);
  const owner = await w.login(OWNER);
  const r = await w.api('POST', `/api/guilds/${G}/setup`, { session: owner, body: { shopName: 'My Shop' } });
  assert.equal(r.status, 202);
  assert.match(r.json.taskId, /^tsk_/);
  assert.equal(await w.db.getShop(G), null, 'nothing is created until the bot confirms');
  const again = await w.api('POST', `/api/guilds/${G}/setup`, { session: owner, body: { shopName: 'My Shop' } });
  assert.equal(again.json.deduped, true);
  assert.equal(again.json.taskId, r.json.taskId);
});

test('setup needs the bot in the server (and, with REAUTH_WINDOW_MINUTES set, a recent login)', async () => {
  const w = await makeWorker({ env: { REAUTH_WINDOW_MINUTES: '10' } });
  w.fake.guilds.set(OWNER, [{ id: G, name: 'New Guild', owner: true, permissions: '8', icon: null }]);
  const owner = await w.login(OWNER);
  assert.equal((await w.api('POST', `/api/guilds/${G}/setup`, { session: owner, body: { shopName: 'My Shop' } })).json.error, 'bot_not_in_guild');
  w.clock.t += 11 * 60 * 1000;
  assert.equal((await w.api('POST', `/api/guilds/${G}/setup`, { session: owner, body: { shopName: 'My Shop' } })).json.error, 'reauth_required');
});

test('access page is owner-only, validated against real roles, and re-auth protected', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grants([ROLE_STAFF, ['view', 'settings.edit']]) });
  const staff = await w.login(STAFF);
  assert.equal((await w.api('PUT', `/api/guilds/${G}/access`, { session: staff, body: { grants: [], staffRoleIds: [] } })).status, 403);
  const owner = await w.login(OWNER);
  const bad = await w.api('PUT', `/api/guilds/${G}/access`, { session: owner, body: { grants: [{ roleId: '123456789012345678', scopes: ['view'] }], staffRoleIds: [] } });
  assert.equal(bad.status, 400);
  const badScope = await w.api('PUT', `/api/guilds/${G}/access`, { session: owner, body: { grants: [{ roleId: ROLE_STAFF, scopes: ['administrator'] }], staffRoleIds: [] } });
  assert.equal(badScope.status, 400);
  const ok = await w.api('PUT', `/api/guilds/${G}/access`, { session: owner, body: { grants: [{ roleId: ROLE_HISTORY, scopes: ['view', 'transactions.history'] }], staffRoleIds: [ROLE_STAFF] } });
  assert.equal(ok.status, 200);
  const stored = await w.db.getShop(G);
  assert.deepEqual(stored.config.rbac.grants, [{ roleId: ROLE_HISTORY, scopes: ['view', 'transactions.history'] }]);
  assert.deepEqual(stored.config.ticket.staffRoleIds, [ROLE_STAFF]);
  // the generic settings response never carries the access grants
  const shop = await w.api('GET', `/api/guilds/${G}/shop`, { session: owner });
  assert.equal(shop.json.config.rbac, undefined);
  // a sync is queued so the bot picks the change up
  assert.ok((await w.db.tasks.listRecent(G)).some((t) => t.type === 'sync_shop'));
});

test('generic settings saves cannot change access grants or notification toggles without rights', async () => {
  const w = await makeWorker();
  const cfg = await seedShop(w, { rbac: grants([ROLE_STAFF, ['view', 'settings.edit']]) });
  const staff = await w.login(STAFF);
  const c = JSON.parse(JSON.stringify(cfg));
  c.rbac = grants([ROLE_STAFF, ['view', 'settings.edit', 'archive.manage', 'webhooks.manage']]);
  c.notifications.events.orderCreated = true;
  const res = await w.api('PUT', `/api/guilds/${G}/shop`, { session: staff, body: { config: c } });
  assert.equal(res.status, 403, 'toggling notifications needs webhooks.manage');
  const stored = (await w.db.getShop(G)).config;
  assert.deepEqual(stored.rbac, cfg.rbac, 'rbac in the request body is ignored');
});

test('/api/me lists only servers the person can use, with live scopes', async () => {
  const w = await makeWorker();
  await seedShop(w, { rbac: grants([ROLE_STAFF, ['view']]) });
  const owner = await w.login(OWNER);
  const staff = await w.login(STAFF);
  const admin = await w.login(ADMIN);
  const me = async (s) => (await w.api('GET', '/api/me', { session: s })).json.guilds;
  assert.equal((await me(owner))[0].scopes.length, 8);
  assert.deepEqual((await me(staff))[0].scopes, ['view']);
  assert.deepEqual(await me(admin), [], 'Administrator alone sees no RoShop server');
});

// ---------------------------------------------------------------- queued dashboard actions

test('publishing the panel and saving settings queue bot tasks with strict payloads', async () => {
  const w = await makeWorker();
  const cfg = await seedShop(w);
  const owner = await w.login(OWNER);
  const pub = await w.api('POST', `/api/guilds/${G}/panel/publish`, { session: owner, body: { channelId: CH_TEXT } });
  assert.equal(pub.status, 202);
  const bad = await w.api('POST', `/api/guilds/${G}/panel/publish`, { session: owner, body: { channelId: '123456789012345678' } });
  assert.equal(bad.json.error, 'bad_channel');
  const tasks = await w.db.tasks.listRecent(G);
  assert.equal(tasks[0].type, 'publish_panel');
  const raw = JSON.parse(w.binding.sqlite.prepare('SELECT payload FROM bot_tasks WHERE type = ?').get('publish_panel').payload);
  assert.deepEqual(Object.keys(raw).sort(), ['channelId', 'guildId', 'requestedBy']);
  assert.equal(raw.requestedBy, OWNER);
  // a settings save queues a sync that carries NO configuration
  const c = JSON.parse(JSON.stringify(cfg)); c.shopName = 'Renamed';
  assert.equal((await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body: { config: c } })).status, 200);
  const sync = JSON.parse(w.binding.sqlite.prepare('SELECT payload FROM bot_tasks WHERE type = ?').get('sync_shop').payload);
  assert.deepEqual(sync, { guildId: G });
});

test('no HTTP route accepts a task type or payload from a client', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const owner = await w.login(OWNER);
  for (const path of [`/api/guilds/${G}/tasks`, '/api/tasks', '/api/queue']) {
    const res = await w.api('POST', path, { session: owner, body: { type: 'sync_shop', payload: { guildId: G, config: { shopName: 'evil' } } } });
    assert.ok([404, 405].includes(res.status), `${path} -> ${res.status}`);
  }
});

test('refresh requests are throttled to one per 30 seconds', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const owner = await w.login(OWNER);
  const a = await w.api('POST', `/api/guilds/${G}/refresh`, { session: owner });
  const b = await w.api('POST', `/api/guilds/${G}/refresh`, { session: owner });
  assert.equal(a.status, 202);
  assert.equal(b.json.taskId, a.json.taskId);
});


// ---------------------------------------------------------------- one login for the whole dashboard (default)

test('one login covers sensitive and routine operations for the whole session; permissions are still checked on each one', async () => {
  const w = await makeWorker();
  const cfg = await seedShop(w, { rbac: grants([ROLE_STAFF, ['view', 'settings.edit', 'webhooks.manage', 'archive.manage']]) });
  cfg.paymentMethods = [{ id: 'gcash', label: 'GCash', instructions: 'Send to 0917', enabled: true, qr: null }];
  await w.db.updateShopConfig(G, cfg);
  const owner = await w.login(OWNER);
  const staff = await w.login(STAFF);
  w.clock.t += 3 * 24 * 60 * 60 * 1000; // days later, same login: no new Discord prompt
  assert.equal((await w.api('PUT', `/api/guilds/${G}/webhook`, { session: staff, body: { channelId: CH_HOOK } })).status, 202);
  const current = (await w.api('GET', `/api/guilds/${G}/shop`, { session: owner })).json.config;
  current.paymentMethods[0].label = 'Changed label';
  assert.equal((await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body: { config: current } })).status, 200);
  // authorization is still independent of authentication: staff with settings.edit cannot change ticket-staff roles (owner only)
  const edited = JSON.parse(JSON.stringify(current)); edited.ticket.staffRoleIds = [ROLE_STAFF];
  assert.equal((await w.api('PUT', `/api/guilds/${G}/shop`, { session: staff, body: { config: edited } })).status, 403);
  // and a stranger with a valid login still gets nothing
  const stranger = await w.login(STRANGER);
  assert.equal((await w.api('PUT', `/api/guilds/${G}/webhook`, { session: stranger, body: { channelId: CH_HOOK } })).status, 403);
});

test('the session still ends when it expires, on logout, and when Discord revokes the token', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const a = await w.login(OWNER);
  w.clock.t += 7 * 24 * 60 * 60 * 1000 + 1000;
  assert.equal((await w.api('GET', '/api/session', { session: a })).json.error, 'unauthenticated');
  const b = await w.login(OWNER);
  assert.equal((await w.api('GET', '/api/session', { session: b })).status, 200);
  await w.send('POST', '/auth/logout', { headers: { cookie: b.cookie, origin: BASE, 'x-csrf-token': b.csrf } });
  assert.equal((await w.api('GET', '/api/session', { session: b })).json.error, 'unauthenticated');
  const c = await w.login(OWNER);
  w.fake.tokenUser.clear(); // Discord no longer accepts the token
  assert.equal((await w.api('GET', `/api/guilds/${G}/shop`, { session: c })).json.error, 'unauthenticated');
  assert.equal((await w.api('GET', '/api/session', { session: c })).json.error, 'unauthenticated', 'the dead session is gone, not just refused once');
});

test('/api/session answers from the stored session without asking Discord', async () => {
  const w = await makeWorker();
  const s = await w.login(OWNER);
  const before = w.fake.calls?.length ?? 0;
  const res = await w.api('GET', '/api/session', { session: s });
  assert.equal(res.status, 200);
  assert.deepEqual([res.json.csrfToken, res.json.user.id], [s.csrf, OWNER]);
  assert.equal(w.fake.calls?.length ?? 0, before, 'no Discord request was made');
  assert.equal((await w.send('GET', '/api/session')).status, 401);
});

test('visiting the sign-in link while signed in goes straight back; no second trip to Discord', async () => {
  const w = await makeWorker();
  const s = await w.login(OWNER);
  const again = await w.send('GET', '/auth/login?next=%23%2Fg%2F111%2Fsettings', { headers: { cookie: s.cookie } });
  assert.equal(again.status, 302);
  assert.equal(again.headers.get('location'), '/#/g/111/settings');
  assert.ok(!again.headers.getSetCookie().some((c) => c.includes('rs_oauth')), 'no OAuth state was started');
  const confirm = await w.send('GET', '/auth/login?reauth=1', { headers: { cookie: s.cookie } });
  assert.equal(new URL(confirm.headers.get('location')).hostname, 'discord.com', 'an explicit re-confirmation still goes through Discord');
  const signedOut = await w.send('GET', '/auth/login');
  assert.equal(new URL(signedOut.headers.get('location')).hostname, 'discord.com');
});

test('the task runner starts only after a request that queued work', async () => {
  let drains = 0;
  const w = await makeWorker({ runner: () => ({ drain: async () => { drains += 1; return { ran: 0, outcomes: [] }; }, refreshGuild: async () => ({ present: true }) }) });
  await seedShop(w);
  const owner = await w.login(OWNER);
  assert.equal((await w.api('POST', `/api/guilds/${G}/refresh`, { session: owner })).json.deduped, false); await w.flush();
  assert.equal(drains, 1, 'a request that queued a task starts the runner once');
  const again = await w.api('POST', `/api/guilds/${G}/refresh`, { session: owner }); await w.flush();
  assert.equal(again.json.deduped, true);
  assert.equal(drains, 1, 'a successful request that queued nothing does not start it again');
  const cfg = (await w.api('GET', `/api/guilds/${G}/shop`, { session: owner })).json.config;
  assert.equal((await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body: { config: cfg } })).status, 200); await w.flush();
  assert.equal(drains, 2, 'saving settings queues a sync and starts the runner');
});
