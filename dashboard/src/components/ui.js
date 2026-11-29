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

/** Only allow links/images that point at hosts we expect. */
export function safeUrl(url, prefixes) {
  return typeof url === 'string' && prefixes.some((p) => url.startsWith(p)) ? url : null;
}

export function toast(message, kind = 'info') {
  const box = document.getElementById('toasts');
  const el = h('div', { class: `toast ${kind === 'error' ? 'error' : ''}`, role: 'status' }, message);
  box.append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
}

export function banner(kind, content) {
  return h('div', { class: `banner ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, content);
}

/** Sensitive changes need a login from the last 10 minutes. The button returns to this same page afterwards. */
export function reauthBanner() {
  const next = encodeURIComponent(/^#\/[A-Za-z0-9/_-]{0,120}$/.test(location.hash) ? location.hash : '#/');
  return banner('warn', [h('strong', {}, 'Please confirm it is you.'), h('p', {}, 'This change needs a fresh Discord login (within the last 10 minutes). Nothing was changed. After you confirm, come back and try again.'), h('a', { class: 'btn accent', id: 'reauth', href: `/auth/login?reauth=1&next=${next}` }, 'Confirm with Discord')]);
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

/** Run an async action while disabling a button, reporting errors as a toast. */
export async function withBusy(button, fn) {
  button.disabled = true;
  try { return await fn(); } finally { button.disabled = false; }
}

export const fmtDate = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' }); };
export const fmtNumber = (n) => Number(n ?? 0).toLocaleString();
