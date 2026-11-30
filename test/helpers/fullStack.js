// The whole product on fakes: the real Worker app (on a SQLite-backed fake D1) + the real bot logic +
// a fake Discord. The bot talks to the Worker through genuine signed requests. This is a SIMULATION:
// it proves logic and wiring, not the behaviour of real Cloudflare or real discord.js.
import { createBotApp } from '../../bot/app.js';
import { silentLogger } from '../../shared/logger.js';
import { createFakeWorld } from './fakeDiscord.js';
import { BASE, BOT_SECRET, makeWorker } from './workerHarness.js';

export const OWNED_GUILD = '123456789012345001';
export const ROLE_OK = '900000000000000001'; // ticket-staff role AND granted transaction resolution in provision()
export const ROLE_TICKETS = '900000000000000002'; // ticket-staff role only: handles tickets, resolves nothing
export const OWNER = '555555555555555555';
export const CUSTOMER = '600000000000000001';
export const STAFF = '600000000000000002';
export const STRANGER = '600000000000000003';
export const TICKETER = '600000000000000004';

/** A stand-in for the Roblox lookup. mode: 'found' | 'down'. Names in `missing` are not found. This is NOT the real Roblox API. */
export function createFakeRoblox() {
  const state = { calls: [], mode: 'found', missing: new Set(), delayMs: 0, inFlight: 0, maxInFlight: 0 };
  return {
    state,
    async lookup(username) {
      state.calls.push(username);
      state.inFlight += 1; state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      try {
        if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs));
        if (state.mode === 'down') return { status: 'unavailable' };
        if (state.missing.has(String(username).toLowerCase())) return { status: 'not_found' };
        const id = String(4000000000 + [...String(username)].reduce((n, c) => n + c.charCodeAt(0), 0));
        return { status: 'found', profile: { id, name: username, displayName: `${username} (display)`, avatarUrl: 'https://tr.rbxcdn.com/fake.png', profileUrl: `https://www.roblox.com/users/${id}/profile` } };
      } finally { state.inFlight -= 1; }
    },
  };
}

export async function startFullStack({ background = false, baseUrl = BASE, assets } = {}) {
  const roblox = createFakeRoblox();
  const w = await makeWorker({ nowMs: Date.now(), baseUrl, assets });
  w.fake.users.set(OWNER, 'Owner');
  w.fake.guilds.set(OWNER, [{ id: OWNED_GUILD, name: 'Owned Server', owner: true, permissions: '0', icon: null }]);
  w.fake.members.set(`${OWNER}:${OWNED_GUILD}`, { roles: [] });

  const discord = createFakeWorld({ guildId: OWNED_GUILD, ownerId: OWNER });
  discord.guild.roles.cache.set(ROLE_OK, { id: ROLE_OK, name: 'Staff' });
  discord.guild.roles.cache.set(ROLE_TICKETS, { id: ROLE_TICKETS, name: 'Ticket Helpers' });
  discord.guild.roles.cache.set(OWNED_GUILD, { id: OWNED_GUILD, name: '@everyone' });
  discord.world.members.set(OWNER, { roles: [] });
  discord.world.members.set(STAFF, { roles: [ROLE_OK] });
  discord.world.members.set(TICKETER, { roles: [ROLE_TICKETS] });
  discord.world.members.set(CUSTOMER, { roles: [] });
  const shopChannel = await discord.guild.channels.create({ name: 'shop', type: 0 });

  const queue = [];
  const intervals = [];
  const timers = {
    setTimeout: (fn, ms) => { const h = { fn, ms, unref() {} }; queue.push(h); return h; },
    clearTimeout: (h) => { const i = queue.indexOf(h); if (i >= 0) queue.splice(i, 1); },
    setInterval: (fn, ms) => { const h = { fn, ms, unref() {} }; intervals.push(h); return h; },
    clearInterval: (h) => { const i = intervals.indexOf(h); if (i >= 0) intervals.splice(i, 1); },
  };
  const net = { down: false, transactionsDown: false, eventsDown: false, ackFailures: 0, calls: [] };
  const fetchImpl = async (url, opts) => {
    const u = new URL(String(url));
    if (u.origin === new URL(baseUrl).origin) {
      net.calls.push(`${opts?.method ?? 'GET'} ${u.pathname}`);
      if (net.down) throw new Error('connect ECONNREFUSED');
      if (net.transactionsDown && u.pathname === '/internal/transactions') return new Response('{}', { status: 503 });
      if (net.eventsDown && u.pathname === '/internal/events') throw new Error('socket hang up');
      if (net.ackFailures > 0 && /\/ack$/.test(u.pathname)) { net.ackFailures -= 1; return new Response('{}', { status: 502 }); }
      return w.app.handle(new Request(url, opts), w.ctx);
    }
    const f = discord.world.files.get(String(url));
    if (!f) throw new Error(`unexpected fetch ${url}`);
    return { ok: true, status: 200, headers: { get: () => f.contentType }, arrayBuffer: async () => f.buffer.buffer.slice(f.buffer.byteOffset, f.buffer.byteOffset + f.buffer.byteLength) };
  };
  const botConfig = Object.freeze({ isProduction: false, port: 0, logLevel: 'error', discordToken: 'x'.repeat(60), dashboardUrl: baseUrl, botToDashboardSecret: BOT_SECRET, allowOwnerSelfResolve: false, requestMessageContent: true, botVersion: 'test' });

  const makeBot = (client = discord.client, extra = {}) => createBotApp({ config: botConfig, djs: discord.djs, client, logger: silentLogger, fetchImpl, sleep: () => new Promise((r) => setTimeout(r, 1)), timers, background, roblox, ...extra });
  let bot = makeBot();
  bot.attach();
  discord.client.emit('ready');
  await new Promise((r) => setTimeout(r, 60));

  async function login(userId = OWNER) {
    const session = await w.login(userId);
    return async (method, path, body) => {
      const r = await w.api(method, path, { session, body });
      return { status: r.status, json: r.json, text: JSON.stringify(r.json) };
    };
  }

  /** Let the bot work through everything the dashboard queued (the real bot polls on its own). */
  async function drain() {
    for (let i = 0; i < 12; i += 1) {
      const wait = await bot.queue.pollOnce();
      if (wait !== 500) break;
    }
  }

  /** Fire every queued timer (retries, delayed channel deletion) and wait for resolution attempts. */
  async function runTimers() {
    const due = queue.splice(0);
    for (const h of due) h.fn();
    await new Promise((r) => setTimeout(r, 30));
    await Promise.all([...bot.runtime.tickets.values()].map((t) => t.attemptPromise));
    await new Promise((r) => setTimeout(r, 30));
  }
  const settle = async (ticket) => { await ticket?.attemptPromise; await new Promise((r) => setTimeout(r, 30)); };

  const panelOf = async () => (await w.db.getShop(OWNED_GUILD))?.config.panel ?? null;
  async function publishPanel(api, body = {}) {
    const r = await api('POST', `/api/guilds/${OWNED_GUILD}/panel/publish`, body);
    if (r.status !== 202) return { r, panel: null };
    await drain();
    return { r, panel: await panelOf() };
  }
  const currentConfig = async (api) => (await api('GET', `/api/guilds/${OWNED_GUILD}/shop`)).json.config;

  /** Owner logs in, sets the shop up (queued), grants roles, adds a payment method and publishes the panel. */
  async function provision({ closeDelaySeconds = 0 } = {}) {
    const api = await login();
    let r = await api('POST', `/api/guilds/${OWNED_GUILD}/setup`, { shopName: 'Kuya Jun Robux', description: 'Fast and trusted' });
    if (r.status !== 202) throw new Error(`setup failed: ${r.text}`);
    await drain();
    r = await api('PUT', `/api/guilds/${OWNED_GUILD}/access`, { grants: [{ roleId: ROLE_OK, scopes: ['view', 'transactions.resolve', 'transactions.history'] }], staffRoleIds: [ROLE_OK, ROLE_TICKETS] });
    if (r.status !== 200) throw new Error(`access failed: ${r.text}`);
    const cfg = await currentConfig(api);
    cfg.ticket.closeDelaySeconds = closeDelaySeconds;
    cfg.paymentMethods = [{ id: 'gcash', label: 'GCash', instructions: 'Send to 0917 000 0000 (Jun D.)', enabled: true }];
    cfg.services[0].priceText = '₱350 per 1,000 Robux';
    r = await api('PUT', `/api/guilds/${OWNED_GUILD}/shop`, { config: cfg });
    if (r.status !== 200) throw new Error(`save failed: ${r.text}`);
    await drain();
    const published = await publishPanel(api, { channelId: shopChannel.id });
    if (!published.panel) throw new Error(`publish failed: ${published.r.text}`);
    return { api, panel: published.panel, shopChannel };
  }

  const stop = async () => { await bot.stop(); };
  return {
    w, db: w.db, fake: { ...Object.fromEntries([['db', w.binding.sqlite]]), count: (t, where = '1=1') => w.binding.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`).get().n },
    discord, roblox, queue, intervals, timers, net, login, drain, provision, publishPanel, currentConfig, runTimers, settle, stop, shopChannel, botConfig,
    setDown: (v) => { net.down = v; }, setTransactionsDown: (v) => { net.transactionsDown = v; },
    get bot() { return bot; },
    /** Simulate a process restart: a brand-new bot instance and client over the same Discord state. */
    async restartBot() {
      await bot.stop().catch(() => {});
      const client = discord.makeClient();
      bot = makeBot(client);
      bot.attach();
      return { client, bot };
    },
  };
}
