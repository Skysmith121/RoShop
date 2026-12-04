import { api } from '../services/api.js';
import { banner, checkbox, choiceDialog, errorBanner, field, h, numberInput, select, textArea, textInput, toast, withBusy, clear, setChildren, loading } from '../components/ui.js';
import { can, shell } from '../components/shell.js';
import { runQueued, trackSync } from '../components/tasks.js';

const TYPES = [['text', 'Text'], ['integer', 'Whole number'], ['decimal', 'Number (with decimals)'], ['roblox_username', 'Roblox username']];
const newField = () => ({ label: 'New field', type: 'text', required: false, style: 'short', placeholder: '' });
const newService = () => ({ name: 'New service', description: '', priceText: '', enabled: false, fields: [{ label: 'Roblox Username', type: 'roblox_username', required: true, style: 'short', placeholder: '' }] });
const move = (list, i, d) => { const j = i + d; if (j < 0 || j >= list.length) return; [list[i], list[j]] = [list[j], list[i]]; };

export async function renderPanel(ctx, root, guild) {
  const content = h('div', { class: 'stack' }, loading());
  root.append(shell({ me: ctx.me, guild, active: '/panel', content }));
  let cfg;
  let discord = null;
  let discordError = null;
  let channelId = '';
  let saved = ''; // the configuration as last saved or loaded: what "Discard" goes back to and what "unsaved" is measured against
  let addMenu = false; // the "Add service" choice (blank or from a template) is open
  const refs = {};
  const messages = h('div', {});
  // Which services and which order-form fields are expanded. Keyed by the object, so it survives redraws and re-ordering.
  // Fields start collapsed; a service starts expanded only when it is the only one.
  const openFields = new WeakSet();
  const openServices = new WeakSet();
  const openPositions = () => cfg.services.flatMap((s, si) => [openServices.has(s) ? `s:${si}` : null, ...(s.fields ?? []).map((f, fi) => (openFields.has(f) ? `f:${si}:${fi}` : null))]).filter(Boolean);
  // After a save the config is replaced by the server's copy (new objects): re-open what was open, by position.
  const replaceConfig = (next, { markSaved = true } = {}) => {
    const keys = openPositions(); cfg = next;
    if (markSaved) saved = JSON.stringify(cfg);
    for (const k of keys) {
      const [kind, si, fi] = k.split(':'); const svc = cfg.services[Number(si)];
      if (kind === 's' && svc) openServices.add(svc);
      else if (svc?.fields?.[Number(fi)]) openFields.add(svc.fields[Number(fi)]);
    }
  };

  try {
    // Both requests start together. The settings are required; the Discord channel list is optional, so its failure only turns publishing off.
    const discordAnswer = api('GET', `/api/guilds/${guild.id}/discord`).then((value) => ({ value }), (error) => ({ error })); // never rejects
    const shop = await api('GET', `/api/guilds/${guild.id}/shop`);
    cfg = shop.config;
    channelId = cfg.panel?.channelId ?? '';
    const answer = await discordAnswer;
    if (answer.error) discordError = answer.error; else discord = answer.value;
  } catch (e) { setChildren(content, errorBanner(e)); return; }

  saved = JSON.stringify(cfg);
  if (cfg.services.length === 1) openServices.add(cfg.services[0]);
  const showError = (e) => setChildren(messages, errorBanner(e));
  const canEdit = can(guild, 'settings.edit');
  const canPublish = can(guild, 'panel.publish');
  async function save() {
    clear(messages);
    const r = await api('PUT', `/api/guilds/${guild.id}/shop`, { config: cfg });
    replaceConfig({ ...r.config });
    const notes = [];
    if (r.panelStale) notes.push(banner('warn', 'Saved. The published panel was not updated because you do not have permission to publish it. Someone with that permission can update it.'));
    if (r.panelUpdateQueued) notes.push(banner('info', 'Saved. The bot is updating the published panel.'));
    else notes.push(banner('info', 'Saved. The bot will pick up the changes shortly.'));
    setChildren(messages, ...notes);
    toast('Saved');
    draw();
    trackSync(guild.id, r.syncTaskId);
  }

  // ---- unsaved changes: same idea as the Settings page. Edits only toggle the bar (a redraw would take focus away while typing).
  const dirty = () => JSON.stringify(cfg) !== saved;
  function touch() {
    if (!refs.bar) return;
    const changed = dirty();
    refs.bar.hidden = !changed;
    if (refs.publish) refs.publish.disabled = !discord || !canPublish || changed;
    if (refs.publishHint) refs.publishHint.hidden = !changed;
  }
  content.addEventListener('input', () => touch());
  content.addEventListener('change', () => touch());
  function discard() { replaceConfig(JSON.parse(saved), { markSaved: false }); addMenu = false; clear(messages); }

  /** The next free slot is simply "how many services there are, plus one" (slots are positions in the list, so there are no gaps), up to 10. */
  const nextFreeSlot = () => (cfg.services.length + 1 <= 10 ? cfg.services.length + 1 : null);
  async function startFromTemplate() {
    addMenu = false;
    if (dirty()) {
      // Templates reads the saved shop, so unsaved edits are settled first. "Stay" is the safe default.
      const choice = await choiceDialog({ title: 'You have unsaved changes', body: 'Templates use your saved services. Save your changes first, discard them, or stay here.', defaultId: 'stay',
        choices: [{ id: 'stay', label: 'Stay here' }, { id: 'save', label: 'Save and continue' }, { id: 'discard', label: 'Discard and continue', danger: true }] });
      if (choice === 'stay') { draw(); return; }
      if (choice === 'save') { try { await save(); } catch (e) { showError(e); return; } } else { discard(); draw(); }
    }
    const n = nextFreeSlot();
    location.hash = n ? `#/g/${guild.id}/templates?slot=${n}` : `#/g/${guild.id}/templates`;
  }

  /** Draft only: the template routes never contact the bot, and the service in the shop is not changed. A taken name gets "(2)", "(3)"... */
  async function saveAsTemplate(svc, btn) {
    await withBusy(btn, async () => {
      try {
        const name = (svc.name || '').trim().slice(0, 60) || 'Untitled service';
        const r = await api('POST', `/api/guilds/${guild.id}/templates`, { name, note: '', autoRename: true, service: { name: svc.name, description: svc.description, priceText: svc.priceText, fields: svc.fields } });
        toast(`Saved as "${r.template.name}"`);
        setChildren(messages, banner('info', r.renamed ? `Saved as the template "${r.template.name}". A template named "${name}" already existed, so this is a separate copy. Your shop and the bot were not changed.` : `Saved as the template "${r.template.name}". Your shop and the bot were not changed.`));
      } catch (e) { showError(e); }
    });
  }

  function fieldEditor(svc, f, i) {
    const numeric = f.type === 'integer' || f.type === 'decimal';
    const typeLabel = TYPES.find(([id]) => id === f.type)?.[1] ?? f.type;
    const title = h('span', { class: 'f-title' }, f.label || 'Untitled field');
    const meta = h('span', { class: 'f-meta' }, `${typeLabel} · ${f.required ? 'Required' : 'Optional'}`);
    const setMeta = () => { meta.textContent = `${typeLabel} · ${f.required ? 'Required' : 'Optional'}`; };
    // The summary row is always visible, so a field can be reordered or removed without opening it.
    return h('details', { class: 'fieldrow', 'data-field': i, open: openFields.has(f), ontoggle: (e) => { if (e.target.open) openFields.add(f); else openFields.delete(f); } },
      h('summary', {}, h('span', { class: 'f-name' }, title, meta),
        h('div', { class: 'actions' },
          h('button', { class: 'btn small ghost', title: 'Move up', onclick: () => { move(svc.fields, i, -1); draw(); } }, '↑'),
          h('button', { class: 'btn small ghost', title: 'Move down', onclick: () => { move(svc.fields, i, 1); draw(); } }, '↓'),
          h('button', { class: 'btn small danger', onclick: () => { svc.fields.splice(i, 1); draw(); }, disabled: svc.fields.length <= 1 }, 'Remove'))),
      h('div', { class: 'form-grid' },
        field('Label', textInput(f.label, (v) => { f.label = v; title.textContent = v || 'Untitled field'; }, { maxlength: 45, 'data-role': 'field-label' })),
        field('Type', select(TYPES, f.type, (v) => { f.type = v; if (v !== 'text') f.style = 'short'; draw(); })),
        f.type === 'text' ? field('Size', select([['short', 'One line'], ['paragraph', 'Paragraph']], f.style, (v) => { f.style = v; })) : null,
        field(numeric ? 'Minimum value' : 'Minimum length', numberInput(f.min, (v) => { if (v === undefined) delete f.min; else f.min = v; }, { min: 0 })),
        field(numeric ? 'Maximum value' : 'Maximum length', numberInput(f.max, (v) => { if (v === undefined) delete f.max; else f.max = v; }, { min: 0 })),
        field('Placeholder', textInput(f.placeholder, (v) => { f.placeholder = v; }, { maxlength: 100 }))),
      h('div', { class: 'row' }, checkbox('Customer must fill this in', f.required, (v) => { f.required = v; setMeta(); })));
  }

  function serviceEditor(svc, i) {
    const title = h('h3', {}, svc.name || 'Untitled service');
    // The header row is always visible, so a service can be enabled, reordered or deleted without opening it.
    return h('details', { class: 'svc', 'data-service': i, open: openServices.has(svc), ontoggle: (e) => { if (e.target.open) openServices.add(svc); else openServices.delete(svc); } },
      h('summary', { class: 'svc-head' }, h('span', { class: `pill slot-badge ${i < 10 ? 'ok' : 'mute'}`, 'data-role': 'slot-badge' }, i < 10 ? `Service ${i + 1}` : 'No template slot'), title,
        checkbox('Enabled', svc.enabled, (v) => { svc.enabled = v; draw(); }),
        h('button', { class: 'btn small ghost', title: 'Move up', onclick: () => { move(cfg.services, i, -1); draw(); } }, '↑'),
        h('button', { class: 'btn small ghost', title: 'Move down', onclick: () => { move(cfg.services, i, 1); draw(); } }, '↓'),
        h('button', { class: 'btn small danger', onclick: () => { cfg.services.splice(i, 1); draw(); } }, 'Delete')),
      h('div', { class: 'svc-body stack' },
        h('div', { class: 'form-grid' },
          field('Service name', textInput(svc.name, (v) => { svc.name = v; title.textContent = v || 'Untitled service'; }, { maxlength: 80, 'data-role': 'service-name' })),
          field('Price text', textInput(svc.priceText, (v) => { svc.priceText = v; }, { maxlength: 60, placeholder: '₱350 per 1,000 Robux' }), 'Shown to customers. Staff confirm the real price.')),
        field('Description', textArea(svc.description, (v) => { svc.description = v; }, { maxlength: 300 })),
        h('div', {}, h('h3', {}, 'Order form'), h('p', { class: 'faint' }, 'Up to 5 fields; Discord limits order forms to 5 inputs.'),
          svc.fields.map((f, j) => fieldEditor(svc, f, j)),
          h('div', { class: 'row' }, h('button', { class: 'btn small ghost', onclick: () => { const nf = newField(); openFields.add(nf); svc.fields.push(nf); draw(); }, disabled: svc.fields.length >= 5 }, 'Add field'))),
        canEdit ? h('div', { class: 'row svc-tpl' }, (() => { const b = h('button', { class: 'btn small ghost', type: 'button', 'data-action': 'save-as-template' }, 'Save as template'); b.addEventListener('click', () => saveAsTemplate(svc, b)); return b; })(), h('span', { class: 'faint' }, 'Draft only. Your shop and the bot are not changed.')) : null));
  }

  /** Read-only: In-Game Gifting is configured in Settings. It appears in Discord by itself and uses no service slot. */
  function giftingRow() {
    const ig = cfg.inGamePurchases ?? {}; const on = ig.enabled === true; const games = Array.isArray(ig.games) ? ig.games.length : 0;
    return h('div', { class: 'card stack gifting-row', 'data-role': 'gifting-summary' },
      h('div', { class: 'row between' }, h('strong', {}, 'In-Game Gifting'), h('span', { class: `pill ${on ? 'ok' : 'mute'}` }, on ? 'On' : 'Off')),
      h('p', { class: 'faint' }, on ? 'Customers see it in the Discord order menu. It does not use a service slot.' : 'Turned off, so customers do not see it. It does not use a service slot.'),
      h('div', { class: 'row between' }, h('span', { class: 'muted', 'data-role': 'gifting-games' }, `${games} of 25 games`),
        canEdit ? h('a', { class: 'btn small', href: `#/g/${guild.id}/settings` }, 'Open Settings') : h('span', { class: 'faint' }, 'Changed in Settings by people with the settings permission.')));
  }

  function preview() {
    const enabled = cfg.services.filter((s) => s.enabled);
    return h('div', { class: 'preview', 'aria-label': 'Panel preview' }, h('div', { class: 'embed' },
      h('h4', {}, cfg.shopName), cfg.description ? h('div', {}, cfg.description) : null,
      enabled.length === 0 ? h('div', { class: 'f' }, h('b', {}, 'No services available')) : enabled.map((s) => h('div', { class: 'f' }, h('b', {}, s.name), s.description, s.priceText ? h('b', {}, s.priceText) : null)),
      enabled.length ? h('span', { class: 'fake-btn' }, enabled.length === 1 ? 'Order Here' : 'Choose a service ▾') : null));
  }

  function draw() {
    const channels = discord?.channels ?? [];
    const chSel = discord ? select([['', 'Choose a channel…'], ...channels.map((c) => [c.id, `#${c.name}`])], channelId, (v) => { channelId = v; }, { id: 'panel-channel' }) : null;
    const saveBtn = h('button', { class: 'btn accent', id: 'save-services' }, 'Save changes');
    saveBtn.addEventListener('click', () => withBusy(saveBtn, () => save().catch(showError)));
    const discardBtn = h('button', { class: 'btn ghost', id: 'discard-services', type: 'button' }, 'Discard');
    discardBtn.addEventListener('click', () => { discard(); toast('Changes discarded'); draw(); });
    const pubBtn = h('button', { class: 'btn accent', id: 'publish-panel', disabled: !discord || !canPublish || dirty() }, cfg.panel ? 'Update panel' : 'Publish panel');
    pubBtn.addEventListener('click', () => withBusy(pubBtn, async () => {
      clear(messages);
      try {
        const task = await runQueued({ guildId: guild.id, box: messages, working: 'Publishing the panel.', start: () => api('POST', `/api/guilds/${guild.id}/panel/publish`, { channelId }) });
        if (!task) return;
        replaceConfig((await api('GET', `/api/guilds/${guild.id}/shop`)).config);
        toast('Panel published');
        draw();
      } catch (e) { showError(e); }
    }));
    const publishHint = h('span', { class: 'faint', hidden: !dirty() }, 'Save your changes first.');
    const bar = canEdit ? h('div', { class: 'action-bar panel-savebar', hidden: !dirty(), role: 'region', 'aria-label': 'Unsaved changes' }, h('span', { class: 'bar-hint', role: 'status' }, 'You have unsaved changes.'), discardBtn, saveBtn) : null;
    Object.assign(refs, { bar, publish: pubBtn, publishHint });
    const addBtn = h('button', { class: 'btn ghost', id: 'add-service', type: 'button', 'aria-expanded': String(addMenu), disabled: cfg.services.length >= 25 }, 'Add service');
    addBtn.addEventListener('click', () => { addMenu = !addMenu; draw(); });
    const addChoices = addMenu ? h('div', { class: 'row add-choices', role: 'group', 'aria-label': 'How do you want to add it?' },
      h('button', { class: 'btn small', id: 'add-blank', type: 'button', onclick: () => { addMenu = false; const ns = newService(); openServices.add(ns); ns.fields.forEach((f) => openFields.add(f)); cfg.services.push(ns); draw(); } }, 'Blank service'),
      h('button', { class: 'btn small accent', id: 'add-from-template', type: 'button', onclick: startFromTemplate }, 'Start from a template')) : null;
    setChildren(content, h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Shop panel'), h('p', { class: 'muted' }, 'What customers see in Discord, and the services they can order.'))),
      messages,
      discordError ? banner('warn', `Publishing is unavailable: ${discordError.message}`) : null,
      !canEdit ? banner('info', 'You can publish the panel, but only people with the settings permission can change the services.') : null,
      h('div', { class: 'card stack' }, h('h2', {}, 'Publish'),
        h('div', { class: 'form-grid' }, discord ? field('Panel channel', chSel, cfg.panel ? 'Publishing again updates the existing panel message.' : 'The channel where customers will see the order button.') : null),
        h('div', { class: 'row' }, pubBtn, cfg.panel ? h('span', { class: 'pill ok' }, 'Published') : h('span', { class: 'pill mute' }, 'Not published'), publishHint)),
      h('h2', {}, 'Services'),
      h('p', { class: 'faint' }, 'Saving sends your changes to the bot.'),
      giftingRow(),
      cfg.services.length > 10 ? banner('info', 'Templates cover Services 1 to 10. Services 11 and above are not available as template slots.') : null,
      cfg.services.length === 0 ? h('div', { class: 'card empty' }, 'No services yet. Add one so customers have something to order.') : cfg.services.map(serviceEditor),
      h('div', { class: 'row' }, addBtn), addChoices,
      h('h2', {}, 'Preview'), preview(),
      bar);
  }
  draw();
}
