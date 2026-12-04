import { h, safeUrl } from '../components/ui.js';
import { christmasBanner } from '../components/christmas.js';
import { topbar } from '../components/shell.js';

export function renderGuilds(ctx, root) {
  const { me } = ctx;
  const list = me.guilds.length === 0
    ? h('div', { class: 'card empty' }, 'You do not own a server that uses RoShop, and no server owner has given your roles access yet. Access is chosen by each server\'s owner; Discord\'s Administrator permission does not grant it.')
    : h('div', { class: 'grid2' }, me.guilds.map((g) => {
      const icon = safeUrl(g.iconUrl, ['https://cdn.discordapp.com/']);
      return h('div', { class: 'card stack', 'data-guild': g.id },
        h('div', { class: 'row' }, icon ? h('img', { class: 'avatar lg', src: icon, alt: '' }) : h('span', { class: 'avatar lg' }, g.name.slice(0, 1).toUpperCase()),
          h('div', {}, h('h3', {}, g.name), h('span', { class: `pill ${g.registered ? 'ok' : 'mute'}` }, g.registered ? 'Shop set up' : 'Not set up'))),
        h('a', { class: `btn ${g.registered ? '' : 'accent'}`, href: `#/g/${g.id}${g.registered ? '' : '/setup'}` }, g.registered ? 'Open dashboard' : 'Set up shop'),
        g.registered && !g.owner ? h('span', { class: 'faint' }, 'Access given by the server owner') : null);
    }));
  root.append(topbar(me), christmasBanner(), h('main', { class: 'content' },
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Your servers'), h('p', { class: 'muted' }, 'Pick the Discord server whose shop you want to manage.'))),
    list));
}
