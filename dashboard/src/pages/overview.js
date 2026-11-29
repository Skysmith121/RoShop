import { api } from '../services/api.js';
import { banner, errorBanner, fmtNumber, h, setChildren } from '../components/ui.js';
import { can, shell } from '../components/shell.js';

const tile = (cls, label, value, note) => h('div', { class: `stub ${cls}` }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, fmtNumber(value)), note ? h('div', { class: 'note' }, note) : null);
const item = (done, title, detail, link) => h('li', {}, h('span', { class: `tick ${done ? 'done' : ''}` }, done ? '✓' : '•'), h('div', {}, h('strong', {}, title), h('div', { class: 'muted' }, detail), link ? h('a', { href: link[0] }, link[1]) : null));

export async function renderOverview(ctx, root, guild) {
  const content = h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Loading…'));
  root.append(shell({ me: ctx.me, guild, active: '', content }));
  try {
    const [shop, status] = await Promise.all([api('GET', `/api/guilds/${guild.id}/shop`), api('GET', `/api/guilds/${guild.id}/status`)]);
    const { config, stats, openBatch } = shop;
    const enabledServices = config.services.filter((s) => s.enabled).length;
    const methods = config.paymentMethods.filter((m) => m.enabled);
    const g = `#/g/${guild.id}`;
    const botOk = status.botOnline && status.botPresent !== false;
    setChildren(content, h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, config.shopName), h('p', { class: 'muted' }, 'Shop overview'))),
      !status.botOnline ? banner('warn', 'The bot is offline right now. Orders cannot be placed, and changes you make will be applied as soon as it is back.') : null,
      status.botOnline && status.botPresent === false ? banner('error', 'The bot is no longer in this server. Add it again to keep taking orders.') : null,
      openBatch ? banner('warn', h('span', {}, `An archive of ${openBatch.recordCount} transactions is ready. `, h('a', { href: `${g}/transactions` }, 'Download and confirm it'), '.')) : null,
      stats ? h('div', { class: 'stats' },
        tile('ok', 'Successful', stats.successful, 'lifetime'),
        tile('bad', 'Failed', stats.failed, 'lifetime'),
        tile('accent', 'Total resolved', stats.total, 'lifetime'),
        tile('', 'Until next archive', Math.max(0, 100 - stats.unarchived), `${stats.unarchived} of 100 collected`)) : null,
      h('div', { class: 'card' }, h('h2', {}, 'Getting your shop ready'), h('ul', { class: 'checklist' },
        item(botOk, 'Bot is connected', 'The bot must be online and in your server.'),
        item(enabledServices > 0, 'At least one service is enabled', `${enabledServices} enabled.`, can(guild, 'panel.publish', 'settings.edit') ? [`${g}/panel`, 'Edit services'] : null),
        item(methods.length > 0, 'A payment method is set up', methods.length ? methods.map((m) => `${m.label}${m.qr ? ' (QR uploaded)' : ' (no QR yet)'}`).join(', ') : 'Customers need payment instructions.', can(guild, 'settings.edit') ? [`${g}/settings`, 'Edit payment methods'] : null),
        item(config.ticket.staffRoleIds.length > 0, 'Ticket-staff roles are chosen', config.ticket.staffRoleIds.length ? `${config.ticket.staffRoleIds.length} role(s) can handle tickets.` : 'Only the server owner can handle tickets until staff roles are chosen.', guild.owner ? [`${g}/access`, 'Choose staff roles'] : null),
        item(Boolean(config.panel), 'Shop panel is published', config.panel ? 'Customers can order from your panel.' : 'Publish the panel so customers can start orders.', can(guild, 'panel.publish') ? [`${g}/panel`, 'Publish panel'] : null))));
  } catch (e) { setChildren(content, errorBanner(e)); }
}
