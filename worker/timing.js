// Lightweight request timing: how long the database and Discord took inside one request, so real latency can be measured
// before anything is optimised. It is attached to /api responses as a standard Server-Timing header (visible in the browser's
// network panel) and added to the request log line. It changes no behaviour and keeps no data between requests.
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();
const clock = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
const round = (ms) => Math.round(ms * 10) / 10;

/** Run `fn(timing)` with a fresh collector that every instrumented call made inside it reports to. */
export function runWithTiming(fn) {
  const timing = { start: clock(), d1Ms: 0, d1Queries: 0, discordMs: 0, discordCalls: 0 };
  return als.run(timing, () => fn(timing));
}

/** Add one measured call to the current request (does nothing outside a request). */
export function record(kind, ms) {
  const t = als.getStore();
  if (!t) return;
  if (kind === 'd1') { t.d1Ms += ms; t.d1Queries += 1; } else if (kind === 'discord') { t.discordMs += ms; t.discordCalls += 1; }
}

/** The same object, with every function property timed under `kind` ('d1' or 'discord'). Results and errors pass through unchanged. */
export function instrument(target, kind) {
  const out = { ...target };
  for (const [name, fn] of Object.entries(target)) {
    if (typeof fn !== 'function') continue;
    out[name] = (...args) => {
      const t0 = clock();
      const done = () => record(kind, clock() - t0);
      let result;
      try { result = fn.apply(target, args); } catch (e) { done(); throw e; }
      return result && typeof result.then === 'function' ? result.finally(done) : (done(), result);
    };
  }
  return out;
}

/** e.g. `total;dur=41.2, d1;dur=30.5;desc="4 queries", discord;dur=8.1;desc="1 call"` (a part is left out when nothing of it was used). */
export function serverTimingHeader(t) {
  const parts = [`total;dur=${round(clock() - t.start)}`];
  if (t.d1Queries) parts.push(`d1;dur=${round(t.d1Ms)};desc="${t.d1Queries} ${t.d1Queries === 1 ? 'query' : 'queries'}"`);
  if (t.discordCalls) parts.push(`discord;dur=${round(t.discordMs)};desc="${t.discordCalls} ${t.discordCalls === 1 ? 'call' : 'calls'}"`);
  return parts.join(', ');
}

/** The same numbers for the log line (only what was used). */
export function timingLogFields(t) {
  return { ...(t.d1Queries ? { d1Ms: round(t.d1Ms), d1Queries: t.d1Queries } : {}), ...(t.discordCalls ? { discordMs: round(t.discordMs), discordCalls: t.discordCalls } : {}) };
}
