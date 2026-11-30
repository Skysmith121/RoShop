import { banner, h } from '../components/ui.js';
import { topbar } from '../components/shell.js';

const MESSAGES = {
  bad_state: 'Your login session expired. Please try again.',
  login_cancelled: 'Login was cancelled.',
  discord_error: 'Discord did not accept the login. Please try again.',
  discord_unreachable: 'Could not reach Discord. Please try again in a moment.',
  login_failed: 'Login failed. Please try again.',
  session_ended: 'Your session ended. Please sign in again.',
};

export function renderLogin(root, query) {
  const error = query.get('error');
  root.append(topbar(null), h('main', { class: 'content' }, h('div', { class: 'card login-card stack' },
    h('img', { class: 'login-logo', src: '/public/logo-256.png', alt: 'RoShop', width: 120, height: 120 }),
    h('h1', { class: 'login-title' }, 'Ro', h('b', {}, 'Shop')),
    h('p', { class: 'muted' }, 'Manage your Discord-first Roblox shop: orders, payments and transaction history.'),
    error ? banner('error', MESSAGES[error] ?? 'Login failed. Please try again.') : null,
    h('a', { class: 'btn accent', id: 'login-btn', href: '/auth/login' }, 'Sign in with Discord'),
    h('p', { class: 'faint' }, 'RoShop checks your Discord name and your roles in the servers you open, every time, to decide what you may do. It never sees your messages. Discord\'s Administrator permission does not give access to RoShop.'),
    h('p', { class: 'faint' }, h('a', { href: '/docs' }, 'Documentation'), ' · ', h('a', { href: '/terms' }, 'Terms of Use'), ' · ', h('a', { href: '/privacy' }, 'Privacy Policy')))));
}
