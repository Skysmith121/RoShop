import { api } from '../services/api.js';
import { banner, checkbox, errorBanner, field, h, numberInput, select, textArea, textInput, toast, withBusy, clear, setChildren, loading } from '../components/ui.js';
import { shell } from '../components/shell.js';
import { trackSync } from '../components/tasks.js';

// What a shop that has never saved these settings starts with (the Worker applies the same defaults).
const IN_GAME_DEFAULTS = { enabled: false, pricePerRobux: 0, showRegionalPricingDisclaimer: true, requireStaffPriceConfirmation: true };
const withDefaults = (config) => ({ ...config, inGamePurchases: { ...IN_GAME_DEFAULTS, ...(config.inGamePurchases ?? {}) } });

export async function renderSettings(ctx, root, guild) {
  const content = h('div', { class: 'stack' }, loading());
  root.append(shell({ me: ctx.me, guild, active: '/settings', content }));
  let cfg;
  let saved; // the last saved copy as text, to know whether anything changed and what Discard Changes goes back to
  const messages = h('div', {});
  const openCards = new Set(['shop']); // which category cards are expanded; kept across redraws
  try {
    cfg = withDefaults((await api('GET', `/api/guilds/${guild.id}/shop`)).config);
    saved = JSON.stringify(cfg);
  } catch (e) { setChildren(content, errorBanner(e)); return; }

  function methodEditor(m, i) {
    return h('div', { class: 'svc', 'data-method': i },
      h('div', { class: 'svc-head' }, h('h3', {}, m.label || 'Untitled method'),
        m.qr ? h('span', { class: 'pill ok' }, 'QR uploaded') : h('span', { class: 'pill mute' }, 'No QR'),
        checkbox('Enabled', m.enabled, (v) => { m.enabled = v; touch(); }),
        h('button', { class: 'btn small danger', onclick: () => { cfg.paymentMethods.splice(i, 1); draw(); } }, 'Delete')),
      h('div', { class: 'svc-body stack' },
        field('Name', textInput(m.label, (v) => { m.label = v; touch(); }, { maxlength: 60, 'data-role': 'method-label' })),
        field('Payment instructions', textArea(m.instructions, (v) => { m.instructions = v; touch(); }, { maxlength: 1000, 'data-role': 'method-instructions' }), 'Account name and number, or other steps. Shown in every order ticket.'),
        m.id ? h('p', { class: 'faint' }, 'The server owner adds or replaces the QR code with ', h('span', { class: 'mono' }, '/roshop-qr'), ' in Discord. Changing payment methods needs a fresh login.') : h('p', { class: 'faint' }, 'Save first, then add a QR code with /roshop-qr in Discord.')));
  }

  /** One collapsible category card. The header always shows; the body opens and closes. */
  function card(key, title, blurb, ...body) {
    return h('details', { class: 'set-card', 'data-card': key, open: openCards.has(key), ontoggle: (e) => { if (e.target.open) openCards.add(key); else openCards.delete(key); } },
      h('summary', {}, h('h2', { class: 'set-title' }, title), h('span', { class: 'set-blurb' }, blurb)),
      h('div', { class: 'set-body' }, ...body));
  }

  function inGameCard() {
    const ig = cfg.inGamePurchases;
    const edit = (fn) => (v) => { fn(v); touch(); };
    return h('details', { class: 'set-card', 'data-card': 'in-game', open: openCards.has('in-game'), ontoggle: (e) => { if (e.target.open) openCards.add('in-game'); else openCards.delete('in-game'); } },
      h('summary', {}, h('h2', { class: 'set-title' }, 'In-Game Purchases'), h('span', { class: 'set-blurb' }, 'Show customers a price estimate for gamepass orders.'),
        h('span', { class: `pill ${ig.enabled ? 'ok' : 'mute'}` }, ig.enabled ? 'On' : 'Off')),
      h('div', { class: 'set-body' },
        checkbox('Enable in-game purchases', ig.enabled, (v) => { ig.enabled = v; touch(); draw(); }),
        h('section', { class: `stack ${ig.enabled ? '' : 'dim'}`, 'data-section': 'calculator' },
          h('h3', {}, 'Gamepass Price Calculator'),
          field('Price per Robux', h('div', { class: 'affix' }, h('span', { class: 'affix-pre' }, '₱'),
            numberInput(ig.pricePerRobux, edit((v) => { ig.pricePerRobux = v ?? 0; }), { min: 0, step: 'any', inputmode: 'decimal', id: 'cfg-rate' }), h('span', { class: 'affix-post' }, '/ R$')),
          'For example ₱0.45 per R$. Any rate that is 0 or more. Estimates are rounded to whole pesos. With a rate of 0, tickets say the price will be confirmed by staff.'),
          checkbox('Show Regional Pricing Disclaimer', ig.showRegionalPricingDisclaimer, edit((v) => { ig.showRegionalPricingDisclaimer = v; })),
          h('p', { class: 'faint' }, 'Inform customers that prices may vary based on their region.'),
          checkbox('Require Staff Price Confirmation', ig.requireStaffPriceConfirmation, edit((v) => { ig.requireStaffPriceConfirmation = v; })),
          h('p', { class: 'faint' }, 'Staff must confirm the final price before processing the order.'),
          banner('info', [h('strong', {}, 'About Roblox Dynamic Regional Pricing. '), 'Roblox can show different Robux prices to buyers in different regions, so a price calculated from your rate is only an estimate. Staff confirm the final price before the order is processed.']))));
  }

  const refs = {};
  const dirty = () => JSON.stringify(cfg) !== saved;
  /** Called after every edit: keeps the action bar honest without redrawing (a redraw would take focus away while typing). */
  function touch() {
    if (!refs.discard) return;
    const changed = dirty();
    refs.discard.disabled = !changed;
    refs.hint.textContent = changed ? 'You have unsaved changes.' : 'All changes saved.';
  }

  function draw() {
    const saveBtn = h('button', { class: 'btn accent', id: 'save-settings' }, 'Save Settings');
    saveBtn.addEventListener('click', () => withBusy(saveBtn, async () => {
      clear(messages);
      try {
        const r = await api('PUT', `/api/guilds/${guild.id}/shop`, { config: cfg });
        cfg = withDefaults(r.config);
        saved = JSON.stringify(cfg);
        messages.append(banner('info', r.panelUpdateQueued ? 'Saved. The bot is updating the published panel.' : 'Saved. The bot will pick up the changes shortly.'));
        if (r.panelStale) messages.append(banner('warn', 'The published panel was not updated because you do not have permission to publish it.'));
        toast('Settings saved');
        draw();
        trackSync(guild.id, r.syncTaskId); // shows the bot picking up the change; never blocks
      } catch (e) { setChildren(messages, errorBanner(e)); }
    }));
    const discardBtn = h('button', { class: 'btn ghost', id: 'discard-settings', disabled: !dirty() }, 'Discard Changes');
    discardBtn.addEventListener('click', () => {
      cfg = JSON.parse(saved);
      clear(messages);
      toast('Changes discarded');
      draw();
    });
    const hint = h('span', { class: 'bar-hint', role: 'status' }, dirty() ? 'You have unsaved changes.' : 'All changes saved.');
    Object.assign(refs, { discard: discardBtn, hint });
    const edit = (fn) => (v) => { fn(v); touch(); };

    setChildren(content, h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Settings'), h('p', { class: 'muted' }, 'Shop details, staff, tickets, in-game purchases and payment methods.'))),
      messages,
      card('shop', 'Shop', 'Your shop name and description.',
        field('Shop name', textInput(cfg.shopName, edit((v) => { cfg.shopName = v; }), { maxlength: 80, id: 'cfg-name' })),
        field('Description', textArea(cfg.description, edit((v) => { cfg.description = v; }), { maxlength: 500 }))),
      card('staff', 'Staff', 'Who can use RoShop and handle orders.',
        h('p', { class: 'muted' }, 'Which roles can use RoShop, and which ticket-staff roles handle orders, is chosen by the server owner on the Access page. Nobody can resolve their own order.'),
        guild.owner ? h('a', { class: 'btn small', href: `#/g/${guild.id}/access` }, 'Open Access') : null),
      card('tickets', 'Tickets', 'How many orders a customer can have open, and what happens when one finishes.',
        h('div', { class: 'form-grid' },
          field('Open tickets per customer', select([1, 2, 3, 4, 5].map((n) => [String(n), String(n)]), String(cfg.ticket.maxOpenPerUser), edit((v) => { cfg.ticket.maxOpenPerUser = Number(v); }))),
          field('When an order is resolved', select([['delete', 'Delete the ticket channel'], ['lock', 'Keep the channel, locked']], cfg.ticket.closeAction, edit((v) => { cfg.ticket.closeAction = v; }))),
          field('Wait before closing (seconds)', numberInput(cfg.ticket.closeDelaySeconds, edit((v) => { cfg.ticket.closeDelaySeconds = v ?? 0; }), { min: 0, max: 600 })))),
      inGameCard(),
      card('payments', 'Payment Methods', `${cfg.paymentMethods.length} of 10 set up. Shown in every order ticket.`,
        cfg.paymentMethods.length === 0 ? h('div', { class: 'empty' }, 'No payment methods yet. Customers need at least one to know how to pay.') : cfg.paymentMethods.map(methodEditor),
        h('div', { class: 'row' }, h('button', { class: 'btn ghost', id: 'add-method', disabled: cfg.paymentMethods.length >= 10, onclick: () => { cfg.paymentMethods.push({ label: 'New method', instructions: '', enabled: true }); touch(); openCards.add('payments'); draw(); } }, 'Add payment method'))),
      h('div', { class: 'action-bar' }, hint, discardBtn, saveBtn));
  }
  draw();
}
