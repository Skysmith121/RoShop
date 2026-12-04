// The notification webhook. The browser never sees the webhook's address or token: it only chooses a channel.
import { api } from '../services/api.js';
import { banner, checkbox, confirmDialog, errorBanner, fmtDate, h, select, toast, withBusy, clear, setChildren, loading } from '../components/ui.js';
import { shell } from '../components/shell.js';
import { runQueued } from '../components/tasks.js';

export async function renderWebhooks(ctx, root, guild) {
  const content = h('div', { class: 'stack' }, loading());
  root.append(shell({ me: ctx.me, guild, active: '/webhooks', content }));
  let hook; let channels = null; let channelError = null;
  const messages = h('div', {});
  let channelId = '';

  async function load() {
    // Both requests start together. The webhook is required; the channel list is optional, so its failure only disables choosing a channel.
    const channelAnswer = api('GET', `/api/guilds/${guild.id}/discord`).then((r) => ({ channels: r.channels }), (error) => ({ error })); // never rejects
    hook = await api('GET', `/api/guilds/${guild.id}/webhook`);
    const answer = await channelAnswer;
    if (answer.error) channelError = answer.error; else channels = answer.channels;
    channelId = hook.channelId ?? channels?.[0]?.id ?? '';
  }
  try { await load(); } catch (e) { setChildren(content, errorBanner(e)); return; }

  async function reload() { try { await load(); } catch (e) { setChildren(messages, errorBanner(e)); } draw(); }

  function draw() {
    const setupBtn = h('button', { class: 'btn accent', id: 'setup-webhook', disabled: !channels || !channelId }, hook.configured ? 'Use this channel' : 'Set up webhook');
    setupBtn.addEventListener('click', () => withBusy(setupBtn, async () => {
      clear(messages);
      try {
        const task = await runQueued({ guildId: guild.id, box: messages, working: 'Setting up the webhook.', start: () => api('PUT', `/api/guilds/${guild.id}/webhook`, { channelId }) });
        if (!task) return;
        if (task.warning === 'channel_visible_to_everyone') setChildren(messages, banner('warn', 'Done, but everyone in your server can see that channel. Notifications are meant for a private staff channel.'));
        else setChildren(messages, banner('ok', 'The webhook is ready.'));
        await reload();
      } catch (e) { setChildren(messages, errorBanner(e)); }
    }));
    const testBtn = h('button', { class: 'btn', id: 'test-webhook', disabled: !hook.configured || hook.status !== 'active' }, 'Send test message');
    testBtn.addEventListener('click', () => withBusy(testBtn, async () => {
      clear(messages);
      try { await api('POST', `/api/guilds/${guild.id}/webhook/test`, {}); setChildren(messages, banner('ok', 'Test message sent. Check the channel.')); } catch (e) { setChildren(messages, errorBanner(e)); if (e.code === 'stale') await reload(); }
    }));
    const removeBtn = h('button', { class: 'btn danger', id: 'remove-webhook', disabled: !hook.configured }, 'Remove webhook');
    removeBtn.addEventListener('click', () => withBusy(removeBtn, async () => {
      clear(messages);
      if (!(await confirmDialog({ title: 'Remove the notification webhook?', body: 'RoShop will delete the webhook it created and stop sending notifications. Other webhooks are never touched.', confirmLabel: 'Remove', danger: true }))) return;
      try {
        const task = await runQueued({ guildId: guild.id, box: messages, working: 'Removing the webhook.', start: () => api('DELETE', `/api/guilds/${guild.id}/webhook`) });
        if (task) { setChildren(messages, banner('ok', 'The webhook was removed.')); await reload(); }
      } catch (e) { setChildren(messages, errorBanner(e)); }
    }));
    const ev = { ...hook.events };
    const saveEvents = h('button', { class: 'btn', id: 'save-events' }, 'Save notification choices');
    saveEvents.addEventListener('click', () => withBusy(saveEvents, async () => {
      clear(messages);
      try { await api('PUT', `/api/guilds/${guild.id}/webhook/events`, ev); toast('Saved'); await reload(); } catch (e) { setChildren(messages, errorBanner(e)); }
    }));
    setChildren(content,
      h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Notifications'), h('p', { class: 'muted' }, 'Send new-order and resolved-transaction notices to a private staff channel.'))),
      messages,
      channelError ? banner('warn', `The channel list is unavailable: ${channelError.message}`) : null,
      h('div', { class: 'card stack' }, h('h2', {}, 'Webhook'),
        h('div', { class: 'row' },
          h('span', { class: `pill ${hook.configured ? (hook.status === 'active' ? 'ok' : 'warn') : 'mute'}` }, hook.configured ? (hook.status === 'active' ? 'Active' : 'Needs set up again') : 'Not set up'),
          hook.configured ? h('span', { class: 'muted' }, `Channel: ${hook.channelName ? `#${hook.channelName}` : 'unknown'} · updated ${fmtDate(hook.updatedAt)}`) : null),
        hook.status === 'stale' ? banner('warn', 'The webhook was deleted in Discord. Set it up again.') : null,
        channels ? h('div', { class: 'row' }, h('label', { class: 'field' }, h('span', { class: 'lab' }, 'Channel'), select(channels.map((c) => [c.id, `#${c.name}`]), channelId, (v) => { channelId = v; }, { id: 'webhook-channel' })), setupBtn) : null,
        h('p', { class: 'faint' }, 'The bot needs the Manage Webhooks permission in that channel. If RoShop already created a webhook there, it is reused instead of making another. Setting this up needs a fresh login.'),
        h('div', { class: 'row' }, testBtn, h('span', { class: 'spacer' }), removeBtn)),
      h('div', { class: 'card stack' }, h('h2', {}, 'What to send'),
        h('p', { class: 'muted' }, 'Notices contain only the service name, a link to the ticket, the transaction reference and its result. They never include ticket conversations, payment proof, customer details or payment information.'),
        checkbox('New orders', ev.orderCreated, (v) => { ev.orderCreated = v; }),
        checkbox('Resolved transactions', ev.transactionResolved, (v) => { ev.transactionResolved = v; }),
        h('div', { class: 'row' }, saveEvents)));
  }
  draw();
}
