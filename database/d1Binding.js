// Adapter around a Cloudflare D1 *binding* (env.DB). It exposes the same tiny interface the rest of
// the code uses: query(sql, params) -> { rows, changes }. Every caller's statement is safe to repeat,
// so transient failures are retried.

import { toD1Error } from './errors.js';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const normalize = (p) => {
  if (p === undefined || p === null) return null;
  if (typeof p === 'boolean') return p ? 1 : 0;
  return p;
};

export function createD1BindingClient(binding, { retryDelaysMs = [150, 600], sleep = defaultSleep } = {}) {
  async function once(sql, params) {
    try {
      const result = await binding.prepare(sql).bind(...params.map(normalize)).all();
      return { rows: result.results ?? [], changes: Number(result.meta?.changes ?? 0) };
    } catch (e) {
      throw toD1Error(e);
    }
  }

  async function query(sql, params = []) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await once(sql, params);
      } catch (e) {
        if (!e.retriable || attempt >= retryDelaysMs.length) throw e;
        await sleep(retryDelaysMs[attempt]);
      }
    }
  }

  /** statements: [{ sql, params }]. One atomic transaction (all or nothing); results come back in the same order. */
  async function batch(statements) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const results = await binding.batch(statements.map((s) => binding.prepare(s.sql).bind(...(s.params ?? []).map(normalize))));
        return results.map((r) => ({ rows: r.results ?? [], changes: Number(r.meta?.changes ?? 0) }));
      } catch (e) {
        const err = toD1Error(e); // an atomic batch that failed changed nothing, so repeating it is safe
        if (!err.retriable || attempt >= retryDelaysMs.length) throw err;
        await sleep(retryDelaysMs[attempt]);
      }
    }
  }

  return { query, batch };
}
