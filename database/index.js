// Central database module. ALL D1 access lives here, and every query is scoped by guild_id.
// Each operation is a single statement that is safe to repeat, so correctness never depends on
// multi-statement atomicity over the D1 HTTP API.

import { createHash, timingSafeEqual } from 'node:crypto';
import { ARCHIVE_THRESHOLD } from '../shared/constants.js';
import { newArchiveId } from '../shared/ids.js';
import { silentLogger } from '../shared/logger.js';
import { createEndpointStatusStore } from './endpointStatus.js';
import { createTicketStore } from './tickets.js';
import { createSessionStore } from './sessions.js';
import { createSnapshotStore } from './snapshots.js';
import { createTaskStore } from './tasks.js';
import { createWebhookStore } from './webhooks.js';

export { D1Error } from './errors.js';

export const REQUIRED_TABLES = Object.freeze([
  'shops', 'archive_batches', 'transactions', 'bot_tasks', 'guild_snapshots', 'endpoint_status', 'sessions', 'request_nonces', 'shop_webhooks',
  'tickets', 'ticket_locks', 'order_drafts', 'ticket_timers',
]);

export class ArchiveError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'ArchiveError';
    this.code = code;
  }
}

const safeEqualHex = (a, b) => {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
};

export function createDatabase(d1, { now = () => new Date().toISOString(), logger = silentLogger } = {}) {
  const q = (sql, params) => d1.query(sql, params);

  const batchFromRow = (r) =>
    !r ? null : {
      archiveId: r.archive_id,
      guildId: r.guild_id,
      status: r.status,
      recordCount: Number(r.record_count),
      successfulCount: Number(r.successful_count),
      failedCount: Number(r.failed_count),
      maxProcessedAt: r.max_processed_at ?? null,
      createdAt: r.created_at,
      confirmedAt: r.confirmed_at ?? null,
      completedAt: r.completed_at ?? null,
    };

  // ------------------------------------------------------------------ health
  async function ping() {
    const { rows } = await q('SELECT 1 AS ok', []);
    return rows[0]?.ok === 1 || rows[0]?.ok === '1';
  }

  /** The schema is applied by hand (database/schema/fresh.sql). This only checks it is there. */
  async function schemaStatus() {
    const { rows } = await q(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${REQUIRED_TABLES.map(() => '?').join(',')})`, [...REQUIRED_TABLES]);
    const present = new Set(rows.map((r) => r.name));
    const missing = REQUIRED_TABLES.filter((t) => !present.has(t));
    return { ok: missing.length === 0, missing };
  }

  // ------------------------------------------------------------------ shops
  const shopFromRow = (r) => (r ? { guildId: r.guild_id, config: JSON.parse(r.config), createdAt: r.created_at, updatedAt: r.updated_at } : null);

  async function getShop(guildId) {
    const { rows } = await q('SELECT guild_id, config, created_at, updated_at FROM shops WHERE guild_id = ?1', [guildId]);
    return shopFromRow(rows[0]);
  }

  async function listShops() {
    const { rows } = await q('SELECT guild_id, config, created_at, updated_at FROM shops ORDER BY created_at', []);
    return rows.map(shopFromRow);
  }

  /** Shops for a list of guild IDs (used to evaluate access for the signed-in user). */
  async function getShopsByIds(guildIds) {
    const out = [];
    for (let i = 0; i < guildIds.length; i += 50) {
      const chunk = guildIds.slice(i, i + 50);
      const { rows } = await q(`SELECT guild_id, config, created_at, updated_at FROM shops WHERE guild_id IN (${chunk.map(() => '?').join(',')})`, chunk);
      out.push(...rows.map(shopFromRow));
    }
    return out;
  }

  async function registeredGuildIds(guildIds) {
    const found = new Set();
    for (let i = 0; i < guildIds.length; i += 50) {
      const chunk = guildIds.slice(i, i + 50);
      const { rows } = await q(`SELECT guild_id FROM shops WHERE guild_id IN (${chunk.map(() => '?').join(',')})`, chunk);
      rows.forEach((r) => found.add(r.guild_id));
    }
    return found;
  }

  async function createShop(guildId, config) {
    const t = now();
    const { changes } = await q('INSERT INTO shops (guild_id, config, created_at, updated_at) VALUES (?1, ?2, ?3, ?3) ON CONFLICT (guild_id) DO NOTHING', [guildId, JSON.stringify(config), t]);
    return { created: changes === 1 };
  }

  async function updateShopConfig(guildId, config) {
    const { changes } = await q('UPDATE shops SET config = ?2, updated_at = ?3 WHERE guild_id = ?1', [guildId, JSON.stringify(config), now()]);
    return changes === 1;
  }

  /**
   * Replace ONLY the `services` list of a shop (nothing else in its configuration is written), and only if the shop was not
   * changed since `ifUpdatedAt` (when given). Returns { ok, updatedAt }.
   */
  async function setShopServices(guildId, services, { ifUpdatedAt = null } = {}) {
    const t = now();
    const { changes } = ifUpdatedAt === null
      ? await q("UPDATE shops SET config = json_set(config, '$.services', json(?2)), updated_at = ?3 WHERE guild_id = ?1", [guildId, JSON.stringify(services), t])
      : await q("UPDATE shops SET config = json_set(config, '$.services', json(?2)), updated_at = ?3 WHERE guild_id = ?1 AND updated_at = ?4", [guildId, JSON.stringify(services), t, ifUpdatedAt]);
    return { ok: changes === 1, updatedAt: t };
  }

  /** Replace ONLY the saved Shop Templates. The shop's live configuration (and its updated time) is not touched. */
  async function setShopTemplates(guildId, templates) {
    const { changes } = await q("UPDATE shops SET config = json_set(config, '$.shopTemplates', json(?2)) WHERE guild_id = ?1", [guildId, JSON.stringify(templates)]);
    return changes === 1;
  }

  // ------------------------------------------------------------------ transactions
  async function findTransaction(guildId, referenceId) {
    const { rows } = await q('SELECT outcome, processed_at FROM transactions WHERE guild_id = ?1 AND reference_id = ?2', [guildId, referenceId]);
    return rows[0] ?? null;
  }

  /**
   * Record one resolved transaction. Safe to repeat: the same (guild, reference ID) is never stored twice.
   * Returns { status } where status is one of:
   *   recorded | already_recorded | conflict | possibly_archived | unknown_shop
   */
  async function recordTransaction({ guildId, referenceId, outcome, processedAt, force = false }) {
    const same = (row) => row.outcome === outcome && row.processed_at === processedAt;
    const existing = await findTransaction(guildId, referenceId);
    if (existing) return { status: same(existing) ? 'already_recorded' : 'conflict' };

    const shop = await q('SELECT 1 AS x FROM shops WHERE guild_id = ?1', [guildId]);
    if (shop.rows.length === 0) return { status: 'unknown_shop' };

    if (!force) {
      // The record is not in D1. If it is not newer than a batch we already exported, it may have
      // been recorded and archived earlier (a retry after a lost reply). Never guess either way.
      const { rows } = await q('SELECT MAX(max_processed_at) AS cutoff FROM archive_batches WHERE guild_id = ?1', [guildId]);
      const cutoff = rows[0]?.cutoff;
      if (cutoff && processedAt <= cutoff) return { status: 'possibly_archived' };
    }

    const { changes } = await q(
      'INSERT INTO transactions (guild_id, reference_id, outcome, processed_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (guild_id, reference_id) DO NOTHING',
      [guildId, referenceId, outcome, processedAt],
    );
    if (changes === 1) return { status: 'recorded' };
    const raced = await findTransaction(guildId, referenceId);
    return { status: raced && same(raced) ? 'already_recorded' : 'conflict' };
  }

  async function listTransactions(guildId, { limit = 50, offset = 0 } = {}) {
    const l = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const o = Math.max(Number(offset) || 0, 0);
    const { rows } = await q(
      'SELECT reference_id, outcome, processed_at, archive_id FROM transactions WHERE guild_id = ?1 ORDER BY processed_at DESC, reference_id DESC LIMIT ?2 OFFSET ?3',
      [guildId, l, o],
    );
    return rows.map((r) => ({ referenceId: r.reference_id, outcome: r.outcome, processedAt: r.processed_at, archiveId: r.archive_id ?? null }));
  }

  /** Lifetime counts survive archiving: batch counts + rows no batch has counted yet. */
  async function getStats(guildId) {
    const { rows } = await q(
      `WITH live AS (
         SELECT outcome FROM transactions
         WHERE guild_id = ?1 AND (archive_id IS NULL
            OR archive_id IN (SELECT archive_id FROM archive_batches WHERE guild_id = ?1 AND record_count = 0))
       )
       SELECT
         COALESCE((SELECT SUM(successful_count) FROM archive_batches WHERE guild_id = ?1), 0)
           + (SELECT COUNT(*) FROM live WHERE outcome = 'successful') AS successful,
         COALESCE((SELECT SUM(failed_count) FROM archive_batches WHERE guild_id = ?1), 0)
           + (SELECT COUNT(*) FROM live WHERE outcome = 'failed') AS failed,
         (SELECT COUNT(*) FROM transactions WHERE guild_id = ?1 AND archive_id IS NULL) AS unarchived,
         (SELECT COUNT(*) FROM archive_batches WHERE guild_id = ?1 AND status = 'completed') AS archives`,
      [guildId],
    );
    const r = rows[0] ?? {};
    const successful = Number(r.successful ?? 0);
    const failed = Number(r.failed ?? 0);
    return { successful, failed, total: successful + failed, unarchived: Number(r.unarchived ?? 0), completedArchives: Number(r.archives ?? 0) };
  }

  // ------------------------------------------------------------------ archives
  async function getOpenBatch(guildId) {
    const { rows } = await q("SELECT * FROM archive_batches WHERE guild_id = ?1 AND status IN ('pending', 'confirmed')", [guildId]);
    return batchFromRow(rows[0]);
  }

  async function getBatch(guildId, archiveId) {
    const { rows } = await q('SELECT * FROM archive_batches WHERE guild_id = ?1 AND archive_id = ?2', [guildId, archiveId]);
    return batchFromRow(rows[0]);
  }

  async function countUntagged(guildId) {
    const { rows } = await q('SELECT COUNT(*) AS n FROM transactions WHERE guild_id = ?1 AND archive_id IS NULL', [guildId]);
    return Number(rows[0]?.n ?? 0);
  }

  /** Tag the oldest 100 untagged rows (once per batch) and fill in the batch counts from what was tagged. */
  async function tagAndCount(guildId, archiveId) {
    await q(
      `UPDATE transactions SET archive_id = ?1
       WHERE guild_id = ?2 AND archive_id IS NULL
         AND rowid IN (SELECT rowid FROM transactions WHERE guild_id = ?2 AND archive_id IS NULL ORDER BY processed_at, reference_id LIMIT ${ARCHIVE_THRESHOLD})
         AND NOT EXISTS (SELECT 1 FROM transactions WHERE archive_id = ?1)
         AND (SELECT COUNT(*) FROM transactions WHERE guild_id = ?2 AND archive_id IS NULL) >= ${ARCHIVE_THRESHOLD}`,
      [archiveId, guildId],
    );
    await q(
      `UPDATE archive_batches SET
         record_count = (SELECT COUNT(*) FROM transactions WHERE archive_id = ?1),
         successful_count = (SELECT COUNT(*) FROM transactions WHERE archive_id = ?1 AND outcome = 'successful'),
         failed_count = (SELECT COUNT(*) FROM transactions WHERE archive_id = ?1 AND outcome = 'failed'),
         max_processed_at = (SELECT MAX(processed_at) FROM transactions WHERE archive_id = ?1)
       WHERE archive_id = ?1 AND guild_id = ?2 AND status = 'pending'`,
      [archiveId, guildId],
    );
    const batch = await getBatch(guildId, archiveId);
    if (batch && batch.recordCount === 0 && batch.status === 'pending') {
      // Nothing was tagged (should not happen). Remove the empty placeholder so it cannot block the shop.
      await q("DELETE FROM archive_batches WHERE guild_id = ?1 AND archive_id = ?2 AND record_count = 0 AND status = 'pending'", [guildId, archiveId]);
      return null;
    }
    return batch;
  }

  /**
   * Create (or resume) the shop's archive batch. Returns the open batch, or null when fewer than
   * 100 untagged transactions exist. Concurrent callers are serialised by the one-open-batch index.
   */
  async function prepareArchive(guildId) {
    let open = await getOpenBatch(guildId);
    if (open) {
      if (open.status === 'pending' && open.recordCount === 0) open = await tagAndCount(guildId, open.archiveId);
      return open;
    }
    if ((await countUntagged(guildId)) < ARCHIVE_THRESHOLD) return null;
    const archiveId = newArchiveId();
    try {
      await q("INSERT INTO archive_batches (archive_id, guild_id, status, created_at) VALUES (?1, ?2, 'pending', ?3)", [archiveId, guildId, now()]);
    } catch (e) {
      if (e.constraint) return getOpenBatch(guildId); // another job created it first
      throw e;
    }
    return tagAndCount(guildId, archiveId);
  }

  /** Build the downloadable JSON and verify it is complete before it is ever offered. */
  async function buildArchiveFile(guildId, archiveId) {
    const batch = await getBatch(guildId, archiveId);
    if (!batch) throw new ArchiveError('not_found', 'Archive not found.');
    if (batch.status === 'completed') throw new ArchiveError('already_completed', 'This archive was already confirmed and cleared.');
    if (batch.recordCount === 0) throw new ArchiveError('not_ready', 'The archive is still being prepared.');
    const { rows } = await q(
      'SELECT reference_id, processed_at FROM transactions WHERE guild_id = ?1 AND archive_id = ?2 ORDER BY processed_at, reference_id',
      [guildId, archiveId],
    );
    if (rows.length !== batch.recordCount) throw new ArchiveError('integrity', 'Archive contents do not match the expected record count.');
    const text = `${JSON.stringify({ guild_id: guildId, archive_id: archiveId, transactions: rows.map((r) => ({ reference_id: r.reference_id, processed_at: r.processed_at })) }, null, 2)}\n`;
    return { text, sha256: createHash('sha256').update(text).digest('hex'), count: rows.length, batch };
  }

  /** Delete exactly the rows tagged for this confirmed batch, then mark it completed. Resumable. */
  async function cleanupBatch(guildId, archiveId) {
    const batch = await getBatch(guildId, archiveId);
    if (!batch) throw new ArchiveError('not_found', 'Archive not found.');
    if (batch.status === 'completed') return batch;
    if (batch.status !== 'confirmed') throw new ArchiveError('not_confirmed', 'Archive has not been confirmed.');
    const { rows } = await q('SELECT COUNT(*) AS n FROM transactions WHERE guild_id = ?1 AND archive_id = ?2', [guildId, archiveId]);
    const tagged = Number(rows[0].n);
    if (tagged !== 0 && tagged !== batch.recordCount) {
      throw new ArchiveError('integrity', 'Tagged rows do not match the batch; cleanup stopped and nothing was deleted.');
    }
    if (tagged > 0) await q('DELETE FROM transactions WHERE guild_id = ?1 AND archive_id = ?2', [guildId, archiveId]);
    await q("UPDATE archive_batches SET status = 'completed', completed_at = ?3 WHERE guild_id = ?1 AND archive_id = ?2 AND status = 'confirmed'", [guildId, archiveId, now()]);
    return getBatch(guildId, archiveId);
  }

  /**
   * Owner confirmation. The caller proves it received the exact file by sending its SHA-256.
   * If cleanup fails after this point the batch stays 'confirmed' and recoverArchives() resumes it.
   */
  async function confirmArchive(guildId, archiveId, sha256) {
    const batch = await getBatch(guildId, archiveId);
    if (!batch) throw new ArchiveError('not_found', 'Archive not found.');
    if (batch.status === 'completed') return { batch, resumed: false };
    if (batch.status === 'pending') {
      const file = await buildArchiveFile(guildId, archiveId);
      if (typeof sha256 !== 'string' || !safeEqualHex(file.sha256, sha256.toLowerCase())) {
        throw new ArchiveError('checksum_mismatch', 'The downloaded file does not match. Download the archive again.');
      }
      await q("UPDATE archive_batches SET status = 'confirmed', confirmed_at = ?3 WHERE guild_id = ?1 AND archive_id = ?2 AND status = 'pending'", [guildId, archiveId, now()]);
    }
    return { batch: await cleanupBatch(guildId, archiveId), resumed: batch.status === 'confirmed' };
  }

  /** Finish interrupted work: cleanup of confirmed batches and tagging of half-prepared ones. */
  async function recoverArchives(guildId = null) {
    const where = guildId ? 'AND guild_id = ?1' : '';
    const params = guildId ? [guildId] : [];
    const { rows } = await q(`SELECT * FROM archive_batches WHERE (status = 'confirmed' OR (status = 'pending' AND record_count = 0)) ${where}`, params);
    const recovered = [];
    for (const row of rows) {
      const b = batchFromRow(row);
      try {
        if (b.status === 'confirmed') await cleanupBatch(b.guildId, b.archiveId);
        else await tagAndCount(b.guildId, b.archiveId);
        recovered.push(b.archiveId);
      } catch (e) {
        logger.error('archive recovery failed', { archiveId: b.archiveId, error: e });
      }
    }
    return recovered;
  }

  return {
    ping, schemaStatus,
    tasks: createTaskStore(q, { now }),
    snapshots: createSnapshotStore(q, { now }),
    endpoint: createEndpointStatusStore(q, { now }),
    tickets: createTicketStore({ q, batch: (statements) => d1.batch(statements) }),
    batch: (statements) => d1.batch(statements),
    sessions: createSessionStore(q, { now }),
    webhooks: createWebhookStore(q, { now }),
    getShop, getShopsByIds, listShops, registeredGuildIds, createShop, updateShopConfig, setShopServices, setShopTemplates,
    recordTransaction, listTransactions, getStats,
    getOpenBatch, getBatch, countUntagged, prepareArchive, buildArchiveFile, confirmArchive, cleanupBatch, recoverArchives,
  };
}
