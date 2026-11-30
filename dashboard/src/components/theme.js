// Theme choice: applied before first paint by /public/theme.js, changed and remembered here.
import { h, icon } from './ui.js';

export const THEMES = [
  { id: 'light', label: 'Light', hint: 'Clean and bright', colors: ['#f3f6fc', '#0b4fe0', '#0aa5d6'], bar: '#f3f6fc' },
  { id: 'frost', label: 'Frost', hint: 'Cool silver light', colors: ['#e9edf5', '#1f4fd8', '#2aa7d8'], bar: '#e9edf5' },
  { id: 'dark', label: 'Dark', hint: 'Neutral and calm', colors: ['#0b0f17', '#4c8dff', '#5fd3f5'], bar: '#0b0f17' },
  { id: 'midnight', label: 'Midnight', hint: 'The RoShop logo colors', colors: ['#030a1c', '#3b82ff', '#43d7fd'], bar: '#030a1c' },
  { id: 'ocean', label: 'Ocean', hint: 'Deep teal and aqua', colors: ['#04141c', '#1fb6e8', '#5ef0e0'], bar: '#04141c' },
  { id: 'aurora', label: 'Aurora', hint: 'Indigo with cyan light', colors: ['#0a0820', '#7c5cff', '#43d7fd'], bar: '#0a0820' },
];
const KEY = 'roshop-theme';
const ids = new Set(THEMES.map((t) => t.id));
const systemTheme = () => (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'midnight');

export function currentChoice() {
  try { const v = localStorage.getItem(KEY); return ids.has(v) ? v : 'auto'; } catch { return 'auto'; }
}

function paint(name) {
  const root = document.documentElement;
  root.setAttribute('data-theme', name);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEMES.find((t) => t.id === name)?.bar ?? '#030a1c');
}

export function setTheme(choice) {
  const value = ids.has(choice) ? choice : 'auto';
  try { if (value === 'auto') localStorage.removeItem(KEY); else localStorage.setItem(KEY, value); } catch { /* storage can be blocked; the choice still applies for this visit */ }
  const root = document.documentElement;
  root.classList.add('theme-anim'); // lets colors ease between themes for a moment
  setTimeout(() => root.classList.remove('theme-anim'), 350);
  root.setAttribute('data-theme-choice', value);
  paint(value === 'auto' ? systemTheme() : value);
}

let watching = false;
function watchSystem() {
  if (watching || !window.matchMedia) return;
  watching = true;
  window.matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', () => { if (currentChoice() === 'auto') paint(systemTheme()); });
}

/** The theme button and its menu. */
export function themePicker() {
  watchSystem();
  const button = h('button', { class: 'btn ghost icon-btn', id: 'theme-btn', type: 'button', 'aria-haspopup': 'true', 'aria-expanded': 'false', 'aria-controls': 'theme-menu', title: 'Change theme' }, icon('palette', { size: 18 }), h('span', { class: 'sr-only' }, 'Theme'));
  const menu = h('div', { class: 'menu', id: 'theme-menu', role: 'menu', 'aria-label': 'Theme', hidden: true });
  const wrap = h('div', { class: 'theme-picker' }, button, menu);

  const option = (id, label, hint, colors) => {
    const sw = h('span', { class: 'swatch', 'aria-hidden': 'true' });
    if (colors) { sw.style.setProperty('--sw-a', colors[0]); sw.style.setProperty('--sw-b', colors[1]); sw.style.setProperty('--sw-c', colors[2]); } else sw.classList.add('auto');
    const el = h('button', { class: 'menu-item', type: 'button', role: 'menuitemradio', 'aria-checked': String(currentChoice() === id), 'data-theme-option': id }, sw, h('span', { class: 'menu-text' }, h('strong', {}, label), h('small', {}, hint)), h('span', { class: 'menu-check' }, icon('check', { size: 16 })));
    el.addEventListener('click', () => { setTheme(id); sync(); close(); button.focus(); });
    return el;
  };
  menu.append(option('auto', 'Match my device', 'Switches with your system', null), ...THEMES.map((t) => option(t.id, t.label, t.hint, t.colors)));

  function sync() { for (const el of menu.querySelectorAll('.menu-item')) el.setAttribute('aria-checked', String(el.dataset.themeOption === currentChoice())); }
  function open() { sync(); menu.hidden = false; button.setAttribute('aria-expanded', 'true'); menu.querySelector('[aria-checked="true"]')?.focus(); }
  function close() { menu.hidden = true; button.setAttribute('aria-expanded', 'false'); }
  button.addEventListener('click', () => (menu.hidden ? open() : close()));
  menu.addEventListener('keydown', (e) => {
    const items = [...menu.querySelectorAll('.menu-item')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  });
  wrap.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) { close(); button.focus(); } });
  document.addEventListener('click', (e) => { if (!menu.hidden && !wrap.contains(e.target)) close(); });
  return wrap;
}
