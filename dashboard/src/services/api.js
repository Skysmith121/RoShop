import { onceVisible, tabHidden } from './visibility.js';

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

// One place learns that the shared login ended (expired, revoked at Discord, or signed out elsewhere), so every page behaves the same:
// the app shows the sign-in page once, instead of each page showing its own error. Only a session that was active can end, and the
// notice fires once per session. A change that merely needs a recent login (reauth_required) is not an ended session.
const endedListeners = new Set();
export function onSessionEnded(fn) { endedListeners.add(fn); return () => endedListeners.delete(fn); }
function sessionEnded() {
  if (!csrfToken) return;
  csrfToken = null;
  for (const fn of endedListeners) { try { fn(); } catch { /* a broken listener must not break requests */ } }
}

// Real in-flight request count, so the page can show a loading indicator only while something is actually happening.
// Background polling passes { quiet: true } so it does not make the indicator flicker.
let inFlight = 0;
const watchers = new Set();
export const requestsInFlight = () => inFlight;
export function watchRequests(fn) { watchers.add(fn); return () => watchers.delete(fn); }
const track = (delta) => { inFlight = Math.max(0, inFlight + delta); for (const fn of watchers) { try { fn(inFlight); } catch { /* a broken watcher must not break requests */ } } };

// No request may hang forever: a stalled Worker or network would otherwise leave the page "loading" indefinitely.
const REQUEST_TIMEOUT_MS = 30_000;
const QUIET_TIMEOUT_MS = 15_000; // background polls are retried by their caller, so they give up sooner

// A page load (GET) that fails because the connection blinked, or the server briefly answered 502/503/504, is tried once more after a
// short pause. Never for anything that changes data (POST, PUT, DELETE), never for background polls (their callers already retry
// and back off), and never for timeouts, rate limits (429) or refusals (4xx): repeating those would only make things worse.
const RETRY_DELAY_MS = 400;
const retryable = (e) => e instanceof ApiError && (e.code === 'network' || e.status === 502 || e.status === 503 || e.status === 504);

export async function api(method, path, body, { quiet = false, timeoutMs = quiet ? QUIET_TIMEOUT_MS : REQUEST_TIMEOUT_MS } = {}) {
  if (!quiet) track(1);
  try {
    for (let attempt = 0; ; attempt += 1) {
      try { return await send(method, path, body, timeoutMs); } catch (e) {
        if (method !== 'GET' || quiet || attempt >= 1 || !retryable(e)) throw e;
        await wait(RETRY_DELAY_MS);
      }
    }
  } finally {
    if (!quiet) track(-1);
  }
}

async function send(method, path, body, timeoutMs) {
  const headers = {};
  if (method !== 'GET') {
    headers['content-type'] = 'application/json';
    if (csrfToken) headers['x-csrf-token'] = csrfToken;
  }
  let res;
  try {
    res = await fetch(path, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      // Status 0 keeps task polling treating this as a hiccup. Repeating a start request is safe: queued tasks are de-duplicated per server.
      throw new ApiError(0, { error: 'timeout', message: 'The dashboard server did not answer in time. Nothing is lost; try again in a moment.' });
    }
    throw new ApiError(0, { error: 'network', message: 'Could not reach the dashboard server. Check your connection and try again.' });
  }
  let json = null;
  try { json = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    if (res.status === 401 && json?.error === 'unauthenticated') sessionEnded();
    throw new ApiError(res.status, json);
  }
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

/** Wait `ms` between task polls; if the tab is hidden, wait until it is shown instead (no polling in the background). Returns the ms spent hidden. */
async function pausePolling(ms) {
  if (!tabHidden()) await wait(ms);
  if (!tabHidden()) return 0;
  const since = Date.now();
  await new Promise((resolve) => onceVisible(resolve));
  return Date.now() - since;
}
const FINAL = new Set(['succeeded', 'failed', 'expired', 'dead']);
// A poll that fails for one of these reasons is a hiccup (network, rate limit, Discord or database briefly unavailable).
const TRANSIENT = new Set([0, 429, 502, 503, 504]);

/**
 * Follow a queued bot task until it reaches a final state. It ALWAYS finishes:
 *   - a final task status is returned as it is (succeeded, failed, expired, dead);
 *   - poll hiccups are tolerated, reported through onTrouble, and polling slows down while they last;
 *   - if contact stays broken for maxTroubleMs the result is { status: 'unreachable' } instead of waiting silently;
 *   - after timeoutMs the result is { status: 'expired' };
 *   - if shouldStop() turns true (the person left the page) the result is { status: 'abandoned' }.
 * Anything else (for example the session ended) is thrown so the caller can show it.
 */
export async function waitForTask(guildId, taskId, onUpdate = () => {}, { intervalMs = 2000, maxIntervalMs = 8000, timeoutMs = 12 * 60 * 1000, maxTroubleMs = 90_000, onTrouble = () => {}, shouldStop = () => false } = {}) {
  if (!taskId) return { taskId: null, status: 'failed', errorMessage: 'The dashboard did not return a task to follow. Please try again.' };
  let end = Date.now() + timeoutMs;
  let last = null;
  let troubleSince = 0;
  let troubleCount = 0;
  let delay = intervalMs;
  for (;;) {
    if (shouldStop()) return { ...(last ?? { taskId }), status: 'abandoned', errorMessage: null };
    try {
      const { task } = await api('GET', `/api/guilds/${guildId}/tasks/${taskId}`, undefined, { quiet: true });
      last = task;
      if (troubleCount) { troubleCount = 0; troubleSince = 0; delay = intervalMs; onTrouble(null); }
      onUpdate(task);
      if (FINAL.has(task.status)) return task;
    } catch (e) {
      if (!(e instanceof ApiError) || !TRANSIENT.has(e.status)) throw e;
      troubleSince ||= Date.now();
      troubleCount += 1;
      delay = Math.min(maxIntervalMs, Math.round(intervalMs * 1.5 ** troubleCount));
      onTrouble({ count: troubleCount, status: e.status, message: e.message, sinceMs: Date.now() - troubleSince });
      if (Date.now() - troubleSince >= maxTroubleMs) {
        return { ...(last ?? { taskId }), status: 'unreachable', errorMessage: 'Lost contact with the dashboard server, so progress cannot be shown. Nothing was cancelled: the bot may still finish. Check again in a moment.' };
      }
    }
    if (Date.now() > end) return { ...(last ?? { taskId }), status: 'expired', errorMessage: 'This is taking longer than expected. Check that the bot is online.' };
    // Time spent in a hidden tab does not count against the deadlines, and the next poll runs the moment the tab is shown.
    const paused = await pausePolling(delay);
    if (paused) { end += paused; if (troubleSince) troubleSince += paused; }
  }
}
