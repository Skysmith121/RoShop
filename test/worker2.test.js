// Dashboard API behaviour carried over from the original product: archive flow, transactions, validation,
// server-managed values, failure handling. (Authorization and queue behaviour: worker.test.js / botapi.test.js.)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { newReferenceId } from '../shared/ids.js';
import { addTransactions } from './helpers/factory.js';
import { CH_TEXT, G, OWNER, makeWorker, seedShop } from './helpers/workerHarness.js';

const seedTx = async (w, n, start = 0) => {
  const ids = [];
  for (let i = 0; i < n; i += 1) {
    const referenceId = newReferenceId();
    const processedAt = new Date(Date.UTC(2026, 10, 24, 10, 0, start + i)).toISOString();
    const r = await w.db.recordTransaction({ guildId: G, referenceId, outcome: i % 4 === 0 ? 'failed' : 'successful', processedAt });
    assert.equal(r.status, 'recorded');
    ids.push(referenceId);
  }
  return ids;
};
const sha = (text) => createHash('sha256').update(text).digest('hex');

test('internal transactions: validated, idempotent, unknown shops and bad outcomes are refused', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const base = { guildId: G, referenceId: newReferenceId(), outcome: 'successful', processedAt: new Date(Date.now() - 1000).toISOString() };
  const bad = await w.bot('POST', '/internal/transactions', { ...base, outcome: 'maybe' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'invalid_payload');
  assert.equal((await w.bot('POST', '/internal/transactions', { ...base, guildId: '999999999999999999' })).status, 404);
  assert.equal((await w.bot('POST', '/internal/transactions', base)).json.status, 'recorded');
  const again = await w.bot('POST', '/internal/transactions', base);
  assert.equal(again.status, 200);
  assert.equal(again.json.status, 'already_recorded');
  assert.equal(w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM transactions').get().n, 1);
  assert.equal((await w.bot('POST', '/internal/transactions', { ...base, outcome: 'failed' })).status, 409, 'a conflicting outcome is refused, not overwritten');
});

test('internal shops and QR references: the bot reads configuration and links uploaded QR messages', async () => {
  const w = await makeWorker();
  const cfg = await seedShop(w);
  cfg.paymentMethods = [{ id: 'gcash', label: 'GCash', instructions: 'x', enabled: true, qr: null }];
  await w.db.updateShopConfig(G, cfg);
  const list = await w.bot('GET', '/internal/shops');
  assert.equal(list.json.shops.length, 1);
  assert.ok(list.json.shops[0].config.rbac, 'the bot receives the access grants it enforces');
  assert.equal((await w.bot('GET', `/internal/shops/${G}`)).json.config.shopName, 'Test Shop');
  assert.equal((await w.bot('GET', '/internal/shops/999999999999999999')).status, 404);
  const qr = { guildId: G, methodId: 'gcash', channelId: '444444444444444444', messageId: '888888888888888881' };
  assert.equal((await w.bot('POST', '/internal/payment-qr', qr)).status, 200);
  assert.deepEqual((await w.db.getShop(G)).config.paymentMethods[0].qr, { channelId: '444444444444444444', messageId: '888888888888888881' });
  assert.equal((await w.bot('POST', '/internal/payment-qr', { ...qr, channelId: '555555555555555555' })).status, 400, 'the QR must live in the payment channel');
  assert.equal((await w.bot('POST', '/internal/payment-qr', { ...qr, methodId: 'nope' })).status, 404);
});

test('settings: invalid input is explained field by field; server-managed values cannot be changed from the browser', async () => {
  const w = await makeWorker();
  const cfg = await seedShop(w);
  const owner = await w.login(OWNER);
  const current = (await w.api('GET', `/api/guilds/${G}/shop`, { session: owner })).json.config;
  const bad = JSON.parse(JSON.stringify(current));
  bad.shopName = '';
  bad.services[0].fields[0].label = '';
  const r = await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body: { config: bad } });
  assert.equal(r.status, 400);
  assert.ok(r.json.details.length >= 2);
  const sneaky = JSON.parse(JSON.stringify(current));
  sneaky.ticket.categoryId = '123456789012345678';
  sneaky.ticket.paymentChannelId = '123456789012345679';
  sneaky.panel = { channelId: '123456789012345678', messageId: '123456789012345679' };
  assert.equal((await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body: { config: sneaky } })).status, 200);
  const stored = (await w.db.getShop(G)).config;
  assert.equal(stored.ticket.categoryId, cfg.ticket.categoryId);
  assert.equal(stored.ticket.paymentChannelId, cfg.ticket.paymentChannelId);
  assert.equal(stored.panel, null);
});

test('panel publishing needs an enabled service', async () => {
  const w = await makeWorker();
  const cfg = await seedShop(w);
  cfg.services.forEach((s) => { s.enabled = false; });
  await w.db.updateShopConfig(G, cfg);
  const owner = await w.login(OWNER);
  const r = await w.api('POST', `/api/guilds/${G}/panel/publish`, { session: owner, body: { channelId: CH_TEXT } });
  assert.equal(r.json.error, 'no_enabled_services');
});

test('transactions: newest first, paged, with exact lifetime statistics', async () => {
  const w = await makeWorker();
  await seedShop(w);
  await seedTx(w, 7);
  const owner = await w.login(OWNER);
  const page = await w.api('GET', `/api/guilds/${G}/transactions?limit=3&offset=0`, { session: owner });
  assert.equal(page.json.transactions.length, 3);
  assert.ok(page.json.transactions[0].processedAt >= page.json.transactions[1].processedAt);
  assert.equal((await w.api('GET', `/api/guilds/${G}/transactions?limit=3&offset=6`, { session: owner })).json.transactions.length, 1);
  assert.equal((await w.api('GET', `/api/guilds/${G}/transactions?limit=x`, { session: owner })).status, 400);
  const stats = (await w.api('GET', `/api/guilds/${G}/stats`, { session: owner })).json;
  assert.equal(stats.successful + stats.failed, 7);
  assert.equal(JSON.stringify(page.json).includes('guild_id'), false);
});

test('archive over the API: download, confirm with the checksum, cleanup, and an exact lifetime total', async () => {
  const w = await makeWorker();
  await seedShop(w);
  await seedTx(w, 100);
  const owner = await w.login(OWNER);
  const first = await w.api('GET', `/api/guilds/${G}/archive`, { session: owner });
  const batch = first.json.openBatch;
  assert.equal(batch.recordCount, 100);
  assert.equal(batch.status, 'pending');
  const dl = await w.api('GET', `/api/guilds/${G}/archive/${batch.archiveId}/download`, { session: owner });
  assert.equal(dl.status, 200);
  const text = await dl.res.text();
  const file = JSON.parse(text);
  assert.deepEqual(Object.keys(file).sort(), ['archive_id', 'guild_id', 'transactions']);
  assert.equal(file.transactions.length, 100);
  assert.deepEqual(Object.keys(file.transactions[0]).sort(), ['processed_at', 'reference_id']);
  assert.equal(dl.res.headers.get('x-content-sha256'), sha(text));
  // a wrong checksum keeps everything
  const wrong = await w.api('POST', `/api/guilds/${G}/archive/${batch.archiveId}/confirm`, { session: owner, body: { sha256: 'a'.repeat(64) } });
  assert.equal(wrong.status, 409);
  assert.equal(w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM transactions').get().n, 100);
  const ok = await w.api('POST', `/api/guilds/${G}/archive/${batch.archiveId}/confirm`, { session: owner, body: { sha256: sha(text) } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.archive.status, 'completed');
  assert.equal(w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM transactions').get().n, 0);
  assert.equal(ok.json.stats.successful + ok.json.stats.failed, 100, 'lifetime totals survive deletion');
  const gone = await w.api('GET', `/api/guilds/${G}/archive/${batch.archiveId}/download`, { session: owner });
  assert.equal(gone.status, 410);
});

test('the scheduled run finishes an archive cleanup that was interrupted after confirmation', async () => {
  const w = await makeWorker();
  await seedShop(w);
  await seedTx(w, 100);
  const owner = await w.login(OWNER);
  const batch = (await w.api('GET', `/api/guilds/${G}/archive`, { session: owner })).json.openBatch;
  const text = await (await w.api('GET', `/api/guilds/${G}/archive/${batch.archiveId}/download`, { session: owner })).res.text();
  w.binding.failNext((sql) => /DELETE FROM transactions/.test(sql), 10);
  const r = await w.api('POST', `/api/guilds/${G}/archive/${batch.archiveId}/confirm`, { session: owner, body: { sha256: sha(text) } });
  assert.equal(r.status, 503);
  w.binding.state.failTimes = 0;
  assert.equal(w.binding.sqlite.prepare("SELECT status FROM archive_batches").get().status, 'confirmed');
  const { runScheduled } = await import('../worker/cron.js');
  await runScheduled({ db: w.db, vault: w.vault, discord: { revoke: async () => {} }, logger: { debug() {}, info() {}, warn() {}, error() {} } });
  assert.equal(w.binding.sqlite.prepare("SELECT status FROM archive_batches").get().status, 'completed');
  assert.equal(w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM transactions').get().n, 0);
});

test('a database outage returns a clear 503 and never a stack trace or SQL', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const owner = await w.login(OWNER);
  w.binding.failNext(() => true, 50);
  const r = await w.api('GET', `/api/guilds/${G}/stats`, { session: owner });
  assert.equal(r.status, 503);
  assert.equal(r.json.error, 'database_unavailable');
  assert.ok(!/SELECT|sqlite|stack|at /i.test(JSON.stringify(r.json)));
  w.binding.state.failTimes = 0;
});

test('oversized bodies, wrong content types and unknown routes are refused cleanly', async () => {
  const w = await makeWorker();
  await seedShop(w);
  const owner = await w.login(OWNER);
  const headers = { cookie: owner.cookie, origin: 'https://dash.test', 'x-csrf-token': owner.csrf, 'content-type': 'application/json' };
  assert.equal((await w.send('PUT', `/api/guilds/${G}/shop`, { headers, body: JSON.stringify({ x: 'a'.repeat(200_000) }) })).status, 413);
  assert.equal((await w.send('PUT', `/api/guilds/${G}/shop`, { headers: { ...headers, 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await w.send('PUT', `/api/guilds/${G}/shop`, { headers, body: '{not json' })).status, 400);
  assert.equal((await w.send('GET', '/api/nope', { headers: { cookie: owner.cookie } })).status, 404);
  assert.equal((await w.send('DELETE', `/api/guilds/${G}/stats`, { headers: { cookie: owner.cookie, origin: 'https://dash.test', 'x-csrf-token': owner.csrf } })).status, 405);
  assert.equal((await w.send('GET', `/api/guilds/not-a-guild/shop`, { headers: { cookie: owner.cookie } })).status, 400);
});

test('requests are rate limited per client address', async () => {
  const w = await makeWorker();
  let last;
  for (let i = 0; i < 40; i += 1) last = await w.send('GET', '/auth/login', { headers: { 'cf-connecting-ip': '203.0.113.9' } });
  assert.equal(last.status, 429);
  assert.equal((await w.send('GET', '/auth/login', { headers: { 'cf-connecting-ip': '203.0.113.10' } })).status, 302, 'other clients are unaffected');
});
