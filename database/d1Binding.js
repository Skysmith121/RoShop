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

  return { query };
}
