// The bot task queue stored in D1. The Worker enqueues; the bot claims, runs and acknowledges.
//
// Delivery is at-least-once, so handlers are idempotent. Every state change is ONE guarded
// statement (no reliance on multi-statement batches):
//   - claim: a single UPDATE ... RETURNING that leases the oldest eligible task of each guild
//   - ack:   UPDATE ... WHERE task_id AND lease_id AND status = 'leased'   (the lease id is a fencing token)
//   - a stale holder (expired lease, another instance) can never overwrite a newer lease

import { ACTIVE_WINDOW_MS, BACKOFF_BASE_MS, BACKOFF_CAP_MS, LEASE_MS, MAX_ATTEMPTS, TASK_POLICY } from '../shared/constants.js';
import { newTaskId, randomToken } from '../shared/ids.js';

const iso = (ms) => new Date(ms).toISOString();

export function backoffMs(attempts, random = Math.random) {
  const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
  return Math.round(exp * (0.8 + random() * 0.4)); // +-20% jitter
}

const warningOf = (r) => { try { return JSON.parse(r.result ?? 'null')?.warning ?? null; } catch { return null; } };
const publicTask = (r) => r && {
  taskId: r.task_id, guildId: r.guild_id, type: r.type, status: r.status, attempts: Number(r.attempts), warning: warningOf(r),
  errorCode: r.error_code ?? null, errorMessage: r.error_message ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at, expiresAt: r.expires_at, completedAt: r.completed_at ?? null,
};

export function createTaskStore(q, { now = () => new Date().toISOString() } = {}) {
  const nowMs = () => Date.parse(now());

  async function activeByKey(guildId, key) {
    const { rows } = await q("SELECT * FROM bot_tasks WHERE guild_id = ?1 AND dedupe_key = ?2 AND status IN ('queued', 'leased')", [guildId, key]);
    return rows[0] ?? null;
  }

  async function insert(guildId, type, payload, key, ttlMs) {
    const t = now();
    const taskId = newTaskId();
    await q(
      `INSERT INTO bot_tasks (task_id, guild_id, type, payload, dedupe_key, status, attempts, max_attempts, available_at, created_at, updated_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'queued', 0, ?6, ?7, ?7, ?7, ?8)`,
      [taskId, guildId, type, JSON.stringify(payload), key, MAX_ATTEMPTS, t, iso(nowMs() + ttlMs)],
    );
    return taskId;
  }

  /**
   * Create a task unless an identical one is already queued or running (double clicks, retries).
   * Returns { taskId, deduped }. `payload` must already have passed validateTaskPayload.
   */
  async function enqueue({ guildId, type, payload, dedupeKey = null }) {
    const policy = TASK_POLICY[type];
    const key = dedupeKey ?? policy.dedupe(guildId);
    try {
      return { taskId: await insert(guildId, type, payload, key, policy.ttlMs), deduped: false };
    } catch (e) {
      if (!e.constraint) throw e;
    }
    const existing = await activeByKey(guildId, key);
    if (existing && type === 'sync_shop' && existing.status === 'leased') {
      // A sync is running and may already have read the config. Queue one more so the newest edit is never lost.
      try {
        return { taskId: await insert(guildId, type, payload, `${key}:next`, policy.ttlMs), deduped: false };
      } catch (e) {
        if (!e.constraint) throw e;
        const next = await activeByKey(guildId, `${key}:next`);
        return { taskId: next?.task_id ?? existing.task_id, deduped: true };
      }
    }
    return { taskId: existing?.task_id ?? null, deduped: true };
  }

  /** Mark overdue work: queued tasks past their TTL expire; tasks that ran out of attempts die. */
  async function sweep() {
    const t = now();
    const expired = await q("UPDATE bot_tasks SET status = 'expired', error_code = 'expired', error_message = 'The bot did not run this in time.', updated_at = ?1, completed_at = ?1 WHERE status = 'queued' AND expires_at <= ?1", [t]);
    const dead = await q("UPDATE bot_tasks SET status = 'dead', error_code = 'attempts_exhausted', error_message = 'The bot could not finish this task.', updated_at = ?1, completed_at = ?1 WHERE status = 'leased' AND lease_expires_at <= ?1 AND attempts >= max_attempts", [t]);
    // A running task that is past its own deadline is over, even if the bot keeps renewing its lease (a handler that
    // hangs would otherwise hold the task, the guild's queue and the dashboard's progress display forever).
    const lapsed = await q("UPDATE bot_tasks SET status = 'expired', error_code = 'expired', error_message = 'The bot did not finish this in time.', updated_at = ?1, completed_at = ?1 WHERE status = 'leased' AND expires_at <= ?1", [t]);
    return { expired: expired.changes + lapsed.changes, dead: dead.changes };
  }

  /**
   * Lease up to `limit` tasks. Only the OLDEST active task of each guild is eligible, so a guild's tasks run
   * strictly in order and never in parallel. Expired leases are claimable again.
   */
  async function claim({ limit = 3 } = {}) {
    await sweep();
    const t = now();
    const leaseId = randomToken(18);
    const { rows } = await q(
      `UPDATE bot_tasks SET status = 'leased', lease_id = ?1, lease_expires_at = ?2, attempts = attempts + 1, updated_at = ?3
       WHERE task_id IN (
         SELECT t.task_id FROM bot_tasks t
         WHERE t.rowid = (SELECT MIN(i.rowid) FROM bot_tasks i WHERE i.guild_id = t.guild_id AND i.status IN ('queued', 'leased'))
           AND ((t.status = 'queued' AND t.available_at <= ?3) OR (t.status = 'leased' AND t.lease_expires_at <= ?3))
           AND t.attempts < t.max_attempts AND t.expires_at > ?3
         ORDER BY t.rowid LIMIT ?4)
       RETURNING task_id, guild_id, type, payload, lease_id, attempts, lease_expires_at, expires_at`,
      [leaseId, iso(nowMs() + LEASE_MS), t, limit],
    );
    return rows.map((r) => ({
      taskId: r.task_id, guildId: r.guild_id, type: r.type, payload: JSON.parse(r.payload), leaseId: r.lease_id,
      attempts: Number(r.attempts), leaseExpiresAt: r.lease_expires_at, expiresAt: r.expires_at,
    }));
  }

  async function getRaw(taskId) {
    const { rows } = await q('SELECT * FROM bot_tasks WHERE task_id = ?1', [taskId]);
    return rows[0] ?? null;
  }

  /** The task row IF this lease still owns it (otherwise null). */
  async function ownedBy(taskId, leaseId) {
    const row = await getRaw(taskId);
    return row && row.status === 'leased' && row.lease_id === leaseId ? row : null;
  }

  async function extendLease(taskId, leaseId) {
    const t = now();
    const { changes } = await q("UPDATE bot_tasks SET lease_expires_at = ?3, updated_at = ?4 WHERE task_id = ?1 AND lease_id = ?2 AND status = 'leased' AND expires_at > ?4", [taskId, leaseId, iso(nowMs() + LEASE_MS), t]);
    return changes === 1;
  }

  /**
   * Finish a task. outcome: 'success' | 'fail' | 'retry'. Returns
   *   { ok: true, status }                     applied
   *   { ok: true, status, duplicate: true }    the same lease already finished it (a repeated ack)
   *   { ok: false, reason: 'lease_lost' }      someone else holds or finished it
   */
  async function finish({ taskId, leaseId, outcome, result = null, errorCode = null, errorMessage = null, retryAfterMs = null }) {
    const t = now();
    const text = errorMessage ? String(errorMessage).slice(0, 300) : null;
    let changes = 0;
    let status;
    if (outcome === 'success') {
      status = 'succeeded';
      ({ changes } = await q("UPDATE bot_tasks SET status = 'succeeded', result = ?3, error_code = NULL, error_message = NULL, completed_at = ?4, updated_at = ?4 WHERE task_id = ?1 AND lease_id = ?2 AND status = 'leased'", [taskId, leaseId, result === null ? null : JSON.stringify(result), t]));
    } else if (outcome === 'fail') {
      status = 'failed';
      ({ changes } = await q("UPDATE bot_tasks SET status = 'failed', error_code = ?3, error_message = ?4, completed_at = ?5, updated_at = ?5 WHERE task_id = ?1 AND lease_id = ?2 AND status = 'leased'", [taskId, leaseId, errorCode ?? 'failed', text, t]));
    } else {
      const row = await ownedBy(taskId, leaseId);
      if (!row) return duplicateOrLost(taskId, leaseId, outcome);
      if (Number(row.attempts) >= Number(row.max_attempts)) {
        status = 'dead';
        ({ changes } = await q("UPDATE bot_tasks SET status = 'dead', error_code = 'attempts_exhausted', error_message = ?3, completed_at = ?4, updated_at = ?4 WHERE task_id = ?1 AND lease_id = ?2 AND status = 'leased'", [taskId, leaseId, text ?? 'The bot could not finish this task.', t]));
      } else {
        status = 'queued';
        const wait = Math.min(Math.max(Number(retryAfterMs) || 0, backoffMs(Number(row.attempts))), BACKOFF_CAP_MS);
        ({ changes } = await q("UPDATE bot_tasks SET status = 'queued', lease_id = NULL, lease_expires_at = NULL, available_at = ?3, error_code = ?4, error_message = ?5, updated_at = ?6 WHERE task_id = ?1 AND lease_id = ?2 AND status = 'leased'", [taskId, leaseId, iso(nowMs() + wait), errorCode ?? 'retry', text, t]));
      }
    }
    if (changes === 1) return { ok: true, status };
    return duplicateOrLost(taskId, leaseId, outcome);
  }

  async function duplicateOrLost(taskId, leaseId, outcome) {
    const row = await getRaw(taskId);
    const finalFor = { success: 'succeeded', fail: 'failed' }[outcome];
    if (row && finalFor && row.status === finalFor && row.lease_id === leaseId) return { ok: true, status: row.status, duplicate: true };
    return { ok: false, reason: 'lease_lost' };
  }

  async function getTask(guildId, taskId) {
    const read = () => q('SELECT * FROM bot_tasks WHERE guild_id = ?1 AND task_id = ?2', [guildId, taskId]);
    let { rows } = await read();
    const r = rows[0];
    const t = now();
    // The dashboard polls this. If the task is overdue (or out of attempts) settle it now instead of waiting for the
    // next bot poll or the maintenance cron, so a progress display can never outlive the work.
    if (r && (r.status === 'queued' || r.status === 'leased') && (r.expires_at <= t || (r.status === 'leased' && r.lease_expires_at <= t && Number(r.attempts) >= Number(r.max_attempts)))) {
      await sweep();
      ({ rows } = await read());
    }
    return publicTask(rows[0]);
  }

  async function listRecent(guildId, limit = 10) {
    const { rows } = await q('SELECT * FROM bot_tasks WHERE guild_id = ?1 ORDER BY rowid DESC LIMIT ?2', [guildId, limit]);
    return rows.map(publicTask);
  }

  /** True when work is waiting or ran recently, so the bot should poll quickly. */
  async function isBusy() {
    const since = iso(nowMs() - ACTIVE_WINDOW_MS);
    const { rows } = await q("SELECT 1 AS x FROM bot_tasks WHERE status IN ('queued', 'leased') OR updated_at >= ?1 LIMIT 1", [since]);
    return rows.length > 0;
  }

  async function purgeFinished(olderThanMs) {
    const { changes } = await q("DELETE FROM bot_tasks WHERE status IN ('succeeded', 'failed', 'expired', 'dead') AND completed_at < ?1", [iso(nowMs() - olderThanMs)]);
    return changes;
  }

  return { enqueue, claim, sweep, finish, extendLease, ownedBy, getTask, listRecent, isBusy, purgeFinished, getRaw };
}
