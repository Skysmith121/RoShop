// Errors a task handler can raise. `permanent` ones are reported as failed at once; the others are retried.
import { HttpError } from '../shared/http.js';

export class TaskError extends Error {
  constructor(code, message, { permanent = true, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'TaskError';
    this.code = code;
    this.permanent = permanent;
    this.retryAfterMs = retryAfterMs;
  }
}

const PERMANENT_DISCORD_CODES = new Set([10003, 10004, 10006, 10008, 10015, 10007, 30007]);

/** Decide whether a failure is worth retrying. Unknown failures are retried (the attempt limit stops them). */
export function classify(e) {
  if (e instanceof TaskError) return e;
  if (e instanceof HttpError) {
    if (e.status >= 500) return new TaskError(e.code, e.message, { permanent: false });
    return new TaskError(e.code, e.message, { permanent: true });
  }
  if (e?.status === 429) {
    const wait = Number(e.retryAfter ?? e.rawError?.retry_after ?? 0);
    return new TaskError('rate_limited', 'Discord asked the bot to slow down. Retrying shortly.', { permanent: false, retryAfterMs: wait > 0 ? Math.ceil(wait * 1000) : null });
  }
  if (e?.code === 50013) return new TaskError('missing_permissions', 'Discord refused a bot action: the bot lacks a permission, or its role sits below something it must change.', { permanent: true });
  if (e?.code === 50001) return new TaskError('missing_access', 'Discord says the bot cannot see or reach what this task needs (check its access to the server, category or channel).', { permanent: true });
  if (PERMANENT_DISCORD_CODES.has(e?.code)) return new TaskError('discord_not_found', 'Discord could not find what this task refers to.', { permanent: true });
  return new TaskError('temporary_error', 'A temporary problem occurred. Retrying.', { permanent: false });
}
