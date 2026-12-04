// Shop Templates: browse ready-made templates, change them, save your own, preview, and apply one to a single Shop Panel slot.
// Everything except "Apply" only talks to the template routes, which never reach the bot. Apply is one request that changes
// one slot and queues one sync.
import { api } from '../services/api.js';
import { banner, checkbox, confirmDialog, errorBanner, field, h, numberInput, select, textArea, textInput, toast, withBusy, clear, setChildren, loading } from '../components/ui.js';
import { shell } from '../components/shell.js';
import { trackSync } from '../components/tasks.js';

const TYPES = [['text', 'Text'], ['integer', 'Whole number'], ['decimal', 'Number (with decimals)'], ['roblox_username', 'Roblox username']];
const typeLabel = (t) => TYPES.find(([id]) => id === t)?.[1] ?? t;
const clone = (v) => JSON.parse(JSON.stringify(v));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const blankService = () => ({ name: 'New service', description: '', priceText: '', fields: [{ label: 'Roblox Username', type: 'roblox_username', required: true, style: 'short', placeholder: '' }] });
const copyName = (name) => `Copy of ${name}`.slice(0, 60);
const move = (list, i, d) => { const j = i + d; if (j < 0 || j >= list.length) return; [list[i], list[j]] = [list[j], list[i]]; };

/** What customers will see: the panel entry, and the order form that opens when they pick it. */
function servicePreview(svc) {
  return h('div', { class: 'tpl-preview stack' },
    h('div', {}, h('p', { class: 'faint' }, 'In the shop panel'),
      h('div', { class: 'preview', 'aria-label': 'Panel preview' }, h('div', { class: 'embed' },
        h('div', { class: 'f' }, h('b', {}, svc.name || 'Untitled service'), svc.description || null, svc.priceText ? h('b', {}, svc.priceText) : null), h('span', { class: 'fake-btn' }, 'Order Here')))),
    h('div', {}, h('p', { class: 'faint' }, 'Order form'),
      h('div', { class: 'preview', 'aria-label': 'Order form preview' }, h('div', { class: 'embed' }, h('h4', {}, svc.name || 'Untitled service'),
        svc.fields.map((f) => h('div', { class: 'f' }, h('b', {}, `${f.label || 'Untitled field'}${f.required ? ' *' : ''}`), h('span', { class: 'preview-text placeholder' }, [typeLabel(f.type), f.placeholder].filter(Boolean).join(' · ')))))))); 
}

export async function renderTemplates(ctx, root, guild) {
  const content = h('div', { class: 'stack' }, loading());
  root.append(shell({ me: ctx.me, guild, active: '/templates', content }));
  const base = `/api/guilds/${guild.id}/templates`;
  let data;
  try { data = await api('GET', base); } catch (e) { setChildren(content, errorBanner(e)); return; }

  const messages = h('div', {});
  const showError = (e) => setChildren(messages, errorBanner(e));
  const previews = new Set(); // templates whose preview is open while browsing
  let editor = null; // null while browsing
  const previewHost = h('div', {});
  const firstReady = () => data.slots.find((s) => !s.id && s.ready)?.slot ?? null;
  // The Shop panel page can open this page with #/g/<id>/templates?slot=N. It is only a hint: it counts only if the server's own
  // slot list says that slot can be used right now (an occupied slot, or the next free one). Otherwise the first free slot is used.
  const hintedSlot = () => {
    try {
      const n = Number(new URLSearchParams(location.hash.split('?')[1] ?? '').get('slot'));
      const s = Number.isInteger(n) ? data.slots.find((x) => x.slot === n) : null;
      return s && (s.id || s.ready) ? s.slot : null;
    } catch { return null; }
  };
  const defaultSlot = () => hintedSlot() ?? firstReady();
  const slotInfo = () => data.slots.find((s) => s.slot === editor?.slot) ?? null;
  const serviceBody = () => ({ name: editor.service.name, description: editor.service.description, priceText: editor.service.priceText, fields: editor.service.fields });
  const snapshot = () => JSON.stringify([editor.name, editor.note, editor.service]);
  const isDirty = () => editor && snapshot() !== editor.snapshot;
  const enabledValue = () => { const s = slotInfo(); return editor.enable ?? (s?.id ? s.enabled : false); };

  // ------------------------------------------------------------------ saved templates (never reach the bot)
  async function create(body, { autoRename = false } = {}) { const r = await api('POST', base, autoRename ? { ...body, autoRename: true } : body); data.custom.push(r.template); return r.template; }

  function openEditor(t, kind) {
    editor = { kind, templateId: kind === 'custom' ? t.id : null, name: t ? t.name : 'My template', note: t?.note ?? '', service: clone(t ? t.service : blankService()), slot: defaultSlot(), enable: null, snapshot: '' };
    editor.snapshot = snapshot();
    clear(messages); drawEditor(); window.scrollTo?.(0, 0);
  }
  async function closeEditor() {
    if (isDirty() && !(await confirmDialog({ title: 'Discard your changes?', body: 'The changes you made to this template have not been saved.', confirmLabel: 'Discard', danger: true }))) return;
    editor = null; drawBrowse();
  }

  // ------------------------------------------------------------------ browse
  function templateCard(t) {
    const open = previews.has(t.id);
    const btn = (label, onClick, cls = 'ghost', attrs = {}) => { const b = h('button', { class: `btn small ${cls}`, type: 'button', ...attrs }, label); b.addEventListener('click', () => onClick(b)); return b; };
    const dup = (b) => withBusy(b, async () => { try { const made = await create({ name: copyName(t.name), note: t.note, service: t.service }, { autoRename: true }); toast(`Saved as "${made.name}"`); drawBrowse(); } catch (e) { showError(e); } });
    return h('div', { class: 'card tpl-card stack', 'data-template': t.id },
      h('div', { class: 'tpl-head' }, h('h3', {}, t.name), h('span', { class: `pill ${t.builtIn ? 'mute' : 'ok'}` }, t.builtIn ? 'Ready-made' : 'Mine')),
      t.note ? h('p', { class: 'muted' }, t.note) : null,
      h('p', { class: 'faint' }, `Order form: ${plural(t.service.fields.length, 'field')}`),
      open ? servicePreview(t.service) : null,
      h('div', { class: 'row' },
        btn('Use', () => openEditor(t, t.builtIn ? 'builtin' : 'custom-use'), 'accent', { 'data-action': 'use' }),
        btn(open ? 'Hide preview' : 'Preview', () => { if (open) previews.delete(t.id); else previews.add(t.id); drawBrowse(); }, 'ghost', { 'data-action': 'preview' }),
        t.builtIn ? btn('Save a copy', dup, 'ghost', { 'data-action': 'duplicate' }) : [
          btn('Edit', () => openEditor(t, 'custom'), 'ghost', { 'data-action': 'edit' }),
          btn('Duplicate', dup, 'ghost', { 'data-action': 'duplicate' }),
          btn('Delete', async (b) => {
            if (!(await confirmDialog({ title: `Delete "${t.name}"?`, body: 'This only removes the saved template. Services already using it are not changed.', confirmLabel: 'Delete', danger: true }))) return;
            await withBusy(b, async () => { try { await api('DELETE', `${base}/${t.id}`); data.custom = data.custom.filter((x) => x.id !== t.id); previews.delete(t.id); toast('Template deleted'); drawBrowse(); } catch (e) { showError(e); } });
          }, 'danger', { 'data-action': 'delete' })]));
  }

  function drawBrowse() {
    const newBtn = h('button', { class: 'btn accent', type: 'button', id: 'new-template', disabled: data.custom.length >= data.limits.templates }, 'New template');
    newBtn.addEventListener('click', () => openEditor(null, 'new'));
    setChildren(content,
      hintedSlot() ? banner('info', `Choose a template for Service ${hintedSlot()}. You can change the slot before applying.`) : null,
      h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Shop templates'), h('p', { class: 'muted' }, 'Start from a ready-made service or from your own. Templates are drafts: nothing is sent to the bot until you apply one to a service.'))),
      messages,
      h('h2', {}, 'Ready-made templates'),
      h('div', { class: 'tpl-grid', id: 'builtin-templates' }, data.builtIn.map(templateCard)),
      h('div', { class: 'row between' }, h('h2', {}, 'My templates'), newBtn),
      data.custom.length === 0 ? h('div', { class: 'card empty' }, 'You have no saved templates yet. Use a ready-made one and choose "Save as my template", or create a new one.') : h('div', { class: 'tpl-grid', id: 'my-templates' }, data.custom.map(templateCard)));
  }

  // ------------------------------------------------------------------ editor
  function fieldBlock(f, i) {
    const svc = editor.service; const numeric = f.type === 'integer' || f.type === 'decimal';
    const touch = () => setChildren(previewHost, servicePreview(svc));
    return h('div', { class: 'tpl-field stack', 'data-field': i },
      h('div', { class: 'row between' }, h('strong', {}, `Field ${i + 1}`), h('div', { class: 'row tight' },
        h('button', { class: 'btn small ghost', type: 'button', title: 'Move up', onclick: () => { move(svc.fields, i, -1); drawEditor(); } }, '↑'),
        h('button', { class: 'btn small ghost', type: 'button', title: 'Move down', onclick: () => { move(svc.fields, i, 1); drawEditor(); } }, '↓'),
        h('button', { class: 'btn small danger', type: 'button', disabled: svc.fields.length <= 1, onclick: () => { svc.fields.splice(i, 1); drawEditor(); } }, 'Remove'))),
      h('div', { class: 'form-grid' },
        field('Label', textInput(f.label, (v) => { f.label = v; touch(); }, { maxlength: 45, 'data-role': 'field-label' })),
        field('Type', select(TYPES, f.type, (v) => { f.type = v; if (v !== 'text') f.style = 'short'; drawEditor(); })),
        f.type === 'text' ? field('Size', select([['short', 'One line'], ['paragraph', 'Paragraph']], f.style, (v) => { f.style = v; })) : null,
        field(numeric ? 'Minimum value' : 'Minimum length', numberInput(f.min, (v) => { if (v === undefined) delete f.min; else f.min = v; }, { min: 0 })),
        field(numeric ? 'Maximum value' : 'Maximum length', numberInput(f.max, (v) => { if (v === undefined) delete f.max; else f.max = v; }, { min: 0 })),
        field('Placeholder', textInput(f.placeholder, (v) => { f.placeholder = v; touch(); }, { maxlength: 100 }))),
      checkbox('Customer must fill this in', f.required, (v) => { f.required = v; touch(); }));
  }

  async function saveTemplate(btn, asNew) {
    await withBusy(btn, async () => {
      clear(messages);
      try {
        const body = { name: editor.name, note: editor.note, service: serviceBody() };
        const editing = !asNew && editor.templateId;
        const saved = editing ? (await api('PUT', `${base}/${editor.templateId}`, body)).template : await create(body);
        if (editing) data.custom = data.custom.map((t) => (t.id === saved.id ? saved : t));
        editor.templateId = saved.id; editor.kind = 'custom'; editor.snapshot = snapshot();
        toast('Template saved'); setChildren(messages, banner('info', 'Template saved. This did not change your shop or contact the bot.')); drawEditor();
      } catch (e) { showError(e); }
    });
  }

  async function apply(btn) {
    const s = slotInfo(); if (!s) return;
    if (s.id && !(await confirmDialog({ title: `Replace Service ${s.slot}?`, body: `"${s.name}" will be replaced by "${editor.service.name}". Its description, price and order form are overwritten. Your other services are not changed.`, confirmLabel: `Replace Service ${s.slot}`, danger: true }))) return;
    await withBusy(btn, async () => {
      clear(messages);
      try {
        const r = await api('POST', `${base}/apply`, { service: serviceBody(), slot: s.slot, expectedServiceId: s.id, confirmReplace: Boolean(s.id), enabled: enabledValue() });
        data.slots = r.slots; data.custom = r.custom; editor.enable = null;
        const notes = [banner('info', `Applied to Service ${s.slot}. The bot will pick up the change shortly.`)];
        if (r.panelUpdateQueued) notes.push(banner('info', 'The bot is also updating the published panel.'));
        if (r.panelStale) notes.push(banner('warn', 'The published panel was not updated because you do not have permission to publish it.'));
        setChildren(messages, notes); toast(`Applied to Service ${s.slot}`); drawEditor(); trackSync(guild.id, r.syncTaskId);
      } catch (e) {
        showError(e);
        if (['slot_changed', 'config_changed', 'slot_not_ready'].includes(e.code)) { try { data = { ...data, ...(await api('GET', base)) }; if (!slotInfo()?.id && !slotInfo()?.ready) editor.slot = firstReady(); drawEditor(); } catch { /* the error above stays */ } }
      }
    });
  }

  function slotPicker() {
    const ready = firstReady();
    return h('div', { class: 'slot-grid', role: 'radiogroup', 'aria-label': 'Shop panel service slot' }, data.slots.map((s) => {
      const blocked = !s.id && !s.ready; const on = editor.slot === s.slot;
      return h('button', { class: `slot ${on ? 'is-on' : ''}`, type: 'button', role: 'radio', 'aria-checked': String(on), 'data-slot': s.slot, disabled: blocked, onclick: () => { editor.slot = s.slot; editor.enable = null; drawEditor(); } },
        h('b', {}, `Service ${s.slot}`),
        h('span', { class: 'faint' }, s.id ? s.name : blocked ? `Fill Service ${ready ?? '…'} first` : 'Empty'),
        s.id ? h('span', { class: `pill ${s.enabled ? 'ok' : 'mute'}` }, s.enabled ? 'On' : 'Off') : null);
    }));
  }

  function drawEditor() {
    const svc = editor.service; const s = slotInfo();
    const title = { builtin: 'Use a ready-made template', 'custom-use': 'Use your template', custom: 'Edit template', new: 'New template' }[editor.kind];
    const saveBtn = h('button', { class: 'btn', type: 'button', id: 'save-template' }, editor.templateId ? 'Save changes to template' : 'Save as my template');
    saveBtn.addEventListener('click', () => saveTemplate(saveBtn, false));
    const saveNewBtn = editor.templateId ? h('button', { class: 'btn ghost', type: 'button', id: 'save-template-new' }, 'Save as a new template') : null;
    saveNewBtn?.addEventListener('click', () => saveTemplate(saveNewBtn, true));
    const applyBtn = h('button', { class: 'btn accent lg', type: 'button', id: 'apply-template', disabled: !s }, !s ? 'Choose a service slot' : s.id ? `Replace Service ${s.slot}…` : `Add as Service ${s.slot}`);
    applyBtn.addEventListener('click', () => apply(applyBtn));
    const back = h('button', { class: 'btn ghost', type: 'button', id: 'back-to-templates' }, '← All templates'); back.addEventListener('click', closeEditor);
    setChildren(previewHost, servicePreview(svc));
    setChildren(content,
      h('div', { class: 'row' }, back),
      h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, title), h('p', { class: 'muted' }, 'Change anything you like. Your changes only go live when you apply them to a service below.'))),
      messages,
      h('div', { class: 'card stack' }, h('h2', {}, 'Template'),
        h('div', { class: 'form-grid' },
          field('Template name', textInput(editor.name, (v) => { editor.name = v; }, { maxlength: 60, id: 'template-name' }), 'Only used to find it in your list.'),
          field('Note (optional)', textInput(editor.note, (v) => { editor.note = v; }, { maxlength: 200, id: 'template-note' }))),
        h('div', { class: 'row' }, saveBtn, saveNewBtn), h('p', { class: 'faint' }, 'Saving a template never changes your shop or contacts the bot.')),
      h('div', { class: 'card stack' }, h('h2', {}, 'Service'),
        h('div', { class: 'form-grid' },
          field('Service name', textInput(svc.name, (v) => { svc.name = v; setChildren(previewHost, servicePreview(svc)); }, { maxlength: 80, id: 'service-name' })),
          field('Price text', textInput(svc.priceText, (v) => { svc.priceText = v; setChildren(previewHost, servicePreview(svc)); }, { maxlength: 60, placeholder: '₱350 per 1,000 Robux', id: 'service-price' }), 'Shown to customers. Staff confirm the real price.')),
        field('Description', textArea(svc.description, (v) => { svc.description = v; setChildren(previewHost, servicePreview(svc)); }, { maxlength: 300, id: 'service-description' })),
        h('h3', {}, 'Order form'), h('p', { class: 'faint' }, 'Up to 5 fields; Discord limits order forms to 5 inputs.'),
        svc.fields.map(fieldBlock),
        h('div', { class: 'row' }, h('button', { class: 'btn small ghost', type: 'button', id: 'add-field', disabled: svc.fields.length >= 5, onclick: () => { svc.fields.push({ label: 'New field', type: 'text', required: false, style: 'short', placeholder: '' }); drawEditor(); } }, 'Add field'))),
      h('div', { class: 'card stack' }, h('h2', {}, 'Preview'), previewHost),
      h('div', { class: 'card stack' }, h('h2', {}, 'Apply to a Shop Panel service'),
        h('p', { class: 'muted' }, 'Pick the service this should become. Only that service changes.'),
        slotPicker(),
        s ? checkbox('Show this service to customers', enabledValue(), (v) => { editor.enable = v; }) : null,
        s?.id ? banner('warn', `Service ${s.slot} ("${s.name}") is in use. Applying replaces it, and you will be asked to confirm.`) : null,
        h('div', { class: 'row' }, applyBtn),
        h('p', { class: 'faint' }, 'Applying saves your shop and sends a single update to the bot. If it cannot be sent, your current services stay as they are.')));
  }

  drawBrowse();
}
