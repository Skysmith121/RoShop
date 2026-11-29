import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backoffMs } from '../database/tasks.js';
import { MINUTE } from '../shared/constants.js';
import { GUILD, GUILD_B, makeDb } from './helpers/factory.js';

const mk = async () => {
  let t = Date.UTC(2026, 10, 27, 12, 0, 0);
  const clock = { advance: (ms) => { t += ms; }, now: () => t };
  const ctx = await makeDb({ now: () => new Date(t).toISOString() });
  return { ...ctx, clock };
};
const sync = (g = GUILD) => ({ guildId: g, type: 'sync_shop', payload: { guildId: g } });
const refresh = (g = GUILD) => ({ guildId: g, type: 'refresh_guild_info', payload: { guildId: g } });

test('enqueue: an identical queued or running task is not created twice', async () => {
  const { db } = await mk();
  const a = await db.tasks.enqueue(refresh());
  const b = await db.tasks.enqueue(refresh());
  assert.equal(b.deduped, true);
  assert.equal(b.taskId, a.taskId);
  await db.tasks.claim();
  const c = await db.tasks.enqueue(refresh());
  assert.equal(c.deduped, true, 'a running task also blocks a duplicate');
});

test('sync_shop: an edit made while a sync is running queues exactly one follow-up', async () => {
  const { db } = await mk();
  const first = await db.tasks.enqueue(sync());
  const [leased] = await db.tasks.claim();
  assert.equal(leased.taskId, first.taskId);
  const next = await db.tasks.enqueue(sync());
  assert.equal(next.deduped, false);
  const again = await db.tasks.enqueue(sync());
  assert.equal(again.deduped, true);
  assert.equal(again.taskId, next.taskId);
  assert.equal((await db.tasks.claim()).length, 0, 'the follow-up waits for the running one');
  await db.tasks.finish({ taskId: leased.taskId, leaseId: leased.leaseId, outcome: 'success' });
  const [n] = await db.tasks.claim();
  assert.equal(n.taskId, next.taskId);
});

test('claim: a guild runs one task at a time, in order; other guilds run in parallel', async () => {
  const { db } = await mk();
  const setup = await db.tasks.enqueue({ guildId: GUILD, type: 'publish_panel', payload: { guildId: GUILD, channelId: '555555555555555555', requestedBy: '700000000000000001' } });
  const sy = await db.tasks.enqueue(sync());
  const other = await db.tasks.enqueue(sync(GUILD_B));
  const claimed = await db.tasks.claim({ limit: 5 });
  assert.deepEqual(claimed.map((c) => c.taskId).sort(), [setup.taskId, other.taskId].sort());
  assert.ok(!claimed.some((c) => c.taskId === sy.taskId));
  await db.tasks.finish({ taskId: setup.taskId, leaseId: claimed.find((c) => c.taskId === setup.taskId).leaseId, outcome: 'success' });
  assert.equal((await db.tasks.claim())[0].taskId, sy.taskId);
});

test('concurrent claims never lease the same task twice (simulation; real D1 is verified in staging)', async () => {
  const { db } = await mk();
  const guilds = Array.from({ length: 12 }, (_, i) => `30000000000000${String(i).padStart(4, '0')}`);
  for (const g of guilds) await db.tasks.enqueue(sync(g));
  const results = await Promise.all(Array.from({ length: 8 }, () => db.tasks.claim({ limit: 3 })));
  const ids = results.flat().map((t) => t.taskId);
  assert.equal(ids.length, new Set(ids).size, 'no task leased twice');
  assert.equal(ids.length, 12);
});

test('lease expiry: the task is claimable again, and the old holder is fenced out', async () => {
  const { db, clock } = await mk();
  const e = await db.tasks.enqueue(refresh());
  const [a] = await db.tasks.claim();
  assert.equal(a.attempts, 1);
  assert.equal((await db.tasks.claim()).length, 0);
  clock.advance(61_000);
  const [b] = await db.tasks.claim();
  assert.equal(b.taskId, e.taskId);
  assert.equal(b.attempts, 2);
  assert.notEqual(b.leaseId, a.leaseId);
  assert.deepEqual(await db.tasks.finish({ taskId: a.taskId, leaseId: a.leaseId, outcome: 'success' }), { ok: false, reason: 'lease_lost' });
  assert.equal((await db.tasks.finish({ taskId: b.taskId, leaseId: b.leaseId, outcome: 'success' })).ok, true);
});

test('ack is idempotent for the same lease and rejected for others', async () => {
  const { db } = await mk();
  await db.tasks.enqueue(refresh());
  const [a] = await db.tasks.claim();
  assert.deepEqual(await db.tasks.finish({ taskId: a.taskId, leaseId: a.leaseId, outcome: 'success', result: { ok: 1 } }), { ok: true, status: 'succeeded' });
  assert.deepEqual(await db.tasks.finish({ taskId: a.taskId, leaseId: a.leaseId, outcome: 'success' }), { ok: true, status: 'succeeded', duplicate: true });
  assert.equal((await db.tasks.finish({ taskId: a.taskId, leaseId: 'someone-else', outcome: 'success' })).ok, false);
  assert.equal((await db.tasks.finish({ taskId: a.taskId, leaseId: a.leaseId, outcome: 'fail', errorCode: 'x' })).ok, false, 'a finished task cannot change outcome');
});

test('retry: exponential backoff with a cap, and the task waits until then', async () => {
  assert.ok(backoffMs(1, () => 0.5) === 5000);
  assert.ok(backoffMs(2, () => 0.5) === 10_000);
  assert.ok(backoffMs(20, () => 0.5) === 5 * MINUTE);
  const { db, clock } = await mk();
  await db.tasks.enqueue(refresh());
  const [a] = await db.tasks.claim();
  const r = await db.tasks.finish({ taskId: a.taskId, leaseId: a.leaseId, outcome: 'retry', errorCode: 'rate_limited', errorMessage: 'slow down' });
  assert.equal(r.status, 'queued');
  assert.equal((await db.tasks.claim()).length, 0, 'not before the backoff passes');
  clock.advance(6 * 60_000);
  assert.equal((await db.tasks.claim()).length, 1);
});

test('after the maximum attempts the task is dead, not retried forever', async () => {
  const { db, clock } = await mk();
  await db.tasks.enqueue(sync()); // 60 minute lifetime, so only the attempt limit can end it
  let last;
  for (let i = 0; i < 8; i += 1) {
    clock.advance(6 * 60_000);
    const claimed = await db.tasks.claim();
    if (!claimed.length) break;
    last = await db.tasks.finish({ taskId: claimed[0].taskId, leaseId: claimed[0].leaseId, outcome: 'retry', errorCode: 'x' });
  }
  assert.equal(last.status, 'dead');
  clock.advance(60 * 60_000);
  assert.equal((await db.tasks.claim()).length, 0);
  assert.equal((await db.tasks.listRecent(GUILD))[0].status, 'dead');
});

test('expiry: sensitive tasks lapse after 10 minutes, others after their own lifetime', async () => {
  const { db, clock } = await mk();
  const ensure = await db.tasks.enqueue({ guildId: GUILD, type: 'ensure_webhook', payload: { guildId: GUILD, channelId: '555555555555555555', requestedBy: '700000000000000001' } });
  const sy = await db.tasks.enqueue(sync(GUILD_B));
  clock.advance(10 * MINUTE + 1000);
  assert.equal((await db.tasks.claim({ limit: 5 })).length, 1, 'only the sync is still valid');
  assert.equal((await db.tasks.getTask(GUILD, ensure.taskId)).status, 'expired');
  clock.advance(51 * MINUTE);
  await db.tasks.sweep();
  assert.ok(['leased', 'expired'].includes((await db.tasks.getTask(GUILD_B, sy.taskId)).status));
});

test('extending a lease keeps a slow task from being re-issued', async () => {
  const { db, clock } = await mk();
  await db.tasks.enqueue(refresh());
  const [a] = await db.tasks.claim();
  clock.advance(50_000);
  assert.equal(await db.tasks.extendLease(a.taskId, a.leaseId), true);
  clock.advance(50_000);
  assert.equal((await db.tasks.claim()).length, 0);
  assert.equal(await db.tasks.extendLease(a.taskId, 'other'), false);
});

test('finished tasks are purged after the retention period', async () => {
  const { db, clock } = await mk();
  await db.tasks.enqueue(refresh());
  const [a] = await db.tasks.claim();
  await db.tasks.finish({ taskId: a.taskId, leaseId: a.leaseId, outcome: 'success' });
  assert.equal(await db.tasks.purgeFinished(24 * 60 * MINUTE), 0);
  clock.advance(25 * 60 * MINUTE);
  assert.equal(await db.tasks.purgeFinished(24 * 60 * MINUTE), 1);
});

test('a transient D1 failure on a read is retried; a constraint error is not', async () => {
  const transient = Object.assign(new Error('D1_ERROR: Network connection lost'), {});
  const { db } = await makeDb({ failures: [transient] });
  assert.equal(await db.ping(), true);
  const { db: db2 } = await makeDb({ failures: [new Error('D1_ERROR: UNIQUE constraint failed: x')] });
  await assert.rejects(() => db2.ping(), (e) => e.name === 'D1Error' && e.constraint === true);
});
