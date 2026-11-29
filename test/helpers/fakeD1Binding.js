// A SIMULATION of a Cloudflare D1 binding built on node:sqlite. It exercises SQL syntax and logic,
// but it is NOT proof of real D1 behaviour (concurrency, RETURNING, limits). Those are verified in
// staging with the verification Worker.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCHEMA = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../database/schema/0001_initial.sql'), 'utf8');

export function createFakeD1Binding({ failures = [], schema = true } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  if (schema) sqlite.exec(SCHEMA);
  const calls = [];
  const queue = [...failures]; // errors to throw on upcoming statements (for failure-injection tests)
  const state = { failTimes: 0, predicate: null };

  const binding = {
    sqlite,
    calls,
    state,
    failNext(predicate, times) { state.predicate = predicate; state.failTimes = times; },
    prepare(sql) {
      let bound = [];
      const stmt = {
        bind(...params) { bound = params; return stmt; },
        async all() {
          calls.push({ sql, params: bound });
          if (queue.length) { const f = queue.shift(); if (f) throw f; }
          if (state.failTimes > 0 && state.predicate?.(sql)) { state.failTimes -= 1; throw new Error('D1_ERROR: Network connection lost'); }
          const prepared = sqlite.prepare(sql);
          const returnsRows = /^\s*(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
          if (returnsRows) {
            const results = prepared.all(...bound).map((r) => ({ ...r })); // plain objects, like real D1
            const changes = /^\s*(UPDATE|INSERT|DELETE)/i.test(sql) ? results.length : 0;
            return { results, meta: { changes } };
          }
          const info = prepared.run(...bound);
          return { results: [], meta: { changes: Number(info.changes) } };
        },
        async run() { return stmt.all(); },
        async first() { const r = await stmt.all(); return r.results[0] ?? null; },
      };
      return stmt;
    },
  };
  return binding;
}
