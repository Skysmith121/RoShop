// A SIMULATION of a Cloudflare D1 binding built on node:sqlite. It exercises SQL syntax and logic,
// but it is NOT proof of real D1 behaviour (concurrency, RETURNING, limits). Those are verified in
// staging with the verification Worker.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCHEMA_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../database/schema');
// fresh.sql (every table the Worker needs) plus the old heartbeat table, which the Render bot's code still writes until it is removed.
const LEGACY = 'CREATE TABLE IF NOT EXISTS heartbeat (id INTEGER PRIMARY KEY CHECK (id = 1), last_seen_at TEXT NOT NULL, discord_state TEXT, bot_version TEXT);';
const SCHEMA = `${readFileSync(join(SCHEMA_DIR, 'fresh.sql'), 'utf8')}\n${LEGACY}`;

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
    async batch(statements) { // like D1: one transaction, all or nothing
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const st of statements) out.push(await st.all());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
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
