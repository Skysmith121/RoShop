import { banner, h, icon } from '../components/ui.js';
import { topbar } from '../components/shell.js';

const MESSAGES = {
  bad_state: 'Your login session expired. Please try again.',
  login_cancelled: 'Login was cancelled.',
  discord_error: 'Discord did not accept the login. Please try again.',
  discord_unreachable: 'Could not reach Discord. Please try again in a moment.',
  login_failed: 'Login failed. Please try again.',
  session_ended: 'Your session ended. Please sign in again.',
};

const FEATURES = [
  ['panel', 'Order panel in Discord', 'A button or menu in your server opens the order form you design, one service or many.'],
  ['bag', 'Roblox profile check', 'Customers confirm the right public Roblox account before an order is placed.'],
  ['transactions', 'Private order tickets', 'Each confirmed order gets its own ticket with your payment methods, instructions and QR codes.'],
  ['check', 'Payment proof review', 'Your staff verify or reject payment proof and track fulfillment from start to finish.'],
  ['overview', 'Transaction history', 'A record of every finished order, with downloadable archives for your books.'],
  ['shield', 'Role-based access', 'The server owner decides which staff can see, edit or manage each part of the dashboard.'],
];

const STEPS = [
  ['Sign in with Discord', 'Choose the server you own or help run.'],
  ['Set up your shop', 'Add services, payment methods and your order panel.'],
  ['Publish and sell', 'Customers order in Discord while your staff handle it from the dashboard.'],
];

/** A decorative, static picture of an order ticket and a few counters. It shows no real data. */
function preview() {
  const row = (label, value) => h('div', { class: 'pv-row' }, h('span', {}, label), h('b', {}, value));
  return h('div', { class: 'lp-preview', 'aria-hidden': 'true' },
    h('div', { class: 'pv-card pv-ticket' },
      h('div', { class: 'pv-head' }, h('span', { class: 'pv-dot' }), h('b', {}, 'order-0042'), h('span', { class: 'pill ok' }, 'Verified')),
      h('div', { class: 'pv-body' },
        row('Roblox account', 'BuilderBob'),
        row('Service', 'Robux top-up'),
        row('Payment', 'Proof received'),
        h('div', { class: 'pv-bar' }, h('span', {})),
        h('div', { class: 'pv-foot' }, h('span', { class: 'pv-btn' }, 'Mark fulfilled'), h('span', { class: 'pv-btn ghost' }, 'Reject')))),
    h('div', { class: 'pv-card pv-stats' },
      h('div', {}, h('small', {}, 'Open orders'), h('b', {}, '12')),
      h('div', {}, h('small', {}, 'Completed'), h('b', {}, '348'))),
    h('div', { class: 'pv-card pv-chip' }, icon('bell', { size: 16 }), h('span', {}, 'New order in #staff')));
}

function footer() {
  const year = new Date().getFullYear();
  return h('footer', { class: 'site-foot' },
    h('div', { class: 'site-foot-inner' },
      h('div', { class: 'foot-brand' },
        h('a', { class: 'brand', href: '/', 'aria-label': 'RoShop home' },
          h('img', { class: 'brand-logo', src: '/public/logo-64.png', alt: '', width: 30, height: 30 }),
          h('span', { class: 'brand-word' }, 'Ro', h('b', {}, 'Shop'))),
        h('p', { class: 'faint' }, 'The Discord-first way to run a Roblox shop.')),
      h('nav', { class: 'foot-links', 'aria-label': 'RoShop information' },
        h('a', { href: '/docs' }, 'Documentation'),
        h('a', { href: '/terms' }, 'Terms of Use'),
        h('a', { href: '/privacy' }, 'Privacy Policy'))),
    h('div', { class: 'site-foot-base' },
      h('span', {}, `© ${year} RoShop`),
      h('span', {}, 'Independently operated. Not affiliated with Roblox or Discord.')));
}

export function renderLogin(root, query) {
  const error = query.get('error');
  const signIn = h('div', { class: 'card login-card' },
    error ? banner('error', MESSAGES[error] ?? 'Login failed. Please try again.') : null,
    h('h2', { class: 'login-card-title' }, 'Open your dashboard'),
    h('p', { class: 'muted' }, 'Sign in with the Discord account you use to run your shop.'),
    h('a', { class: 'btn accent lg', id: 'login-btn', href: '/auth/login' }, 'Sign in with Discord', icon('arrow', { size: 18 })),
    h('p', { class: 'faint' }, 'RoShop checks your Discord name and your roles in the servers you open, every time, to decide what you may do. It never sees your messages. Discord\'s Administrator permission does not give access to RoShop.'));

  root.append(
    topbar(null),
    h('div', { class: 'landing' },
      h('main', { class: 'lp-main' },
        h('section', { class: 'lp-hero', 'aria-labelledby': 'lp-title' },
          h('div', { class: 'lp-copy' },
            h('img', { class: 'login-logo', src: '/public/logo-256.png', alt: 'RoShop', width: 96, height: 96 }),
            h('p', { class: 'lp-eyebrow' }, 'Discord shop dashboard'),
            h('h1', { class: 'login-title', id: 'lp-title' }, 'Ro', h('b', {}, 'Shop')),
            h('p', { class: 'lp-lead' }, 'Manage your Discord-first Roblox shop: orders, payments and transaction history.'),
            signIn),
          preview()),
        h('section', { class: 'lp-section', 'aria-labelledby': 'lp-features' },
          h('div', { class: 'lp-head' }, h('h2', { id: 'lp-features' }, 'Everything your shop needs'), h('p', { class: 'muted' }, 'From the first order to the final record, in one place.')),
          h('div', { class: 'lp-features' }, FEATURES.map(([glyph, title, text]) => h('article', { class: 'lp-feature' },
            h('span', { class: 'lp-ico' }, icon(glyph, { size: 20 })), h('h3', {}, title), h('p', { class: 'muted' }, text))))),
        h('section', { class: 'lp-section lp-how', 'aria-labelledby': 'lp-how' },
          h('div', { class: 'lp-head' }, h('h2', { id: 'lp-how' }, 'Up and running in three steps')),
          h('ol', { class: 'lp-steps' }, STEPS.map(([title, text], i) => h('li', { class: 'lp-step' },
            h('span', { class: 'lp-num' }, String(i + 1)), h('div', {}, h('h3', {}, title), h('p', { class: 'muted' }, text))))),
          h('p', { class: 'lp-more' }, h('a', { href: '/docs#s4' }, 'Read the full owner setup guide', icon('arrow', { size: 16 })))),
        h('section', { class: 'lp-trust' },
          icon('shield', { size: 22 }),
          h('p', {}, 'RoShop is a tool, not a marketplace. It never holds or processes payments, and it reads public Roblox data only.'))),
      footer()));
}
