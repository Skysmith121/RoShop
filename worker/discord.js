// Discord REST calls made from the Worker with the SIGNED-IN USER's OAuth token.
// (The bot token never leaves the bot.) Used for live membership and ownership checks.

export class DiscordApiError extends Error {
  constructor(kind, status, message) { super(message ?? kind); this.name = 'DiscordApiError'; this.kind = kind; this.status = status; }
}

export function createDiscordUserClient({ apiBase, clientId, clientSecret, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  async function call(path, { token, method = 'GET', body, headers = {} } = {}) {
    let res;
    try {
      res = await fetchImpl(`${apiBase}${path}`, {
        method, body, signal: AbortSignal.timeout(timeoutMs),
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      });
    } catch {
      throw new DiscordApiError('unavailable', 0, 'Could not reach Discord.');
    }
    if (res.status === 401) throw new DiscordApiError('unauthorized', 401);
    if (res.status === 404) throw new DiscordApiError('not_found', 404);
    if (res.status === 429) throw new DiscordApiError('rate_limited', 429);
    if (!res.ok) throw new DiscordApiError(res.status >= 500 ? 'unavailable' : 'error', res.status);
    try { return await res.json(); } catch { return {}; }
  }

  const form = (obj) => ({ body: new URLSearchParams(obj), headers: { 'content-type': 'application/x-www-form-urlencoded' } });

  return {
    exchangeCode: ({ code, redirectUri }) => call('/oauth2/token', { method: 'POST', ...form({ client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', code, redirect_uri: redirectUri }) }),
    getUser: (token) => call('/users/@me', { token }),
    /** The user's membership record in one server (roles included), or null if they are not a member. */
    async getMember(guildId, token) {
      try { return await call(`/users/@me/guilds/${guildId}/member`, { token }); } catch (e) { if (e.kind === 'not_found') return null; throw e; }
    },
    async listGuilds(token) {
      const list = await call('/users/@me/guilds?limit=200', { token });
      return Array.isArray(list) ? list : [];
    },
    /** One server's entry from the user's guild list (it carries the live `owner` flag), or null. */
    async getGuildEntry(guildId, token) {
      const before = (BigInt(guildId) - 1n).toString();
      const hit = await call(`/users/@me/guilds?after=${before}&limit=1`, { token });
      if (Array.isArray(hit) && hit[0]?.id === guildId) return hit[0];
      // Fallback if the targeted lookup is not honoured: scan the list (a few pages at most).
      let after = '0';
      for (let page = 0; page < 5; page += 1) {
        const list = await call(`/users/@me/guilds?after=${after}&limit=200`, { token });
        if (!Array.isArray(list) || list.length === 0) return null;
        const found = list.find((g) => g.id === guildId);
        if (found) return found;
        if (list.length < 200) return null;
        after = list[list.length - 1].id;
      }
      return null;
    },
    revoke: (token) => call('/oauth2/token/revoke', { method: 'POST', ...form({ client_id: clientId, client_secret: clientSecret, token }) }),
  };
}
