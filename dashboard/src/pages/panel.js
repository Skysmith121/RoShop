import { api } from '../services/api.js';
import { banner, checkbox, errorBanner, field, h, numberInput, select, textArea, textInput, toast, withBusy, clear, setChildren, loading } from '../components/ui.js';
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
  const messages = h('div', {});
  // Which services and which order-form fields are expanded. Keyed by the object, so it survives redraws and re-ordering.
  // Fields start collapsed; a service starts expanded only when it is the only one.
  const openFields = new WeakSet();
  const openServices = new WeakSet();
  const openPositions = () => cfg.services.flatMap((s, si) => [openServices.has(s) ? `s:${si}` : null, ...(s.fields ?? []).map((f, fi) => (openFields.has(f) ? `f:${si}:${fi}` : null))]).filter(Boolean);
  // After a save the config is replaced by the server's copy (new objects): re-open what was open, by position.
  const replaceConfig = (next) => {
    const keys = openPositions(); cfg = next;
    for (const k of keys) {
      const [kind, si, fi] = k.split(':'); const svc = cfg.services[Number(si)];
      if (kind === 's' && svc) openServices.add(svc);
      else if (svc?.fields?.[Number(fi)]) openFields.add(svc.fields[Number(fi)]);
    }
  };

  try {
    const shop = await api('GET', `/api/guilds/${guild.id}/shop`);
    cfg = shop.config;
    channelId = cfg.panel?.channelId ?? '';
    try { discord = await api('GET', `/api/guilds/${guild.id}/discord`); } catch (e) { discordError = e; }
  } catch (e) { setChildren(content, errorBanner(e)); return; }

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
      h('summary', { class: 'svc-head' }, title,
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
          h('div', { class: 'row' }, h('button', { class: 'btn small ghost', onclick: () => { const nf = newField(); openFields.add(nf); svc.fields.push(nf); draw(); }, disabled: svc.fields.length >= 5 }, 'Add field')))));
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
    const saveBtn = h('button', { class: 'btn', id: 'save-services', disabled: !canEdit }, 'Save changes');
    saveBtn.addEventListener('click', () => withBusy(saveBtn, () => save().catch(showError)));
    const pubBtn = h('button', { class: 'btn accent', id: 'publish-panel', disabled: !discord || !canPublish }, cfg.panel ? (canEdit ? 'Save and update panel' : 'Update panel') : (canEdit ? 'Save and publish panel' : 'Publish panel'));
    pubBtn.addEventListener('click', () => withBusy(pubBtn, async () => {
      clear(messages);
      try {
        if (canEdit) { const saved = await api('PUT', `/api/guilds/${guild.id}/shop`, { config: cfg }); replaceConfig({ ...saved.config }); }
        const task = await runQueued({ guildId: guild.id, box: messages, working: 'Publishing the panel.', start: () => api('POST', `/api/guilds/${guild.id}/panel/publish`, { channelId }) });
        if (!task) return;
        replaceConfig((await api('GET', `/api/guilds/${guild.id}/shop`)).config);
        toast('Panel published');
        draw();
      } catch (e) { showError(e); }
    }));
    setChildren(content, h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Shop panel'), h('p', { class: 'muted' }, 'What customers see in Discord, and the services they can order.'))),
      messages,
      discordError ? banner('warn', `Publishing is unavailable: ${discordError.message}`) : null,
      !canEdit ? banner('info', 'You can publish the panel, but only people with the settings permission can change the services.') : null,
      h('div', { class: 'card stack' }, h('h2', {}, 'Publish'),
        h('div', { class: 'form-grid' }, discord ? field('Panel channel', chSel, cfg.panel ? 'Publishing again updates the existing panel message.' : 'The channel where customers will see the order button.') : null),
        h('div', { class: 'row' }, pubBtn, cfg.panel ? h('span', { class: 'pill ok' }, 'Published') : h('span', { class: 'pill mute' }, 'Not published'))),
      h('h2', {}, 'Services'),
      cfg.services.length === 0 ? h('div', { class: 'card empty' }, 'No services yet. Add one so customers have something to order.') : cfg.services.map(serviceEditor),
      h('div', { class: 'row' }, h('button', { class: 'btn ghost', id: 'add-service', disabled: cfg.services.length >= 25, onclick: () => { const ns = newService(); openServices.add(ns); ns.fields.forEach((f) => openFields.add(f)); cfg.services.push(ns); draw(); } }, 'Add service'), saveBtn),
      h('h2', {}, 'Preview'), preview());
  }
  draw();
}
