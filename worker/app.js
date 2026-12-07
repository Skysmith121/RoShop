// The Worker's request pipeline: security headers, rate limiting, login, session API, signed bot API
// and static dashboard files. Pure Request -> Response, so it runs in Workers and in Node tests.

import { createRateLimiter } from '../shared/http.js';
import { ArchiveError, D1Error } from '../database/index.js';
import { createBotApi } from './botApi.js';
import { DiscordApiError } from './discord.js';
import { HttpError, createRouter, jsonResponse, parseJson, readText, safeEqual } from './http.js';
import { registerApiRoutes } from './routes.js';
import { runWithTiming, serverTimingHeader, timingLogFields } from './timing.js';

const ARCHIVE_STATUS = { not_found: 404, already_completed: 410, not_ready: 409, checksum_mismatch: 409, not_confirmed: 409, integrity: 500 };
// The dashboard files, plus the three public information pages (served from dashboard/terms.html, privacy.html and docs.html).
const STATIC_OK = /^\/(index\.html|src\/|public\/|(terms|privacy|docs)\/?$)/;

export function createWorkerApp({ config, db, vault, discord, auth, notifier, logger, assets, interactions, taskRunner, externalLimiters = {}, robloxFetch, now = () => Date.now() }) {
  const secure = config.baseUrl.startsWith('https:');
  const local = {
    api: createRateLimiter({ windowMs: 60_000, max: 300 }),
    auth: createRateLimiter({ windowMs: 60_000, max: 30 }),
    internal: createRateLimiter({ windowMs: 60_000, max: 1200 }),
    health: createRateLimiter({ windowMs: 60_000, max: 12 }),
  };
  /** The Cloudflare rate-limit binding (when configured) is checked first; the in-memory limiter is a backstop. */
  const allowed = async (kind, key) => {
    const ext = externalLimiters[kind];
    if (ext) { try { if ((await ext.limit({ key })).success === false) return false; } catch { /* binding trouble must not block traffic */ } }
    return local[kind].take(key, now());
  };

  const csp = ["default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' https://cdn.discordapp.com https://*.rbxcdn.com data:", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'"].join('; ');
  const baseHeaders = {
    'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()', 'cross-origin-opener-policy': 'same-origin',
    'content-security-policy': csp,
    ...(secure ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {}),
  };

  const api = createRouter();
  const internal = createRouter();
  // Counts tasks the dashboard queues, so the task runner is only started after a request that actually queued something.
  let tasksQueued = 0;
  registerApiRoutes({ router: api, db, config, auth, notifier, logger, now, robloxFetch, refreshGuild: taskRunner ? taskRunner.refreshGuild : null, onTaskQueued: () => { tasksQueued += 1; } });
  const bot = createBotApi({ db, config, vault, notifier, logger, now });
  internal.add('POST', '/internal/transactions', (c) => bot.recordTransaction(c.body, c.ctx));
  internal.add('GET', '/internal/shops', () => bot.listShops());
  internal.add('GET', '/internal/shops/:guild', (c) => bot.getShop(c.params.guild));
  internal.add('POST', '/internal/payment-qr', (c) => bot.savePaymentQr(c.body));
  internal.add('POST', '/internal/queue/claim', (c) => bot.claim(c.body));
  internal.add('POST', '/internal/heartbeat', (c) => bot.heartbeat(c.body));
  internal.add('POST', '/internal/queue/:id/ack', (c) => bot.ack(c.params.id, c.body));
  internal.add('POST', '/internal/queue/:id/extend', (c) => bot.extend(c.params.id, c.body));
  internal.add('POST', '/internal/snapshots', (c) => bot.snapshot(c.body));
  internal.add('POST', '/internal/events', (c) => bot.event(c.body, c.ctx));

  const withHeaders = (res, extra = {}) => {
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries({ ...baseHeaders, ...extra })) headers.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
  const json = (status, body, extra) => withHeaders(jsonResponse(status, body), extra);
  const redirect = (location, cookies = []) => {
    const headers = new Headers({ location, 'cache-control': 'no-store' });
    for (const c of cookies) headers.append('set-cookie', c);
    return withHeaders(new Response(null, { status: 302, headers }));
  };
  const toResponse = (result) => {
    if (result instanceof Response) return withHeaders(result);
    if (result?.raw) return withHeaders(new Response(result.raw.body, { status: result.raw.status, headers: result.raw.headers }));
    // Only the explicit { status: <number>, body } form sets an HTTP status; a plain object is the body itself,
    // even when it has its own `status` field (for example a webhook's 'active' / 'stale').
    if (result && typeof result.status === 'number' && 'body' in result) return json(result.status, result.body);
    return json(200, result ?? {});
  };
  const need = (cond, status, code, message) => { if (!cond) throw new HttpError(status, code, message); };
  const revokeInBackground = (ctx, token) => { if (token) ctx.waitUntil(discord.revoke(token).catch(() => {})); };

  // Every request is timed (database and Discord calls are added by worker/timing.js); /api answers carry it as a Server-Timing header.
  const handle = (request, ctx) => runWithTiming((timing) => handleTimed(request, ctx, timing));

  async function handleTimed(request, ctx, timing) {
    const started = now();
    const requestId = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method === 'HEAD' ? 'GET' : request.method;
    const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
    let status = 500;
    try {
      let response;
      if (pathname === '/health' && method === 'GET') response = json(200, { http: 'ok' });
      else if (pathname === '/health/database' && method === 'GET') {
        need(await allowed('health', ip), 429, 'rate_limited');
        let state = { database: 'unavailable' };
        try {
          const ping = await Promise.race([db.ping(), new Promise((r) => setTimeout(() => r(false), 6000))]);
          if (ping) { const schema = await db.schemaStatus(); state = schema.ok ? { database: 'ok' } : { database: 'schema_missing', missing: schema.missing }; }
        } catch { state = { database: 'unavailable' }; }
        response = json(state.database === 'ok' ? 200 : 503, { http: 'ok', ...state });
      } else if (pathname === '/discord' && interactions) response = await interactions.handle(request, ctx); // Discord HTTP Interactions (signed by Discord, no session)
      else if (pathname.startsWith('/auth/')) response = await handleAuth(request, url, method, ip, ctx);
      else if (pathname.startsWith('/internal/')) response = await handleInternal(request, url, method, ip, ctx);
      else if (pathname.startsWith('/api/')) response = await handleApi(request, url, method, ip, ctx);
      else if ((method === 'GET') && STATIC_OK.test(pathname === '/' ? '/index.html' : pathname)) {
        response = withHeaders(await assets.fetch(request), { 'cache-control': 'no-cache' });
      } else throw new HttpError(404, 'not_found');
      status = response.status;
      return withTiming(response, pathname, timing);
    } catch (e) {
      const res = errorResponse(e, requestId, pathname);
      status = res.status;
      return withTiming(res, pathname, timing);
    } finally {
      if (!pathname.startsWith('/health') && !/^\/(src|public)\//.test(pathname)) logger.info('request', { requestId, method: request.method, path: pathname, status, ms: now() - started, ...timingLogFields(timing) });
    }
  }

  function withTiming(res, pathname, timing) {
    if (!pathname.startsWith('/api/')) return res;
    try { res.headers.set('server-timing', serverTimingHeader(timing)); } catch { /* an immutable response simply goes without it */ }
    return res;
  }

  function errorResponse(e, requestId, pathname) {
    if (e instanceof HttpError) return json(e.status, { error: e.code, ...(e.message && e.message !== e.code ? { message: e.message } : {}) });
    if (e instanceof ArchiveError) return json(ARCHIVE_STATUS[e.code] ?? 500, { error: e.code, message: e.message });
    if (e instanceof D1Error) { logger.error('database error', { requestId, error: e }); return json(503, { error: 'database_unavailable', message: 'The database is not reachable right now. Try again shortly.' }); }
    if (e instanceof DiscordApiError) { logger.warn('discord error', { requestId, kind: e.kind }); return json(503, { error: 'authorization_unavailable', message: 'Could not confirm your current access with Discord. No protected data was loaded.' }); }
    logger.error('unhandled error', { requestId, path: pathname, error: e });
    return json(500, { error: 'internal', message: 'Something went wrong.', requestId });
  }

  // ------------------------------------------------------------------ /auth
  async function handleAuth(request, url, method, ip, ctx) {
    need(await allowed('auth', ip), 429, 'rate_limited');
    const { pathname } = url;
    if (pathname === '/auth/login' && method === 'GET') {
      const reauth = url.searchParams.get('reauth') === '1';
      const next = url.searchParams.get('next') ?? '';
      // Already signed in: one login covers the whole dashboard, so go straight back instead of sending the person to Discord again.
      // (An explicit re-confirmation, reauth=1, still goes through Discord.) A session Discord has since ended is caught by the next API call.
      if (!reauth && await auth.getSession(request)) return redirect(`/${auth.safeNext(next)}`);
      const { location, cookies } = await auth.loginRedirect({ reauth, next });
      return redirect(location, cookies);
    }
    if (pathname === '/auth/callback' && method === 'GET') {
      try {
        const done = await auth.finishLogin({ query: url.searchParams, cookieHeader: request.headers.get('cookie') ?? '' });
        revokeInBackground(ctx, done.replacedToken);
        return redirect(done.location, done.cookies);
      } catch (e) {
        const code = e instanceof HttpError ? e.code : 'login_failed';
        logger.warn('login failed', { code });
        return redirect(`/#/login?error=${encodeURIComponent(code)}`);
      }
    }
    if (pathname === '/auth/logout' && method === 'POST') {
      const session = await auth.getSession(request);
      need(session, 401, 'unauthenticated');
      need(request.headers.get('origin') === config.baseUrl && safeEqual(request.headers.get('x-csrf-token'), session.csrf), 403, 'bad_csrf');
      revokeInBackground(ctx, await auth.destroy(session));
      const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      for (const c of auth.clearAll()) headers.append('set-cookie', c);
      return withHeaders(new Response(JSON.stringify({ ok: true }), { status: 200, headers }));
    }
    throw new HttpError(404, 'not_found');
  }

  // ------------------------------------------------------------------ /internal (signed by the bot)
  async function handleInternal(request, url, method, ip, ctx) {
    need(await allowed('internal', ip), 429, 'rate_limited');
    const raw = method === 'GET' ? '' : await readText(request, 64 * 1024);
    await bot.authenticate(request, raw);
    const found = internal.match(method, url.pathname);
    if (!found) throw new HttpError(internal.hasPath(url.pathname) ? 405 : 404, 'not_found');
    const result = await found.route.handler({ request, url, params: found.params, body: method === 'GET' ? {} : parseJson(raw), ctx });
    return toResponse(result);
  }

  // ------------------------------------------------------------------ /api (signed-in people)
  async function handleApi(request, url, method, ip, ctx) {
    need(await allowed('api', ip), 429, 'rate_limited', 'Too many requests. Slow down.');
    const session = await auth.getSession(request);
    need(session, 401, 'unauthenticated', 'Please log in.');
    need(await allowed('api', `s:${session.hash}`), 429, 'rate_limited', 'Too many requests. Slow down.');
    const found = api.match(method, url.pathname);
    if (!found) throw new HttpError(api.hasPath(url.pathname) ? 405 : 404, 'not_found');
    let body = {};
    if (method !== 'GET') {
      need(request.headers.get('origin') === config.baseUrl, 403, 'bad_origin', 'Cross-site requests are not allowed.');
      need(safeEqual(request.headers.get('x-csrf-token'), session.csrf), 403, 'bad_csrf', 'Session check failed. Reload the page.');
      if (method !== 'DELETE') need(/^application\/json/i.test(request.headers.get('content-type') ?? ''), 415, 'unsupported_media_type');
      body = parseJson(await readText(request, 128 * 1024));
    }
    const queuedBefore = tasksQueued;
    const result = await found.route.handler({ request, url, params: found.params, body, session, az: auth.forRequest(session), ctx });
    // A change that queued dashboard work (setup, sync, publish, webhook) is carried out right away, after the reply is sent.
    // A request that queued nothing does not start the runner (the 5-minute trigger remains the safety net for anything left over).
    if (taskRunner && method !== 'GET' && tasksQueued !== queuedBefore) ctx.waitUntil(taskRunner.drain().catch((e) => logger.warn('could not run queued tasks', { error: e })));
    return toResponse(result);
  }

  return { handle };
}
