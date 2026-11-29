// Owner-only: which Discord roles may use which parts of RoShop, and which roles are ticket staff.
import { api } from '../services/api.js';
import { banner, checkbox, errorBanner, h, select, toast, withBusy, clear, setChildren } from '../components/ui.js';
import { shell } from '../components/shell.js';

export async function renderAccess(ctx, root, guild) {
  const content = h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Loading…'));
  root.append(shell({ me: ctx.me, guild, active: '/access', content }));
  let state;
  const messages = h('div', {});
  try { state = await api('GET', `/api/guilds/${guild.id}/access`); } catch (e) { setChildren(content, errorBanner(e)); return; }
  const grants = state.grants.map((g) => ({ roleId: g.roleId, scopes: [...g.scopes] }));
  let staff = [...state.staffRoleIds];
  const roleName = (id) => state.roles.find((r) => r.id === id)?.name ?? `Unknown role (${id})`;

  function grantEditor(g, i) {
    return h('div', { class: 'svc', 'data-grant': i },
      h('div', { class: 'svc-head' }, h('h3', {}, roleName(g.roleId)), h('span', { class: 'spacer' }),
        h('button', { class: 'btn small danger', onclick: () => { grants.splice(i, 1); draw(); } }, 'Remove')),
      h('div', { class: 'svc-body scopegrid' }, state.scopes.map((sc) => checkbox(sc.label, g.scopes.includes(sc.id), (on) => {
        const set = new Set(g.scopes); if (on) set.add(sc.id); else set.delete(sc.id); g.scopes = [...set];
      }))));
  }

  function draw() {
    const free = state.roles.filter((r) => !grants.some((g) => g.roleId === r.id));
    let pick = free[0]?.id ?? '';
    const saveBtn = h('button', { class: 'btn accent', id: 'save-access' }, 'Save access');
    saveBtn.addEventListener('click', () => withBusy(saveBtn, async () => {
      clear(messages);
      try {
        const r = await api('PUT', `/api/guilds/${guild.id}/access`, { grants: grants.filter((g) => g.scopes.length), staffRoleIds: staff });
        grants.splice(0, grants.length, ...r.grants.map((g) => ({ roleId: g.roleId, scopes: [...g.scopes] })));
        staff = [...r.staffRoleIds];
        setChildren(messages, banner('ok', 'Saved. The bot is being updated; changes apply to people immediately.'));
        toast('Access saved');
        draw();
      } catch (e) { setChildren(messages, errorBanner(e)); }
    }));
    setChildren(content,
      h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Access'), h('p', { class: 'muted' }, 'Only you, the server owner, can change this.'))),
      messages,
      banner('info', "Discord's Administrator permission does not give anyone access to RoShop. People can only use what you grant to their roles here. You always have full access."),
      h('div', { class: 'card stack' }, h('h2', {}, 'Ticket-staff roles'),
        h('p', { class: 'muted' }, 'Members with these roles can see order tickets and handle them: verify or reject payments and check payment proof. They cannot resolve orders or see anything in the dashboard unless you also grant that below.'),
        h('div', { class: 'rolelist', id: 'staff-roles' }, state.roles.length ? state.roles.map((r) => checkbox(r.name, staff.includes(r.id), (on) => { staff = on ? [...new Set([...staff, r.id])] : staff.filter((x) => x !== r.id); })) : h('span', { class: 'faint' }, 'No roles found. Make sure the bot is online.'))),
      h('h2', {}, 'Role permissions'),
      grants.length === 0 ? h('div', { class: 'card empty' }, 'No roles have been given access yet. Only you can use the dashboard.') : grants.map(grantEditor),
      h('div', { class: 'row' },
        free.length ? select(free.map((r) => [r.id, r.name]), pick, (v) => { pick = v; }, { id: 'grant-role' }) : h('span', { class: 'faint' }, 'Every role already has an entry.'),
        h('button', { class: 'btn ghost', id: 'add-grant', disabled: !free.length, onclick: () => { if (pick) { grants.push({ roleId: pick, scopes: ['view'] }); draw(); } } }, 'Add role'),
        h('span', { class: 'spacer' }), saveBtn),
      h('p', { class: 'faint' }, 'Saving needs a fresh login (within 10 minutes), because it changes who can act on your shop.'));
  }
  draw();
}
