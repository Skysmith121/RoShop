import { api } from '../services/api.js';
import { banner, errorBanner, field, h, safeUrl, textArea, textInput, toast, withBusy, clear } from '../components/ui.js';
import { shell } from '../components/shell.js';
import { runQueued } from '../components/tasks.js';

export async function renderSetup(ctx, root, guild) {
  const body = h('div', { class: 'stack' });
  root.append(shell({ me: ctx.me, guild, active: '/setup', content: [h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Set up your shop'), h('p', { class: 'muted' }, `Server: ${guild.name}`))), body] }));
  const form = { shopName: guild.name.slice(0, 80), description: '' };

  async function draw() {
    clear(body).append(h('p', { class: 'muted' }, 'Checking the bot…'));
    let status;
    try { status = await api('GET', `/api/guilds/${guild.id}/status`); } catch (e) { clear(body).append(errorBanner(e)); return; }
    if (status.registered) { location.hash = `#/g/${guild.id}`; return; }
    clear(body);
    const steps = [];
    if (status.botPresent !== true) {
      const invite = safeUrl(status.inviteUrl, ['https://discord.com/oauth2/authorize']);
      steps.push(h('div', { class: 'card stack' }, h('h2', {}, '1. Add the bot to your server'),
        !status.botOnline ? banner('warn', 'The bot is offline right now. Once it is running and in your server, this page will let you continue.') : null,
        h('p', { class: 'muted' }, 'Add RoShop to this Discord server and accept the permissions it asks for. It needs them to create private ticket channels and a notification webhook.'),
        h('div', { class: 'row' }, invite ? h('a', { class: 'btn accent', id: 'invite', href: invite, target: '_blank', rel: 'noopener noreferrer' }, 'Add bot to server') : null,
          h('button', { class: 'btn ghost', id: 'recheck', onclick: draw }, "I've added it, check again"))));
    } else {
      const progress = h('div', {});
      const err = h('div', {});
      const create = h('button', { class: 'btn accent', id: 'create-shop' }, 'Create my shop');
      create.addEventListener('click', () => withBusy(create, async () => {
        clear(err);
        try {
          const task = await runQueued({ guildId: guild.id, box: progress, working: 'Creating your shop.', start: () => api('POST', `/api/guilds/${guild.id}/setup`, { shopName: form.shopName, description: form.description }) });
          if (!task) return;
          ctx.me.guilds.find((g) => g.id === guild.id).registered = true;
          toast('Shop created');
          location.hash = `#/g/${guild.id}`;
        } catch (e) { clear(progress); err.append(errorBanner(e)); }
      }));
      steps.push(h('div', { class: 'card stack' }, h('h2', {}, '2. Name your shop'),
        banner('ok', 'The bot is in your server.'),
        field('Shop name', textInput(form.shopName, (v) => { form.shopName = v; }, { id: 'shop-name', maxlength: 80 })),
        field('Description (optional)', textArea(form.description, (v) => { form.description = v; }, { id: 'shop-desc', maxlength: 500 }), 'Shown on your shop panel.'),
        err, progress, create,
        h('p', { class: 'faint' }, 'Only the server owner can do this. It creates a private "RoShop Orders" category and a private payment-configuration channel. Afterwards you choose which roles may use RoShop on the Access page.')));
    }
    body.append(...steps);
  }
  await draw();
}
