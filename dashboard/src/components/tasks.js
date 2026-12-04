// Everything the bot has to do (create a shop, publish a panel, set up a webhook, sync) is a queued task.
// This file shows that work honestly: each step reflects the task's real state, and every path ends in
// success or a visible, explained failure. Nothing can stay "in progress" forever.
import { api, waitForTask } from '../services/api.js';
import { tickWhileVisible } from '../services/visibility.js';
import { activity } from './activity.js';
import { banner, clear, h, icon, setChildren } from './ui.js';

const mmss = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
const SVG_NS = 'http://www.w3.org/2000/svg';

function orbit() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 72 72'); svg.setAttribute('class', 'orbit-svg'); svg.setAttribute('aria-hidden', 'true');
  const add = (tag, attrs) => { const el = document.createElementNS(SVG_NS, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); svg.append(el); return el; };
  add('circle', { class: 'orbit-track', cx: 36, cy: 36, r: 31, fill: 'none', 'stroke-width': 3 });
  add('circle', { class: 'orbit-arc', cx: 36, cy: 36, r: 31, fill: 'none', 'stroke-width': 3, 'stroke-linecap': 'round', pathLength: 100 });
  return svg;
}

/**
 * A progress card. `steps` is a list of labels; states are driven by calls, never by timers:
 *   progress.at(i)        steps before i are done, step i is active
 *   progress.done()       all steps done
 *   progress.fail(msg)    the active step failed, with an explanation and optional actions
 *   progress.note(text)   a live status line under the title
 *   progress.warn(text)   a warning line (for example "lost contact"), or null to clear it
 */
export function createProgress(box, { title, steps }) {
  const started = Date.now();
  const sub = h('p', { class: 'progress-sub', 'aria-live': 'polite' });
  const warnLine = h('div', { class: 'progress-warn', hidden: true });
  const meta = h('div', { class: 'progress-meta faint' });
  const actions = h('div', { class: 'progress-actions' });
  const items = steps.map((label) => h('li', { class: 'step', 'data-state': 'todo' }, h('span', { class: 'dot' }, icon('check', { size: 12 })), h('span', { class: 'step-label' }, label), h('span', { class: 'step-note faint' })));
  const mark = h('div', { class: 'orbit' }, orbit(), h('span', { class: 'orbit-icon' }, icon('bag', { size: 22 })));
  const card = h('div', { class: 'progress-card', 'data-state': 'working', role: 'group', 'aria-label': title },
    mark, h('div', { class: 'progress-body' }, h('h3', {}, title), sub, h('ol', { class: 'steps' }, items), warnLine, meta, actions));
  setChildren(box, card);

  let finished = false;
  const stopTick = tickWhileVisible(() => {
    if (!finished) meta.dataset.elapsed = mmss(Date.now() - started);
    paintMeta();
  }, 1000, { alive: () => card.isConnected }); // quiet while the tab is hidden, repainted at once when it is shown
  let extra = '';
  function paintMeta() { meta.textContent = finished ? '' : `Elapsed ${mmss(Date.now() - started)}${extra ? ` · ${extra}` : ''}`; }
  paintMeta();

  const setStep = (i, state, note = '') => { items[i].dataset.state = state; items[i].querySelector('.step-note').textContent = note; };
  const api_ = {
    card, started,
    at(i, note = '') {
      items.forEach((_, n) => { if (n < i) setStep(n, 'done'); else if (n === i) setStep(n, 'active', note); else setStep(n, 'todo'); });
    },
    note(text) { sub.textContent = text; },
    meta(text) { extra = text; paintMeta(); },
    warn(text) { warnLine.hidden = !text; warnLine.textContent = text ?? ''; },
    done(text) {
      finished = true; stopTick();
      items.forEach((_, n) => setStep(n, 'done'));
      card.dataset.state = 'success'; sub.textContent = text ?? ''; warnLine.hidden = true; clear(actions); paintMeta();
    },
    fail(message, buttons = []) {
      finished = true; stopTick();
      const active = items.findIndex((el) => el.dataset.state === 'active');
      if (active >= 0) setStep(active, 'error');
      card.dataset.state = 'error'; sub.textContent = message; warnLine.hidden = true; paintMeta();
      setChildren(actions, ...buttons);
    },
    resume() { finished = false; card.dataset.state = 'working'; clear(actions); paintMeta(); },
  };
  return api_;
}

const STATE_TEXT = {
  queued: 'Waiting for the bot to pick this up. This can take up to about 30 seconds.',
  leased: 'The bot is working on it now.',
};

/**
 * Run something the bot has to do. Shows real progress, waits for the bot, and shows the outcome.
 * `start` must return { taskId }. Resolves to the finished task on success, or null after showing why it did not.
 * If contact is lost or the wait runs out, the card offers "Check again" (which follows the SAME task, so nothing
 * is submitted twice) and "Stop waiting".
 */
export async function runQueued({ guildId, box, working, start, steps, activeStep = 2, progress = null, label = null }) {
  const title = label ?? working.replace(/\.$/, '');
  const p = progress ?? createProgress(box, { title, steps: steps ?? ['Request sent', 'Waiting for the bot', `${working.replace(/\.$/, '')}`] });
  const end = activity.begin(`${title}…`);
  let finished = false;
  try {
    p.at(0);
    p.note('Sending your request…');
    const started = await start();
    p.at(1);
    p.note(STATE_TEXT.queued);
    if (started.deduped) p.meta('already in progress, following it');
    for (;;) {
      const task = await waitForTask(guildId, started.taskId, (t) => {
        if (t.status === 'queued') {
          p.at(1, t.attempts > 0 ? `attempt ${t.attempts} of 8` : '');
          p.note(t.attempts > 0 && t.errorMessage ? `The bot hit a problem and will retry: ${t.errorMessage}` : STATE_TEXT.queued);
        } else if (t.status === 'leased') {
          p.at(activeStep, t.attempts > 1 ? `attempt ${t.attempts} of 8` : '');
          p.note(t.attempts > 1 && t.errorMessage ? `Trying again after: ${t.errorMessage}` : STATE_TEXT.leased);
        }
      }, {
        shouldStop: () => !p.card.isConnected, // the person left this page: stop polling
        onTrouble: (t) => p.warn(t ? `Having trouble reaching the dashboard server (${t.message}). Still trying…` : null),
      });
      if (task.status === 'abandoned') { finished = true; end({ ok: true, text: 'Stopped watching' }); return null; }
      if (task.status === 'succeeded') { finished = true; p.warn(null); if (!progress) p.done(); end({ ok: true, text: 'Finished' }); return task; }

      // Not a success. Say exactly what happened and what the person can do.
      const lostContact = task.status === 'unreachable' || task.status === 'expired';
      const message = task.errorMessage || 'The bot could not finish this. Please try again.';
      const decision = await new Promise((resolve) => {
        const again = h('button', { class: 'btn accent small', type: 'button', onclick: () => resolve('again') }, 'Check again');
        const stop = h('button', { class: 'btn ghost small', type: 'button', onclick: () => resolve('stop') }, 'Stop waiting');
        p.fail(message, lostContact ? [again, stop] : []);
        if (!lostContact) resolve('stop');
      });
      if (decision === 'again') { p.resume(); p.at(1); p.note('Checking again…'); continue; }
      finished = true;
      end({ ok: false, text: `${title} did not finish` });
      return null;
    }
  } catch (e) {
    // The caller shows this error (as a banner); the progress card must not also stay on screen saying "working".
    if (!finished) { p.card.remove(); end({ ok: false, text: `${title} did not finish` }); }
    throw e;
  }
}

/**
 * Follow the bot while it applies a saved change, and show it in the sync chip. `taskId` may be omitted, in which
 * case the newest sync task is looked up. Never throws, never blocks the page, and always ends.
 */
export async function trackSync(guildId, taskId = null) {
  const end = activity.begin('Syncing with the bot…');
  try {
    let id = taskId;
    if (!id) {
      const { tasks } = await api('GET', `/api/guilds/${guildId}/tasks`, undefined, { quiet: true });
      id = tasks.find((t) => t.type === 'sync_shop' && ['queued', 'leased', 'succeeded'].includes(t.status))?.taskId ?? null;
    }
    if (!id) { end({ ok: true, text: 'Up to date' }); return 'unknown'; }
    const task = await waitForTask(guildId, id, () => {}, { intervalMs: 2500, timeoutMs: 90_000, maxTroubleMs: 20_000 });
    if (task.status === 'succeeded') { end({ ok: true, text: 'Bot is up to date' }); return 'synced'; }
    end({ ok: false, text: 'Bot sync is delayed' });
    return 'delayed';
  } catch {
    end({ ok: false, text: 'Could not check bot sync' });
    return 'unknown';
  }
}
