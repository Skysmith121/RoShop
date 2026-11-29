// Starts the real bot entry point as a child process (against a stand-in `discord.js`, which cannot
// connect in a test) and exercises the Worker's real entry module in-process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../worker/index.js';
import { createFakeD1Binding } from './helpers/fakeD1Binding.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function run(entry, env) {
  const child = spawn(process.execPath, ['--no-warnings', entry], { cwd: ROOT, env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (d) => { out.stdout += d; });
  child.stderr.on('data', (d) => { out.stderr += d; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { child, out, exited };
}
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) throw new Error('timed out');
    await wait(100);
  }
}

test('bot refuses to start with bad configuration, names the problems and never prints values', async () => {
  const { out, exited } = run('bot/index.js', { DISCORD_BOT_TOKEN: 'short' });
  assert.equal((await exited).code, 1);
  assert.match(out.stderr, /DISCORD_BOT_TOKEN is too short/);
  assert.match(out.stderr, /DASHBOARD_URL is required/);
  assert.match(out.stderr, /BOT_TO_DASHBOARD_SECRET/);
  assert.ok(!out.stderr.includes('=short'));
});

const STUB_DIR = join(ROOT, 'node_modules', 'discord.js');
test('bot: HTTP comes up immediately, Discord state is reported separately, SIGTERM exits cleanly', { skip: existsSync(STUB_DIR) }, async () => {
  mkdirSync(STUB_DIR, { recursive: true });
  writeFileSync(join(STUB_DIR, 'package.json'), '{"name":"discord.js","type":"module","main":"index.js"}');
  writeFileSync(join(STUB_DIR, 'index.js'), `
import { EventEmitter } from 'node:events';
import { createFakeDjs } from ${JSON.stringify(join(ROOT, 'test/helpers/fakeDiscord.js'))};
const d = createFakeDjs();
export const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, AttachmentBuilder, SlashCommandBuilder, ButtonStyle, TextInputStyle, ChannelType, PermissionFlagsBits, MessageFlags, GatewayIntentBits, Events, WebhookType } = d;
export class Client extends EventEmitter {
  constructor(options) { super(); this.options = options; this.user = { id: '888888888888888888' }; this.guilds = { cache: new Map() }; this.channels = { cache: new Map() }; this.application = { id: '888888888888888888', commands: { set: async () => {} } }; this.ws = { ping: 12 }; }
  async login() { setTimeout(() => this.emit('ready'), 400); }
  async destroy() {}
}
`);
  const port = await freePort();
  const { child, exited, out } = run('bot/index.js', {
    PORT: String(port), DISCORD_BOT_TOKEN: 'x'.repeat(60), DASHBOARD_URL: 'http://127.0.0.1:9', BOT_TO_DASHBOARD_SECRET: 'a'.repeat(40),
  });
  try {
    const http = await until(async () => { const r = await fetch(`http://127.0.0.1:${port}/health`); return r.ok ? r.json() : null; });
    assert.deepEqual(http, { http: 'ok' });
    const early = await fetch(`http://127.0.0.1:${port}/health/discord`);
    assert.ok([200, 503].includes(early.status));
    const ready = await until(async () => { const r = await fetch(`http://127.0.0.1:${port}/health/discord`); return r.status === 200 ? r.json() : null; });
    assert.equal(ready.discord, 'ready');
    assert.equal((await fetch(`http://127.0.0.1:${port}/internal/guild-info`)).status, 404, 'no inbound control endpoints');
    assert.ok(!out.stdout.includes('x'.repeat(60)) && !out.stderr.includes('x'.repeat(60))); // the bot token is never logged
  } finally { child.kill('SIGTERM'); }
  const result = await exited;
  rmSync(STUB_DIR, { recursive: true, force: true });
  assert.deepEqual(result, { code: 0, signal: null });
});

// ---------------------------------------------------------------- the Worker's real entry module

const ENV = () => ({
  BASE_URL: 'https://dash.example.workers.dev', DISCORD_CLIENT_ID: '123456789012345678', DISCORD_CLIENT_SECRET: 'c'.repeat(32),
  BOT_TO_DASHBOARD_SECRET: 'a'.repeat(40), ENCRYPTION_KEY: 'k'.repeat(48), DB: createFakeD1Binding(),
  ASSETS: { fetch: async () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }) },
});
const ctx = () => ({ waitUntil: (p) => p.catch(() => {}) });

test('Worker: a missing or invalid setting returns a clear error without leaking any value', async () => {
  const env = { ...ENV(), ENCRYPTION_KEY: 'short-but-secret', BOT_TO_DASHBOARD_SECRET: undefined };
  const res = await worker.fetch(new Request('https://dash.example.workers.dev/health'), env, ctx());
  assert.equal(res.status, 500);
  const text = await res.text();
  assert.match(text, /misconfigured/);
  assert.ok(!text.includes('short-but-secret'));
});

test('Worker: with valid settings it serves health, the database check, static files and refuses the rest', async () => {
  const env = ENV();
  const get = (path, init) => worker.fetch(new Request(`https://dash.example.workers.dev${path}`, init), env, ctx());
  assert.deepEqual(await (await get('/health')).json(), { http: 'ok' });
  assert.equal((await (await get('/health/database')).json()).database, 'ok');
  assert.equal((await get('/')).status, 200);
  assert.equal((await get('/api/me')).status, 401);
  assert.equal((await get('/internal/shops')).status, 401);
  assert.equal((await get('/etc/passwd')).status, 404);
});

test('Worker: the scheduled handler runs the maintenance steps', async () => {
  const env = ENV();
  const pending = [];
  await worker.scheduled({}, env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  assert.equal(pending.length, 1);
});
