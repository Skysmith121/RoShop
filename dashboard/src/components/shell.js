import { h, safeUrl } from './ui.js';

export function topbar(me) {
  const avatar = safeUrl(me?.user?.avatarUrl, ['https://cdn.discordapp.com/']);
  return h('header', { class: 'topbar' },
    h('a', { class: 'brand', href: '#/' }, 'Ro', h('b', {}, 'Shop')),
    h('div', { class: 'spacer' }),
    me ? h('div', { class: 'userchip' },
      avatar ? h('img', { class: 'avatar', src: avatar, alt: '' }) : h('span', { class: 'avatar' }),
      h('span', {}, me.user.name),
      h('button', { class: 'btn small ghost', id: 'logout' }, 'Log out')) : null);
}

/** Does this person hold at least one of these permissions in this server? (The server re-checks every request.) */
export const can = (guild, ...scopes) => scopes.some((s) => guild.scopes?.includes(s));

// [path, label, visible(guild)]
const SECTIONS = [
  ['', 'Overview', (g) => can(g, 'view')],
  ['/transactions', 'Transactions', (g) => can(g, 'transactions.history', 'archive.manage')],
  ['/panel', 'Shop panel', (g) => can(g, 'panel.publish', 'settings.edit')],
  ['/settings', 'Settings', (g) => can(g, 'settings.edit')],
  ['/webhooks', 'Notifications', (g) => can(g, 'webhooks.manage')],
  ['/access', 'Access', (g) => g.owner === true],
];

export const visibleSections = (guild) => SECTIONS.filter(([, , ok]) => ok(guild)).map(([path]) => path);

/** Page chrome for a single server: sidebar navigation plus the content area. */
export function shell({ me, guild, active, content }) {
  return h('div', {},
    topbar(me),
    h('div', { class: 'shell' },
      h('nav', { class: 'sidebar', 'aria-label': 'Server navigation' },
        h('div', { class: 'shopname' }, guild.name),
        h('a', { class: 'faint', href: '#/' }, '← Switch server'),
        h('div', { class: 'nav' }, SECTIONS.filter(([, , ok]) => ok(guild)).map(([path, label]) => h('a', { href: `#/g/${guild.id}${path}`, 'aria-current': path === active ? 'page' : null }, label)))),
      h('main', { class: 'content' }, content)));
}
