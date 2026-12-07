import test from 'node:test';
import assert from 'node:assert/strict';
import { D1Error } from '../database/errors.js';
import { newReferenceId } from '../shared/ids.js';
import { GUILD, GUILD_B, addShop, addTransactions, makeDb } from './helpers/factory.js';

const rec = (db, over = {}) => db.recordTransaction({ guildId: GUILD, referenceId: newReferenceId(), outcome: 'successful', processedAt: new Date().toISOString(), ...over });

test('the schema check names every missing table, and passes once the SQL has been applied', async () => {
  const { db } = await makeDb({ schema: false });
  const before = await db.schemaStatus();
  assert.equal(before.ok, false);
  assert.equal(before.missing.length, 13);
  const { db: ready } = await makeDb();
  assert.deepEqual(await ready.schemaStatus(), { ok: true, missing: [] });
});

test('D1 binding client: keeps parameter types, retries transient failures, surfaces constraint errors', async () => {
  const { d1, binding } = await makeDb({ failures: [new Error('D1_ERROR: Network connection lost')] });
  await d1.query('CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT)');
  await d1.query('INSERT INTO t VALUES (?1, ?2)', [42, null]);
  assert.strictEqual(binding.calls.at(-1).params[0], 42, 'numbers stay numbers (the old REST client turned them into strings)');
  assert.deepEqual((await d1.query('SELECT a, b FROM t')).rows, [{ a: 42, b: null }]);
  await assert.rejects(d1.query('INSERT INTO t VALUES (?1, ?2)', [42, 'x']), (e) => e instanceof D1Error && e.constraint && !e.retriable);
});

test('D1 binding client: a persistent outage becomes a D1Error after the retries are used up', async () => {
  const down = () => new Error('D1_ERROR: Network connection lost');
  const { d1 } = await makeDb({ failures: [down(), down(), down()] });
  await assert.rejects(d1.query('SELECT 1'), (e) => e instanceof D1Error && e.retriable);
});

test('recording: idempotent, conflicting data detected, unknown shop refused', async () => {
  const { db } = await makeDb();
  await addShop(db);
  const base = { guildId: GUILD, referenceId: newReferenceId(), outcome: 'successful', processedAt: '2026-11-25T10:00:00.000Z' };
  assert.equal((await db.recordTransaction(base)).status, 'recorded');
  assert.equal((await db.recordTransaction(base)).status, 'already_recorded');
  assert.equal((await db.recordTransaction(base)).status, 'already_recorded');
  assert.equal((await db.recordTransaction({ ...base, outcome: 'failed' })).status, 'conflict');
  assert.equal((await db.recordTransaction({ ...base, referenceId: newReferenceId(), guildId: GUILD_B })).status, 'unknown_shop');
  const list = await db.listTransactions(GUILD);
  assert.equal(list.length, 1);
  assert.equal(list[0].outcome, 'successful');
});
test('recording: concurrent duplicates store exactly one row', async () => {
  const { db, fake } = await makeDb();
  await addShop(db);
  const base = { guildId: GUILD, referenceId: newReferenceId(), outcome: 'failed', processedAt: '2026-11-25T10:00:00.000Z' };
  const results = await Promise.all(Array.from({ length: 8 }, () => db.recordTransaction(base)));
  assert.equal(results.filter((r) => r.status === 'recorded').length, 1);
  assert.ok(results.every((r) => ['recorded', 'already_recorded'].includes(r.status)));
  assert.equal(fake.count('transactions'), 1);
});
test('recording: same reference ID in two shops is independent', async () => {
  const { db } = await makeDb();
  await addShop(db, GUILD); await addShop(db, GUILD_B);
  const referenceId = newReferenceId();
  assert.equal((await rec(db, { referenceId })).status, 'recorded');
  assert.equal((await rec(db, { referenceId, guildId: GUILD_B })).status, 'recorded');
});

test('archive: nothing happens below 100, batch is created at 100 with correct counts', async () => {
  const { db, fake } = await makeDb();
  await addShop(db);
  await addTransactions(db, 99);
  assert.equal(await db.prepareArchive(GUILD), null);
  await addTransactions(db, 1, { startSecond: 99 });
  const batch = await db.prepareArchive(GUILD);
  assert.equal(batch.recordCount, 100);
  assert.equal(batch.successfulCount + batch.failedCount, 100);
  assert.equal(batch.failedCount, 26);
  assert.equal(batch.status, 'pending');
  assert.equal(fake.count('transactions', 'archive_id IS NOT NULL'), 100);
  assert.match(batch.archiveId, /^ARCHIVE-[A-Z2-7]{16}$/);
});
test('archive: concurrent preparation produces one batch', async () => {
  const { db, fake } = await makeDb();
  await addShop(db);
  await addTransactions(db, 100);
  const batches = await Promise.all(Array.from({ length: 6 }, () => db.prepareArchive(GUILD)));
  assert.equal(new Set(batches.map((b) => b.archiveId)).size, 1);
  assert.equal(fake.count('archive_batches'), 1);
  assert.equal(fake.count('transactions', 'archive_id IS NOT NULL'), 100);
});
test('archive: transactions that arrive during a pending batch are kept for the next one', async () => {
  const { db, fake } = await makeDb();
  await addShop(db);
  await addTransactions(db, 100);
  const batch = await db.prepareArchive(GUILD);
  await addTransactions(db, 7, { startSecond: 500 });
  assert.equal((await db.prepareArchive(GUILD)).archiveId, batch.archiveId); // still the same open batch
  const file = await db.buildArchiveFile(GUILD, batch.archiveId);
  assert.equal(file.count, 100);
  await db.confirmArchive(GUILD, batch.archiveId, file.sha256);
  assert.equal(fake.count('transactions'), 7);
  assert.equal(fake.count('transactions', 'archive_id IS NULL'), 7);
});
test('archive: file is deterministic, contains only reference ID and timestamp, and can be re-downloaded', async () => {
  const { db } = await makeDb();
  await addShop(db);
  await addTransactions(db, 100);
  const batch = await db.prepareArchive(GUILD);
  const a = await db.buildArchiveFile(GUILD, batch.archiveId);
  const b = await db.buildArchiveFile(GUILD, batch.archiveId);
  assert.equal(a.sha256, b.sha256);
  const parsed = JSON.parse(a.text);
  assert.deepEqual(Object.keys(parsed), ['guild_id', 'archive_id', 'transactions']);
  assert.deepEqual(Object.keys(parsed.transactions[0]), ['reference_id', 'processed_at']);
  assert.equal(parsed.transactions.length, 100);
});
test('archive: wrong or missing checksum never confirms or deletes anything', async () => {
  const { db, fake } = await makeDb();
  await addShop(db);
  await addTransactions(db, 100);
  const batch = await db.prepareArchive(GUILD);
  for (const bad of [undefined, '', 'abc', 'f'.repeat(64), 5]) {
    await assert.rejects(db.confirmArchive(GUILD, batch.archiveId, bad), (e) => e.code === 'checksum_mismatch');
  }
  assert.equal(fake.count('transactions'), 100);
  assert.equal((await db.getBatch(GUILD, batch.archiveId)).status, 'pending');
});
test('archive: another shop cannot confirm or download this shop\'s batch', async () => {
  const { db, fake } = await makeDb();
  await addShop(db); await addShop(db, GUILD_B);
  await addTransactions(db, 100);
  const batch = await db.prepareArchive(GUILD);
  const file = await db.buildArchiveFile(GUILD, batch.archiveId);
  await assert.rejects(db.buildArchiveFile(GUILD_B, batch.archiveId), (e) => e.code === 'not_found');
  await assert.rejects(db.confirmArchive(GUILD_B, batch.archiveId, file.sha256), (e) => e.code === 'not_found');
  assert.equal(fake.count('transactions'), 100);
});
test('archive: full lifecycle keeps exact lifetime counts at every step', async () => {
  const { db } = await makeDb();
  await addShop(db);
  await addTransactions(db, 130);
  assert.deepEqual(await db.getStats(GUILD), { successful: 97, failed: 33, total: 130, unarchived: 130, completedArchives: 0 });
  const batch = await db.prepareArchive(GUILD);
  assert.equal((await db.getStats(GUILD)).total, 130);
  assert.equal((await db.getStats(GUILD)).unarchived, 30);
  const file = await db.buildArchiveFile(GUILD, batch.archiveId);
  const done = await db.confirmArchive(GUILD, batch.archiveId, file.sha256);
  assert.equal(done.batch.status, 'completed');
  assert.deepEqual(await db.getStats(GUILD), { successful: 97, failed: 33, total: 130, unarchived: 30, completedArchives: 1 });
  await assert.rejects(db.buildArchiveFile(GUILD, batch.archiveId), (e) => e.code === 'already_completed');
  assert.equal((await db.confirmArchive(GUILD, batch.archiveId, 'x')).batch.status, 'completed'); // repeat is harmless
  await addTransactions(db, 70, { startSecond: 1000 });
  const next = await db.prepareArchive(GUILD);
  assert.notEqual(next.archiveId, batch.archiveId);
  assert.equal(next.recordCount, 100);
});

test('archive recovery: confirmation succeeded but cleanup failed -> resumes without a new download or confirmation', async () => {
  const { db, fake } = await makeDb();
  await addShop(db);
  await addTransactions(db, 100);
  const batch = await db.prepareArchive(GUILD);
  const file = await db.buildArchiveFile(GUILD, batch.archiveId);
  fake.failNext((sql) => sql.startsWith('DELETE FROM transactions'), 10);
  await assert.rejects(db.confirmArchive(GUILD, batch.archiveId, file.sha256));
  fake.state.failTimes = 0;
  assert.equal((await db.getBatch(GUILD, batch.archiveId)).status, 'confirmed'); // confirmation is not lost
  assert.equal(fake.count('transactions'), 100); // nothing deleted yet
  assert.deepEqual(await db.recoverArchives(), [batch.archiveId]);
  assert.equal(fake.count('transactions'), 0);
  assert.equal((await db.getBatch(GUILD, batch.archiveId)).status, 'completed');
  assert.deepEqual((await db.getStats(GUILD)).total, 100);
});
test('archive recovery: crash after delete but before marking completed', async () => {
  const { db, fake } = await makeDb();
  await addShop(db);
  await addTransactions(db, 100);
  const batch = await db.prepareArchive(GUILD);
  const file = await db.buildArchiveFile(GUILD, batch.archiveId);
  fake.failNext((sql) => sql.includes("SET status = 'completed'"), 10);
  await assert.rejects(db.confirmArchive(GUILD, batch.archiveId, file.sha256));
  fake.state.failTimes = 0;
  assert.equal(fake.count('transactions'), 0);
  assert.equal((await db.getBatch(GUILD, batch.archiveId)).status, 'confirmed');
  await db.recoverArchives(GUILD);
  assert.equal((await db.getBatch(GUILD, batch.archiveId)).status, 'completed');
});
test('archive recovery: crash after creating the batch row but before tagging', async () => {
  const { db, fake } = await makeDb();
  await addShop(db);
  await addTransactions(db, 100);
  fake.failNext((sql) => sql.startsWith('UPDATE transactions SET archive_id'), 10);
  await assert.rejects(db.prepareArchive(GUILD));
  fake.state.failTimes = 0;
  assert.equal(fake.count('archive_batches'), 1);
  assert.equal(fake.count('transactions', 'archive_id IS NOT NULL'), 0);
  const recovered = await db.recoverArchives(GUILD);
  assert.equal(recovered.length, 1);
  const batch = await db.getOpenBatch(GUILD);
  assert.equal(batch.recordCount, 100);
  assert.equal(fake.count('transactions', 'archive_id IS NOT NULL'), 100);
});
test('archive recovery: crash after tagging but before counts are filled; stats stay exact', async () => {
  const { db, fake } = await makeDb();
  await addShop(db);
  await addTransactions(db, 100);
  fake.failNext((sql) => sql.startsWith('UPDATE archive_batches SET'), 10);
  await assert.rejects(db.prepareArchive(GUILD));
  fake.state.failTimes = 0;
  assert.equal((await db.getStats(GUILD)).total, 100); // rows tagged to an unfinished batch are still counted
  await db.prepareArchive(GUILD); // resume through the normal path
  assert.equal((await db.getOpenBatch(GUILD)).recordCount, 100);
  assert.equal((await db.getStats(GUILD)).total, 100);
});
test('archive safety: integrity mismatch blocks deletion', async () => {
  const { db, fake } = await makeDb();
  await addShop(db);
  await addTransactions(db, 100);
  const batch = await db.prepareArchive(GUILD);
  const file = await db.buildArchiveFile(GUILD, batch.archiveId);
  fake.db.prepare('UPDATE transactions SET archive_id = NULL WHERE rowid = (SELECT MIN(rowid) FROM transactions)').run(); // tamper
  await assert.rejects(db.confirmArchive(GUILD, batch.archiveId, file.sha256), (e) => e.code === 'integrity');
  assert.equal(fake.count('transactions'), 100);
});

test('late retry after archiving: never silently duplicated, never silently dropped', async () => {
  const { db, fake } = await makeDb();
  await addShop(db);
  const ids = await addTransactions(db, 100);
  const batch = await db.prepareArchive(GUILD);
  const file = await db.buildArchiveFile(GUILD, batch.archiveId);
  await db.confirmArchive(GUILD, batch.archiveId, file.sha256);
  assert.equal(fake.count('transactions'), 0);
  const retry = { guildId: GUILD, referenceId: ids[10], outcome: 'successful', processedAt: new Date(Date.UTC(2026, 10, 24, 10, 0, 10)).toISOString() };
  assert.equal((await db.recordTransaction(retry)).status, 'possibly_archived'); // not recorded again
  assert.equal(fake.count('transactions'), 0);
  assert.equal((await db.recordTransaction({ ...retry, referenceId: newReferenceId(), force: true })).status, 'recorded'); // staff override
  assert.equal((await rec(db)).status, 'recorded'); // normal new transactions are unaffected
});

test('shops: create, update, list, registered lookup', async () => {
  const { db } = await makeDb();
  await addShop(db); await addShop(db, GUILD_B);
  assert.equal((await db.createShop(GUILD, { x: 1 })).created, false);
  const shop = await db.getShop(GUILD);
  assert.equal(shop.config.shopName.startsWith('Shop'), true);
  shop.config.shopName = 'Renamed';
  assert.equal(await db.updateShopConfig(GUILD, shop.config), true);
  assert.equal((await db.getShop(GUILD)).config.shopName, 'Renamed');
  assert.equal(await db.updateShopConfig('999999999999999999', {}), false);
  assert.equal((await db.listShops()).length, 2);
  const reg = await db.registeredGuildIds([GUILD, '999999999999999999', GUILD_B]);
  assert.deepEqual([...reg].sort(), [GUILD, GUILD_B].sort());
  assert.equal(await db.getShop('999999999999999999'), null);
});
test('transactions listing is guild-scoped and paginated', async () => {
  const { db } = await makeDb();
  await addShop(db); await addShop(db, GUILD_B);
  await addTransactions(db, 12); await addTransactions(db, 3, { guildId: GUILD_B });
  assert.equal((await db.listTransactions(GUILD, { limit: 5 })).length, 5);
  assert.equal((await db.listTransactions(GUILD, { limit: 5, offset: 10 })).length, 2);
  assert.equal((await db.listTransactions(GUILD_B)).length, 3);
  assert.equal((await db.getStats(GUILD_B)).total, 3);
  const [first, second] = await db.listTransactions(GUILD, { limit: 2 });
  assert.ok(first.processedAt >= second.processedAt);
});
