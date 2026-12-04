// Server-Timing: lightweight per-request timing of the database and Discord, so real latency can be measured.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { instrument, record, runWithTiming, serverTimingHeader, timingLogFields } from '../worker/timing.js';
import { OWNER, G, makeWorker, seedShop } from './helpers/workerHarness.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('an instrumented client times each call, and results and errors pass through untouched', async () => {
  const client = { query: async (sql) => { await sleep(15); if (sql === 'bad') throw new Error('boom'); return { rows: [sql] }; }, label: 'keep me', sync: (x) => x + 1 };
  const timed = instrument(client, 'd1');
  assert.equal(timed.label, 'keep me');
  await runWithTiming(async (t) => {
    assert.deepEqual(await timed.query('a'), { rows: ['a'] });
    assert.equal(timed.sync(1), 2, 'plain functions work too');
    await assert.rejects(timed.query('bad'), /boom/);
    assert.equal(t.d1Queries, 3);
    assert.ok(t.d1Ms >= 25, `time adds up (${t.d1Ms})`);
    assert.equal(t.discordCalls, 0);
  });
  await timed.query('outside a request'); // nothing to report to, and nothing breaks
});

test('two requests running at the same time each keep their own numbers', async () => {
  const slow = instrument({ q: async () => { await sleep(40); } }, 'd1');
  const results = await Promise.all([
    runWithTiming(async (t) => { await slow.q(); await slow.q(); return t.d1Queries; }),
    runWithTiming(async (t) => { await slow.q(); return t.d1Queries; }),
    runWithTiming(async (t) => { await sleep(5); return t.d1Queries; }),
  ]);
  assert.deepEqual(results, [2, 1, 0]);
});

test('the header lists the total, and the database and Discord only when they were used', () => {
  assert.match(runWithTiming((t) => serverTimingHeader(t)), /^total;dur=\d+(\.\d)?$/);
  const full = runWithTiming((t) => { record('d1', 12.34); record('d1', 1); record('discord', 80); return serverTimingHeader(t); });
  assert.match(full, /^total;dur=[\d.]+, d1;dur=13\.3;desc="2 queries", discord;dur=80;desc="1 call"$/);
  assert.deepEqual(runWithTiming((t) => { record('d1', 3); return timingLogFields(t); }), { d1Ms: 3, d1Queries: 1 });
  assert.deepEqual(runWithTiming((t) => timingLogFields(t)), {}, 'the log line stays lean when nothing was timed');
});

test('/api answers carry a Server-Timing header, including refusals; other paths do not', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const real = w.db.getShop;
  w.db.getShop = async (...a) => { const r = await real(...a); record('d1', 7); return r; }; // stands in for an instrumented database
  const owner = await w.login(OWNER);
  const ok = await w.api('GET', `/api/guilds/${G}/shop`, { session: owner });
  assert.equal(ok.status, 200);
  const header = ok.headers?.get?.('server-timing') ?? ok.res?.headers?.get('server-timing');
  assert.match(header, /^total;dur=[\d.]+, d1;dur=7;desc="1 quer(y|ies)"$/);
  const anon = await w.send('GET', '/api/me');
  assert.equal(anon.status, 401);
  assert.match(anon.headers?.get?.('server-timing') ?? anon.res?.headers?.get('server-timing'), /^total;dur=/);
  const health = await w.send('GET', '/health');
  assert.equal(health.headers?.get?.('server-timing') ?? health.res?.headers?.get('server-timing') ?? null, null);
});
