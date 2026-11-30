// Roblox profile lookup for the order confirmation step. Uses Roblox's public web APIs (no key needed).
// Everything is bounded: a short timeout, a small concurrency limit (so a rush of orders cannot hammer Roblox),
// one retry on a rate limit or server error, and a short cache so repeated lookups of one name cost one call.
const USERS_URL = 'https://users.roblox.com/v1/usernames/users';
const THUMB_URL = 'https://thumbnails.roblox.com/v1/users/avatar-headshot';
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;

export function createRobloxClient({ fetchImpl = globalThis.fetch, timeoutMs = 8000, maxConcurrent = 3, cacheMs = 10 * 60_000, retryDelayMs = 800, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const cache = new Map(); // lowercase name -> { at, profile }
  const waiting = [];
  let active = 0;

  async function limited(fn) {
    if (active >= maxConcurrent) await new Promise((resolve) => waiting.push(resolve));
    active += 1;
    try { return await fn(); } finally { active -= 1; waiting.shift()?.(); }
  }

  async function request(url, init) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let res;
      try { res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }); } catch { res = null; }
      if (res?.ok) { try { return { ok: true, json: await res.json() }; } catch { return { ok: false }; } }
      const retryable = !res || res.status === 429 || res.status >= 500;
      if (!retryable || attempt === 1) return { ok: false, status: res?.status ?? 0 };
      await sleep(retryDelayMs);
    }
    return { ok: false };
  }

  /**
   * Returns { status: 'found', profile } | { status: 'not_found' } | { status: 'invalid' } | { status: 'unavailable' }.
   * profile: { id, name, displayName, avatarUrl|null, profileUrl }. Never throws.
   */
  async function lookup(username) {
    const name = String(username ?? '').trim();
    if (!USERNAME_RE.test(name)) return { status: 'invalid' };
    const key = name.toLowerCase();
    const hit = cache.get(key);
    if (hit && now() - hit.at < cacheMs) return { status: 'found', profile: hit.profile };
    return limited(async () => {
      const found = await request(USERS_URL, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ usernames: [name], excludeBannedUsers: true }) });
      if (!found.ok) return { status: 'unavailable' };
      const user = Array.isArray(found.json?.data) ? found.json.data[0] : null;
      if (!user || !Number.isSafeInteger(Number(user.id))) return { status: 'not_found' };
      const id = String(user.id);
      let avatarUrl = null; // the picture is a courtesy: a failure here never blocks the lookup
      const thumb = await request(`${THUMB_URL}?userIds=${id}&size=150x150&format=Png&isCircular=false`, { headers: { accept: 'application/json' } });
      const url = thumb.ok ? thumb.json?.data?.[0]?.imageUrl : null;
      if (typeof url === 'string' && /^https:\/\//.test(url)) avatarUrl = url;
      const profile = { id, name: String(user.name ?? name), displayName: String(user.displayName ?? user.name ?? name), avatarUrl, profileUrl: `https://www.roblox.com/users/${id}/profile` };
      cache.set(key, { at: now(), profile });
      if (cache.size > 500) cache.delete(cache.keys().next().value);
      return { status: 'found', profile };
    });
  }

  return { lookup };
}
