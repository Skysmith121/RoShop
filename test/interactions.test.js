// Discord HTTP Interactions endpoint (POST /discord): signature checks, PING, de-duplication, the status row, and /roshop-qr.
// A SIMULATION on fakes: it proves logic and wiring, not real Discord or Cloudflare behaviour.
import test from 'node:test';
import assert from 'node:assert/strict';
import { silentLogger } from '../shared/logger.js';
import { createWorkerApp } from '../worker/app.js';
import { createDiscordHandlers } from '../worker/discordHandlers.js';
import { createDiscordBotClient } from '../worker/discordRest.js';
import { COMMANDS } from '../worker/commands.js';
import { createInteractionEndpoint, verifySignature } from '../worker/interactions.js';
import { G, OWNER, STAFF, makeWorker, seedShop } from './helpers/workerHarness.js';

const API = 'https://discord.test/api/v10';
const APP_ID = '999999999999999999';
const CHANNEL = '444444444444444444'; // the payment channel seedShop configures
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');

async function setup({ withKey = true } = {}) {
  const w = await makeWorker();
  await seedShop(w);
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const publicKey = hex(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const calls = [];
  const state = { owner: OWNER, image: new Uint8Array([137, 80, 78, 71]), guildFails: false };
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = init.method ?? 'GET';
    calls.push({ method, path: url.pathname.replace('/api/v10', ''), host: url.host, auth: init.headers?.authorization, body: init.body });
    const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.host === 'cdn.discordapp.com') return new Response(state.image, { status: 200 });
    if (method === 'GET' && /^\/api\/v10\/guilds\/\d+$/.test(url.pathname)) return state.guildFails ? json(500, {}) : json(200, { id: G, owner_id: state.owner });
    if (method === 'POST' && /\/channels\/\d+\/messages$/.test(url.pathname)) return json(200, { id: '888888888888888801', channel_id: CHANNEL });
    if (method === 'DELETE') return json(204);
    if (method === 'PATCH' && url.pathname.includes('/messages/@original')) return json(200, {});
    return json(404, { code: 0, message: 'unexpected' });
  };
  const config = { ...w.config, discordPublicKey: withKey ? publicKey : '', discordToken: 't'.repeat(40) };
  const rest = createDiscordBotClient({ apiBase: API, token: config.discordToken, fetchImpl });
  const endpoint = createInteractionEndpoint({ config, db: w.db, rest, logger: silentLogger, handlers: createDiscordHandlers({ db: w.db, rest, logger: silentLogger, fetchImpl }), now: w.clock.now ?? (() => w.clock.t) });
  const sign = async (body, { timestamp = String(Math.floor(w.clock.t / 1000)), key = pair.privateKey } = {}) => ({
    'x-signature-timestamp': timestamp,
    'x-signature-ed25519': hex(new Uint8Array(await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(timestamp + body)))),
  });
  const post = async (payload, opts) => {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const res = await endpoint.handle(new Request('https://dash.test/discord', { method: 'POST', headers: { ...(opts?.headers ?? await sign(body, opts)), 'content-type': 'application/json' }, body }), w.ctx);
    await w.flush();
    return { status: res.status, json: await res.clone().json().catch(() => null) };
  };
  let n = 0;
  const id = () => `7${String(++n).padStart(17, '0')}`;
  return { w, pair, publicKey, calls, state, config, rest, endpoint, post, sign, id };
}

const command = (s, name, options, userId = OWNER, extra = {}) => ({ id: s.id(), type: 2, application_id: APP_ID, token: `tok-${name}`, guild_id: G, member: { user: { id: userId }, roles: [] }, data: { name, options, ...extra } });

test('a valid signed PING is answered with PONG and recorded', async () => {
  const s = await setup();
  const r = await s.post({ id: s.id(), type: 1 });
  assert.equal(r.status, 200); assert.deepEqual(r.json, { type: 1 });
  const status = await s.w.db.endpoint.get();
  assert.ok(status.lastPingAt); assert.equal(status.lastInteractionAt, null);
});

test('requests with a bad, missing, tampered or stale signature are refused with 401 and nothing runs', async () => {
  const s = await setup();
  const body = JSON.stringify({ id: s.id(), type: 1 });
  assert.equal((await s.post(body, { headers: {} })).status, 401); // no headers
  assert.equal((await s.post(body, { headers: { ...(await s.sign(body)), 'x-signature-ed25519': 'ab'.repeat(64) } })).status, 401); // wrong signature
  const other = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  assert.equal((await s.post(body, { key: other.privateKey })).status, 401); // signed by someone else
  const signed = await s.sign(body);
  assert.equal((await s.post(JSON.stringify({ id: s.id(), type: 2, tampered: true }), { headers: signed })).status, 401); // body changed after signing
  assert.equal((await s.post(body, { timestamp: String(Math.floor(s.w.clock.t / 1000) - 3600) })).status, 401); // an hour old
  assert.equal((await s.post(body, { timestamp: 'not-a-number' })).status, 401);
  assert.equal(s.calls.length, 0);
  assert.equal((await s.w.db.endpoint.get()).lastErrorCode, 'bad_signature');
});

test('without DISCORD_PUBLIC_KEY the endpoint says so instead of accepting anything', async () => {
  const s = await setup({ withKey: false });
  assert.equal((await s.post({ id: s.id(), type: 1 })).status, 503);
});

test('verifySignature never throws on garbage', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const publicKey = hex(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  for (const bad of [{}, { publicKey: 'zz', signature: 'zz', timestamp: '1', body: '' }, { publicKey, signature: '00'.repeat(64), timestamp: '1', body: 'x' }, { publicKey, signature: 'ab'.repeat(10), timestamp: '1', body: 'x' }, { publicKey: 'ab'.repeat(5), signature: 'ab'.repeat(64), timestamp: '1', body: 'x' }]) {
    assert.equal(await verifySignature(bad), false);
  }
});

test('the same interaction id is handled once; a repeat gets a polite answer', async () => {
  const s = await setup();
  const payload = { id: s.id(), type: 3, application_id: APP_ID, token: 't', guild_id: G, member: { user: { id: STAFF }, roles: [] }, data: { custom_id: 'rs:t:claim', component_type: 2 } };
  const first = await s.post(payload); const again = await s.post(payload);
  assert.match(first.json.data.content, /not available yet/);
  assert.equal(again.json.data.content, 'That was already handled.');
  assert.equal(again.json.data.flags, 64);
});

test('buttons and forms not yet migrated answer privately instead of failing', async () => {
  const s = await setup();
  const comp = await s.post({ id: s.id(), type: 3, application_id: APP_ID, token: 't', guild_id: G, member: { user: { id: STAFF }, roles: [] }, data: { custom_id: 'rs:svc' } });
  const modal = await s.post({ id: s.id(), type: 5, application_id: APP_ID, token: 't', guild_id: G, member: { user: { id: STAFF }, roles: [] }, data: { custom_id: 'rs:modal:x' } });
  const cancel = await s.post(command(s, 'cancel', [{ name: 'reason', type: 3, value: 'x' }]));
  for (const r of [comp, modal, cancel]) { assert.equal(r.json.type, 4); assert.equal(r.json.data.flags, 64); }
  assert.ok((await s.w.db.endpoint.get()).lastInteractionAt);
});

test('/roshop-qr autocomplete lists payment methods for the owner only (asked live, not from the cache)', async () => {
  const s = await setup();
  const shop = await s.w.db.getShop(G);
  shop.config.paymentMethods = [{ id: 'gcash', label: 'GCash', instructions: 'x', enabled: true }, { id: 'maya', label: 'Maya', instructions: 'y', enabled: true }];
  await s.w.db.updateShopConfig(G, shop.config);
  const ask = (user, typed) => s.post({ id: s.id(), type: 4, application_id: APP_ID, token: 't', guild_id: G, member: { user: { id: user }, roles: [] }, data: { name: 'roshop-qr', options: [{ name: 'method', type: 3, value: typed, focused: true }] } });
  assert.deepEqual((await ask(OWNER, 'ma')).json, { type: 8, data: { choices: [{ name: 'Maya', value: 'maya' }] } });
  assert.deepEqual((await ask(STAFF, '')).json.data.choices, []);
  s.state.guildFails = true; // Discord cannot be asked: fail closed
  assert.deepEqual((await ask(OWNER, '')).json.data.choices, []);
});

async function qrSetup() {
  const s = await setup();
  const shop = await s.w.db.getShop(G);
  shop.config.paymentMethods = [{ id: 'gcash', label: 'GCash', instructions: 'x', enabled: true, qr: { channelId: CHANNEL, messageId: '888888888888888800' } }];
  await s.w.db.updateShopConfig(G, shop.config);
  const attachment = { id: '123', filename: 'qr.png', content_type: 'image/png', size: 2048, url: 'https://cdn.discordapp.com/attachments/1/2/qr.png' };
  const run = (user = OWNER, over = {}) => s.post(command(s, 'roshop-qr', [{ name: 'method', type: 3, value: over.method ?? 'gcash' }, { name: 'image', type: 11, value: '123' }], user, { resolved: { attachments: { 123: { ...attachment, ...(over.attachment ?? {}) } } } }));
  const edits = () => s.calls.filter((c) => c.method === 'PATCH').map((c) => JSON.parse(c.body).content);
  return { s, run, edits };
}

test('/roshop-qr: answers at once (deferred, private), then saves the QR and removes the old one', async () => {
  const { s, run, edits } = await qrSetup();
  const r = await run();
  assert.deepEqual(r.json, { type: 5, data: { flags: 64 } });
  const saved = (await s.w.db.getShop(G)).config.paymentMethods[0].qr;
  assert.deepEqual(saved, { channelId: CHANNEL, messageId: '888888888888888801' });
  assert.ok(s.calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/messages/888888888888888800')), 'old QR message deleted');
  assert.ok(s.calls.filter((c) => c.host === 'discord.test').every((c) => c.path.startsWith('/webhooks/') ? c.auth === undefined : c.auth === `Bot ${s.config.discordToken}`), 'bot calls carry the bot token; interaction-token calls carry none');
  assert.match(edits()[0], /Saved the QR code for \*\*GCash\*\*/);
});

test('/roshop-qr: a non-owner changes nothing', async () => {
  const { s, run, edits } = await qrSetup();
  await run(STAFF);
  assert.match(edits()[0], /Only the server owner/);
  assert.ok(!s.calls.some((c) => c.method === 'POST'), 'nothing was uploaded');
  assert.equal((await s.w.db.getShop(G)).config.paymentMethods[0].qr.messageId, '888888888888888800');
});

test('/roshop-qr: when Discord cannot confirm the owner nothing is changed', async () => {
  const { s, run, edits } = await qrSetup();
  s.state.guildFails = true;
  await run();
  assert.match(edits()[0], /Could not confirm who owns this server/);
  assert.ok(!s.calls.some((c) => c.method === 'POST'));
});

test('/roshop-qr: wrong file type, too large, or a non-Discord host is refused before any download', async () => {
  for (const attachment of [{ content_type: 'application/pdf' }, { size: 6 * 1024 * 1024 }, { url: 'https://evil.example/qr.png' }]) {
    const { s, run, edits } = await qrSetup();
    await run(OWNER, { attachment });
    assert.match(edits()[0], /PNG, JPG, WEBP or GIF image under 5 MB/);
    assert.ok(!s.calls.some((c) => c.host === 'evil.example' || c.method === 'POST'));
  }
});

test('/roshop-qr: a failure after uploading removes the new message and keeps the old QR', async () => {
  const { s, run, edits } = await qrSetup();
  const real = s.w.db.updateShopConfig; s.w.db.updateShopConfig = async () => { throw new Error('d1 down'); };
  await run();
  s.w.db.updateShopConfig = real;
  assert.match(edits()[0], /Could not save the QR code/);
  assert.ok(s.calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/messages/888888888888888801')), 'the new upload was removed');
  assert.equal((await s.w.db.getShop(G)).config.paymentMethods[0].qr.messageId, '888888888888888800');
});

test('the command list is valid Discord JSON: two guild-only owner commands', () => {
  assert.deepEqual(COMMANDS.map((c) => c.name), ['roshop-qr', 'cancel']);
  for (const c of COMMANDS) { assert.equal(c.type, 1); assert.deepEqual(c.contexts, [0]); assert.equal(c.default_member_permissions, '32'); assert.ok(c.description.length <= 100); }
  assert.equal(COMMANDS[0].options.find((o) => o.name === 'method').autocomplete, true);
});

test('POST /discord is routed by the Worker app; without the endpoint it does not exist', async () => {
  const s = await setup();
  const stub = {};
  const mk = (interactions) => createWorkerApp({ config: s.config, db: s.w.db, vault: stub, discord: stub, auth: stub, notifier: stub, logger: silentLogger, assets: { fetch: async () => new Response('x') }, interactions, now: () => s.w.clock.t });
  const body = JSON.stringify({ id: s.id(), type: 1 });
  const req = async () => new Request('https://dash.test/discord', { method: 'POST', headers: await s.sign(body), body });
  const ok = await mk(s.endpoint).handle(await req(), s.w.ctx);
  assert.deepEqual(await ok.json(), { type: 1 });
  assert.equal((await mk(undefined).handle(await req(), s.w.ctx)).status, 404);
});
