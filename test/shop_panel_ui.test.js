// The Shop panel page: slot numbers, the read-only In-Game Gifting row, "Add service" > "Start from a template", "Save as template",
// and the unsaved-changes bar. The page talks to a fake server that records every request.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findAll, installFakeDom, textOf } from './helpers/fakeDom.js';

const dom = installFakeDom();
globalThis.location = { hash: '' };
const FEl = Object.getPrototypeOf(document.createElement('div')).constructor;
FEl.prototype.showModal = function showModal() { this.open = true; };
FEl.prototype.close = function close(v) { this.returnValue = v; this.open = false; for (const fn of this.listeners.close ?? []) fn(); };
const { renderPanel } = await import('../dashboard/src/pages/panel.js');

const G = '111111111111111111';
const GUILD = { id: G, name: 'Kai Shop', registered: true, owner: true, scopes: ['view', 'settings.edit', 'panel.publish'] };
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, headers: { get: () => null } });
const fire = (el, type, event = {}) => { for (const fn of el.listeners[type] ?? []) fn({ target: el, ...event }); };
const all = (root, pred) => findAll(root, pred);
const byId = (root, id) => all(root, (n) => n.attrs?.id === id)[0];
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };
const svc = (n, over = {}) => ({ id: `svc_${n}`, name: `Service name ${n}`, description: 'desc', priceText: '', enabled: true, fields: [{ id: 'u', label: 'Roblox Username', type: 'roblox_username', required: true, style: 'short', placeholder: '' }], ...over });
const FIVE = Array.from({ length: 5 }, (_, i) => ({ id: `f${i}`, label: `Field ${i + 1}`, type: 'text', required: false, style: 'short', placeholder: '' }));

async function open({ services = [svc(1)], ig = { enabled: true, pricePerRobux: 0.45, games: [{ id: 'g1', name: 'A', source: 'manual' }, { id: 'g2', name: 'B', source: 'manual' }] }, scopes = GUILD.scopes, templateNames = [] } = {}) {
  const real = globalThis.fetch; const calls = [];
  const config = { version: 1, shopName: 'Kuya Jun', description: '', services: structuredClone(services), panel: { channelId: '555555555555555551', messageId: '9' }, inGamePurchases: ig };
  globalThis.fetch = async (path, init) => {
    const method = init.method ?? 'GET'; const body = init.body ? JSON.parse(init.body) : null; calls.push({ method, path, body });
    if (path.endsWith('/shop') && method === 'GET') return reply(200, { config: structuredClone(config) });
    if (path.endsWith('/shop') && method === 'PUT') { Object.assign(config, structuredClone(body.config)); return reply(200, { config: structuredClone(config), syncTaskId: null, panelUpdateQueued: true }); }
    if (path.endsWith('/discord')) return reply(200, { channels: [{ id: '555555555555555551', name: 'place-order' }] });
    if (path.endsWith('/templates') && method === 'POST') {
      const taken = templateNames.map((n) => n.toLowerCase()); let name = body.name; let k = 2;
      while (taken.includes(name.toLowerCase())) name = `${body.name} (${k++})`;
      templateNames.push(name); return reply(201, { template: { id: `tpl_${templateNames.length}`, name }, renamed: name !== body.name });
    }
    return reply(200, { tasks: [] });
  };
  const guild = { ...GUILD, scopes };
  const root = new (dom.constructor)('page');
  await renderPanel({ me: { user: { id: '1', name: 'Kai' }, guilds: [guild] } }, root, guild);
  const content = all(root, (n) => n.listeners?.input && n.className === 'stack')[0];
  const click = async (el) => { fire(el, 'click'); await flush(); };
  // In a browser an input event bubbles up to the page; this stand-in does not bubble, so do it by hand.
  const type = (id, value) => { const el = byId(root, id) ?? all(root, (n) => n.attrs?.['data-role'] === id)[0]; el.value = value; fire(el, 'input', { target: { value } }); fire(content, 'input'); };
  const answer = async (choice) => { await flush(); const dlg = document.body.children.at(-1); assert.equal(dlg?.tag, 'dialog'); const btns = all(dlg, (n) => n.tag === 'button'); fire(btns.find((b) => b.attrs['data-choice'] === choice), 'click'); await flush(); return dlg; };
  const writes = () => calls.filter((c) => c.method !== 'GET');
  // A browser mirrors the hidden attribute and property; this stand-in does not, so read whichever was set last (the property wins).
  const barHidden = () => { const bar = all(root, (n) => n.className?.includes('panel-savebar'))[0]; return !bar || (bar.hidden !== undefined ? Boolean(bar.hidden) : bar.attrs?.hidden !== undefined); };
  return { root, calls, click, type, answer, writes, config, barHidden, close: () => { globalThis.fetch = real; } };
}
const run = async (opts, fn) => { const p = await open(opts); try { await fn(p); } finally { p.close(); location.hash = ''; } };
const badges = (root) => all(root, (n) => n.attrs?.['data-role'] === 'slot-badge').map((n) => textOf(n));

test('every service row shows its slot number; rows beyond 10 say they have no template slot, with a note', () => run({ services: Array.from({ length: 12 }, (_, i) => svc(i + 1)) }, async (p) => {
  const b = badges(p.root);
  assert.deepEqual(b.slice(0, 3), ['Service 1', 'Service 2', 'Service 3']);
  assert.equal(b[9], 'Service 10');
  assert.deepEqual(b.slice(10), ['No template slot', 'No template slot']);
  assert.match(textOf(p.root), /Templates cover Services 1 to 10/);
}));

test('with 10 or fewer services there is no ">10" note', () => run({ services: [svc(1), svc(2)] }, async (p) => {
  assert.deepEqual(badges(p.root), ['Service 1', 'Service 2']);
  assert.doesNotMatch(textOf(p.root), /Templates cover Services 1 to 10/);
}));

test('the In-Game Gifting row is read-only and shows on/off, the games count, and a link to Settings', () => run({}, async (p) => {
  const row = all(p.root, (n) => n.attrs?.['data-role'] === 'gifting-summary')[0];
  assert.match(textOf(row), /In-Game Gifting/);
  assert.match(textOf(row), /On/);
  assert.match(textOf(row), /2 of 25 games/);
  assert.equal(all(row, (n) => n.tag === 'a')[0].attrs.href, `#/g/${G}/settings`);
  assert.equal(all(row, (n) => n.tag === 'input').length, 0, 'nothing to edit here');
  assert.equal(badges(p.root).length, 1, 'it is not counted as a service slot');
}));

test('Gifting off, no games, and no settings permission: Off, "0 of 25 games", and no link', () => run({ ig: { enabled: false, games: [] }, scopes: ['view', 'panel.publish'] }, async (p) => {
  const row = all(p.root, (n) => n.attrs?.['data-role'] === 'gifting-summary')[0];
  assert.match(textOf(row), /Off/);
  assert.match(textOf(row), /0 of 25 games/);
  assert.equal(all(row, (n) => n.tag === 'a').length, 0);
  assert.match(textOf(row), /settings permission/);
}));

test('the unsaved-changes bar appears on an edit, Discard puts everything back, and publishing waits for a save', () => run({}, async (p) => {
  assert.equal(p.barHidden(), true, 'hidden while everything is saved');
  assert.equal(Boolean(byId(p.root, 'publish-panel').disabled), false);
  p.type('service-name', 'Renamed');
  assert.equal(p.barHidden(), false);
  assert.equal(Boolean(byId(p.root, 'publish-panel').disabled), true, 'publish needs saved changes');
  assert.match(textOf(p.root), /Saving sends your changes to the bot/);
  await p.click(byId(p.root, 'discard-services'));
  assert.equal(p.barHidden(), true);
  assert.equal(all(p.root, (n) => n.attrs?.['data-role'] === 'service-name')[0].value, 'Service name 1', 'the form is back to the saved copy');
  assert.equal(p.writes().length, 0, 'discarding sends nothing');
}));

test('Save sends one request, hides the bar, and publishing is available again', () => run({}, async (p) => {
  p.type('service-name', 'Renamed');
  await p.click(byId(p.root, 'save-services'));
  assert.deepEqual(p.writes().map((c) => c.method), ['PUT']);
  assert.equal(p.writes()[0].body.config.services[0].name, 'Renamed');
  assert.equal(p.barHidden(), true);
  assert.equal(Boolean(byId(p.root, 'publish-panel').disabled), false);
}));

test('"Add service" offers a blank service or a template; blank still works', () => run({ services: [svc(1)] }, async (p) => {
  assert.equal(byId(p.root, 'add-blank'), undefined, 'the choice is closed at first');
  await p.click(byId(p.root, 'add-service'));
  assert.ok(byId(p.root, 'add-blank') && byId(p.root, 'add-from-template'));
  await p.click(byId(p.root, 'add-blank'));
  assert.equal(badges(p.root).length, 2);
  assert.equal(p.barHidden(), false, 'a new service is an unsaved change');
}));

test('"Start from a template" with nothing unsaved opens Templates at the next free slot (services + 1)', () => run({ services: [svc(1), svc(2), svc(3)] }, async (p) => {
  await p.click(byId(p.root, 'add-service'));
  await p.click(byId(p.root, 'add-from-template'));
  assert.equal(location.hash, `#/g/${G}/templates?slot=4`);
  assert.equal(document.body.children.filter((c) => c.tag === 'dialog').length, 0, 'no question when nothing is unsaved');
}));

test('with 10 services there is no free slot, so Templates opens without one', () => run({ services: Array.from({ length: 10 }, (_, i) => svc(i + 1)) }, async (p) => {
  await p.click(byId(p.root, 'add-service'));
  await p.click(byId(p.root, 'add-from-template'));
  assert.equal(location.hash, `#/g/${G}/templates`);
}));

test('unsaved edits: the prompt offers Stay (highlighted default), Save and continue, Discard and continue', () => run({ services: [svc(1), svc(2)] }, async (p) => {
  p.type('service-name', 'Edited');
  await p.click(byId(p.root, 'add-service'));
  fire(byId(p.root, 'add-from-template'), 'click'); await flush();
  const dlg = document.body.children.at(-1);
  const btns = all(dlg, (n) => n.tag === 'button');
  assert.deepEqual(btns.map((b) => b.attrs['data-choice']), ['stay', 'save', 'discard']);
  assert.match(btns[0].className, /accent/, 'Stay is the highlighted one');
  assert.equal(btns[0].attrs.autofocus, '', 'and it has the focus');
  assert.doesNotMatch(btns[1].className, /accent/);
  assert.match(btns[2].className, /danger/);
  // Stay: nothing is lost, nothing is saved, no navigation.
  fire(btns[0], 'click'); await flush();
  assert.equal(location.hash, '');
  assert.equal(p.writes().length, 0);
  assert.equal(all(p.root, (n) => n.attrs?.['data-role'] === 'service-name')[0].value, 'Edited');
  assert.equal(p.barHidden(), false);
}));

test('unsaved edits + Discard and continue: the form is reset first, then Templates opens at the right slot', () => run({ services: [svc(1), svc(2)] }, async (p) => {
  p.type('service-name', 'Edited');
  await p.click(byId(p.root, 'add-service'));
  fire(byId(p.root, 'add-from-template'), 'click');
  await p.answer('discard');
  assert.equal(location.hash, `#/g/${G}/templates?slot=3`);
  assert.equal(p.writes().length, 0, 'discard sends nothing');
  assert.equal(p.barHidden(), true, 'no leftover unsaved state to bounce back to');
  assert.equal(all(p.root, (n) => n.attrs?.['data-role'] === 'service-name')[0].value, 'Service name 1');
}));

test('unsaved edits + Save and continue: one save first, then Templates opens with the slot counted after the save', () => run({ services: [svc(1)] }, async (p) => {
  await p.click(byId(p.root, 'add-service'));
  await p.click(byId(p.root, 'add-blank')); // now 2 services, unsaved
  await p.click(byId(p.root, 'add-service'));
  fire(byId(p.root, 'add-from-template'), 'click');
  await p.answer('save');
  assert.deepEqual(p.writes().map((c) => c.method), ['PUT']);
  assert.equal(p.writes()[0].body.config.services.length, 2);
  assert.equal(location.hash, `#/g/${G}/templates?slot=3`);
}));

test('a failed save keeps you on the page and does not navigate', async () => {
  const p = await open({ services: [svc(1)] });
  const ok = globalThis.fetch;
  try {
    p.type('service-name', 'Edited');
    globalThis.fetch = async (path, init) => (init.method === 'PUT' ? reply(400, { error: 'invalid_config', message: 'Some settings are not valid.' }) : ok(path, init));
    await p.click(byId(p.root, 'add-service'));
    fire(byId(p.root, 'add-from-template'), 'click');
    await p.answer('save');
    assert.equal(location.hash, '');
    assert.match(textOf(p.root), /Some settings are not valid/);
    assert.equal(all(p.root, (n) => n.attrs?.['data-role'] === 'service-name')[0].value, 'Edited', 'the edits are still there');
  } finally { p.close(); location.hash = ''; }
});

test('"Save as template" sits inside the expanded card, saves the current form as a draft, and never touches the shop', () => run({ services: [svc(1, { fields: FIVE })] }, async (p) => {
  const head = all(p.root, (n) => n.className === 'svc-head')[0];
  assert.equal(all(head, (n) => n.attrs?.['data-action'] === 'save-as-template').length, 0, 'not in the header row');
  const btn = all(p.root, (n) => n.attrs?.['data-action'] === 'save-as-template')[0];
  p.type('service-name', 'Robux via Plus'); // an unsaved edit is saved into the template too
  await p.click(btn);
  const [call] = p.writes();
  assert.deepEqual([call.method, call.path.endsWith('/templates'), call.body.autoRename, call.body.name], ['POST', true, true, 'Robux via Plus']);
  assert.equal(call.body.service.name, 'Robux via Plus');
  assert.equal(call.body.service.fields.length, 5);
  assert.equal(p.writes().length, 1, 'only the template was written: no shop save, no bot');
  assert.match(textOf(p.root), /Saved as the template "Robux via Plus"\. Your shop and the bot were not changed/);
  assert.equal(p.barHidden(), false, 'the unsaved shop edit is still unsaved');
}));

test('saving the same service as a template twice makes a distinct second draft and says so', () => run({ services: [svc(1, { name: 'Robux via Plus' })] }, async (p) => {
  const btn = all(p.root, (n) => n.attrs?.['data-action'] === 'save-as-template')[0];
  await p.click(btn);
  await p.click(btn);
  assert.equal(p.writes().length, 2);
  assert.match(textOf(p.root), /Saved as the template "Robux via Plus \(2\)"\. A template named "Robux via Plus" already existed, so this is a separate copy/);
}));

test('without the settings permission there is no Save as template and no save bar', () => run({ scopes: ['view', 'panel.publish'] }, async (p) => {
  assert.equal(all(p.root, (n) => n.attrs?.['data-action'] === 'save-as-template').length, 0);
  assert.equal(byId(p.root, 'save-services'), undefined);
}));
