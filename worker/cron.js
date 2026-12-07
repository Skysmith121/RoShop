// Scheduled maintenance (the active Wrangler config triggers this every 5 minutes). Every step is safe to repeat and to interrupt.

import { MINUTE } from '../shared/constants.js';

const SESSION_BATCH = 40; // stays under the free plan's limit of external subrequests per invocation
const TASK_RETENTION_MS = 24 * 60 * MINUTE;

/**
 * Attempt token revocation for EVERY expired session. Each row is deleted after its attempt settles,
 * whether or not revocation worked. Rows beyond one batch (or left by an interrupted run) are simply
 * picked up by the next run; nothing is ever deleted without an attempt.
 */
export async function purgeExpiredSessions({ db, vault, discord, logger, limit = SESSION_BATCH }) {
  const rows = await db.sessions.listExpiredWithTokens(limit);
  await Promise.allSettled(rows.map(async (row) => {
    try {
      if (row.token) {
        const token = await vault.decrypt('session-token', row.token, row.hash);
        await discord.revoke(token);
      }
    } catch (e) {
      logger.debug('token revocation failed', { error: e }); // the session and its token are removed regardless
    } finally {
      await db.sessions.remove(row.hash);
    }
  }));
  return { processed: rows.length, remaining: await db.sessions.countExpiredUserSessions() };
}

export async function runScheduled({ db, vault, discord, logger, tickets = null, tasks = null }) {
  const out = {};
  const step = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out[name] = { error: true }; logger.warn('scheduled step failed', { step: name, error: e }); } };
  await step('tasks', () => db.tasks.sweep());
  await step('tasksPurged', () => db.tasks.purgeFinished(TASK_RETENTION_MS));
  await step('nonces', () => db.sessions.purgeNonces());
  await step('oauthStates', () => db.sessions.purgeExpiredOauthStates());
  await step('sessions', () => purgeExpiredSessions({ db, vault, discord, logger }));
  await step('archives', () => db.recoverArchives()); // finish any interrupted archive cleanup
  if (tasks) await step('queuedTasks', () => tasks.drain()); // safety net: anything the dashboard queued that did not run right away
  if (tickets) {
    await step('ticketTimers', () => tickets.runDueTimers()); // unpaid auto-close, close-after-delay, record retries
    await step('ticketCleanup', () => tickets.cleanup()); // expired click locks, order drafts and cached snapshots (processed interactions are the nonces above)
  }
  logger.info('scheduled run', out);
  return out;
}
