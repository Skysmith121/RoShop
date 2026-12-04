// Shop Templates: the pure rules, the Worker routes (RBAC, storage, "saving a template never touches the bot", one consolidated
// apply, rollback), and the dashboard page. Simulation on fakes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FIELD_TYPES } from '../shared/constants.js';
import { applyToSlot, BUILT_IN_TEMPLATES, normalizeTemplates, uniqueTemplateName, validateTemplate, validateTemplateService } from '../shared/shopTemplates.js';
import { validateShopConfig } from '../shared/validation.js';
import { G, OWNER, ROLE_STAFF, STAFF, makeWorker, seedShop } from './helpers/workerHarness.js';

const SVC = (n) => ({ id: `svc_${n}`, name: `Service ${n}`, description: '', priceText: '', enabled: true, fields: [{ id: 'u', label: 'Roblox Username', type: 'roblox_username', required: true, style: 'short', placeholder: '' }] });
const TPL = { name: 'Gamepass', note: 'mine', service: { name: 'Gamepass Purchase', description: 'd', priceText: '₱1', fields: [{ label: 'Roblox Username', type: 'roblox_username', required: true, style: 'short', placeholder: '' }, { label: 'Link', type: 'text', required: false, style: 'short', placeholder: '', max: 200 }] } };

// ------------------------------------------------------------------ the pure rules
test('every ready-made template is valid, and together they use every order-form field type', () => {
  assert.ok(BUILT_IN_TEMPLATES.length >= 5);
  const types = new Set();
  for (const t of BUILT_IN_TEMPLATES) {
    const r = validateTemplateService(t.service);
    assert.equal(r.ok, true, `${t.id}: ${JSON.stringify(r.errors)}`);
    assert.ok(r.value.fields.length <= 5);
    t.service.fields.forEach((f) => types.add(f.type));
  }
  assert.deepEqual([...types].sort(), [...FIELD_TYPES].sort());
  assert.ok(BUILT_IN_TEMPLATES.some((t) => t.id === 'std_gifting'), 'In-Game Gifting is one of many');
  assert.throws(() => { BUILT_IN_TEMPLATES[0].name = 'x'; }, TypeError, 'read-only');
});

test('a template service follows exactly the rules of a shop service, and carries no ID or enabled state', () => {
  const bad = (patch) => validateTemplateService({ ...TPL.service, ...patch });
  assert.equal(bad({ name: '  ' }).errors[0].path, 'service.name');
  assert.equal(bad({ fields: [] }).errors[0].path, 'service.fields');
  assert.equal(bad({ fields: Array.from({ length: 6 }, () => TPL.service.fields[0]) }).ok, false);
  assert.equal(bad({ fields: [{ label: 'x', type: 'weird', required: true }] }).errors[0].path, 'service.fields[0].type');
  const ok = validateTemplateService({ ...TPL.service, id: 'svc_evil', enabled: true });
  assert.deepEqual(Object.keys(ok.value), ['name', 'description', 'priceText', 'fields']);
  assert.equal(validateTemplate({ ...TPL, name: '' }).ok, false);
  assert.equal(validateTemplate({ ...TPL, note: 'x'.repeat(201) }).ok, false);
  assert.match(validateTemplate(TPL).value.id, /^tpl_[a-z2-7]{8}$/);
  assert.equal(validateTemplate(TPL, { id: 'tpl_keep' }).value.id, 'tpl_keep');
  assert.deepEqual(normalizeTemplates([{ id: 'tpl_a', ...TPL }, { id: 'tpl_a', ...TPL }, { id: 'BAD ID', ...TPL }, { id: 'tpl_b', name: '' }]).map((t) => t.id), ['tpl_a'], 'junk is dropped, never thrown on');
});

test('applying changes only the chosen slot: replace needs confirmation and keeps the ID; an empty slot must be the next free one; stale views are refused', () => {
  const services = [SVC(1), SVC(2), SVC(3)];
  const svc = validateTemplateService(TPL.service).value;
  const r = applyToSlot(services, { slot: 2, service: svc, expectedServiceId: 'svc_2', confirmReplace: true });
  assert.equal(r.ok, true);
  assert.deepEqual([r.services[0], r.services[2]], [services[0], services[2]], 'other slots are untouched');
  assert.equal(r.services[1].id, 'svc_2');
  assert.equal(r.services[1].name, 'Gamepass Purchase');
  assert.equal(r.services[1].enabled, true, 'keeps its enabled state unless told otherwise');
  assert.equal(applyToSlot(services, { slot: 2, service: svc, expectedServiceId: 'svc_2', confirmReplace: true, enabled: false }).services[1].enabled, false);
  assert.equal(applyToSlot(services, { slot: 2, service: svc, expectedServiceId: 'svc_2' }).code, 'confirm_required');
  assert.equal(applyToSlot(services, { slot: 2, service: svc, expectedServiceId: 'svc_9', confirmReplace: true }).code, 'slot_changed');
  assert.equal(applyToSlot(services, { slot: 2, service: svc, expectedServiceId: null, confirmReplace: true }).code, 'slot_changed', 'the slot was empty when seen, but is not now');
  const add = applyToSlot(services, { slot: 4, service: svc, expectedServiceId: null });
  assert.equal(add.ok, true);
  assert.equal(add.services.length, 4);
  assert.equal(add.replaced, false);
  assert.equal(add.services[3].enabled, false, 'a new service starts hidden');
  assert.deepEqual(add.services.slice(0, 3), services);
  assert.equal(applyToSlot(services, { slot: 6, service: svc, expectedServiceId: null }).code, 'slot_not_ready');
  for (const slot of [0, 11, 1.5, '2', null, undefined]) assert.equal(applyToSlot(services, { slot, service: svc }).code, 'bad_slot', String(slot));
  assert.equal(applyToSlot(Array.from({ length: 10 }, (_, i) => SVC(i + 1)), { slot: 10, service: svc, expectedServiceId: 'svc_10', confirmReplace: true }).ok, true, 'all ten slots can be used');
});

// ------------------------------------------------------------------ Worker
const taskCount = (w) => w.binding.sqlite.prepare('SELECT COUNT(*) AS n FROM bot_tasks').get().n;
const tasksOf = (w) => w.binding.sqlite.prepare('SELECT type, payload FROM bot_tasks ORDER BY created_at').all();
const shopRow = (w) => w.binding.sqlite.prepare('SELECT config, updated_at FROM shops WHERE guild_id = ?').get(G);
const T = `/api/guilds/${G}/templates`;

async function shop(opts) { const w = await makeWorker(); await seedShop(w, { staffRoleIds: [ROLE_STAFF], ...opts }); return { w, owner: await w.login(OWNER) }; }

test('templates need the settings permission: strangers, ticket staff and anonymous requests are all refused', async () => {
  const { w, owner } = await shop();
  assert.equal((await w.send('GET', T)).status, 401);
  const staff = await w.login(STAFF);
  for (const [m, p, body] of [['GET', T], ['POST', T, TPL], ['PUT', `${T}/tpl_x`, TPL], ['DELETE', `${T}/tpl_x`], ['POST', `${T}/apply`, { service: TPL.service, slot: 2 }]]) {
    assert.equal((await w.api(m, p, { session: staff, body })).status, 403, `${m} ${p}`);
  }
  assert.equal((await w.api('GET', T, { session: owner })).status, 200);
});

test('the owner sees the ready-made templates, their own, and the ten slots with the next free one marked', async () => {
  const { w, owner } = await shop();
  const r = await w.api('GET', T, { session: owner });
  assert.equal(r.json.builtIn.length, BUILT_IN_TEMPLATES.length);
  assert.deepEqual(r.json.custom, []);
  assert.equal(r.json.slots.length, 10);
  assert.deepEqual(r.json.slots.slice(0, 3).map((s) => [s.slot, s.id, s.ready ?? null]), [[1, 'robux_plus', null], [2, null, true], [3, null, false]]);
});

test('create, edit, duplicate and delete saved templates: stored with the shop, never queue a bot task, never change the live shop', async () => {
  const { w, owner } = await shop();
  const tasks0 = taskCount(w); const row0 = shopRow(w);
  const created = await w.api('POST', T, { session: owner, body: TPL });
  assert.equal(created.status, 201);
  const id = created.json.template.id;
  const edited = await w.api('PUT', `${T}/${id}`, { session: owner, body: { ...TPL, name: 'Gamepass v2', service: { ...TPL.service, priceText: '₱2' } } });
  assert.deepEqual([edited.status, edited.json.template.name, edited.json.template.service.priceText, edited.json.template.id], [200, 'Gamepass v2', '₱2', id]);
  const copy = await w.api('POST', T, { session: owner, body: { ...TPL, name: 'Copy of Gamepass v2' } });
  assert.equal(copy.status, 201);
  assert.equal((await w.api('GET', T, { session: owner })).json.custom.length, 2);
  assert.equal((await w.api('DELETE', `${T}/${id}`, { session: owner })).status, 200);
  const left = (await w.api('GET', T, { session: owner })).json.custom;
  assert.deepEqual(left.map((t) => t.name), ['Copy of Gamepass v2']);

  assert.equal(taskCount(w), tasks0, 'no bot task was queued by any of it');
  const row1 = shopRow(w);
  assert.equal(row1.updated_at, row0.updated_at, 'the live configuration was not rewritten');
  const [before, after] = [JSON.parse(row0.config), JSON.parse(row1.config)];
  assert.deepEqual({ ...after, shopTemplates: undefined }, { ...before, shopTemplates: undefined }, 'only the templates key differs');
});

test('bad templates are refused with the failing field named; built-in and unknown templates cannot be edited or deleted; there is a cap', async () => {
  const { w, owner } = await shop();
  const bad = await w.api('POST', T, { session: owner, body: { ...TPL, service: { ...TPL.service, fields: [] } } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'invalid_template');
  assert.equal(bad.json.details[0].path, 'service.fields');
  assert.equal((await w.api('POST', T, { session: owner, body: { ...TPL, name: '' } })).status, 400);
  assert.equal((await w.api('PUT', `${T}/std_robux`, { session: owner, body: TPL })).status, 404, 'ready-made ones are read-only');
  assert.equal((await w.api('DELETE', `${T}/std_robux`, { session: owner })).status, 404);
  assert.equal((await w.api('DELETE', `${T}/tpl_nope`, { session: owner })).status, 404);
  for (let i = 0; i < 30; i += 1) assert.equal((await w.api('POST', T, { session: owner, body: { ...TPL, name: `T${i}` } })).status, 201);
  assert.equal((await w.api('POST', T, { session: owner, body: TPL })).json.error, 'too_many_templates');
  assert.equal(taskCount(w), 0);
});

test('saved templates stay out of the shop settings the panel page loads and saves, and out of what the bot receives; a normal save keeps them', async () => {
  const { w, owner } = await shop();
  await w.api('POST', T, { session: owner, body: TPL });
  const cfg = (await w.api('GET', `/api/guilds/${G}/shop`, { session: owner })).json.config;
  assert.ok(!('shopTemplates' in cfg));
  const forBot = await w.bot('GET', `/internal/shops/${G}`);
  assert.ok(!('shopTemplates' in forBot.json.config));
  assert.ok(!('shopTemplates' in (await w.bot('GET', '/internal/shops')).json.shops[0].config));
  assert.equal((await w.api('PUT', `/api/guilds/${G}/shop`, { session: owner, body: { config: { ...cfg, shopName: 'Renamed', shopTemplates: [] } } })).status, 200);
  assert.equal((await w.api('GET', T, { session: owner })).json.custom.length, 1, 'a settings save can neither erase nor replace saved templates');
  const stored = JSON.parse(shopRow(w).config);
  assert.equal(validateShopConfig(stored, stored).value.shopTemplates.length, 1);
});

test('applying to an empty slot adds one service, changes nothing else, and sends the bot exactly one sync', async () => {
  const { w, owner } = await shop();
  const before = JSON.parse(shopRow(w).config);
  const r = await w.api('POST', `${T}/apply`, { session: owner, body: { service: TPL.service, slot: 2, expectedServiceId: null } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([r.json.applied.slot, r.json.applied.replaced], [2, false]);
  assert.ok(r.json.syncTaskId);
  const after = JSON.parse(shopRow(w).config);
  assert.equal(after.services.length, 2);
  assert.deepEqual(after.services[0], before.services[0]);
  assert.equal(after.services[1].name, 'Gamepass Purchase');
  assert.equal(after.services[1].enabled, false);
  assert.match(after.services[1].id, /^svc_/);
  assert.deepEqual({ ...after, services: null }, { ...before, services: null }, 'nothing but the services list changed');
  assert.deepEqual(tasksOf(w).map((t) => t.type), ['sync_shop'], 'one consolidated update');
  assert.deepEqual(r.json.slots.slice(0, 3).map((s) => s.id !== null), [true, true, false]);
  assert.ok(!('shopTemplates' in r.json.config));
});

test('replacing an occupied slot needs confirmation, keeps the service ID, and honours the enabled choice', async () => {
  const { w, owner } = await shop();
  const id = JSON.parse(shopRow(w).config).services[0].id;
  const body = { service: TPL.service, slot: 1, expectedServiceId: id };
  const refused = await w.api('POST', `${T}/apply`, { session: owner, body });
  assert.deepEqual([refused.status, refused.json.error], [409, 'confirm_required']);
  assert.equal(taskCount(w), 0);
  assert.equal(JSON.parse(shopRow(w).config).services[0].name, 'Robux via Plus', 'unchanged');
  const stale = await w.api('POST', `${T}/apply`, { session: owner, body: { ...body, expectedServiceId: 'svc_old', confirmReplace: true } });
  assert.equal(stale.json.error, 'slot_changed');
  const ok = await w.api('POST', `${T}/apply`, { session: owner, body: { ...body, confirmReplace: true, enabled: false } });
  assert.equal(ok.status, 200);
  const [s] = JSON.parse(shopRow(w).config).services;
  assert.deepEqual([s.id, s.name, s.enabled, s.fields.length], [id, 'Gamepass Purchase', false, 2]);
  assert.equal(ok.json.applied.replaced, true);
  assert.deepEqual(tasksOf(w).map((t) => t.type), ['sync_shop']);
});

test('slots must be 1-10 and filled in order; an invalid modified service is refused before anything is written', async () => {
  const { w, owner } = await shop();
  const apply = (body) => w.api('POST', `${T}/apply`, { session: owner, body: { service: TPL.service, expectedServiceId: null, ...body } });
  assert.equal((await apply({ slot: 3 })).json.error, 'slot_not_ready');
  for (const slot of [0, 11, 'x']) assert.equal((await apply({ slot })).json.error, 'bad_slot');
  const badSvc = await apply({ slot: 2, service: { ...TPL.service, name: '' } });
  assert.deepEqual([badSvc.status, badSvc.json.error], [400, 'invalid_template']);
  assert.equal(JSON.parse(shopRow(w).config).services.length, 1);
  assert.equal(taskCount(w), 0);
});

test('if the update cannot be queued for the bot, the previous services are put back and the owner is told', async () => {
  const { w, owner } = await shop();
  const before = shopRow(w).config;
  const real = w.db.tasks.enqueue;
  w.db.tasks.enqueue = async () => { throw new Error('queue unavailable'); };
  try {
    const r = await w.api('POST', `${T}/apply`, { session: owner, body: { service: TPL.service, slot: 2, expectedServiceId: null } });
    assert.deepEqual([r.status, r.json.error], [502, 'sync_failed']);
    assert.match(r.json.message, /previous services are still active/);
  } finally { w.db.tasks.enqueue = real; }
  assert.deepEqual(JSON.parse(shopRow(w).config).services, JSON.parse(before).services, 'the old configuration is still the active one');
  assert.equal(taskCount(w), 0);
});

test('with a published panel, applying also queues the usual panel update', async () => {
  const { w, owner } = await shop();
  const cfg = (await w.db.getShop(G)).config;
  await w.db.updateShopConfig(G, { ...cfg, panel: { channelId: '555555555555555551', messageId: '999999999999999999' } });
  const r = await w.api('POST', `${T}/apply`, { session: owner, body: { service: TPL.service, slot: 2, expectedServiceId: null } });
  assert.equal(r.json.panelUpdateQueued, true);
  assert.deepEqual(tasksOf(w).map((t) => t.type).sort(), ['publish_panel', 'sync_shop']);
});

test('unique template names: the base name is trimmed first so the numbered suffix is never clipped; capitals do not matter', () => {
  assert.equal(uniqueTemplateName('Robux via Plus', []), 'Robux via Plus');
  assert.equal(uniqueTemplateName('Robux via Plus', ['robux VIA plus']), 'Robux via Plus (2)');
  assert.equal(uniqueTemplateName('Robux via Plus', ['Robux via Plus', 'Robux via Plus (2)']), 'Robux via Plus (3)');
  const long = 'x'.repeat(60);
  const two = uniqueTemplateName(long, [long]);
  assert.equal(two.length, 60);
  assert.ok(two.endsWith(' (2)'), 'the suffix survives');
  assert.equal(two, `${'x'.repeat(56)} (2)`);
  assert.equal(uniqueTemplateName(`${long}zzz`, [long]), `${'x'.repeat(56)} (2)`, 'longer than the limit: still fits');
  assert.equal(uniqueTemplateName('  ', []), 'Untitled template');
});

test('"Save as template" (autoRename) never overwrites: each save is a new entry, and a taken name gets (2), (3)', async () => {
  const { w, owner } = await shop();
  const save = (extra = {}) => w.api('POST', T, { session: owner, body: { ...TPL, name: 'Robux via Plus', autoRename: true, ...extra } });
  const a = await save(); const b = await save(); const c = await save();
  assert.deepEqual([a.json.template.name, b.json.template.name, c.json.template.name], ['Robux via Plus', 'Robux via Plus (2)', 'Robux via Plus (3)']);
  assert.deepEqual([a.json.renamed, b.json.renamed], [false, true]);
  assert.equal(new Set([a, b, c].map((r) => r.json.template.id)).size, 3);
  assert.equal((await w.api('GET', T, { session: owner })).json.custom.length, 3, 'nothing was replaced');
  const plain = await w.api('POST', T, { session: owner, body: { ...TPL, name: 'Robux via Plus' } });
  assert.equal(plain.json.template.name, 'Robux via Plus', 'without autoRename the name is kept as typed');
  assert.equal(taskCount(w), 0);
});
