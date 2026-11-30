// Runs before the page paints so the saved theme is applied without a flash. Kept as a tiny classic script
// because the page's content-security policy only allows scripts from this site (no inline scripts).
(function () {
  var NAMES = ['light', 'frost', 'dark', 'midnight', 'ocean', 'aurora'];
  var BAR = { light: '#f3f6fc', frost: '#e9edf5', dark: '#0b0f17', midnight: '#030a1c', ocean: '#04141c', aurora: '#0a0820' };
  var saved = 'auto';
  try { saved = localStorage.getItem('roshop-theme') || 'auto'; } catch (e) { /* storage can be blocked */ }
  var name = NAMES.indexOf(saved) >= 0 ? saved : (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'midnight');
  var root = document.documentElement;
  root.setAttribute('data-theme', name);
  root.setAttribute('data-theme-choice', NAMES.indexOf(saved) >= 0 ? saved : 'auto');
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', BAR[name]);
})();
