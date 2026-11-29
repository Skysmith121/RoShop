import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplayGuard, signRequest, verifyRequest } from '../shared/signing.js';
import { REFERENCE_ID_RE, newArchiveId, newReferenceId } from '../shared/ids.js';
import { createDefaultConfig, normalizeIsoTimestamp, validateOrder, validateShopConfig, validateTransactionPayload } from '../shared/validation.js';
import { ConfigError, loadBotConfig, loadWorkerConfig } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';

const SECRET = 's'.repeat(40);
const sign = (o = {}) => signRequest({ secret: SECRET, method: 'POST', pathWithQuery: '/internal/x?a=1', body: '{"a":1}', ...o });
const verify = (headers, o = {}) => verifyRequest({ secret: SECRET, method: 'POST', pathWithQuery: '/internal/x?a=1', body: '{"a":1}', headers, ...o });

test('signing: valid request verifies', () => assert.equal(verify(sign()).ok, true));
test('signing: tampered body, path, method and secret are rejected', () => {
  const h = sign();
  assert.equal(verify(h, { body: '{"a":2}' }).reason, 'bad_signature');
  assert.equal(verify(h, { pathWithQuery: '/internal/y' }).reason, 'bad_signature');
  assert.equal(verify(h, { method: 'GET' }).reason, 'bad_signature');
  assert.equal(verify(h, { secret: 'x'.repeat(40) }).reason, 'bad_signature');
});
test('signing: stale and future timestamps are rejected', () => {
  assert.equal(verify(sign({ now: Date.now() - 6 * 60_000 })).reason, 'stale_timestamp');
  assert.equal(verify(sign({ now: Date.now() + 6 * 60_000 })).reason, 'stale_timestamp');
});
test('signing: missing and malformed headers are rejected', () => {
  assert.equal(verify({}).reason, 'missing_headers');
  const h = sign();
  assert.equal(verify({ ...h, 'x-roshop-signature': 'zz' }).reason, 'malformed_headers');
});
test('signing: replay is rejected by the guard', () => {
  const guard = createReplayGuard();
  const h = sign();
  assert.equal(verify(h, { replayGuard: guard }).ok, true);
  assert.equal(verify(h, { replayGuard: guard }).reason, 'replayed');
});
test('replay guard forgets expired nonces', () => {
  const guard = createReplayGuard({ ttlMs: 1000 });
  assert.equal(guard.remember('a'.repeat(32), 0), true);
  assert.equal(guard.remember('a'.repeat(32), 500), false);
  assert.equal(guard.remember('a'.repeat(32), 5000), true);
});

test('ids: random, correctly shaped and unique', () => {
  const ids = new Set(Array.from({ length: 5000 }, newReferenceId));
  assert.equal(ids.size, 5000);
  for (const id of ids) assert.match(id, REFERENCE_ID_RE);
  assert.match(newArchiveId(), /^ARCHIVE-[A-Z2-7]{16}$/);
});

test('timestamps: only ISO UTC accepted and normalised', () => {
  assert.equal(normalizeIsoTimestamp('2026-11-25T10:00:00Z'), '2026-11-25T10:00:00.000Z');
  for (const bad of ['2026-11-25', 'yesterday', '2026-13-45T00:00:00Z', 5, null, '2026-11-25T10:00:00+08:00']) assert.equal(normalizeIsoTimestamp(bad), null);
});

test('transaction payload validation', () => {
  const ok = { guildId: '111111111111111111', referenceId: newReferenceId(), outcome: 'failed', processedAt: new Date().toISOString() };
  assert.equal(validateTransactionPayload(ok).ok, true);
  for (const patch of [{ guildId: '12' }, { referenceId: 'TRX-short' }, { outcome: 'maybe' }, { processedAt: 'x' }, { force: 'yes' }, { processedAt: new Date(Date.now() + 3600e3).toISOString() }]) {
    assert.equal(validateTransactionPayload({ ...ok, ...patch }).ok, false, JSON.stringify(patch));
  }
});

test('default config is valid and idempotent through validation', () => {
  const cfg = createDefaultConfig({ shopName: 'My Shop', categoryId: '1'.repeat(18), paymentChannelId: '2'.repeat(18) });
  const r = validateShopConfig(cfg, cfg);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.value, cfg);
});
test('config validation: server-managed values cannot be set by the client', () => {
  const prev = createDefaultConfig({ shopName: 'S', categoryId: '1'.repeat(18), paymentChannelId: '2'.repeat(18) });
  prev.panel = { channelId: '5'.repeat(18), messageId: '6'.repeat(18) };
  prev.paymentMethods = [{ id: 'gcash', label: 'GCash', instructions: '', enabled: true, qr: { channelId: '2'.repeat(18), messageId: '7'.repeat(18) } }];
  const hostile = structuredClone(prev);
  hostile.ticket.categoryId = '9'.repeat(18);
  hostile.ticket.paymentChannelId = '9'.repeat(18);
  hostile.panel = { channelId: '9'.repeat(18), messageId: '9'.repeat(18) };
  hostile.paymentMethods[0].qr = { channelId: '9'.repeat(18), messageId: '9'.repeat(18) };
  const r = validateShopConfig(hostile, prev);
  assert.equal(r.ok, true);
  assert.deepEqual(r.value.ticket.categoryId, prev.ticket.categoryId);
  assert.deepEqual(r.value.panel, prev.panel);
  assert.deepEqual(r.value.paymentMethods[0].qr, prev.paymentMethods[0].qr);
});
test('config validation rejects malformed input', () => {
  const base = () => createDefaultConfig({ shopName: 'S' });
  const cases = {
    'not an object': [null, 'x', [], 5],
  };
  for (const bad of cases['not an object']) assert.equal(validateShopConfig(bad).ok, false);
  const mutate = (fn) => { const c = base(); fn(c); return validateShopConfig(c, base()); };
  assert.equal(mutate((c) => { c.shopName = ''; }).ok, false);
  assert.equal(mutate((c) => { c.shopName = 'x'.repeat(81); }).ok, false);
  assert.equal(mutate((c) => { c.services = []; }).ok, true); // zero services is allowed (shop not ready to publish)
  assert.equal(mutate((c) => { c.services = 'nope'; }).ok, false);
  assert.equal(mutate((c) => { c.services[0].fields = []; }).ok, false);
  assert.equal(mutate((c) => { c.services[0].fields.push(...c.services[0].fields); }).ok, false); // >5 and duplicate ids
  assert.equal(mutate((c) => { c.services[0].fields[0].type = 'regex'; }).ok, false);
  assert.equal(mutate((c) => { c.services[0].fields[2].min = 10; c.services[0].fields[2].max = 1; }).ok, false);
  assert.equal(mutate((c) => { c.services[0].enabled = 'yes'; }).ok, false);
  assert.equal(mutate((c) => { c.services.push({ ...structuredClone(c.services[0]) }); }).ok, false); // duplicate service id
  assert.equal(mutate((c) => { c.ticket.staffRoleIds = ['abc']; }).ok, false);
  assert.equal(mutate((c) => { c.ticket.staffRoleIds = ['1'.repeat(18), '1'.repeat(18)]; }).ok, false);
  assert.equal(mutate((c) => { c.ticket.closeAction = 'explode'; }).ok, false);
  assert.equal(mutate((c) => { c.ticket.maxOpenPerUser = 99; }).ok, false);
  assert.equal(mutate((c) => { c.paymentMethods = Array.from({ length: 11 }, (_, i) => ({ id: `p${i}`, label: 'x', enabled: true })); }).ok, false);
  assert.equal(mutate((c) => { c.services[0].fields[0].style = 'paragraph'; }).ok, false); // only text may be paragraph
});
test('config validation strips control and invisible characters', () => {
  const c = createDefaultConfig({ shopName: 'S' });
  c.shopName = '  Cool\u0000 Shop\u200B  ';
  assert.equal(validateShopConfig(c, null).value.shopName, 'Cool Shop');
});

const robux = () => createDefaultConfig({ shopName: 'S' }).services[0];
test('order validation: valid order is normalised', () => {
  const r = validateOrder(robux(), { roblox_username: 'Kuya_Jun', display_name: 'Jun', amount: '1,000', price: ' 350.50 ', remarks: '' });
  assert.equal(r.ok, true);
  assert.equal(r.values.find((v) => v.id === 'amount').value, '1000');
  assert.equal(r.values.find((v) => v.id === 'price').value, '350.50');
});
test('order validation: missing, malformed and out-of-range inputs are rejected', () => {
  const s = robux();
  assert.equal(validateOrder(s, {}).ok, false);
  assert.equal(validateOrder(s, null).ok, false);
  const base = { roblox_username: 'Kuya_Jun', display_name: 'Jun', amount: '1000', price: '350' };
  assert.equal(validateOrder(s, base).ok, true);
  for (const patch of [{ roblox_username: 'a b' }, { roblox_username: 'ab' }, { amount: '12abc' }, { amount: '0' }, { amount: '99999999999' }, { price: '-5' }, { price: '1.234' }, { price: 'free' }, { display_name: 'x'.repeat(51) }, { remarks: 'x'.repeat(501) }, { amount: 5 }]) {
    assert.equal(validateOrder(s, { ...base, ...patch }).ok, false, JSON.stringify(patch));
  }
  assert.equal(validateOrder(s, { ...base, extra: 'ignored', __proto__: { x: 1 } }).ok, true);
});

test('config loading: reports every problem without echoing values', () => {
  const env = { DISCORD_BOT_TOKEN: 'short', DASHBOARD_URL: 'not a url', BOT_TO_DASHBOARD_SECRET: 'tiny' };
  assert.throws(() => loadBotConfig(env), ConfigError);
  try { loadBotConfig(env); } catch (e) {
    assert.ok(e.problems.some((p) => p.startsWith('DISCORD_BOT_TOKEN')));
    assert.ok(e.problems.some((p) => p.includes('DASHBOARD_URL')));
    assert.ok(e.problems.some((p) => p.startsWith('BOT_TO_DASHBOARD_SECRET')));
    assert.ok(!e.message.includes('tiny'));
  }
  const good = { DISCORD_BOT_TOKEN: 'x'.repeat(60), DASHBOARD_URL: 'https://dash.example.com/', BOT_TO_DASHBOARD_SECRET: 'a'.repeat(40), NODE_ENV: 'production', PORT: '10000' };
  const cfg = loadBotConfig(good);
  assert.equal(cfg.dashboardUrl, 'https://dash.example.com');
  assert.equal(cfg.port, 10000);
  assert.throws(() => loadBotConfig({ ...good, DASHBOARD_URL: 'http://dash.example.com' }), /https in production/);
});
test('Worker config loading validates the Discord application id and the encryption key', () => {
  const good = { BASE_URL: 'https://d.example.workers.dev', DISCORD_CLIENT_ID: '123456789012345678', DISCORD_CLIENT_SECRET: 'c'.repeat(32), BOT_TO_DASHBOARD_SECRET: 'a'.repeat(40), ENCRYPTION_KEY: 'k'.repeat(40) };
  const cfg = loadWorkerConfig(good);
  assert.equal(cfg.baseUrl, 'https://d.example.workers.dev');
  assert.equal(cfg.encryptionKeyVersion, 1);
  assert.throws(() => loadWorkerConfig({ ...good, DISCORD_CLIENT_ID: 'abc' }), /DISCORD_CLIENT_ID/);
  assert.throws(() => loadWorkerConfig({ ...good, ENCRYPTION_KEY: 'short' }), /ENCRYPTION_KEY/);
  assert.throws(() => loadWorkerConfig({ ...good, BOT_TO_DASHBOARD_SECRET: 'short' }), /BOT_TO_DASHBOARD_SECRET/);
  assert.throws(() => loadWorkerConfig({ ...good, ENCRYPTION_KEY_VERSION: '0' }), /ENCRYPTION_KEY_VERSION/);
  assert.throws(() => loadWorkerConfig({}), ConfigError);
});

test('the bot no longer needs a public URL, a Cloudflare token or a second secret', () => {
  const bot = loadBotConfig({ PORT: '10000', DISCORD_BOT_TOKEN: 't'.repeat(40), DASHBOARD_URL: 'https://d.example.workers.dev', BOT_TO_DASHBOARD_SECRET: 'a'.repeat(40) });
  assert.equal(bot.requestMessageContent, true);
  assert.equal('botUrl' in bot, false);
  assert.equal('dashboardToBotSecret' in bot, false);
});

test('logger redacts sensitive keys and truncates long strings', () => {
  const lines = [];
  const log = createLogger('t', 'debug', { log: (l) => lines.push(l), error: (l) => lines.push(l) });
  log.info('hello', { token: 'abc', authorization: 'Bearer x', nested: { clientSecret: 'zzz', ok: 1 }, long: 'x'.repeat(1000) });
  const out = lines[0];
  assert.ok(!out.includes('abc') && !out.includes('Bearer') && !out.includes('zzz'));
  assert.ok(out.includes('[redacted]'));
  assert.ok(out.length < 700);
});
