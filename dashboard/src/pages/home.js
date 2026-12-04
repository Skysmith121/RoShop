import { api, ApiError } from '../services/api.js';
import { tickWhileVisible } from '../services/visibility.js';
import { describeBotStatus, PENDING } from '../services/botStatus.js';
import { h, icon } from '../components/ui.js';
import { shell, visibleSections } from '../components/shell.js';

// Home is static: it is built from what the dashboard already knows (the signed-in person and this server's permissions) and makes
// no request of its own except the bot status below, which loads after the page is already on screen.
const CARDS = {
  '/transactions': ['Transactions', 'Recorded orders, lifetime totals and archives.', 'transactions'],
  '/panel': ['Shop panel', 'What customers see in Discord: services, fields and publishing.', 'panel'],
  '/settings': ['Settings', 'Shop details, ticket settings and payment methods.', 'settings'],
  '/webhooks': ['Notifications', 'Private staff notices for new and finished orders.', 'bell'],
  '/access': ['Access', 'Choose which roles can do what in this dashboard.', 'shield'],
};
const RESUME_REFRESH_MS = 30_000; // hidden at least this long: fetch a fresh status when the tab returns
const TICK_MS = 15_000; // keeps "12s ago" moving; no request is made
const STATUS_TIMEOUT_MS = 8_000;

const field = (label, value) => h('div', { class: 'bs-item' }, h('span', { class: 'bs-label' }, label), value);

export async function renderHome(ctx, root, guild) {
  const bot = h('b', { class: 'bs-value' });
  const gateway = h('b', { class: 'bs-value' });
  const beat = h('b', { class: 'bs-value' });
  const strip = h('div', { class: 'bot-strip', role: 'status', 'aria-label': 'Bot status' },
    h('span', { class: 'bs-dot', 'aria-hidden': 'true' }), field('Bot status', bot), field('Discord Gateway', gateway), field('Last heartbeat', beat));

  const paint = (view) => { strip.dataset.tone = view.tone; bot.textContent = view.bot; gateway.textContent = view.gateway; beat.textContent = view.heartbeat; };
  paint(PENDING);

  const g = `#/g/${guild.id}`;
  const cards = visibleSections(guild).filter((p) => CARDS[p]).map((p) => {
    const [title, text, ico] = CARDS[p];
    return h('a', { class: 'home-card', href: `${g}${p}` }, icon(ico, { size: 22 }), h('div', {}, h('strong', {}, title), h('p', { class: 'muted' }, text)));
  });
  const content = h('div', { class: 'stack home' },
    h('section', { class: 'home-welcome' }, h('h1', {}, `Welcome back, ${ctx.me.user?.name ?? 'there'}`), h('p', { class: 'muted' }, `You are managing ${guild.name}. Pick where to go next.`)),
    strip,
    cards.length ? h('nav', { class: 'home-cards', 'aria-label': 'Dashboard sections' }, ...cards) : null);
  root.append(shell({ me: ctx.me, guild, active: '', content }));

  // The one request Home makes. It never blocks the page and one failure or timeout only changes the strip.
  let status = null;
  let offset = 0; // the Worker's clock minus this device's clock, so elapsed time does not depend on a correct local clock
  try {
    status = await api('GET', `/api/guilds/${guild.id}/bot-status`, undefined, { quiet: true, timeoutMs: STATUS_TIMEOUT_MS });
    offset = Date.parse(status.serverTime) - Date.now();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) throw e; // the session ended: the app shows the login page
    status = null;
  }
  const show = () => { const view = describeBotStatus(status, Date.now() + (Number.isFinite(offset) ? offset : 0)); paint(view); return view; };
  // After a long time in a hidden tab the saved answer is stale, so coming back repaints at once and asks for the status one more time.
  async function refresh() {
    try {
      const next = await api('GET', `/api/guilds/${guild.id}/bot-status`, undefined, { quiet: true, timeoutMs: STATUS_TIMEOUT_MS });
      status = next; offset = Date.parse(next.serverTime) - Date.now();
    } catch { /* keep showing what we have; a 401 shows up on the next real action */ }
    if (strip.isConnected) show();
  }
  if (show().tone !== 'unavailable') { // only a usable answer has a time worth keeping up to date
    tickWhileVisible(show, TICK_MS, { alive: () => strip.isConnected, onResume: (away) => { if (away >= RESUME_REFRESH_MS) refresh(); } });
  }
}
