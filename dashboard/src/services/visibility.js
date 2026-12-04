// Background work that nobody can see should not run. These helpers keep tickers and polling quiet while the tab is hidden
// and catch up with ONE immediate refresh the moment it is shown again.

/** True while the tab is in the background (always false where there is no page visibility, for example in tests). */
export const tabHidden = () => typeof document !== 'undefined' && document.hidden === true;

/** Run `fn` once, the next time the tab is visible (at once if it already is). */
export function onceVisible(fn) {
  if (!tabHidden()) { fn(); return; }
  const on = () => { if (tabHidden()) return; document.removeEventListener('visibilitychange', on); fn(); };
  document.addEventListener('visibilitychange', on);
}

/**
 * Like setInterval, but silent while the tab is hidden. When the tab is shown again `fn` runs once straight away and the interval
 * carries on. `alive()` turning false (the page was left) stops it for good. `onResume(hiddenMs)` is called after that first
 * catch-up run, with how long the tab was hidden, for work that needs more than a repaint. Returns stop().
 */
export function tickWhileVisible(fn, ms, { alive = () => true, onResume = null } = {}) {
  let timer = null; let hiddenAt = 0;
  const halt = () => { if (timer !== null) { clearInterval(timer); timer = null; } };
  const stop = () => { halt(); document.removeEventListener?.('visibilitychange', onChange); };
  const run = () => { if (!alive()) { stop(); return; } fn(); };
  const start = () => { if (timer === null && !tabHidden()) timer = setInterval(run, ms); };
  function onChange() {
    if (tabHidden()) { hiddenAt = Date.now(); halt(); return; }
    if (!alive()) { stop(); return; }
    const away = hiddenAt ? Date.now() - hiddenAt : 0; hiddenAt = 0;
    run(); start(); onResume?.(away);
  }
  document.addEventListener?.('visibilitychange', onChange);
  if (tabHidden()) hiddenAt = Date.now(); else start();
  return stop;
}
