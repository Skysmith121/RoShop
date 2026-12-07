// Tiny DOM helpers. Text is ALWAYS inserted as text nodes, never as HTML, so values coming from
// Discord or from the database cannot inject markup.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'value') el.value = value;
    else if (['checked', 'disabled', 'selected'].includes(key)) el[key] = Boolean(value);
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };

/** Replace an element's children. Unlike Element.replaceChildren it flattens arrays and skips null/false. */
export function setChildren(el, ...children) {
  clear(el);
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

// Icons are built from fixed path data with createElementNS, never from markup strings.
const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  overview: 'M3 3h8v8H3z M13 3h8v5h-8z M13 11h8v10h-8z M3 14h8v7H3z',
  transactions: 'M6 3h12v18l-3-2-3 2-3-2-3 2z M9 8h6 M9 12h6',
  panel: 'M3 9l1.6-5h14.8L21 9 M3 9a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0 M5 12v8h14v-8',
  settings: 'M4 6h9 M17 6h3 M4 12h3 M11 12h9 M4 18h11 M19 18h1 M15 4v4 M9 10v4 M17 16v4',
  bell: 'M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7 M10 20a2 2 0 0 0 4 0',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z M9 12l2 2 4-4',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  x: 'M6 6l12 12 M18 6L6 18',
  alert: 'M12 4l9 16H3z M12 10v4 M12 17.2v.01',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 11v5 M12 7.6v.01',
  palette: 'M12 3a9 9 0 1 0 0 18c1.2 0 2-.8 2-1.8 0-1.5-1.2-1.7-1.2-2.9 0-.9.7-1.6 1.7-1.6H17a4 4 0 0 0 4-4c0-4.2-4-7.7-9-7.7z M7.5 11v.01 M10 7.5v.01 M14.5 7.5v.01',
  templates: 'M8 3h11v13H8z M5 7v14h11 M11 8h5 M11 12h5',
  bag: 'M5 8h14l-1 12H6z M9 8V6a3 3 0 0 1 6 0v2',
  chevron: 'M6 9l6 6 6-6',
  sync: 'M20 11a8 8 0 0 0-14.5-4.5L4 8 M4 4v4h4 M4 13a8 8 0 0 0 14.5 4.5L20 16 M20 20v-4h-4',
  logout: 'M10 4H5v16h5 M15 8l4 4-4 4 M19 12H9',
  server: 'M4 5h16v5H4z M4 14h16v5H4z M8 7.5v.01 M8 16.5v.01',
  arrow: 'M5 12h14 M13 6l6 6-6 6',
  back: 'M19 12H5 M11 6l-6 6 6 6',
  plus: 'M12 5v14 M5 12h14',
  bot: 'M12 4v3 M6 7h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z M9 12v.01 M15 12v.01 M9.5 16h5',
};
export function icon(name, { size = 18, label = null } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: `icon icon-${name}` })) svg.setAttribute(k, String(v));
  if (label) { svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', label); } else svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', ICONS[name] ?? ICONS.info);
  svg.append(path);
  return svg;
}

/** Placeholder shown while a page loads real data. Replaced as soon as the data arrives or fails. */
export function loading(label = 'Loading…') {
  return h('div', { class: 'loading', role: 'status', 'aria-label': label },
    h('div', { class: 'skeleton title' }), h('div', { class: 'skeleton line' }),
    h('div', { class: 'loading-grid' }, h('div', { class: 'skeleton block' }), h('div', { class: 'skeleton block' }), h('div', { class: 'skeleton block' })));
}

/** Only allow links/images that point at hosts we expect. */
export function safeUrl(url, prefixes) {
  return typeof url === 'string' && prefixes.some((p) => url.startsWith(p)) ? url : null;
}

/** A short confirmation (kind 'ok', the default), a neutral note ('info') or a failure ('error'). */
export function toast(message, kind = 'ok') {
  const box = document.getElementById('toasts');
  const k = kind === 'error' ? 'error' : kind === 'info' ? 'info' : 'ok';
  const el = h('div', { class: `toast ${k}`, role: k === 'error' ? 'alert' : 'status' }, icon(k === 'error' ? 'alert' : k === 'info' ? 'info' : 'check', { size: 18 }), h('span', {}, message));
  const close = () => { if (!el.isConnected) return; el.classList.add('leaving'); setTimeout(() => el.remove(), 220); };
  el.addEventListener('click', close);
  box.append(el);
  setTimeout(close, k === 'error' ? 7000 : 3500);
}

export function banner(kind, content) {
  const glyph = { error: 'alert', warn: 'alert', ok: 'check', info: 'info' }[kind] ?? 'info';
  return h('div', { class: `banner ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, icon(glyph, { size: 18 }), h('div', { class: 'banner-body' }, content));
}

/** Shown only when the Worker is set to require a recent login for sensitive changes (REAUTH_WINDOW_MINUTES). The button returns to this same page afterwards. */
export function reauthBanner() {
  const next = encodeURIComponent(/^#\/[A-Za-z0-9/_-]{0,120}$/.test(location.hash) ? location.hash : '#/');
  return banner('warn', [h('strong', {}, 'Please confirm it is you.'), h('p', {}, 'This change needs a recent Discord login. Nothing was changed. After you confirm, come back and try again.'), h('a', { class: 'btn accent', id: 'reauth', href: `/auth/login?reauth=1&next=${next}` }, 'Confirm with Discord')]);
}

/** Show an ApiError (including per-field details) as a banner. */
export function errorBanner(error) {
  if (error?.code === 'reauth_required') return reauthBanner();
  const details = Array.isArray(error.details) && error.details.length ? h('ul', {}, error.details.map((d) => h('li', {}, d.message))) : null;
  return banner('error', [h('strong', {}, error.message), details]);
}

export function field(label, control, hint) {
  return h('label', { class: 'field' }, h('span', { class: 'lab' }, label), control, hint ? h('div', { class: 'hint' }, hint) : null);
}

export const textInput = (value, onInput, attrs = {}) => h('input', { type: 'text', value: value ?? '', autocomplete: 'off', ...attrs, oninput: (e) => onInput(e.target.value) });
export const numberInput = (value, onInput, attrs = {}) => h('input', { type: 'number', value: value ?? '', ...attrs, oninput: (e) => onInput(e.target.value === '' ? undefined : Number(e.target.value)) });
export const textArea = (value, onInput, attrs = {}) => h('textarea', { ...attrs, oninput: (e) => onInput(e.target.value) }, value ?? '');
export function select(options, current, onChange, attrs = {}) {
  const el = h('select', { ...attrs, onchange: (e) => onChange(e.target.value) }, options.map(([value, label]) => h('option', { value, selected: value === current }, label)));
  el.value = current;
  return el;
}
export const checkbox = (label, checked, onChange) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked, onchange: (e) => onChange(e.target.checked) }), label);

export function confirmDialog({ title, body, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const dlg = h('dialog', {},
      h('h3', {}, title), h('p', { class: 'muted' }, body),
      h('div', { class: 'row' },
        h('button', { class: `btn ${danger ? 'danger' : 'accent'}`, onclick: () => { dlg.close('yes'); } }, confirmLabel),
        h('button', { class: 'btn ghost', onclick: () => dlg.close('no') }, 'Cancel')));
    dlg.addEventListener('close', () => { resolve(dlg.returnValue === 'yes'); dlg.remove(); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

/**
 * A dialog with several answers. `defaultId` is the safe one: it is highlighted, focused first, and is also the answer when the
 * dialog is dismissed (Escape), so a stray tap on a phone never loses or overwrites work. Resolves with the chosen id.
 */
export function choiceDialog({ title, body, choices, defaultId }) {
  return new Promise((resolve) => {
    const dlg = h('dialog', {},
      h('h3', {}, title), h('p', { class: 'muted' }, body),
      h('div', { class: 'row' }, choices.map((c) => h('button', { class: `btn ${c.id === defaultId ? 'accent' : c.danger ? 'danger' : 'ghost'}`, type: 'button', 'data-choice': c.id, autofocus: c.id === defaultId, onclick: () => dlg.close(c.id) }, c.label))));
    dlg.addEventListener('close', () => { resolve(dlg.returnValue || defaultId); dlg.remove(); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

/** Run an async action while the button shows it is working. A second click while it runs is ignored (no duplicate submissions). */
export async function withBusy(button, fn) {
  if (button.dataset.busy === '1') return undefined;
  button.dataset.busy = '1';
  button.disabled = true;
  button.classList.add('is-busy');
  button.setAttribute('aria-busy', 'true');
  try { return await fn(); } finally {
    delete button.dataset.busy;
    button.disabled = false;
    button.classList.remove('is-busy');
    button.removeAttribute('aria-busy');
  }
}

export const fmtDate = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' }); };
export const fmtNumber = (n) => Number(n ?? 0).toLocaleString();
