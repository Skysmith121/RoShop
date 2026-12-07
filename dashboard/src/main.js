import { api, ApiError, onSessionEnded, setCsrf } from './services/api.js';
import { banner, clear, h } from './components/ui.js';
import { visibleSections } from './components/shell.js';
import { renderLogin } from './pages/login.js';
import { renderGuilds } from './pages/guilds.js';
import { renderSetup } from './pages/setup.js';
import { renderHome } from './pages/home.js';
import { renderTransactions } from './pages/transactions.js';
import { renderPanel } from './pages/panel.js';
import { renderSettings } from './pages/settings.js';
import { renderTemplates } from './pages/templates.js';
import { renderWebhooks } from './pages/webhooks.js';
import { renderAccess } from './pages/access.js';

const root = document.getElementById('app');
const ctx = { me: null };
// Re-read who I am (servers, whether each has a shop, and my permissions). Pages call this after something changes it,
// so navigation never works from a stale copy.
ctx.refreshMe = async () => { await loadMe(); if (!ctx.me) throw new ApiError(401, { error: 'unauthenticated', message: 'Please log in again.' }); };

async function loadMe() {
  try {
    ctx.me = await api('GET', '/api/me');
    setCsrf(ctx.me.csrfToken);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) ctx.me = null;
    else throw e;
  }
}

function route() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, qs] = raw.split('?');
  return { parts: path.split('/').filter(Boolean), query: new URLSearchParams(qs ?? '') };
}

const PAGES = { '': renderHome, setup: renderSetup, transactions: renderTransactions, panel: renderPanel, templates: renderTemplates, settings: renderSettings, webhooks: renderWebhooks, access: renderAccess };

// Each render builds into its own detached view and is swapped in only if no newer render started,
// so overlapping renders (for example a logout plus a hash change) can never duplicate the page.
let renderSeq = 0;
let endedNotice = false; // the next sign-in page explains that the session ended
let signingOut = false;
async function render() {
  const seq = ++renderSeq;
  const view = document.createElement('div');
  const commit = () => { if (seq === renderSeq) root.replaceChildren(view); };
  try {
    if (!ctx.me) await loadMe();
    if (!ctx.me) { const q = endedNotice ? new URLSearchParams([['error', 'session_ended']]) : route().query; endedNotice = false; renderLogin(view, q); commit(); return; }
    const [first, guildId, section = ''] = route().parts;
    if (!first) { renderGuilds(ctx, view); commit(); return; }
    if (first === 'login') { location.hash = '#/'; return; }
    const guild = first === 'g' ? ctx.me.guilds.find((g) => g.id === guildId) : null;
    if (!guild) { view.append(h('main', { class: 'content' }, banner('error', 'That page or server was not found, or you do not have access to it.'), h('a', { class: 'btn', href: '#/' }, 'Back to your servers'))); commit(); return; }
    if (!guild.registered && section !== 'setup') { location.hash = `#/g/${guild.id}/setup`; return; }
    const page = PAGES[section];
    const allowed = section === 'setup' ? !guild.registered || guild.owner : visibleSections(guild).includes(section ? `/${section}` : '');
    if (!page || !allowed) { view.append(h('main', { class: 'content' }, banner('error', page ? 'You do not have permission to open this page.' : 'That page was not found.'), h('a', { class: 'btn', href: '#/' }, 'Back to your servers'))); commit(); return; }
    const running = page(ctx, view, guild); // appends its frame synchronously, then loads data
    commit();
    await running;
  } catch (e) {
    if (seq !== renderSeq) return;
    if (e instanceof ApiError && e.status === 401) { ctx.me = null; clear(view); renderLogin(view, new URLSearchParams([['error', 'session_ended']])); commit(); return; }
    clear(view).append(h('main', { class: 'content' }, banner('error', e.message || 'Something went wrong.'), h('button', { class: 'btn', onclick: () => render() }, 'Try again')));
    commit();
  }
}

// Any request on any page that finds the shared session ended brings the person back to one sign-in page.
onSessionEnded(() => {
  if (signingOut || !ctx.me) return;
  ctx.me = null; endedNotice = true;
  render();
});

document.addEventListener('click', async (event) => {
  if (!event.target?.closest?.('#logout')) return;
  signingOut = true;
  try { await api('POST', '/auth/logout'); } catch { /* the session may already be gone */ }
  signingOut = false;
  setCsrf(null); endedNotice = false;
  ctx.me = null;
  location.hash = '#/';
  render();
});

// Coming back to a tab that sat idle: confirm the session is still valid instead of showing stale pages. This asks the Worker about the
// stored session only (no Discord call); an ended session is picked up by the shared handler above.
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !ctx.me) return;
  try { await api('GET', '/api/session', undefined, { quiet: true }); } catch { /* a 401 is handled centrally; a network hiccup is retried by the next action */ }
});

window.addEventListener('hashchange', render);
render();
