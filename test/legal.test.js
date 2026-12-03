// Focused checks for the public pages: Terms of Use, Privacy Policy and Documentation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BASE, makeWorker } from './helpers/workerHarness.js';

const dash = (p) => fileURLToPath(new URL(`../dashboard/${p}`, import.meta.url));
const PAGES = { terms: 'Terms of Use', privacy: 'Privacy Policy', docs: 'Documentation' };
const read = (slug) => readFileSync(dash(`${slug}.html`), 'utf8');

test('the Worker serves /terms, /privacy and /docs publicly (no login) with the security headers, and nothing else new', async () => {
  const w = await makeWorker();
  for (const slug of Object.keys(PAGES)) {
    for (const path of [`/${slug}`, `/${slug}/`]) {
      const res = await w.app.handle(new Request(`${BASE}${path}`), w.ctx);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.match(res.headers.get('content-security-policy'), /style-src 'self'/);
    }
  }
  for (const path of ['/terms.html', '/terms/extra', '/docs/api', '/privacyx', '/legal']) {
    assert.equal((await w.app.handle(new Request(`${BASE}${path}`), w.ctx)).status, 404, path);
  }
  assert.equal((await w.app.handle(new Request(`${BASE}/terms`, { method: 'POST' }), w.ctx)).status, 404);
});

test('each page is complete: the right title, a working table of contents, working links and files, and it works under the strict CSP', () => {
  const ids = {};
  for (const [slug, title] of Object.entries(PAGES)) {
    const html = read(slug);
    ids[slug] = html;
    assert.match(html, new RegExp(`<title>${title} · RoShop</title>`));
    assert.match(html, new RegExp(`<h1>${title}</h1>`));
    assert.match(html, /<html lang="en">/);
    assert.match(html, /Last updated: November 30, 2026/);
    // every anchor in the contents points at a real, unique heading
    const headings = [...html.matchAll(/<h2 id="(s\d+)">/g)].map((m) => m[1]);
    assert.equal(new Set(headings).size, headings.length, `${slug}: duplicate ids`);
    const toc = [...html.matchAll(/<li><a href="#(s\d+)">/g)].map((m) => m[1]);
    assert.deepEqual(toc, headings, `${slug}: contents match the sections`);
    // links stay on this site, except mailto and the support invite
    for (const [, href] of html.matchAll(/<a [^>]*href="([^"]+)"/g)) {
      if (href.startsWith('#')) assert.ok(html.includes(`id="${href.slice(1)}"`), `${slug}: ${href}`);
      else if (href.startsWith('/')) assert.ok(['/', '/docs', '/terms', '/privacy'].includes(href), `${slug}: ${href}`);
      else assert.match(href, /^(mailto:REPLACE_WITH_CONTACT_EMAIL|REPLACE_WITH_DISCORD_SUPPORT_INVITE)$/, `${slug}: ${href}`);
    }
    // every file the page loads exists, and nothing inline or off-site is used (the CSP only allows this site)
    for (const [, src] of html.matchAll(/(?:src|href)="(\/public\/[^"]+)"/g)) assert.ok(existsSync(dash(src.slice(1))), `${slug}: missing ${src}`);
    assert.doesNotMatch(html, /<style|style="|<script(?![^>]*\ssrc=)|\son[a-z]+="/i, `${slug}: inline style or script`);
    assert.doesNotMatch(html, /(?:src|href)="https?:/i, `${slug}: off-site resource`);
    assert.match(html, /href="\/public\/legal\.css"/);
    assert.match(html, /src="\/public\/theme\.js"/); // the same theme as the dashboard
    // the header and footer link the three pages to each other
    for (const other of Object.keys(PAGES)) assert.match(html, new RegExp(`<a href="/${other}"`), `${slug} links to ${other}`);
  }
  assert.match(ids.terms, /href="\/privacy"/);
  assert.equal(existsSync(dash('public/legal.css')), true);
});

test('the pages describe RoShop only: no leftovers from the reference documents, and the facts match the code', () => {
  const all = Object.keys(PAGES).map(read).join('\n');
  assert.doesNotMatch(all, /roverify|rankbind|groupbind|custombind|gmail\.com|discord\.gg|__Host-rv_|rv_guild/i);
  assert.match(all, /RoShop/);
  // placeholders for details only the owner can supply; nothing else is left to fill in
  const placeholders = new Set(all.match(/REPLACE_[A-Z_]+/g));
  assert.deepEqual([...placeholders].sort(), ['REPLACE_WITH_CONTACT_EMAIL', 'REPLACE_WITH_DISCORD_SUPPORT_INVITE']);
  // facts the privacy page states must be the real values
  const privacy = read('privacy');
  const constants = readFileSync(fileURLToPath(new URL('../shared/constants.js', import.meta.url)), 'utf8');
  assert.match(constants, /SESSION_TTL_MS = 7 \* 24 \* 60 \* 60 \* 1000/);
  assert.match(privacy, /seven days/);
  const auth = readFileSync(fileURLToPath(new URL('../worker/auth.js', import.meta.url)), 'utf8');
  for (const name of ['rs_session', 'rs_oauth', 'rs_next']) { assert.match(auth, new RegExp(name)); assert.match(privacy, new RegExp(`__Host-${name}`)); }
  assert.match(auth, /identify guilds guilds\.members\.read/);
  assert.match(privacy, /"identify", "guilds" and "guilds\.members\.read"/);
  assert.match(readFileSync(dash('public/theme.js'), 'utf8'), /roshop-theme/);
  assert.match(privacy, /roshop-theme/);
});

test('the login page links to the three pages', () => {
  const login = readFileSync(dash('src/pages/login.js'), 'utf8');
  for (const href of ['/docs', '/terms', '/privacy']) assert.match(login, new RegExp(`href: '${href}'`));
});
