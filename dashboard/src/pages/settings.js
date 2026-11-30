import { api } from '../services/api.js';
import { banner, checkbox, errorBanner, field, h, numberInput, select, textArea, textInput, toast, withBusy, clear, setChildren, loading } from '../components/ui.js';
import { shell } from '../components/shell.js';
import { trackSync } from '../components/tasks.js';

export async function renderSettings(ctx, root, guild) {
  const content = h('div', { class: 'stack' }, loading());
  root.append(shell({ me: ctx.me, guild, active: '/settings', content }));
  let cfg;
  const messages = h('div', {});
  try {
    cfg = (await api('GET', `/api/guilds/${guild.id}/shop`)).config;
  } catch (e) { setChildren(content, errorBanner(e)); return; }

  function methodEditor(m, i) {
    return h('div', { class: 'svc', 'data-method': i },
      h('div', { class: 'svc-head' }, h('h3', {}, m.label || 'Untitled method'),
        m.qr ? h('span', { class: 'pill ok' }, 'QR uploaded') : h('span', { class: 'pill mute' }, 'No QR'),
        checkbox('Enabled', m.enabled, (v) => { m.enabled = v; }),
        h('button', { class: 'btn small danger', onclick: () => { cfg.paymentMethods.splice(i, 1); draw(); } }, 'Delete')),
      h('div', { class: 'svc-body stack' },
        field('Name', textInput(m.label, (v) => { m.label = v; }, { maxlength: 60, 'data-role': 'method-label' })),
        field('Payment instructions', textArea(m.instructions, (v) => { m.instructions = v; }, { maxlength: 1000, 'data-role': 'method-instructions' }), 'Account name and number, or other steps. Shown in every order ticket.'),
        m.id ? h('p', { class: 'faint' }, 'The server owner adds or replaces the QR code with ', h('span', { class: 'mono' }, '/roshop-qr'), ' in Discord. Changing payment methods needs a fresh login.') : h('p', { class: 'faint' }, 'Save first, then add a QR code with /roshop-qr in Discord.')));
  }

  function draw() {
    const saveBtn = h('button', { class: 'btn accent', id: 'save-settings' }, 'Save settings');
    saveBtn.addEventListener('click', () => withBusy(saveBtn, async () => {
      clear(messages);
      try {
        const r = await api('PUT', `/api/guilds/${guild.id}/shop`, { config: cfg });
        cfg = r.config;
        messages.append(banner('info', r.panelUpdateQueued ? 'Saved. The bot is updating the published panel.' : 'Saved. The bot will pick up the changes shortly.'));
        if (r.panelStale) messages.append(banner('warn', 'The published panel was not updated because you do not have permission to publish it.'));
        toast('Settings saved');
        draw();
        trackSync(guild.id, r.syncTaskId); // shows the bot picking up the change; never blocks
      } catch (e) { setChildren(messages, errorBanner(e)); }
    }));
    setChildren(content, h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Settings'), h('p', { class: 'muted' }, 'Shop details, tickets and payment methods.'))),
      messages,
      h('div', { class: 'card stack' }, h('h2', {}, 'Shop'),
        field('Shop name', textInput(cfg.shopName, (v) => { cfg.shopName = v; }, { maxlength: 80, id: 'cfg-name' })),
        field('Description', textArea(cfg.description, (v) => { cfg.description = v; }, { maxlength: 500 }))),
      h('div', { class: 'card stack' }, h('h2', {}, 'Staff'),
        h('p', { class: 'muted' }, 'Which roles can use RoShop, and which ticket-staff roles handle orders, is chosen by the server owner on the Access page. Nobody can resolve their own order.'),
        guild.owner ? h('a', { class: 'btn small', href: `#/g/${guild.id}/access` }, 'Open Access') : null),
      h('div', { class: 'card stack' }, h('h2', {}, 'Tickets'),
        h('div', { class: 'form-grid' },
          field('Open tickets per customer', select([1, 2, 3, 4, 5].map((n) => [String(n), String(n)]), String(cfg.ticket.maxOpenPerUser), (v) => { cfg.ticket.maxOpenPerUser = Number(v); })),
          field('When an order is resolved', select([['delete', 'Delete the ticket channel'], ['lock', 'Keep the channel, locked']], cfg.ticket.closeAction, (v) => { cfg.ticket.closeAction = v; })),
          field('Wait before closing (seconds)', numberInput(cfg.ticket.closeDelaySeconds, (v) => { cfg.ticket.closeDelaySeconds = v ?? 0; }, { min: 0, max: 600 })))),
      h('h2', {}, 'Payment methods'),
      cfg.paymentMethods.length === 0 ? h('div', { class: 'card empty' }, 'No payment methods yet. Customers need at least one to know how to pay.') : cfg.paymentMethods.map(methodEditor),
      h('div', { class: 'row' }, h('button', { class: 'btn ghost', id: 'add-method', disabled: cfg.paymentMethods.length >= 10, onclick: () => { cfg.paymentMethods.push({ label: 'New method', instructions: '', enabled: true }); draw(); } }, 'Add payment method'), saveBtn));
  }
  draw();
}
