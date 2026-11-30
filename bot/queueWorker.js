// Runs dashboard-requested tasks. The bot only makes OUTBOUND calls: it claims tasks, runs them, and
// reports the outcome. Every task is validated strictly, re-authorised at execution time where it acts for
// a person, executed idempotently, and acknowledged with its lease id.
import { POLL_ACTIVE_MS, POLL_IDLE_MS, TASK_POLICY } from '../shared/constants.js';
import { validateTaskPayload } from '../shared/validation.js';
import { classify, TaskError } from './taskError.js';

const ERROR_BACKOFF = [2000, 5000, 15000, 30000, 60000];
const KEEPALIVE_MS = 30_000;
// A handler that never settles (for example Discord holding a request in a long rate-limit queue) would keep renewing its
// lease forever. Past this limit the attempt is abandoned and reported, so the dashboard shows a real reason and the task retries.
const EXECUTION_LIMIT_MS = 120_000;

function withDeadline(promise, ms, onTimeout) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(onTimeout()), ms); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

export function createQueueWorker({ dashboard, runtime, handlers, authz, logger, config, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timers = { setInterval, clearInterval }, executionLimitMs = EXECUTION_LIMIT_MS }) {
  let stopped = true;
  let loopPromise = null;
  let wake = null;

  /** Run one task and return what to acknowledge. Never throws. */
  async function execute(task) {
    const check = validateTaskPayload(task.type, task.payload);
    if (!check.ok || check.value.guildId !== task.guildId) {
      return { outcome: 'fail', errorCode: 'invalid_task', errorMessage: 'The task was not valid and was not run.' };
    }
    const policy = TASK_POLICY[task.type];
    try {
      // Tasks that act for a person are re-authorised NOW, with current ownership and roles.
      // System tasks (sync_shop, refresh_guild_info) replicate stored state or read Discord metadata only.
      if (policy.ownerOnly || policy.scope) {
        await authz.authorize({ guildId: task.guildId, userId: check.value.requestedBy, ownerOnly: policy.ownerOnly, scope: policy.scope, needConfig: task.type !== 'setup_guild' });
      }
      const out = await withDeadline(
        Promise.resolve().then(() => handlers[task.type](check.value, task)),
        executionLimitMs,
        () => new TaskError('timeout', 'The bot waited too long for Discord to answer. It will try again.', { permanent: false }),
      );
      return { outcome: 'success', result: out?.result ?? null, secret: out?.secret };
    } catch (e) {
      const err = classify(e);
      if (!(e instanceof TaskError)) logger.warn('task failed', { type: task.type, code: e?.code, status: e?.status, error: e });
      return err.permanent
        ? { outcome: 'fail', errorCode: err.code, errorMessage: err.message }
        : { outcome: 'retry', errorCode: err.code, errorMessage: err.message, retryAfterMs: err.retryAfterMs };
    }
  }

  async function runTask(task) {
    // Keep the lease alive while a slow task runs so it is not handed to someone else.
    const keepAlive = timers.setInterval(() => { dashboard.extend(task.taskId, task.leaseId).catch(() => {}); }, KEEPALIVE_MS);
    keepAlive.unref?.();
    let outcome;
    try { outcome = await execute(task); } finally { timers.clearInterval(keepAlive); }
    try {
      const r = await dashboard.ack(task.taskId, { leaseId: task.leaseId, ...outcome });
      if (r.lost) logger.warn('task lease was lost before it could be acknowledged', { type: task.type, taskId: task.taskId });
      else if (r.rejected) logger.warn('the dashboard rejected a task acknowledgement', { type: task.type, reason: r.rejected });
    } catch (e) {
      // The lease will expire and the task will be offered again. Handlers are idempotent, so that is safe.
      logger.warn('could not acknowledge a task; it will be retried', { type: task.type, error: e });
    }
  }

  /** One poll. Returns how long to wait before the next one. */
  async function pollOnce() {
    if (!runtime.discord.connected) return POLL_IDLE_MS; // do not burn task attempts while Discord is down
    const { tasks, nextPollMs } = await dashboard.claim({ limit: 3, discordState: runtime.discord.state, botVersion: config.botVersion });
    for (const task of tasks) await runTask(task);
    return tasks.length > 0 ? 500 : Math.min(Math.max(nextPollMs, POLL_ACTIVE_MS), POLL_IDLE_MS);
  }

  async function loop() {
    let failures = 0;
    while (!stopped) {
      let wait;
      try { wait = await pollOnce(); failures = 0; } catch (e) {
        failures += 1;
        wait = ERROR_BACKOFF[Math.min(failures - 1, ERROR_BACKOFF.length - 1)];
        if (failures === 1 || failures % 10 === 0) logger.warn('could not reach the dashboard for tasks', { failures, error: e });
      }
      if (stopped) break;
      await new Promise((resolve) => { wake = resolve; sleep(wait).then(resolve); });
      wake = null;
    }
  }

  return {
    pollOnce, execute,
    start() { if (!stopped) return; stopped = false; loopPromise = loop(); },
    async stop() { stopped = true; wake?.(); await loopPromise; },
  };
}
