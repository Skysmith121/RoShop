// Seasonal December theme: a countdown banner, a Santa hat on the logo and a small greeting card in the sidebar.
// Pure CSS animation plus inline SVG built with createElementNS (no images, no inline styles: the page's security policy allows none).
// It switches itself on in December (the visitor's local time), counts down to December 25 on Dec 1-24, says "Merry Christmas!"
// on Dec 25-31 and is gone from January 1. The dismiss button remembers the choice for this year only.
import { onceVisible, tabHidden } from '../services/visibility.js';
import { h } from './ui.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const KEY = 'roshop.xmas.dismissed';

/** What the theme should show at `now` (local time). Pure: { active: false } outside December. */
export function christmasState(now = new Date()) {
  if (now.getMonth() !== 11) return { active: false };
  if (now.getDate() >= 25) return { active: true, phase: 'celebrate' };
  const left = Math.max(0, new Date(now.getFullYear(), 11, 25, 0, 0, 0).getTime() - now.getTime());
  const total = Math.floor(left / 1000);
  return { active: true, phase: 'countdown', days: Math.floor(total / 86400), hours: Math.floor((total % 86400) / 3600), minutes: Math.floor((total % 3600) / 60), seconds: total % 60 };
}

const store = () => { try { return globalThis.localStorage ?? null; } catch { return null; } };
export function isDismissed(now = new Date()) { try { return store()?.getItem(KEY) === String(now.getFullYear()); } catch { return false; } }
function dismiss(now = new Date()) {
  try { store()?.setItem(KEY, String(now.getFullYear())); } catch { /* the choice just will not be remembered */ }
  for (const el of [...document.querySelectorAll?.('.xmas-banner, .xmas-greeting') ?? []]) el.remove();
}

const pad = (n) => String(n).padStart(2, '0');

function svg(attrs, ...kids) {
  const el = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const k of kids) el.append(k);
  return el;
}
function shape(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

/** A small Santa hat, drawn over the corner of the logo. null outside December. */
export function logoHat(now = new Date()) {
  if (!christmasState(now).active) return null;
  return svg({ class: 'xmas-hat', viewBox: '0 0 32 24', width: 22, height: 17, 'aria-hidden': 'true', focusable: 'false' },
    shape('path', { d: 'M3 20C5 8 13 2 23 5c-3 1-4 4-4 7l-2 8z', fill: '#d62839' }),
    shape('path', { d: 'M2 19.5c4-2 12-3 24 0l-1.5 3.5C16 21 9 21.5 3.5 23z', fill: '#ffffff' }),
    shape('circle', { cx: 24, cy: 5, r: 3.2, fill: '#ffffff' }));
}

function decorations() {
  return [
    h('span', { class: 'xmas-stars', 'aria-hidden': 'true' }, ...[0, 1, 2, 3, 4].map(() => h('i', { class: 'xmas-star' }, '✦'))),
    h('span', { class: 'xmas-snow', 'aria-hidden': 'true' }, ...Array.from({ length: 8 }, () => h('i', { class: 'xmas-flake' }, '❄'))),
  ];
}

/** The top banner: live countdown to Christmas, then a greeting. null outside December or once dismissed. */
export function christmasBanner(now = new Date()) {
  const first = christmasState(now);
  if (!first.active || isDismissed(now)) return null;
  const body = h('div', { class: 'xmas-body' });
  const root = h('section', { class: 'xmas-banner', role: 'region', 'aria-label': 'Christmas countdown' }, ...decorations(), body,
    h('button', { class: 'xmas-close', type: 'button', 'aria-label': 'Hide the Christmas banner', title: 'Hide', onclick: () => dismiss() }, '×'));
  let phase = null;
  let units = null;

  function paint() {
    const st = christmasState(new Date());
    if (!st.active) { stop(); root.remove(); return; } // January 1: the theme is over
    if (st.phase !== phase) { // build the content once per phase; afterwards only the numbers change
      phase = st.phase;
      if (phase === 'celebrate') { units = null; body.replaceChildren(h('strong', { class: 'xmas-title' }, 'Merry Christmas!'), h('span', { class: 'xmas-sub' }, 'Wishing you a joyful holiday season.')); } else {
        units = {};
        const cell = (key, label) => { units[key] = h('b', { class: 'xmas-num' }, '00'); return h('span', { class: 'xmas-unit' }, units[key], h('small', {}, label)); };
        body.replaceChildren(h('strong', { class: 'xmas-title' }, 'Christmas Countdown'),
          h('span', { class: 'xmas-clock', role: 'timer' }, cell('days', 'DAYS'), cell('hours', 'HOURS'), cell('minutes', 'MINUTES'), cell('seconds', 'SECONDS')));
      }
    }
    if (units) for (const k of ['days', 'hours', 'minutes', 'seconds']) units[k].textContent = pad(st[k]);
  }

  // A chain of one-second timeouts (not an interval): it stops itself once the banner has left the page or the season is over.
  let timer = null; let seen = false; let misses = 0;
  function stop() { if (timer !== null) { clearTimeout(timer); timer = null; } }
  function tick() {
    timer = null;
    if (root.isConnected) seen = true;
    else if (seen || (misses += 1) > 5) return;
    if (tabHidden()) { onceVisible(tick); return; } // nobody is looking: stop counting, and repaint once the moment the tab is shown
    paint();
    if (root.isConnected || !seen) { timer = setTimeout(tick, 1000); timer?.unref?.(); }
  }
  paint();
  timer = setTimeout(tick, 1000);
  timer?.unref?.();
  return root;
}

/** The compact sidebar card. null outside December or once dismissed. */
export function christmasGreeting(now = new Date()) {
  if (!christmasState(now).active || isDismissed(now)) return null;
  return h('div', { class: 'xmas-greeting', role: 'note' }, ...decorations(), h('p', {}, 'Merry Christmas! Thanks for being part of RoShop!'));
}
