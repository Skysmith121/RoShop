// The Templates page: browse, preview, modify, save, duplicate, delete, and apply to one slot with confirmation.
// The page talks to a fake server that records every request, so the tests can prove what is (not) sent.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findAll, installFakeDom, textOf } from './helpers/fakeDom.js';

const dom = installFakeDom();
globalThis.location = { hash: '' };
const FEl = Object.getPrototypeOf(document.createElement('div')).constructor;
FEl.prototype.showModal = function showModal() { this.open = true; };
FEl.prototype.close = function close(v) { this.returnValue = v; this.open = false; for (const fn of this.listeners.close ?? []) fn(); };
const { renderTemplates } = await import('../dashboard/src/pages/templates.js');
const { BUILT_IN_TEMPLATES } = await import('../shared/shopTemplates.js');

const GUILD = { id: '111111111111111111', name: 'Kai Shop', registered: true, owner: true, scopes: ['view', 'settings.edit'] };
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, headers: { get: () => null } });
const fire = (el, type, event = {}) => { for (const fn of el.listeners[type] ?? []) fn({ target: el, ...event }); };
const all = (root, pred) => findAll(root, pred);
const byId = (root, id) => all(root, (n) => n.attrs?.id === id)[0];
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };
const type = (root, id, value) => { const el = byId(root, id); el.value = value; fire(el, 'input', { target: { value } }); };
const SVC = { id: 'svc_one', name: 'Robux via Plus', enabled: true };
const slotsOf = (services) => Array.from({ length: 10 }, (_, i) => (services[i] ? { slot: i + 1, ...services[i] } : { slot: i + 1, id: null, name: null, enabled: false, ready: i === services.length }));

async function open({ services = [SVC], custom = [], failApply = null } = {}) {
  const real = globalThis.fetch; const calls = []; const state = { services: structuredClone(services), custom: structuredClone(custom) };
  const view = () => ({ builtIn: BUILT_IN_TEMPLATES, custom: structuredClone(state.custom), slots: slotsOf(state.services), limits: { templates: 30, name: 60, note: 200, slots: 10 } });
  globalThis.fetch = async (path, init) => {
    const method = init.method ?? 'GET'; const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, path, body });
    if (path.endsWith('/templates') && method === 'GET') return reply(200, view());
    if (path.endsWith('/templates') && method === 'POST') { const t = { id: `tpl_${state.custom.length}x`, ...body }; state.custom.push(t); return reply(201, { template: t }); }
    if (path.includes('/templates/apply')) {
      if (failApply) return reply(failApply.status, failApply.body);
      const i = body.slot - 1; const next = { id: state.services[i]?.id ?? 'svc_new', name: body.service.name, enabled: body.enabled };
      if (state.services[i]) state.services[i] = next; else state.services.push(next);
      return reply(200, { applied: { slot: body.slot }, ...view(), syncTaskId: null, panelUpdateQueued: false });
    }
    if (method === 'PUT') { const id = path.split('/').pop(); state.custom = state.custom.map((t) => (t.id === id ? { id, ...body } : t)); return reply(200, { template: state.custom.find((t) => t.id === id) }); }
    if (method === 'DELETE') { const id = path.split('/').pop(); state.custom = state.custom.filter((t) => t.id !== id); return reply(200, { deleted: id }); }
    return reply(200, { tasks: [] });
  };
  const root = new (dom.constructor)('page');
  await renderTemplates({ me: { user: { id: '1', name: 'Kai' }, guilds: [GUILD] } }, root, GUILD);
  const click = async (el) => { fire(el, 'click'); await flush(); };
  const card = (id) => all(root, (n) => n.attrs?.['data-template'] === id)[0];
  const action = (cardEl, name) => all(cardEl, (n) => n.attrs?.['data-action'] === name)[0];
  // The page asks for confirmation in a dialog; answer it.
  const answer = async (yes) => {
    await flush();
    const dlg = document.body.children.at(-1);
    assert.equal(dlg?.tag, 'dialog', 'a confirmation dialog is shown');
    const buttons = all(dlg, (n) => n.tag === 'button');
    const text = textOf(dlg);
    fire(yes ? buttons[0] : buttons[1], 'click'); await flush();
    return text;
  };
  const writes = () => calls.filter((c) => c.method !== 'GET');
  return { root, calls, state, click, card, action, answer, writes, close: () => { globalThis.fetch = real; } };
}
const run = async (opts, fn) => { const p = await open(opts); try { await fn(p); } finally { p.close(); } };
const slotBtn = (root, n) => all(root, (x) => x.attrs?.['data-slot'] === String(n))[0];

test('browsing shows every ready-made template, previews them, and sends nothing to the server except the initial load', () => run({}, async (p) => {
  assert.equal(all(p.root, (n) => n.attrs?.['data-template']?.startsWith('std_')).length, BUILT_IN_TEMPLATES.length);
  assert.match(textOf(p.root), /In-Game Gifting/);
  assert.match(textOf(p.root), /nothing is sent to the bot until you apply/i);
  await p.click(p.action(p.card('std_gifting'), 'preview'));
  assert.match(textOf(p.card('std_gifting')), /Item \/ Gamepass Name \*/);
  assert.match(textOf(p.card('std_gifting')), /Order Here/);
  await p.click(p.action(p.card('std_gifting'), 'preview'));
  assert.doesNotMatch(textOf(p.card('std_gifting')), /Order Here/);
  assert.equal(p.calls.length, 1, 'only the GET that loaded the page');
}));

test('modify a template, preview it live, pick a slot, and apply: one request, to that slot, with the modified service', () => run({}, async (p) => {
  await p.click(p.action(p.card('std_robux'), 'use'));
  assert.equal(byId(p.root, 'service-name').value, 'Robux Top-up');
  type(p.root, 'service-name', 'Robux for Cheap'); type(p.root, 'service-price', '₱0.45 / R$');
  assert.match(textOf(p.root), /Robux for Cheap/, 'the preview follows the edit');
  assert.match(textOf(p.root), /₱0.45 \/ R\$/);
  assert.equal(p.calls.length, 1, 'editing and previewing contact nobody');
  assert.equal(slotBtn(p.root, 3).disabled, true, 'slot 3 waits for slot 2');
  assert.match(textOf(slotBtn(p.root, 1)), /Robux via Plus/);
  assert.equal(slotBtn(p.root, 2).attrs['aria-checked'], 'true', 'the next free slot is preselected');
  await p.click(byId(p.root, 'apply-template'));
  assert.equal(p.writes().length, 1);
  const [call] = p.writes();
  assert.match(call.path, /\/templates\/apply$/);
  assert.equal(call.body.slot, 2);
  assert.equal(call.body.expectedServiceId, null);
  assert.equal(call.body.confirmReplace, false);
  assert.equal(call.body.enabled, false);
  assert.deepEqual([call.body.service.name, call.body.service.priceText], ['Robux for Cheap', '₱0.45 / R$']);
  assert.deepEqual(p.state.services.map((s) => s.name), ['Robux via Plus', 'Robux for Cheap']);
  assert.match(textOf(p.root), /Applied to Service 2/);
  assert.match(textOf(slotBtn(p.root, 2)), /Robux for Cheap/, 'the slot picker shows the new state');
}));

test('replacing an occupied slot asks first; cancelling sends nothing; confirming replaces only that slot', () => run({ services: [SVC, { id: 'svc_two', name: 'Gamepass', enabled: true }] }, async (p) => {
  await p.click(p.action(p.card('std_premium'), 'use'));
  await p.click(slotBtn(p.root, 1));
  assert.match(textOf(p.root), /in use\. Applying replaces it/);
  assert.match(textOf(byId(p.root, 'apply-template')), /Replace Service 1/);
  const applyClick = p.click(byId(p.root, 'apply-template'));
  const text = await p.answer(false); await applyClick;
  assert.match(text, /Replace Service 1\?/);
  assert.match(text, /"Robux via Plus" will be replaced by "Roblox Premium"/);
  assert.match(text, /other services are not changed/);
  assert.equal(p.writes().length, 0, 'cancelling sends nothing');
  const second = p.click(byId(p.root, 'apply-template')); await p.answer(true); await second;
  const [call] = p.writes();
  assert.deepEqual([call.body.slot, call.body.expectedServiceId, call.body.confirmReplace, call.body.enabled], [1, 'svc_one', true, true], 'keeps its enabled state');
  assert.deepEqual(p.state.services.map((s) => s.name), ['Roblox Premium', 'Gamepass']);
}));

test('a refused apply (the bot update could not be sent) shows the reason and keeps the draft so it can be retried', () => run({ failApply: { status: 502, body: { error: 'sync_failed', message: 'The update could not be sent to the bot, so nothing was changed. Your previous services are still active.' } } }, async (p) => {
  await p.click(p.action(p.card('std_custom'), 'use'));
  type(p.root, 'service-name', 'My custom thing');
  await p.click(byId(p.root, 'apply-template'));
  assert.match(textOf(p.root), /previous services are still active/);
  assert.equal(byId(p.root, 'service-name').value, 'My custom thing', 'the draft is still there');
  assert.deepEqual(p.state.services.map((s) => s.name), ['Robux via Plus']);
}));

test('save as my template, edit it, duplicate it and delete it: only the template routes are used, never apply', () => run({}, async (p) => {
  await p.click(p.action(p.card('std_robux'), 'use'));
  type(p.root, 'template-name', 'My Robux'); type(p.root, 'service-name', 'Robux (mine)');
  await p.click(byId(p.root, 'save-template'));
  assert.deepEqual(p.writes().map((c) => [c.method, c.path.split('/guilds/')[1].split('/').slice(1).join('/')]), [['POST', 'templates']]);
  assert.deepEqual([p.writes()[0].body.name, p.writes()[0].body.service.name], ['My Robux', 'Robux (mine)']);
  assert.match(textOf(p.root), /did not change your shop or contact the bot/);
  type(p.root, 'service-price', '₱1');
  await p.click(byId(p.root, 'save-template'));
  assert.equal(p.writes()[1].method, 'PUT', 'saving again edits the same template');
  await p.click(byId(p.root, 'back-to-templates'));
  assert.equal(p.state.custom.length, 1);
  const id = p.state.custom[0].id;
  await p.click(p.action(p.card(id), 'duplicate'));
  assert.equal(p.state.custom.length, 2);
  assert.equal(p.state.custom[1].name, 'Copy of My Robux');
  await p.click(p.action(p.card('std_gifting'), 'duplicate'));
  assert.equal(p.state.custom[2].service.name, 'In-Game Gifting', 'a ready-made template can be saved as your own copy');
  const del = p.click(p.action(p.card(id), 'delete')); await p.answer(true); await del;
  assert.equal(p.state.custom.length, 2);
  assert.ok(p.writes().every((c) => !c.path.includes('/apply')), 'nothing was ever applied');
}));

test('leaving the editor with unsaved changes asks first; unchanged drafts leave silently', () => run({}, async (p) => {
  await p.click(p.action(p.card('std_robux'), 'use'));
  await p.click(byId(p.root, 'back-to-templates'));
  assert.ok(p.card('std_robux'), 'back to the list without a question');
  await p.click(p.action(p.card('std_robux'), 'use'));
  type(p.root, 'service-name', 'Changed');
  const leave = p.click(byId(p.root, 'back-to-templates')); await p.answer(false); await leave;
  assert.equal(byId(p.root, 'service-name').value, 'Changed', 'cancelling keeps the editor open');
}));

test('the slot hint from the Shop panel page (?slot=N) preselects that slot only if the server says it can be used', () => run({ services: [SVC, { id: 'svc_two', name: 'Gamepass', enabled: true }] }, async (p) => {
  const slotAfterUse = async (hash) => {
    location.hash = hash;
    const q = await open({ services: [SVC, { id: 'svc_two', name: 'Gamepass', enabled: true }] });
    try { await q.click(q.action(q.card('std_robux'), 'use')); return all(q.root, (n) => n.attrs?.['data-slot'] && n.attrs['aria-checked'] === 'true')[0]?.attrs['data-slot'] ?? null; } finally { q.close(); }
  };
  assert.equal(await slotAfterUse('#/g/1/templates?slot=3'), '3', 'the next free slot, as the Shop panel page sends it');
  assert.equal(await slotAfterUse('#/g/1/templates?slot=1'), '1', 'an occupied slot is fine (it will still ask before replacing)');
  assert.equal(await slotAfterUse('#/g/1/templates?slot=7'), '3', 'not usable yet: falls back to the first free slot');
  for (const bad of ['abc', '0', '11', '2.5', '']) assert.equal(await slotAfterUse(`#/g/1/templates?slot=${bad}`), '3', bad);
  assert.equal(await slotAfterUse('#/g/1/templates'), '3');
  location.hash = '#/g/1/templates?slot=3';
  const r = await open({ services: [SVC, { id: 'svc_two', name: 'Gamepass', enabled: true }] });
  try { assert.match(textOf(r.root), /Choose a template for Service 3/); } finally { r.close(); }
  location.hash = '';
}));
