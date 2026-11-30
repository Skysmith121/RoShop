// Visual feedback for REAL background work, driven only by things that are actually happening:
//   - the thin bar at the top of the page runs while a (non-polling) request is in flight;
//   - the sync chip in the top bar shows while the bot is being updated, then confirms or reports a problem.
import { requestsInFlight, watchRequests } from '../services/api.js';
import { h, icon } from './ui.js';

let barTimer = null;
function initBar() {
  const bar = document.getElementById('toprogress');
  if (!bar || bar.dataset.ready) return;
  bar.dataset.ready = '1';
  watchRequests((n) => {
    clearTimeout(barTimer);
    // Short requests finish before this delay, so the bar does not flash on every click.
    if (n > 0) barTimer = setTimeout(() => bar.classList.add('on'), 180);
    else bar.classList.remove('on');
  });
  if (requestsInFlight() > 0) bar.classList.add('on');
}

// ---- sync chip
const chips = new Set();
let state = { kind: 'idle', text: '' };
let clearTimer = null;
function paintChip(chip) {
  chip.dataset.kind = state.kind;
  chip.hidden = state.kind === 'idle';
  chip.replaceChildren(icon(state.kind === 'ok' ? 'check' : state.kind === 'error' ? 'alert' : 'sync', { size: 15 }), h('span', {}, state.text));
}
function setState(next, autoClearMs = 0) {
  clearTimeout(clearTimer);
  state = next;
  for (const c of chips) paintChip(c);
  if (autoClearMs) clearTimer = setTimeout(() => setState({ kind: 'idle', text: '' }), autoClearMs);
}

let running = 0;
export const activity = {
  /** The chip element for the top bar. */
  chip() {
    initBar();
    const el = h('div', { class: 'sync-chip', role: 'status', 'aria-live': 'polite', hidden: true });
    chips.add(el);
    paintChip(el);
    return el;
  },
  /** Something is being done in the background. Returns finish({ ok, text }) which shows how it ended. */
  begin(text) {
    running += 1;
    setState({ kind: 'working', text });
    let done = false;
    return ({ ok = true, text: endText = ok ? 'Done' : 'Something went wrong' } = {}) => {
      if (done) return;
      done = true;
      running = Math.max(0, running - 1);
      if (running > 0) return; // another operation is still running; keep showing it
      setState(ok ? { kind: 'ok', text: endText } : { kind: 'error', text: endText }, ok ? 2600 : 6000);
    };
  },
};
