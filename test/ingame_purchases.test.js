import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateShopConfig, createDefaultConfig } from '../shared/validation.js';
import { IN_GAME_PURCHASES_DEFAULTS } from '../shared/inGamePurchases.js';
import { G, OWNER, ROLE_STAFF, STAFF, makeWorker, seedShop } from './helpers/workerHarness.js';

// ------------------------------------------------------------------ validateShopConfig

const base = () => structuredClone(createDefaultConfig({ shopName: 'Kuya Jun Robux', description: 'x' }));
const check = (patch, previous = null) => { const c = base(); Object.assign(c, patch); return validateShopConfig(c, previous ?? c); };
const errorsFor = (r, path) => r.errors?.filter((e) => e.path === path) ?? [];

test('a new shop starts with in-game purchases off, the disclaimer on and staff confirmation on', () => {
  assert.deepEqual(createDefaultConfig({ shopName: 'A' }).inGamePurchases, { enabled: false, pricePerRobux: 0, showRegionalPricingDisclaimer: true, requireStaffPriceConfirmation: true, allowCustomGame: false, games: [] });
  assert.deepEqual(IN_GAME_PURCHASES_DEFAULTS, createDefaultConfig({ shopName: 'A' }).inGamePurchases);
});

test('valid in-game purchase settings are kept exactly', () => {
  const r = check({ inGamePurchases: { enabled: true, pricePerRobux: 0.45, showRegionalPricingDisclaimer: false, requireStaffPriceConfirmation: false } });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.value.inGamePurchases, { enabled: true, pricePerRobux: 0.45, showRegionalPricingDisclaimer: false, requireStaffPriceConfirmation: false, allowCustomGame: false, games: [] });
});

test('the rate can be zero, tiny or enormous: there is no upper ceiling', () => {
  for (const rate of [0, 0.00001, 0.45, 1, 12.3456, 1e6, 1e15, 1e100, Number.MAX_VALUE]) {
    const r = check({ inGamePurchases: { enabled: true, pricePerRobux: rate } });
    assert.equal(r.ok, true, `rate ${rate}`);
    assert.equal(r.value.inGamePurchases.pricePerRobux, rate);
  }
  assert.ok(Object.is(check({ inGamePurchases: { pricePerRobux: -0 } }).value.inGamePurchases.pricePerRobux, 0), '-0 is stored as 0');
});

test('a rate that is not a non-negative number is refused, field by field', () => {
  for (const bad of [-1, -0.0001, NaN, Infinity, -Infinity, '0.45', '', null, true, [], {}, undefined === 1]) {
    const r = check({ inGamePurchases: { pricePerRobux: bad } });
    assert.equal(r.ok, false, String(bad));
    assert.equal(errorsFor(r, 'inGamePurchases.pricePerRobux').length, 1, String(bad));
  }
});

test('the toggles must be true or false', () => {
  for (const key of ['enabled', 'showRegionalPricingDisclaimer', 'requireStaffPriceConfirmation']) {
    for (const bad of ['true', 1, 0, null, 'yes', {}]) {
      const r = check({ inGamePurchases: { [key]: bad } });
      assert.equal(r.ok, false, `${key}=${String(bad)}`);
      assert.equal(errorsFor(r, `inGamePurchases.${key}`).length, 1);
    }
  }
});

test('the settings object itself must be an object, and unknown keys are dropped', () => {
  for (const bad of [null, 'on', 5, [], true]) assert.equal(errorsFor(check({ inGamePurchases: bad }), 'inGamePurchases').length, 1, String(bad));
  const r = check({ inGamePurchases: { enabled: true, pricePerRobux: 1, extra: 'x', __proto__: { evil: 1 } } });
  assert.deepEqual(Object.keys(r.value.inGamePurchases).sort(), ['allowCustomGame', 'enabled', 'games', 'pricePerRobux', 'requireStaffPriceConfirmation', 'showRegionalPricingDisclaimer']);
});

test('a save that leaves settings out keeps what was saved (older dashboards cannot wipe them), and partial updates keep the rest', () => {
  const saved = { enabled: true, pricePerRobux: 0.5, showRegionalPricingDisclaimer: false, requireStaffPriceConfirmation: true, allowCustomGame: false, games: [] };
  const prev = { ...base(), inGamePurchases: saved };
  const withoutKey = base(); delete withoutKey.inGamePurchases;
  assert.deepEqual(validateShopConfig(withoutKey, prev).value.inGamePurchases, saved);
  assert.deepEqual(validateShopConfig({ ...base(), inGamePurchases: { pricePerRobux: 0.75 } }, prev).value.inGamePurchases, { ...saved, pricePerRobux: 0.75 });
  const legacy = base(); delete legacy.inGamePurchases; // a shop saved before this feature existed
  assert.deepEqual(validateShopConfig(withoutKey, legacy).value.inGamePurchases, IN_GAME_PURCHASES_DEFAULTS);
});

test('the bot\'s own re-check of a synced configuration keeps the settings', () => {
  const cfg = { ...base(), inGamePurchases: { enabled: true, pricePerRobux: 0.45, showRegionalPricingDisclaimer: true, requireStaffPriceConfirmation: false, allowCustomGame: false, games: [] } };
  assert.deepEqual(validateShopConfig(cfg, cfg).value.inGamePurchases, cfg.inGamePurchases);
});

// ------------------------------------------------------------------ saving through the existing endpoint

const grantEdit = { grants: [{ roleId: ROLE_STAFF, scopes: ['view', 'settings.edit'] }] };
const igOf = async (w, session) => (await w.api('GET', `/api/guilds/${G}/shop`, { session })).json.config.inGamePurchases;

test('saving through the existing shop endpoint stores the settings and the bot sync returns them', async () => {
  const w = await makeWorker();
  const cfg = await seedShop(w, { rbac: grantEdit });
  const owner = await w.login(OWNER);
  const put = await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body: { config: { ...cfg, inGamePurchases: { enabled: true, pricePerRobux: 0.45, showRegionalPricingDisclaimer: true, requireStaffPriceConfirmation: false } } } });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.deepEqual(put.json.config.inGamePurchases, { enabled: true, pricePerRobux: 0.45, showRegionalPricingDisclaimer: true, requireStaffPriceConfirmation: false, allowCustomGame: false, games: [] });
  assert.deepEqual(await igOf(w, owner), put.json.config.inGamePurchases, 'read back from D1');
  const forBot = await w.bot('GET', `/internal/shops/${G}`);
  assert.equal(forBot.status, 200);
  assert.deepEqual(forBot.json.config.inGamePurchases, put.json.config.inGamePurchases, 'the bot receives the current settings');
  assert.equal(put.json.syncTaskId !== undefined, true, 'the usual sync is queued; the Worker keeps no memory of "what changed"');
});

test('only people with settings.edit can change them, and a refused save changes nothing', async () => {
  const w = await makeWorker();
  const cfg = await seedShop(w, { rbac: { grants: [{ roleId: ROLE_STAFF, scopes: ['view'] }] } });
  const viewer = await w.login(STAFF);
  const r = await w.api('PUT', `/api/guilds/${G}/shop`, { session: viewer, body: { config: { ...cfg, inGamePurchases: { enabled: true, pricePerRobux: 9 } } } });
  assert.equal(r.status, 403);
  assert.deepEqual(await igOf(w, await w.login(OWNER)), IN_GAME_PURCHASES_DEFAULTS);
  const editor = await makeWorker();
  const cfg2 = await seedShop(editor, { rbac: grantEdit });
  const ok = await editor.api('PUT', `/api/guilds/${G}/shop`, { session: await editor.login(STAFF), body: { config: { ...cfg2, inGamePurchases: { enabled: true, pricePerRobux: 2 } } } });
  assert.equal(ok.status, 200, 'settings.edit is enough');
});

test('invalid settings are explained field by field and nothing is saved', async () => {
  const w = await makeWorker();
  const cfg = await seedShop(w, { rbac: grantEdit });
  const owner = await w.login(OWNER);
  const r = await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body: { config: { ...cfg, inGamePurchases: { enabled: 'yes', pricePerRobux: -5 } } } });
  assert.equal(r.status, 400);
  const paths = (r.json.details ?? r.json.errors ?? []).map((e) => e.path);
  assert.ok(paths.includes('inGamePurchases.enabled') && paths.includes('inGamePurchases.pricePerRobux'), JSON.stringify(r.json));
  assert.deepEqual(await igOf(w, owner), IN_GAME_PURCHASES_DEFAULTS);
});

test('saving other settings, or saving without the key, never resets the in-game settings', async () => {
  const w = await makeWorker();
  const cfg = await seedShop(w, { rbac: grantEdit });
  const owner = await w.login(OWNER);
  await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body: { config: { ...cfg, inGamePurchases: { enabled: true, pricePerRobux: 0.45 } } } });
  const { inGamePurchases, ...withoutKey } = (await w.api('GET', `/api/guilds/${G}/shop`, { session: owner })).json.config;
  const r = await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body: { config: { ...withoutKey, shopName: 'Renamed' } } });
  assert.equal(r.status, 200);
  assert.equal(r.json.config.shopName, 'Renamed');
  assert.deepEqual(r.json.config.inGamePurchases, { ...IN_GAME_PURCHASES_DEFAULTS, enabled: true, pricePerRobux: 0.45 });
});

test('the Worker keeps no state about rate changes: the same save twice leaves the same row', async () => {
  const w = await makeWorker();
  const cfg = await seedShop(w, { rbac: grantEdit });
  const owner = await w.login(OWNER);
  const body = { config: { ...cfg, inGamePurchases: { enabled: true, pricePerRobux: 0.45 } } };
  await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body });
  const rowOf = () => w.binding.sqlite.prepare('SELECT config FROM shops').get().config;
  const first = rowOf();
  await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body });
  assert.equal(rowOf(), first);
});
