import { waitForTask } from '../services/api.js';
import { banner, clear, setChildren } from './ui.js';

/**
 * Run something the bot has to do. Shows progress, waits for the bot, and shows the outcome.
 * `start` must return { taskId }. Resolves to the finished task on success, or null after showing an error.
 */
export async function runQueued({ guildId, box, working, start }) {
  setChildren(box, banner('info', `${working} Sending to the bot…`));
  const started = await start();
  const task = await waitForTask(guildId, started.taskId, (t) => {
    setChildren(box, banner('info', t.status === 'queued'
      ? `${working} Waiting for the bot. This can take up to about 30 seconds.${t.attempts > 0 && t.errorMessage ? ` (${t.errorMessage})` : ''}`
      : `${working} In progress…`));
  });
  if (task.status === 'succeeded') { clear(box); return task; }
  setChildren(box, banner('error', task.errorMessage || 'The bot could not finish this. Please try again.'));
  return null;
}
