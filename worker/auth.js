// Discord OAuth login, D1-backed sessions and the live authorization checks.
//
// Sessions hold identity and authentication time only (plus the user's Discord token, encrypted,
// so access can be re-checked live). They never hold roles, permissions or guild lists.

import { DISPLAY_CACHE_MS, OAUTH_STATE_TTL_MS, SCOPES, SESSION_TTL_MS } from '../shared/constants.js';
import { sha256Hex } from '../shared/crypto.js';
import { randomToken } from '../shared/ids.js';
import { hasAny, scopesFor } from '../shared/rbac.js';
import { DiscordApiError } from './discord.js';
import { HttpError, parseCookies, serializeCookie } from './http.js';

const NEXT_RE = /^#\/[A-Za-z0-9/_-]{0,120}$/;

export function createAuth({ config, db, vault, discord, logger, now = () => Date.now() }) {
  const secure = config.baseUrl.startsWith('https:');
  const prefix = secure ? '__Host-' : '';
  const names = { session: `${prefix}rs_session`, state: `${prefix}rs_oauth`, next: `${prefix}rs_next` };
  const redirectUri = `${config.baseUrl}/auth/callback`;
  // One login covers the session. A shorter window for sensitive changes is an opt-in (REAUTH_WINDOW_MINUTES); the session itself is still
  // bounded by its own expiry, logout, and a live check of the person's Discord token and roles on every protected request.
  const reauthWindowMs = config.reauthWindowMinutes > 0 ? config.reauthWindowMinutes * 60_000 : SESSION_TTL_MS;
  const safeNext = (next) => (NEXT_RE.test(next ?? '') ? next : '');
  const displayCache = new Map(); // session hash -> { at, guilds } (non-sensitive display data only)
  const iso = (ms) => new Date(ms).toISOString();
  const clearAll = () => Object.values(names).map((n) => serializeCookie(n, '', { maxAge: 0, secure }));

  async function loginRedirect({ reauth = false, next = '' } = {}) {
    const state = randomToken(24);
    await db.sessions.createOauthState(await sha256Hex(state), iso(now() + OAUTH_STATE_TTL_MS));
    const url = new URL('https://discord.com/oauth2/authorize');
    url.search = new URLSearchParams({
      client_id: config.discordClientId, redirect_uri: redirectUri, response_type: 'code',
      scope: 'identify guilds guilds.members.read', state,
      // Normal login is seamless. Re-authentication asks Discord to show the consent screen so a person must act.
      prompt: reauth ? 'consent' : 'none',
    }).toString();
    const cookies = [serializeCookie(names.state, state, { maxAge: OAUTH_STATE_TTL_MS / 1000, secure })];
    if (NEXT_RE.test(next)) cookies.push(serializeCookie(names.next, encodeURIComponent(next), { maxAge: OAUTH_STATE_TTL_MS / 1000, secure }));
    return { location: url.toString(), cookies };
  }

  /** Completes the callback. Returns { cookies, location, replacedToken } or throws HttpError. */
  async function finishLogin({ query, cookieHeader }) {
    const cookies = parseCookies(cookieHeader);
    const state = query.get('state');
    const code = query.get('code');
    if (query.get('error')) throw new HttpError(400, 'login_cancelled', 'Login was cancelled.');
    if (!state || !code || state !== cookies[names.state]) throw new HttpError(400, 'bad_state', 'Login session expired. Please try again.');
    if (!(await db.sessions.consumeOauthState(await sha256Hex(state)))) throw new HttpError(400, 'bad_state', 'Login session expired. Please try again.'); // one-time use

    let token; let user;
    try {
      token = await discord.exchangeCode({ code, redirectUri });
      if (typeof token.access_token !== 'string') throw new DiscordApiError('error', 0);
      user = await discord.getUser(token.access_token);
      if (!user?.id) throw new DiscordApiError('error', 0);
    } catch (e) {
      if (token?.access_token) discord.revoke(token.access_token).catch(() => {});
      logger.warn('login failed at discord', { kind: e.kind });
      throw new HttpError(502, 'discord_error', 'Discord could not confirm your login. Try again.');
    }

    // 7 days, but never longer than the Discord access token the session depends on (Discord reports its life in seconds).
    const tokenLifeMs = Number(token.expires_in) > 0 ? Number(token.expires_in) * 1000 : Infinity;
    const lifeMs = Math.min(SESSION_TTL_MS, tokenLifeMs);
    const sessionToken = randomToken(32);
    const hash = await sha256Hex(sessionToken);
    const sealed = await vault.encrypt('session-token', token.access_token, hash);
    await db.sessions.create({
      hash, csrf: randomToken(24), userId: String(user.id),
      userName: String(user.global_name ?? user.username ?? 'User').slice(0, 80), avatar: user.avatar ?? null,
      tokenCiphertext: sealed.ciphertext, tokenIv: sealed.iv, keyVersion: sealed.keyVersion, expiresAt: iso(now() + lifeMs),
    });
    // The refresh token Discord returned is intentionally discarded.

    // A re-login replaces the previous session: delete it and revoke its token.
    let replacedToken = null;
    const old = cookies[names.session];
    if (old) {
      const prior = await db.sessions.get(await sha256Hex(old));
      if (prior) { replacedToken = await openToken(prior); await db.sessions.remove(prior.hash); }
    }
    let next = '';
    try { next = decodeURIComponent(cookies[names.next] ?? ''); } catch { next = ''; }
    logger.info('login', { reauth: Boolean(old) });
    return {
      location: `/${NEXT_RE.test(next) ? next : ''}`,
      cookies: [serializeCookie(names.session, sessionToken, { maxAge: Math.floor(lifeMs / 1000), secure }), serializeCookie(names.state, '', { maxAge: 0, secure }), serializeCookie(names.next, '', { maxAge: 0, secure })],
      replacedToken,
    };
  }

  async function openToken(session) {
    if (!session.token) return null;
    try { return await vault.decrypt('session-token', session.token, session.hash); } catch { return null; }
  }

  /** The signed-in session for a request, or null. */
  async function getSession(request) {
    const raw = parseCookies(request.headers.get('cookie') ?? '')[names.session];
    if (!raw) return null;
    return db.sessions.get(await sha256Hex(raw));
  }

  async function destroy(session) {
    const token = await openToken(session);
    await db.sessions.remove(session.hash);
    return token; // the caller revokes it in the background
  }

  // ------------------------------------------------------------------ live authorization (per request)
  function forRequest(session) {
    const memo = new Map();
    const once = (key, fn) => { if (!memo.has(key)) memo.set(key, fn()); return memo.get(key); };

    const token = () => once('token', async () => {
      const t = await openToken(session);
      if (!t) { await db.sessions.remove(session.hash); throw new HttpError(401, 'unauthenticated', 'Please log in again.'); }
      return t;
    });

    /** Turn Discord failures into safe HTTP errors. Anything uncertain fails closed. */
    const live = async (fn) => {
      try { return await fn(await token()); } catch (e) {
        if (!(e instanceof DiscordApiError)) throw e;
        if (e.kind === 'unauthorized') { await db.sessions.remove(session.hash); throw new HttpError(401, 'unauthenticated', 'Your Discord session ended. Please log in again.'); }
        logger.warn('authorization check failed at discord', { kind: e.kind, status: e.status });
        throw new HttpError(503, 'authorization_unavailable', 'Could not confirm your current access with Discord. No protected data was loaded.');
      }
    };

    const member = (guildId) => once(`m:${guildId}`, () => live((t) => discord.getMember(guildId, t)));
    const ownerEntry = (guildId) => once(`o:${guildId}`, () => live((t) => discord.getGuildEntry(guildId, t)));
    const isOwner = async (guildId) => (await ownerEntry(guildId))?.owner === true;

    const recent = () => Date.parse(session.createdAt) + reauthWindowMs >= now();
    const requireRecent = () => {
      if (!recent()) throw new HttpError(401, 'reauth_required', 'Please confirm it is you to continue.');
    };

    /**
     * Authorise one operation against CURRENT Discord membership and the stored role grants.
     * any: scopes of which at least one is required. ownerOnly: only the real server owner.
     * sensitive: additionally requires a login within the last 10 minutes.
     */
    async function access(guildId, { any = [], ownerOnly = false, sensitive = false, config = null }) {
      let scopes = null;
      let memberFailure = null;
      if (!ownerOnly) {
        // The role lookup is only needed for people who are not the owner. If Discord cannot answer it (a missing
        // `guilds.members.read` grant, a rate limit, a brief outage) that must not hide the owner's own live
        // `owner` flag below, so the failure is remembered and only applies when the owner check does not pass.
        try {
          const m = await member(guildId);
          if (m) {
            const held = scopesFor({ isOwner: false, roleIds: Array.isArray(m.roles) ? m.roles : [], config });
            if (hasAny(held, any)) scopes = held;
          }
        } catch (e) {
          if (!(e instanceof HttpError) || e.code !== 'authorization_unavailable') throw e; // sessions ending (401) and anything else still stop here
          memberFailure = e;
        }
      }
      if (!scopes) {
        if (!(await isOwner(guildId))) {
          if (memberFailure) throw memberFailure; // not provably the owner and roles unknown: fail closed, as before
          throw new HttpError(403, 'forbidden', ownerOnly ? 'Only the server owner can do this.' : 'You do not have permission to do this.');
        }
        scopes = new Set(SCOPES);
      }
      if (sensitive) requireRecent();
      return { scopes };
    }

    return { access, isOwner, member, requireRecent, recent };
  }

  // ------------------------------------------------------------------ display-only guild list (30 s cache)
  async function displayGuilds(session, az) {
    const hit = displayCache.get(session.hash);
    if (hit && now() - hit.at < DISPLAY_CACHE_MS) return hit.guilds;
    const guilds = await az.__list(session);
    displayCache.set(session.hash, { at: now(), guilds });
    if (displayCache.size > 2000) displayCache.delete(displayCache.keys().next().value);
    return guilds;
  }

  async function listGuildsLive(session) {
    const t = await openToken(session);
    if (!t) throw new HttpError(401, 'unauthenticated', 'Please log in again.');
    try { return await discord.listGuilds(t); } catch (e) {
      if (e instanceof DiscordApiError && e.kind === 'unauthorized') { await db.sessions.remove(session.hash); throw new HttpError(401, 'unauthenticated', 'Your Discord session ended. Please log in again.'); }
      logger.warn('guild list failed at discord', { kind: e.kind, status: e.status });
      throw new HttpError(503, 'authorization_unavailable', 'Could not confirm your current access with Discord. No protected data was loaded.');
    }
  }

  return { names, secure, safeNext, loginRedirect, finishLogin, getSession, destroy, forRequest, displayGuilds: (session) => displayGuilds(session, { __list: listGuildsLive }), clearAll, openToken };
}
