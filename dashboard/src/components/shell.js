import { activity } from './activity.js';
import { christmasBanner, christmasGreeting, logoHat } from './christmas.js';
import { themePicker } from './theme.js';
import { h, icon, safeUrl } from './ui.js';

export function topbar(me) {
  const avatar = safeUrl(me?.user?.avatarUrl, ['https://cdn.discordapp.com/']);
  return h('header', { class: 'topbar' },
    h('a', { class: 'brand', href: '#/', 'aria-label': 'RoShop, back to your servers' },
      h('span', { class: 'brand-mark' }, h('img', { class: 'brand-logo', src: '/public/logo-64.png', alt: '', width: 34, height: 34 }), logoHat()),
      h('span', { class: 'brand-word' }, 'Ro', h('b', {}, 'Shop'))),
    h('div', { class: 'spacer' }),
    activity.chip(),
    themePicker(),
    me ? h('div', { class: 'userchip' },
      avatar ? h('img', { class: 'avatar', src: avatar, alt: '' }) : h('span', { class: 'avatar' }, (me.user.name ?? '?').slice(0, 1).toUpperCase()),
      h('span', { class: 'username' }, me.user.name),
      h('button', { class: 'btn small ghost', id: 'logout', type: 'button' }, icon('logout', { size: 15 }), h('span', { class: 'logout-text' }, 'Log out'))) : null);
}

/** Does this person hold at least one of these permissions in this server? (The server re-checks every request.) */
export const can = (guild, ...scopes) => scopes.some((s) => guild.scopes?.includes(s));

// [path, label, visible(guild), icon]
const SECTIONS = [
  ['', 'Home', (g) => can(g, 'view'), 'overview'],
  ['/transactions', 'Transactions', (g) => can(g, 'transactions.history', 'archive.manage'), 'transactions'],
  ['/panel', 'Shop panel', (g) => can(g, 'panel.publish', 'settings.edit'), 'panel'],
  ['/templates', 'Templates', (g) => can(g, 'settings.edit'), 'templates'],
  ['/settings', 'Settings', (g) => can(g, 'settings.edit'), 'settings'],
  ['/webhooks', 'Notifications', (g) => can(g, 'webhooks.manage'), 'bell'],
  ['/access', 'Access', (g) => g.owner === true, 'shield'],
];

export const visibleSections = (guild) => SECTIONS.filter(([, , ok]) => ok(guild)).map(([path]) => path);

/** Page chrome for a single server: sidebar navigation plus the content area. */
export function shell({ me, guild, active, content }) {
  const iconUrl = safeUrl(guild.iconUrl, ['https://cdn.discordapp.com/']);
  return h('div', { class: 'app' },
    topbar(me),
    christmasBanner(), // only in December, and only until dismissed
    h('div', { class: 'shell' },
      h('nav', { class: 'sidebar', 'aria-label': 'Server navigation' },
        h('div', { class: 'server-card' },
          iconUrl ? h('img', { class: 'avatar lg', src: iconUrl, alt: '' }) : h('span', { class: 'avatar lg' }, guild.name.slice(0, 1).toUpperCase()),
          h('div', { class: 'server-meta' }, h('div', { class: 'shopname' }, guild.name), h('a', { class: 'faint', href: '#/' }, 'Switch server'))),
        h('div', { class: 'nav' }, SECTIONS.filter(([, , ok]) => guild.registered && ok(guild)).map(([path, label, , glyph]) => h('a', { href: `#/g/${guild.id}${path}`, 'aria-current': path === active ? 'page' : null }, icon(glyph, { size: 18 }), h('span', {}, label)))),
        christmasGreeting()),
      h('main', { class: 'content' }, content)));
}
