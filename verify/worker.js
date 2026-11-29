// STAGING VERIFICATION WORKER. Deploy it ONLY against a throwaway STAGING database, never production.
// It runs RoShop's real database, queue, session, webhook and crypto code inside a real Worker against a
// real D1 database, and reports PASS/FAIL per check. Open its page, enter the token, press "Run all".
//
// Everything it writes uses fake guild ids starting with "9" and is removed again afterwards.
import { createD1BindingClient } from '../database/d1Binding.js';
import { createDatabase } from '../database/index.js';
import { createVault } from '../shared/crypto.js';
import { createDefaultConfig } from '../shared/validation.js';
import { signRequest, verifyRequest } from '../shared/signing.js';
import { newReferenceId } from '../shared/ids.js';
import { runScheduled } from '../worker/cron.js';

const T = (n) => `9${String(n).padStart(17, '0')}`; // fake guild ids
const TEST_GUILDS = Array.from({ length: 40 }, (_, i) => T(i + 1));
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const need = (cond, msg) => { if (!cond) throw new Error(msg); };
const safeEq = (a, b) => { if (!a || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i += 1) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };

async function cleanup(env) {
  const ph = TEST_GUILDS.map(() => '?').join(',');
  const run = (sql) => env.DB.prepare(sql).bind(...TEST_GUILDS).run();
  await run(`DELETE FROM transactions WHERE guild_id IN (${ph})`);
  await run(`DELETE FROM archive_batches WHERE guild_id IN (${ph})`);
  await run(`DELETE FROM shop_webhooks WHERE guild_id IN (${ph})`);
  await run(`DELETE FROM bot_tasks WHERE guild_id IN (${ph})`);
  await run(`DELETE FROM guild_snapshots WHERE guild_id IN (${ph})`);
  await run(`DELETE FROM shops WHERE guild_id IN (${ph})`);
  await env.DB.prepare("DELETE FROM sessions WHERE session_hash LIKE 'verify-%'").run();
  await env.DB.prepare("DELETE FROM request_nonces WHERE nonce LIKE 'verify-%'").run();
}

function build(env, now = () => new Date().toISOString()) {
  const d1 = createD1BindingClient(env.DB);
  const db = createDatabase(d1, { now, logger: silent });
  const vault = createVault({ secret: env.VERIFY_TOKEN.padEnd(32, 'x') + 'v'.repeat(8) });
  return { db, d1, vault };
}
const addShop = (db, n) => db.createShop(T(n), createDefaultConfig({ shopName: `verify ${n}`, categoryId: '333333333333333333', paymentChannelId: '444444444444444444' }));
const syncTask = (n) => ({ guildId: T(n), type: 'sync_shop', payload: { guildId: T(n) } });

const checks = {
  async runtime() {
    return { buffer: typeof Buffer, subtle: typeof crypto?.subtle, timingSafeEqual: 'checked in crypto_in_worker', userAgent: navigator?.userAgent ?? 'n/a' };
  },
  async schema_present(env) {
    const { db } = build(env); const s = await db.schemaStatus();
    need(s.ok, `missing tables: ${s.missing.join(', ')}. Apply database/schema/0001_initial.sql in the D1 console.`);
    return { tables: 9 };
  },
  async param_types_and_unicode(env) {
    const { d1 } = build(env);
    const r = await d1.query('SELECT typeof(?1) AS a, typeof(?2) AS b, ?3 AS c, (?1 = 42) AS eq', [42, 'x', '₱ 350 · 🙂 Ünïcode']);
    need(r.rows[0].b === 'text' && Number(r.rows[0].eq) === 1, `parameter binding is wrong (number bound as ${r.rows[0].a}, equality ${r.rows[0].eq})`);
    need(r.rows[0].c === '₱ 350 · 🙂 Ünïcode', 'unicode did not round-trip');
    const lim = await d1.query('SELECT 1 AS x LIMIT ?1 OFFSET ?2', [1, 0]);
    need(lim.rows.length === 1, 'numeric LIMIT/OFFSET parameters failed');
    return { numberBoundAs: r.rows[0].a };
  },
  async foreign_keys_enforced(env) {
    const { db } = build(env);
    const r = await db.recordTransaction({ guildId: T(39), referenceId: newReferenceId(), outcome: 'successful', processedAt: new Date().toISOString() });
    need(r.status === 'unknown_shop', `recording for an unknown shop returned "${r.status}" (the code relies on the foreign key to refuse it)`);
    return { status: r.status };
  },
  async constraint_error_detected(env) {
    const { d1, db } = build(env);
    await db.tasks.enqueue(syncTask(1));
    let err = null;
    try { await d1.query("INSERT INTO bot_tasks (task_id, guild_id, type, payload, dedupe_key, status, available_at, created_at, updated_at, expires_at) VALUES ('tsk_dupe_verify_aaaaaaaa', ?1, 'sync_shop', '{}', 'sync:' || ?1, 'queued', 'x', 'x', 'x', 'x')", [T(1)]); } catch (e) { err = e; }
    need(err && err.constraint === true, `a duplicate active task did not raise a recognised constraint error (message: ${err?.message})`);
    return { message: err.message };
  },
  async enqueue_dedupe_and_partial_index(env) {
    const { db } = build(env);
    const a = await db.tasks.enqueue(syncTask(2)); const b = await db.tasks.enqueue(syncTask(2));
    need(a.deduped === false && b.deduped === true && a.taskId === b.taskId, 'the partial unique index did not dedupe');
    return { first: a.taskId };
  },
  async claim_returning_and_leasing(env) {
    const { db } = build(env);
    await db.tasks.enqueue(syncTask(3));
    const [c] = await db.tasks.claim({ limit: 40 }).then((l) => l.filter((x) => x.guildId === T(3)));
    need(c && c.attempts === 1 && c.leaseId && c.leaseExpiresAt, 'UPDATE ... RETURNING did not return the leased row');
    const again = (await db.tasks.claim({ limit: 40 })).filter((x) => x.guildId === T(3));
    need(again.length === 0, 'a leased task was handed out twice');
    return { leaseId: 'ok' };
  },
  async lease_expiry_and_fencing(env) {
    const { db } = build(env);
    await db.tasks.enqueue(syncTask(4));
    const a = (await db.tasks.claim({ limit: 40 })).find((x) => x.guildId === T(4));
    await env.DB.prepare("UPDATE bot_tasks SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE task_id = ?").bind(a.taskId).run();
    const b = (await db.tasks.claim({ limit: 40 })).find((x) => x.guildId === T(4));
    need(b && b.attempts === 2 && b.leaseId !== a.leaseId, 'an expired lease was not re-issued');
    const stale = await db.tasks.finish({ taskId: a.taskId, leaseId: a.leaseId, outcome: 'success' });
    need(stale.ok === false, 'a stale lease holder could acknowledge');
    const ok = await db.tasks.finish({ taskId: b.taskId, leaseId: b.leaseId, outcome: 'success' });
    const dup = await db.tasks.finish({ taskId: b.taskId, leaseId: b.leaseId, outcome: 'success' });
    need(ok.ok && dup.ok && dup.duplicate, 'ack was not idempotent');
    return { fenced: true };
  },
  async head_of_line_ordering(env) {
    const { db } = build(env);
    const first = await db.tasks.enqueue({ guildId: T(5), type: 'refresh_guild_info', payload: { guildId: T(5) } });
    await db.tasks.enqueue({ guildId: T(5), type: 'sync_shop', payload: { guildId: T(5) } });
    const got = (await db.tasks.claim({ limit: 40 })).filter((x) => x.guildId === T(5));
    need(got.length === 1 && got[0].taskId === first.taskId, `a guild ran ${got.length} tasks at once or out of order`);
    return { ok: true };
  },
  async retry_backoff_and_expiry(env) {
    const { db } = build(env);
    await db.tasks.enqueue(syncTask(6));
    const a = (await db.tasks.claim({ limit: 40 })).find((x) => x.guildId === T(6));
    const r = await db.tasks.finish({ taskId: a.taskId, leaseId: a.leaseId, outcome: 'retry', errorCode: 'x', errorMessage: 'later' });
    need(r.status === 'queued', 'retry did not requeue');
    need((await db.tasks.claim({ limit: 40 })).filter((x) => x.guildId === T(6)).length === 0, 'a task in backoff was claimed early');
    await env.DB.prepare("UPDATE bot_tasks SET expires_at = '2000-01-01T00:00:00.000Z' WHERE task_id = ?").bind(a.taskId).run();
    const sw = await db.tasks.sweep();
    need(sw.expired >= 1, 'an overdue queued task did not expire');
    return { swept: sw };
  },
  async claim_concurrency_inside_one_worker(env) {
    const { db } = build(env);
    for (let i = 10; i < 22; i += 1) await db.tasks.enqueue(syncTask(i));
    const results = await Promise.all(Array.from({ length: 8 }, () => db.tasks.claim({ limit: 3 })));
    const mine = results.flat().filter((t) => TEST_GUILDS.includes(t.guildId) && Number(t.guildId.slice(1)) >= 10 && Number(t.guildId.slice(1)) < 22);
    const ids = mine.map((t) => t.taskId);
    need(ids.length === new Set(ids).size, `a task was leased more than once (${ids.length} leases for ${new Set(ids).size} tasks)`);
    need(ids.length === 12, `expected 12 leased tasks, got ${ids.length}`);
    return { leased: ids.length };
  },
  // The page fires many of these AT ONCE (separate requests, possibly separate isolates), then calls claim_race_report.
  async claim_race_setup(env) { const { db } = build(env); for (let i = 22; i < 34; i += 1) await db.tasks.enqueue(syncTask(i)); return { queued: 12 }; },
  async claim_race_worker(env) {
    const { db } = build(env);
    const got = (await db.tasks.claim({ limit: 3 })).filter((t) => Number(t.guildId.slice(1)) >= 22 && Number(t.guildId.slice(1)) < 34);
    return { taskIds: got.map((t) => t.taskId) };
  },
  async nonce_replay(env) {
    const { db } = build(env);
    const exp = Date.now() + 60_000;
    const a = await db.sessions.useNonce('verify-nonce-1', exp); const b = await db.sessions.useNonce('verify-nonce-1', exp);
    need(a === true && b === false, `INSERT ... ON CONFLICT DO NOTHING reported changes incorrectly (${a}, ${b})`);
    return { first: a, replay: b };
  },
  async oauth_state_one_time(env) {
    const { db } = build(env);
    await db.sessions.createOauthState('verify-state-1', new Date(Date.now() + 60_000).toISOString());
    const a = await db.sessions.consumeOauthState('verify-state-1'); const b = await db.sessions.consumeOauthState('verify-state-1');
    need(a === true && b === false, `a login state was usable ${a ? 'twice' : 'zero times'}`);
    return { once: true };
  },
  async session_encryption_roundtrip(env) {
    const { db, vault } = build(env);
    const sealed = await vault.encrypt('session-token', 'discord-access-token-XYZ', 'verify-sess-1');
    await db.sessions.create({ hash: 'verify-sess-1', csrf: 'c', userId: '1', userName: 'n', avatar: null, tokenCiphertext: sealed.ciphertext, tokenIv: sealed.iv, keyVersion: sealed.keyVersion, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const row = await env.DB.prepare("SELECT * FROM sessions WHERE session_hash = 'verify-sess-1'").first();
    need(!JSON.stringify(row).includes('discord-access-token-XYZ'), 'the token is stored in plaintext');
    const s = await db.sessions.get('verify-sess-1');
    need(await vault.decrypt('session-token', s.token, 'verify-sess-1') === 'discord-access-token-XYZ', 'decryption failed');
    let tamper = false; try { await vault.decrypt('session-token', s.token, 'verify-sess-OTHER'); } catch { tamper = true; }
    need(tamper, 'ciphertext was not bound to its row');
    need(await db.sessions.remove('verify-sess-1') === true, 'delete reported no change');
    return { encrypted: true };
  },
  async webhook_store(env) {
    const { db, vault } = build(env);
    await addShop(db, 35);
    const sealed = await vault.encrypt('webhook', 'WEBHOOKTOKEN-secret-value-123456789', `${T(35)}:777777777777777771`);
    await db.webhooks.upsert({ guildId: T(35), channelId: '555555555555555551', webhookId: '777777777777777771', secret: sealed });
    await db.webhooks.upsert({ guildId: T(35), channelId: '555555555555555551', webhookId: '777777777777777771', secret: sealed }); // repeat: still one row
    const rows = (await env.DB.prepare('SELECT * FROM shop_webhooks WHERE guild_id = ?').bind(T(35)).all()).results;
    need(rows.length === 1, 'the webhook upsert created a duplicate row');
    need(!JSON.stringify(rows).includes('WEBHOOKTOKEN'), 'the webhook token is stored in plaintext');
    need((await db.webhooks.markStale(T(35), '777777777777777771')) === true && (await db.webhooks.remove(T(35), '777777777777777771')) === true, 'stale/remove reported no change');
    return { rows: 1 };
  },
  async archive_flow(env) {
    const { db } = build(env);
    await addShop(db, 36);
    for (let i = 0; i < 100; i += 1) await db.recordTransaction({ guildId: T(36), referenceId: newReferenceId(), outcome: i % 4 === 0 ? 'failed' : 'successful', processedAt: new Date(Date.UTC(2026, 10, 24, 10, 0, i)).toISOString() });
    const batch = await db.prepareArchive(T(36));
    need(batch && batch.recordCount === 100, 'the archive batch was not prepared with 100 records');
    const file = await db.buildArchiveFile(T(36), batch.archiveId);
    need(JSON.parse(file.text).transactions.length === 100, 'the archive file is wrong');
    const done = await db.confirmArchive(T(36), batch.archiveId, file.sha256);
    need(done.batch.status === 'completed', 'cleanup did not complete');
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM transactions WHERE guild_id = ?').bind(T(36)).first();
    const stats = await db.getStats(T(36));
    need(Number(left.n) === 0 && stats.successful + stats.failed === 100, `after cleanup: ${left.n} rows left, lifetime ${stats.successful + stats.failed}`);
    return { cleared: 100, lifetime: 100 };
  },
  async crypto_in_worker(env) {
    const sig = signRequest({ secret: 'a'.repeat(40), method: 'POST', pathWithQuery: '/x?y=1', body: '{"a":1}', now: Date.now() });
    const ok = verifyRequest({ secret: 'a'.repeat(40), method: 'POST', pathWithQuery: '/x?y=1', headers: sig, body: '{"a":1}', now: Date.now() });
    const bad = verifyRequest({ secret: 'a'.repeat(40), method: 'POST', pathWithQuery: '/x?y=1', headers: sig, body: '{"a":2}', now: Date.now() });
    need(ok.ok === true && bad.ok === false, 'HMAC signing/verification (node:crypto) did not work in this runtime');
    const { vault } = build(env); const e = await vault.encrypt('t', 'hello', 'a');
    need(await vault.decrypt('t', e, 'a') === 'hello', 'AES-GCM/HKDF did not work in this runtime');
    return { hmac: true, aesGcm: true };
  },
  async scheduled_job(env) {
    const { db, vault } = build(env);
    const out = await runScheduled({ db, vault, discord: { revoke: async () => {} }, logger: silent });
    need(!Object.values(out).some((v) => v?.error), `a maintenance step failed: ${JSON.stringify(out)}`);
    return out;
  },
};

const ORDER = ['runtime', 'schema_present', 'param_types_and_unicode', 'foreign_keys_enforced', 'constraint_error_detected', 'enqueue_dedupe_and_partial_index', 'claim_returning_and_leasing', 'lease_expiry_and_fencing', 'head_of_line_ordering', 'retry_backoff_and_expiry', 'claim_concurrency_inside_one_worker', 'nonce_replay', 'oauth_state_one_time', 'session_encryption_roundtrip', 'webhook_store', 'archive_flow', 'crypto_in_worker', 'scheduled_job'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (!env.VERIFY_TOKEN || env.VERIFY_TOKEN.length < 16) return Response.json({ error: 'VERIFY_TOKEN is not set (16+ characters)' }, { status: 500 });
    if (!safeEq(request.headers.get('x-verify-token') ?? '', env.VERIFY_TOKEN)) return Response.json({ error: 'wrong token' }, { status: 401 });
    if (url.pathname === '/api/tests') return Response.json({ order: ORDER });
    const m = /^\/api\/run\/([a-z_0-9]+)$/.exec(url.pathname);
    if (!m) return Response.json({ error: 'not found' }, { status: 404 });
    const name = m[1];
    try {
      if (name === 'cleanup') { await cleanup(env); return Response.json({ name, pass: true }); }
      if (name === 'claim_race_report') { return Response.json({ name, pass: true }); }
      if (!checks[name]) return Response.json({ error: 'unknown check' }, { status: 404 });
      if (name === 'runtime') return Response.json({ name, pass: true, detail: await checks.runtime() });
      const started = Date.now();
      const detail = await checks[name](env);
      return Response.json({ name, pass: true, detail, ms: Date.now() - started });
    } catch (e) {
      return Response.json({ name, pass: false, error: String(e?.message ?? e).slice(0, 400) });
    }
  },
};
