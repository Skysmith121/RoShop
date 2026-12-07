import { api, waitForTask } from '../services/api.js';
import { banner, clear, errorBanner, field, h, icon, loading, safeUrl, setChildren, textArea, textInput, toast, withBusy } from '../components/ui.js';
import { shell } from '../components/shell.js';
import { createProgress, runQueued } from '../components/tasks.js';

const STEPS = [['Add the bot', 'Invite RoShop to your server'], ['Name your shop', 'Choose how customers see it'], ['Go live', 'Create channels and sync']];

/** The three-stage guide at the top. `state` is [bot, name, live], each 'done' | 'active' | 'todo'. */
function stepper() {
  const items = STEPS.map(([title, sub], i) => h('li', { class: 'stage', 'data-state': 'todo' }, h('span', { class: 'stage-dot' }, h('span', { class: 'stage-num' }, String(i + 1)), icon('check', { size: 14 })), h('span', { class: 'stage-text' }, h('strong', {}, title), h('small', {}, sub))));
  const el = h('ol', { class: 'stepper', 'aria-label': 'Setup progress' }, items);
  el.set = (states) => states.forEach((s, i) => { items[i].dataset.state = s; if (s === 'active') items[i].setAttribute('aria-current', 'step'); else items[i].removeAttribute('aria-current'); });
  return el;
}

/** After creation the bot is told about the new shop (a follow-up sync task). Wait for it briefly, but never let it block. */
async function waitForBotSync(guildId, stillHere) {
  try {
    const { tasks } = await api('GET', `/api/guilds/${guildId}/tasks`, undefined, { quiet: true });
    const sync = tasks.find((t) => t.type === 'sync_shop' && ['queued', 'leased', 'succeeded'].includes(t.status));
    if (!sync) return 'unknown';
    if (sync.status === 'succeeded') return 'synced';
    const t = await waitForTask(guildId, sync.taskId, () => {}, { intervalMs: 2000, timeoutMs: 45_000, maxTroubleMs: 15_000, shouldStop: () => !stillHere() });
    return t.status === 'succeeded' ? 'synced' : 'delayed';
  } catch { return 'unknown'; }
}

export async function renderSetup(ctx, root, guild) {
  const body = h('div', { class: 'stack' }, loading('Checking the bot…'));
  const guide = stepper();
  guide.set(['active', 'todo', 'todo']);
  root.append(shell({ me: ctx.me, guild, active: '/setup', content: [h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Set up your shop'), h('p', { class: 'muted' }, `Server: ${guild.name}`)), h('a', { class: 'btn ghost', id: 'setup-help', href: '/docs#s4', target: '_blank', rel: 'noopener noreferrer' }, icon('info', { size: 16 }), 'Need help? Setup guide')), guide, body] }));
  const form = { shopName: guild.name.slice(0, 80), description: '' };
  const stillHere = () => body.isConnected;

  /** Ask the Worker for the bot's state. `fresh` makes it re-read Discord instead of trusting its cached copy ("check again"). */
  async function loadStatus(fresh) {
    let status = await api('GET', `/api/guilds/${guild.id}/status${fresh ? '?fresh=1' : ''}`);
    if (fresh && !status.refreshed && !status.refreshFailed) { // this deployment has no inline refresh: use the queued refresh task, then read again
      const { taskId } = await api('POST', `/api/guilds/${guild.id}/refresh`);
      const t = await waitForTask(guild.id, taskId, () => {}, { intervalMs: 1500, timeoutMs: 45_000, maxTroubleMs: 15_000, shouldStop: () => !stillHere() });
      if (t.status === 'abandoned') return status;
      if (t.status !== 'succeeded') status = { ...status, refreshFailed: true };
      else status = await api('GET', `/api/guilds/${guild.id}/status`);
    }
    return status;
  }

  async function draw({ fresh = false } = {}) {
    setChildren(body, loading(fresh ? 'Checking your server…' : 'Checking the bot…'));
    guide.set(['active', 'todo', 'todo']);
    let status;
    try { status = await loadStatus(fresh); } catch (e) { if (!stillHere()) return; setChildren(body, errorBanner(e), h('button', { class: 'btn', type: 'button', onclick: () => draw({ fresh }) }, 'Try again')); return; }
    if (!stillHere()) return;
    if (status.registered) { // created already (for example in another tab): refresh what this page knows, then go
      try { await ctx.refreshMe(); location.hash = `#/g/${guild.id}`; } catch (e) { setChildren(body, errorBanner(e)); }
      return;
    }
    if (status.botPresent !== true && status.refreshFailed) { // Discord could not be asked: say so instead of claiming the bot is missing
      setChildren(body, banner('warn', 'Could not check your server with Discord just now. Nothing is wrong with your setup. Please try again in a moment.'), h('button', { class: 'btn', type: 'button', onclick: () => draw({ fresh: true }) }, 'Try again'));
      return;
    }
    clear(body);
    if (status.botPresent !== true) {
      const invite = safeUrl(status.inviteUrl, ['https://discord.com/oauth2/authorize']);
      body.append(h('div', { class: 'card stack' }, h('h2', {}, 'Add the bot to your server'),
        !status.botOnline ? banner('warn', 'The bot is offline right now. Once it is running and in your server, this page will let you continue.') : null,
        h('p', { class: 'muted' }, 'Add RoShop to this Discord server and accept the permissions it asks for. It needs them to create private ticket channels and a notification webhook.'),
        h('div', { class: 'row' }, invite ? h('a', { class: 'btn accent', id: 'invite', href: invite, target: '_blank', rel: 'noopener noreferrer' }, icon('bot', { size: 18 }), 'Add bot to server') : null,
          h('button', { class: 'btn ghost', id: 'recheck', type: 'button', onclick: (e) => withBusy(e.currentTarget, () => draw({ fresh: true })) }, "I've added it, check again"))));
      return;
    }
    guide.set(['done', 'active', 'todo']);
    drawForm();
  }

  function drawForm() {
    const err = h('div', {});
    const progressBox = h('div', {});
    const nameInput = textInput(form.shopName, (v) => { form.shopName = v; preview(); validate(); }, { id: 'shop-name', maxlength: 80 });
    const descInput = textArea(form.description, (v) => { form.description = v; preview(); count(); }, { id: 'shop-desc', maxlength: 500 });
    const nameHint = h('div', { class: 'hint' }, 'This is the title customers see on your shop panel.');
    const counter = h('span', { class: 'faint' });
    const previewTitle = h('h4', {});
    const previewText = h('p', { class: 'preview-text' });
    const create = h('button', { class: 'btn accent lg', id: 'create-shop', type: 'button' }, icon('bag', { size: 18 }), 'Create my shop');

    function preview() { previewTitle.textContent = form.shopName.trim() || 'Your shop name'; previewText.textContent = form.description.trim() || 'Your description appears here.'; previewText.classList.toggle('placeholder', !form.description.trim()); }
    function count() { counter.textContent = `${form.description.length} / 500`; }
    function validate() {
      const bad = form.shopName.trim().length === 0;
      nameInput.setAttribute('aria-invalid', String(bad));
      nameHint.textContent = bad ? 'Enter a name for your shop.' : 'This is the title customers see on your shop panel.';
      nameHint.classList.toggle('bad', bad);
      return !bad;
    }
    const lock = (on) => { nameInput.disabled = on; descInput.disabled = on; };
    preview(); count();

    create.addEventListener('click', () => withBusy(create, async () => {
      clear(err);
      if (!validate()) { nameInput.focus(); return; }
      lock(true);
      guide.set(['done', 'done', 'active']);
      const progress = createProgress(progressBox, { title: 'Creating your shop', steps: ['Request sent', 'Waiting for the bot', 'Creating private channels in Discord', 'Saving your shop', 'Syncing with the bot'] });
      try {
        const task = await runQueued({ guildId: guild.id, box: progressBox, working: 'Creating your shop.', progress, activeStep: 2, label: 'Creating your shop', start: () => api('POST', `/api/guilds/${guild.id}/setup`, { shopName: form.shopName.trim(), description: form.description.trim() }) });
        if (!task) { lock(false); guide.set(['done', 'active', 'todo']); return; } // the card already says why; the form is open again to retry
        progress.at(4);
        progress.note('Your shop is saved. Telling the bot about it…');
        const sync = await waitForBotSync(guild.id, stillHere);
        progress.done('Your shop is ready.');
        guide.set(['done', 'done', 'done']);
        toast('Shop created');
        try { await ctx.refreshMe(); } catch { /* the Open dashboard button refreshes again */ }
        showConfirmation(sync, progress);
      } catch (e) {
        lock(false); guide.set(['done', 'active', 'todo']);
        clear(progressBox); err.append(errorBanner(e));
      }
    }));

    function showConfirmation(sync, progress) {
      const next = [['Choose staff roles', 'access', 'Decide who can handle tickets and resolve orders.'], ['Add a payment method', 'settings', 'Customers need to know how to pay.'], ['Publish your panel', 'panel', 'Post the order button in a channel.']];
      const open = h('a', { class: 'btn accent lg', id: 'open-dashboard', href: `#/g/${guild.id}`, onclick: async (e) => { e.preventDefault(); try { await ctx.refreshMe(); } catch { /* try anyway */ } location.hash = `#/g/${guild.id}`; } }, 'Open dashboard', icon('arrow', { size: 18 }));
      clear(body); // the form is finished with: the confirmation takes its place
      body.append(h('div', { class: 'card stack success-card', id: 'setup-done' },
        h('h2', {}, `${form.shopName.trim()} is ready`),
        progress.card,
        sync === 'synced' ? banner('ok', 'The bot has your shop and is ready to take orders once you publish a panel.') : banner('warn', 'Your shop is created. The bot is still picking up the settings; this finishes on its own, so orders may take a minute to start working.'),
        h('p', { class: 'muted' }, 'RoShop created a private "RoShop Orders" category and a private payment configuration channel in your server. Only you and the bot can see them.'),
        h('ul', { class: 'next-list' }, next.map(([t, path, d]) => h('li', {}, icon('arrow', { size: 16 }), h('div', {}, h('a', { href: `#/g/${guild.id}/${path}` }, t), h('div', { class: 'faint' }, d))))),
        h('div', { class: 'row' }, open)));
    }

    body.append(h('div', { class: 'setup-grid' },
      h('div', { class: 'card stack' },
        h('h2', {}, 'Name your shop'),
        banner('ok', 'The bot is in your server.'),
        field('Shop name', nameInput, null), nameHint,
        field('Description (optional)', descInput, 'Shown on your shop panel.'), h('div', { class: 'row end' }, counter),
        err, progressBox,
        h('div', { class: 'row' }, create),
        h('p', { class: 'faint' }, 'Only the server owner can do this. It creates a private "RoShop Orders" category and a private payment-configuration channel. Afterwards you choose which roles may use RoShop on the Access page.')),
      h('div', { class: 'card stack preview-card' },
        h('h3', {}, 'How customers will see it'),
        h('div', { class: 'preview' }, h('div', { class: 'embed' }, previewTitle, previewText, h('div', { class: 'f' }, h('b', {}, 'Robux via Plus'), h('span', {}, 'Delivery is handled by the seller.')), h('span', { class: 'fake-btn' }, 'Order Here'))),
        h('p', { class: 'faint' }, 'A preview of the panel customers use to start an order. You can change the text and services later.'))));
  }

  await draw();
}
