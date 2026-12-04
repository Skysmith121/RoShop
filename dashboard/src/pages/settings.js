import { api } from '../services/api.js';
import { banner, checkbox, errorBanner, field, h, icon, numberInput, select, textArea, textInput, toast, withBusy, clear, setChildren, loading } from '../components/ui.js';
import { shell } from '../components/shell.js';
import { trackSync } from '../components/tasks.js';
import { newGameId, parsePlaceId, safeIconUrl } from '../services/robloxGame.js';

// What a shop that has never saved these settings starts with (the Worker applies the same defaults).
const IN_GAME_DEFAULTS = { enabled: false, pricePerRobux: 0, showRegionalPricingDisclaimer: true, requireStaffPriceConfirmation: true, allowCustomGame: false };
const MAX_GAMES = 25;
const withDefaults = (config) => ({ ...config, inGamePurchases: { ...IN_GAME_DEFAULTS, ...(config.inGamePurchases ?? {}), games: (config.inGamePurchases?.games ?? []).map((g) => ({ ...g })) } });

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
        h('section', { class: `stack ${ig.enabled ? '' : 'dim'}`, 'data-section': 'gifting' },
          h('h3', {}, 'In-Game Gifting'),
          h('p', { class: 'faint' }, 'Buyers choose a game below, then enter the item or gamepass name and the Robux amount. The price uses the rate set here.'),
          checkbox('Allow custom game name in orders', ig.allowCustomGame, edit((v) => { ig.allowCustomGame = v; })),
          (drawGames(), gamesHost)),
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

  // ---- In-Game Gifting: the game list. The add/edit form lives here (not in cfg) so it survives redraws and is never saved by accident.
  const gm = { query: '', name: '', place: '', icon: '', editingId: null, notice: null };
  const gamesHost = h('div', { class: 'stack', 'data-role': 'games-host' });

  function gameThumb(g) {
    const src = safeIconUrl(g.iconUrl);
    const placeholder = () => h('span', { class: 'game-thumb ph', 'aria-hidden': 'true' }, icon('bag', { size: 20 }));
    if (!src) return placeholder();
    const img = h('img', { class: 'game-thumb', src, alt: '', width: 44, height: 44, loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => img.replaceWith(placeholder())); // blocked or broken pictures fall back to the placeholder
    return img;
  }

  function resetForm() { Object.assign(gm, { name: '', place: '', icon: '', editingId: null }); }

  async function fetchGame(btn) {
    const games = cfg.inGamePurchases.games;
    const q = gm.query.trim();
    if (!q) { gm.notice = { kind: 'warn', text: 'Enter a Roblox game link or Place ID, or fill in the details by hand below.' }; return drawGames(); }
    gm.notice = null;
    await withBusy(btn, async () => {
      try {
        const g = await api('GET', `/api/roblox/game?query=${encodeURIComponent(q)}`);
        if (games.some((x) => x.placeId === g.placeId)) toast('That game is already in your list', 'info');
        else if (games.length >= MAX_GAMES) gm.notice = { kind: 'warn', text: `You can add up to ${MAX_GAMES} games.` };
        else {
          games.push({ id: newGameId(), name: g.name, placeId: g.placeId, ...(safeIconUrl(g.iconUrl) ? { iconUrl: g.iconUrl } : {}), source: 'auto' });
          gm.query = '';
          toast(`Added ${g.name}`);
          touch();
        }
      } catch (e) { // never breaks the page: hand over to the manual fields, keeping everything the person typed
        const place = parsePlaceId(q);
        if (place && !gm.place) gm.place = place;
        gm.notice = { kind: 'warn', text: `${e?.message || 'The game could not be fetched.'} You can add it by hand below.` };
      }
      drawGames();
    });
  }

  function saveManual() {
    const games = cfg.inGamePurchases.games;
    const name = gm.name.trim();
    const problems = [];
    if (!name) problems.push('Game name is required.');
    if (name.length > 80) problems.push('Game name can be at most 80 characters.');
    const place = gm.place.trim() ? parsePlaceId(gm.place) : null;
    if (gm.place.trim() && !place) problems.push('Place ID must be a number or a roblox.com/games link.');
    const icon = gm.icon.trim();
    if (icon && !safeIconUrl(icon)) problems.push('Icon URL must be a valid http or https link.');
    if (place && games.some((x) => x.placeId === place && x.id !== gm.editingId)) problems.push('A game with this Place ID is already in your list.');
    if (!gm.editingId && games.length >= MAX_GAMES) problems.push(`You can add up to ${MAX_GAMES} games.`);
    if (problems.length) { gm.notice = { kind: 'error', text: problems.join(' ') }; return drawGames(); }
    const existing = games.find((x) => x.id === gm.editingId);
    const next = { id: existing?.id ?? newGameId(), name, ...(place ? { placeId: place } : {}), ...(icon ? { iconUrl: icon } : {}), source: existing?.source ?? 'manual' };
    if (existing) games.splice(games.indexOf(existing), 1, next); else games.push(next);
    toast(existing ? 'Game updated' : `Added ${name}`);
    gm.notice = null; resetForm(); touch(); drawGames();
  }

  function drawGames() {
    const ig = cfg.inGamePurchases;
    const editing = Boolean(gm.editingId);
    const fetchBtn = h('button', { class: 'btn', type: 'button', id: 'gift-fetch' }, 'Fetch');
    fetchBtn.addEventListener('click', () => fetchGame(fetchBtn));
    const addBtn = h('button', { class: 'btn accent', type: 'button', id: 'gift-add' }, editing ? 'Save game' : 'Add game');
    addBtn.addEventListener('click', saveManual);
    setChildren(gamesHost,
      h('p', { class: 'muted' }, `Games buyers can pick for In-Game Gifting (${ig.games.length} of ${MAX_GAMES}).`),
      ig.games.length === 0 ? h('div', { class: 'empty' }, 'No games yet. Fetch one from Roblox or add it by hand.') : h('ul', { class: 'game-list' }, ig.games.map((g) =>
        h('li', { class: 'game-row', 'data-game': g.id }, gameThumb(g),
          h('div', { class: 'game-meta' }, h('strong', {}, g.name),
            h('div', { class: 'row tight' }, g.placeId ? h('span', { class: 'pill mute mono', 'data-role': 'place-badge' }, `Place ${g.placeId}`) : null, h('span', { class: `pill ${g.source === 'auto' ? 'ok' : 'mute'}`, 'data-role': 'source-tag' }, g.source === 'auto' ? 'Auto' : 'Manual'))),
          h('div', { class: 'row tight' },
            h('button', { class: 'btn small ghost', type: 'button', 'data-action': 'edit-game', onclick: () => { Object.assign(gm, { name: g.name, place: g.placeId ?? '', icon: g.iconUrl ?? '', editingId: g.id, notice: null }); drawGames(); } }, 'Edit'),
            h('button', { class: 'btn small danger', type: 'button', 'data-action': 'remove-game', onclick: () => { ig.games.splice(ig.games.indexOf(g), 1); if (gm.editingId === g.id) resetForm(); touch(); drawGames(); } }, 'Remove'))))),
      h('div', { class: 'game-add stack' },
        h('h4', {}, 'Add a game'),
        gm.notice ? banner(gm.notice.kind, gm.notice.text) : null,
        h('div', { class: 'field' }, h('span', { class: 'lab' }, 'Automatic: Roblox game link or Place ID'),
          h('div', { class: 'affix' }, textInput(gm.query, (v) => { gm.query = v; }, { id: 'gift-fetch-query', placeholder: 'https://www.roblox.com/games/…', maxlength: 300 }), fetchBtn),
          h('div', { class: 'hint' }, 'Looks up the name and picture on Roblox. If it fails or is busy, use the manual fields below.')),
        h('div', { class: 'form-grid' },
          field('Game name (required)', textInput(gm.name, (v) => { gm.name = v; }, { id: 'gift-name', maxlength: 80 })),
          field('Place ID or link (optional)', textInput(gm.place, (v) => { gm.place = v; }, { id: 'gift-place', maxlength: 300 })),
          field('Icon URL (optional)', textInput(gm.icon, (v) => { gm.icon = v; }, { id: 'gift-icon', maxlength: 500, placeholder: 'https://…' }))),
        h('div', { class: 'row' }, addBtn, editing ? h('button', { class: 'btn ghost', type: 'button', id: 'gift-cancel', onclick: () => { resetForm(); gm.notice = null; drawGames(); } }, 'Cancel edit') : null)));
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
