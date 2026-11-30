import test from 'node:test';
import assert from 'node:assert/strict';
import { TICKET_STATUS } from '../shared/constants.js';
import { silentLogger } from '../shared/logger.js';
import { REFERENCE_ID_RE, newReferenceId } from '../shared/ids.js';
import { RETRY_DELAYS_MS, createResolutionManager } from '../bot/discord/resolution.js';
import { decodeFooter, decodeTopic, emptyFlow, encodeFooter, encodeTopic, normalizeStatus } from '../bot/discord/ticketState.js';
import { canActAsStaff, isStaff } from '../bot/discord/permissions.js';

const GUILD = '111111111111111111';
const tick = (over = {}) => ({ guildId: GUILD, channelId: '222222222222222222', customerId: '333333333333333333', serviceId: 'robux_plus', status: TICKET_STATUS.PROCESSING_ORDER, resolution: null, ...over });

function rig({ responses = ['recorded'], persistFails = 0 } = {}) {
  const calls = { record: [], persist: [], announce: [], close: [], order: [] };
  const queue = [...responses];
  let failures = persistFails;
  const scheduled = [];
  const manager = createResolutionManager({
    logger: silentLogger,
    now: () => new Date('2026-11-25T08:00:00.000Z'),
    backend: {
      async record(p) {
        calls.record.push(p); calls.order.push('record');
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next === 'throw') throw new Error('socket hang up');
        return { status: next };
      },
    },
    store: {
      async persist(t) {
        calls.order.push('persist');
        if (failures > 0) { failures -= 1; throw new Error('discord edit failed'); }
        calls.persist.push(structuredClone({ status: t.status, resolution: t.resolution }));
      },
      async announce(t, kind, extra) { calls.announce.push({ kind, ...extra }); },
    },
    closer: { async close(t) { calls.close.push(t.channelId); } },
    timers: { setTimeout: (fn, ms) => { const h = { fn, ms, unref() {} }; scheduled.push(h); return h; }, clearTimeout: (h) => { const i = scheduled.indexOf(h); if (i >= 0) scheduled.splice(i, 1); } },
  });
  const fireNext = async (t) => { const h = scheduled.shift(); h.fn(); await t.attemptPromise; return h.ms; };
  return { manager, calls, scheduled, fireNext };
}

test('happy path: ID and time are saved BEFORE sending, ticket closes only after confirmation', async () => {
  const { manager, calls } = rig();
  const t = tick();
  const r = await manager.begin(t, 'successful');
  assert.equal(r.started, true);
  await t.attemptPromise;
  assert.match(r.referenceId, REFERENCE_ID_RE);
  assert.deepEqual(calls.order.slice(0, 2), ['persist', 'record']);
  assert.equal(calls.record.length, 1);
  assert.deepEqual(calls.record[0], { guildId: GUILD, referenceId: r.referenceId, outcome: 'successful', processedAt: '2026-11-25T08:00:00.000Z' });
  assert.equal(t.status, TICKET_STATUS.CLOSED);
  assert.deepEqual(calls.close, [t.channelId]);
  assert.ok(calls.announce.some((a) => a.kind === 'closed'));
});
test('double click and concurrent clicks start exactly one resolution', async () => {
  const { manager, calls } = rig();
  const t = tick();
  const results = await Promise.all([manager.begin(t, 'successful'), manager.begin(t, 'failed'), manager.begin(t, 'successful')]);
  assert.equal(results.filter((r) => r.started).length, 1);
  await t.attemptPromise;
  assert.equal(calls.record.length, 1);
  assert.equal(calls.close.length, 1);
  assert.equal((await manager.begin(t, 'failed')).started, false); // closed tickets cannot be resolved again
});
test('backend unavailable: ticket stays open as pending and retries with the SAME id and timestamp', async () => {
  const { manager, calls, scheduled, fireNext } = rig({ responses: ['unavailable', 'unavailable', 'recorded'] });
  const t = tick();
  const { referenceId } = await manager.begin(t, 'failed');
  await t.attemptPromise;
  assert.equal(calls.close.length, 0);
  assert.equal(t.status, TICKET_STATUS.PROCESSING_ORDER);
  assert.ok(calls.announce.some((a) => a.kind === 'pending'));
  assert.equal(scheduled.length, 1);
  assert.equal(await fireNext(t), RETRY_DELAYS_MS[0]);
  assert.equal(calls.close.length, 0);
  await fireNext(t);
  assert.equal(calls.record.length, 3);
  assert.ok(calls.record.every((c) => c.referenceId === referenceId && c.processedAt === calls.record[0].processedAt && c.outcome === 'failed'));
  assert.equal(t.status, TICKET_STATUS.CLOSED);
  assert.equal(calls.close.length, 1);
});
test('a thrown network error is treated as unavailable, not as success', async () => {
  const { manager, calls, scheduled } = rig({ responses: ['throw'] });
  const t = tick();
  await manager.begin(t, 'successful');
  await t.attemptPromise;
  assert.equal(calls.close.length, 0);
  assert.equal(scheduled.length, 1);
});
test('retry delays grow and then cap', async () => {
  const { manager, scheduled, fireNext } = rig({ responses: ['unavailable'] });
  const t = tick();
  await manager.begin(t, 'successful');
  await t.attemptPromise;
  const seen = [];
  for (let i = 0; i < 10; i += 1) seen.push(await fireNext(t));
  assert.deepEqual(seen.slice(0, 7), RETRY_DELAYS_MS);
  assert.ok(seen.slice(7).every((ms) => ms === RETRY_DELAYS_MS.at(-1)));
});
test('duplicate responses from the dashboard (already recorded) also close the ticket', async () => {
  const { manager, calls } = rig({ responses: ['already_recorded'] });
  const t = tick();
  await manager.begin(t, 'successful');
  await t.attemptPromise;
  assert.equal(calls.close.length, 1);
});
test('if the resolution cannot be saved to the ticket, nothing is sent and staff can try again', async () => {
  const { manager, calls } = rig({ persistFails: 1 });
  const t = tick();
  assert.deepEqual(await manager.begin(t, 'successful'), { started: false, reason: 'persist_failed' });
  assert.equal(calls.record.length, 0);
  assert.equal(t.resolution, null);
  const again = await manager.begin(t, 'successful');
  assert.equal(again.started, true);
  await t.attemptPromise;
  assert.equal(calls.record.length, 1);
});
test('restart: state rebuilt from the ticket footer resumes with the same id and timestamp', async () => {
  const first = rig({ responses: ['unavailable'] });
  const t1 = tick();
  const { referenceId } = await first.manager.begin(t1, 'successful');
  await t1.attemptPromise;
  const footer = encodeFooter({ status: t1.status, resolution: t1.resolution });
  // --- process restarts: only the Discord footer survives
  const survived = decodeFooter(footer);
  const t2 = tick({ status: survived.status, resolution: survived.resolution });
  const second = rig({ responses: ['recorded'] });
  second.manager.resume([t2]);
  await t2.attemptPromise;
  assert.equal(second.calls.record.length, 1);
  assert.equal(second.calls.record[0].referenceId, referenceId);
  assert.equal(second.calls.record[0].processedAt, '2026-11-25T08:00:00.000Z');
  assert.equal(second.calls.close.length, 1);
});
test('resume ignores tickets with nothing pending, finished or awaiting a staff decision', async () => {
  const { manager, calls } = rig();
  const base = { referenceId: newReferenceId(), processedAt: '2026-11-25T08:00:00.000Z', outcome: 'successful' };
  manager.resume([tick(), tick({ resolution: { ...base, done: true } }), tick({ resolution: { ...base, ambiguous: true } })]);
  assert.equal(calls.record.length, 0);
});
test('possibly archived: waits for staff; "already recorded" closes without resending', async () => {
  const { manager, calls } = rig({ responses: ['possibly_archived'] });
  const t = tick();
  await manager.begin(t, 'successful');
  await t.attemptPromise;
  assert.equal(t.resolution.ambiguous, true);
  assert.equal(calls.close.length, 0);
  assert.ok(calls.announce.some((a) => a.kind === 'ambiguous'));
  assert.equal(calls.record.length, 1);
  assert.deepEqual(await manager.decideAmbiguous(t, 'already'), { ok: true });
  assert.equal(calls.record.length, 1);
  assert.equal(calls.close.length, 1);
  assert.deepEqual(await manager.decideAmbiguous(t, 'already'), { ok: false }); // not twice
});
test('possibly archived: "record anyway" resends once with force', async () => {
  const { manager, calls } = rig({ responses: ['possibly_archived', 'recorded'] });
  const t = tick();
  await manager.begin(t, 'failed');
  await t.attemptPromise;
  assert.deepEqual(await manager.decideAmbiguous(t, 'force'), { ok: true });
  await t.attemptPromise;
  assert.equal(calls.record.length, 2);
  assert.equal(calls.record[1].force, true);
  assert.equal(calls.record[1].referenceId, calls.record[0].referenceId);
  assert.equal(calls.close.length, 1);
  assert.deepEqual(await manager.decideAmbiguous(tick(), 'force'), { ok: false }); // no ambiguity, no action
});
test('conflict / invalid: staff are alerted, nothing is retried or closed', async () => {
  for (const status of ['conflict', 'invalid']) {
    const { manager, calls, scheduled } = rig({ responses: [status] });
    const t = tick();
    await manager.begin(t, 'successful');
    await t.attemptPromise;
    assert.equal(scheduled.length, 0, status);
    assert.equal(calls.close.length, 0, status);
    assert.ok(calls.announce.some((a) => a.kind === 'attention'), status);
  }
});
test('unauthorized / unknown shop keep retrying (an operator can fix configuration)', async () => {
  for (const status of ['unauthorized', 'unknown_shop']) {
    const { manager, scheduled, calls } = rig({ responses: [status] });
    const t = tick();
    await manager.begin(t, 'successful');
    await t.attemptPromise;
    assert.equal(scheduled.length, 1, status);
    assert.equal(calls.close.length, 0, status);
  }
});
test('a failing close or announce never undoes a recorded transaction', async () => {
  const { manager, calls } = rig();
  const t = tick();
  manager.constructor; // no-op
  const m2 = createResolutionManager({
    logger: silentLogger, backend: { record: async () => ({ status: 'recorded' }) },
    store: { persist: async () => { throw new Error('message deleted'); }, announce: async () => { throw new Error('x'); } },
    closer: { close: async () => { throw new Error('channel gone'); } },
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} }, now: () => new Date(),
  });
  // persist fails at begin => nothing sent
  assert.equal((await m2.begin(tick(), 'successful')).reason, 'persist_failed');
  // but if the ticket was already persisted and only the final edit fails, the record still closes the ticket in memory
  const t2 = tick({ resolution: { referenceId: newReferenceId(), processedAt: '2026-11-25T08:00:00.000Z', outcome: 'successful', ambiguous: false } });
  await m2.attempt(t2, 0);
  assert.equal(t2.status, TICKET_STATUS.CLOSED);
  assert.ok(calls && t);
});
test('timers can be stopped on shutdown', async () => {
  const { manager, scheduled } = rig({ responses: ['unavailable'] });
  const t = tick();
  await manager.begin(t, 'successful');
  await t.attemptPromise;
  assert.equal(scheduled.length, 1);
  manager.stopTimers([t]);
  assert.equal(scheduled.length, 0);
});

test('ticket state: topic and footer round-trip and reject garbage', () => {
  const topic = encodeTopic({ customerId: '333333333333333333', serviceId: 'robux_plus', messageId: '444444444444444444' });
  assert.deepEqual(decodeTopic(topic), { customerId: '333333333333333333', serviceId: 'robux_plus', messageId: '444444444444444444' });
  assert.equal(decodeTopic(encodeTopic({ customerId: '333333333333333333', serviceId: 'x' })).messageId, null);
  for (const bad of [null, '', 'hello', 'roshop:v1 c=abc s=x', 'roshop:v1 c=333333333333333333 s=BAD!', 'roshop:v1 c=333333333333333333 s=x m=zz', `roshop:v2 c=333333333333333333 s=x`]) assert.equal(decodeTopic(bad), null, String(bad));
  for (const status of Object.values(TICKET_STATUS)) assert.deepEqual(decodeFooter(encodeFooter({ status })), { status: normalizeStatus(status), resolution: null, flow: emptyFlow() });
  const flow = { methodId: 'gcash', methodMsgId: '444444444444444441', proofMessageId: '444444444444444442', usedProofIds: ['444444444444444441', '444444444444444442'], reviewerId: '333333333333333333', fulfillerId: '333333333333333334', rejections: 2 };
  assert.deepEqual(decodeFooter(encodeFooter({ status: TICKET_STATUS.UNDER_REVIEW, flow })).flow, flow);
  assert.deepEqual(decodeFooter('RoShop ticket | st=7 | pm=BAD! | pf=zz | rv=1 | rj=x').flow, emptyFlow(), 'garbage flow values are ignored, not trusted');
  const resolution = { referenceId: newReferenceId(), processedAt: '2026-11-25T08:00:00.000Z', outcome: 'failed', ambiguous: true, force: true, done: false };
  assert.deepEqual(decodeFooter(encodeFooter({ status: TICKET_STATUS.FULFILLING, resolution })), { status: TICKET_STATUS.FULFILLING, resolution, flow: emptyFlow() });
  for (const bad of [null, 'x', 'RoShop ticket | st=99', 'RoShop ticket | st=1 | ref=TRX-bad | at=2026-11-25T08:00:00.000Z | o=s', 'RoShop ticket | st=1 | ref=TRX-AAAAAAAAAAAAAAAA | at=nope | o=s', 'RoShop ticket | st=1 | ref=TRX-AAAAAAAAAAAAAAAA | at=2026-11-25T08:00:00.000Z | o=z']) assert.equal(decodeFooter(bad), null, String(bad));
});

test('permissions: scopes are separate, ticket-staff roles carry only ticket handling, Administrator grants nothing', () => {
  const STAFF = '700000000000000001';
  const FINANCE = '700000000000000002';
  const guild = { ownerId: '900000000000000001' };
  const config = { ticket: { staffRoleIds: [STAFF] }, rbac: { grants: [{ roleId: FINANCE, scopes: ['transactions.resolve'] }] } };
  const ticket = { customerId: '333333333333333333' };
  const actor = (o) => ({ userId: '555555555555555555', roleIds: [], ...o });
  const can = (a, scope, opts) => canActAsStaff(a, guild, config, ticket, scope, opts);
  assert.equal(isStaff(actor(), guild, config), false);
  assert.equal(can(actor(), 'tickets.manage'), false);
  // a ticket-staff role handles tickets but cannot resolve transactions
  assert.equal(can(actor({ roleIds: [STAFF] }), 'tickets.manage'), true);
  assert.equal(can(actor({ roleIds: [STAFF] }), 'transactions.resolve'), false);
  // a granted role resolves transactions but does not handle tickets
  assert.equal(can(actor({ roleIds: [FINANCE] }), 'transactions.resolve'), true);
  assert.equal(can(actor({ roleIds: [FINANCE] }), 'tickets.manage'), false);
  // Discord's Administrator permission is not even an input: an actor with no roles and no grant has no rights
  assert.equal(can(actor({ isAdmin: true }), 'tickets.manage'), false);
  assert.equal(can(actor({ isAdmin: true }), 'transactions.resolve'), false);
  // the owner holds every scope
  assert.equal(can(actor({ userId: guild.ownerId }), 'tickets.manage'), true);
  assert.equal(can(actor({ userId: guild.ownerId }), 'transactions.resolve'), true);
  // the customer is also staff: still refused. Only the owner may, and only when the operator enabled it
  const self = actor({ userId: ticket.customerId, roleIds: [STAFF] });
  assert.equal(can(self, 'tickets.manage'), false);
  assert.equal(can(self, 'tickets.manage', { allowOwnerSelfResolve: true }), false);
  const ownerCustomer = { customerId: guild.ownerId };
  assert.equal(canActAsStaff(actor({ userId: guild.ownerId }), guild, config, ownerCustomer, 'transactions.resolve'), false);
  assert.equal(canActAsStaff(actor({ userId: guild.ownerId }), guild, config, ownerCustomer, 'transactions.resolve', { allowOwnerSelfResolve: true }), true);
});
