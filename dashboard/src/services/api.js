// Thin fetch wrapper: adds the CSRF token to state-changing requests and normalises errors.

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message || body?.error || `Request failed (${status})`);
    this.status = status;
    this.code = body?.error ?? 'error';
    this.details = body?.details ?? null;
  }
}

let csrfToken = null;
export const setCsrf = (t) => { csrfToken = t; };

export async function api(method, path, body) {
  const headers = {};
  if (method !== 'GET') {
    headers['content-type'] = 'application/json';
    if (csrfToken) headers['x-csrf-token'] = csrfToken;
  }
  let res;
  try {
    res = await fetch(path, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, { error: 'network', message: 'Could not reach the dashboard server. Check your connection and try again.' });
  }
  let json = null;
  try { json = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new ApiError(res.status, json);
  return json;
}

/** Returns the raw Response for file downloads (still checks the status). */
export async function apiRaw(path) {
  const res = await fetch(path, { credentials: 'same-origin' });
  if (!res.ok) {
    let json = null;
    try { json = await res.json(); } catch { /* ignore */ }
    throw new ApiError(res.status, json);
  }
  return res;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FINAL = new Set(['succeeded', 'failed', 'expired', 'dead']);

/** Poll a queued bot task until it finishes. Short network hiccups are tolerated. */
export async function waitForTask(guildId, taskId, onUpdate = () => {}, { intervalMs = 2000, timeoutMs = 12 * 60 * 1000 } = {}) {
  const end = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    try {
      const { task } = await api('GET', `/api/guilds/${guildId}/tasks/${taskId}`);
      last = task;
      onUpdate(task);
      if (FINAL.has(task.status)) return task;
    } catch (e) {
      if (!(e instanceof ApiError) || ![0, 502, 503, 504].includes(e.status)) throw e;
    }
    if (Date.now() > end) return { ...(last ?? { taskId }), status: 'expired', errorMessage: 'This is taking longer than expected. Check that the bot is online.' };
    await wait(intervalMs);
  }
}
