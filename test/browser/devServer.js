// LOCAL DEV/UI-TEST SERVER (never deployed). Runs the real Worker app and real bot logic on fakes
// (SQLite-backed fake D1, fake Discord) behind a normal HTTP port, so a real browser can drive the real
// dashboard files. Test-only helpers: /__dev/session mints a login cookie, /__dev/drain lets the bot work.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OWNER, OWNED_GUILD, STAFF, ROLE_OK, startFullStack } from '../helpers/fullStack.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../dashboard');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const port = Number(process.argv[2] ?? 4173);
const baseUrl = `http://127.0.0.1:${port}`;

const assets = { fetch: async (req) => {
  let p = new URL(req.url).pathname;
  if (p === '/') p = '/index.html';
  try { return new Response(await readFile(join(ROOT, p)), { headers: { 'content-type': TYPES[extname(p)] ?? 'application/octet-stream' } }); } catch { return new Response('not found', { status: 404 }); }
} };

const s = await startFullStack({ baseUrl, assets });
// a second, unregistered server owned by the same person (for the setup flow), and a staff person
s.w.fake.guilds.set(OWNER, [...s.w.fake.guilds.get(OWNER), { id: '123456789012345999', name: 'Brand New Server', owner: true, permissions: '0', icon: null }]);
s.w.fake.members.set(`${OWNER}:123456789012345999`, { roles: [] });
await s.w.db.snapshots.upsert({ guildId: '123456789012345999', botPresent: true, channels: [], roles: [] });
s.w.fake.users.set(STAFF, 'Staffer');
s.w.fake.guilds.set(STAFF, [{ id: OWNED_GUILD, name: 'Owned Server', owner: false, permissions: '0', icon: null }]);
s.w.fake.members.set(`${STAFF}:${OWNED_GUILD}`, { roles: [ROLE_OK] });
await s.provision();
for (let i = 0; i < 3; i += 1) await s.w.db.recordTransaction({ guildId: OWNED_GUILD, referenceId: `TRX-${String(i).padStart(16, 'A')}`, outcome: i === 1 ? 'failed' : 'successful', processedAt: new Date(Date.now() - 60_000 * (i + 1)).toISOString() });

createServer(async (req, res) => {
  const url = new URL(req.url, baseUrl);
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  if (url.pathname === '/__dev/session') {
    const user = url.searchParams.get('user') === 'staff' ? STAFF : OWNER;
    const session = await s.w.login(user);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ cookie: session.cookie }));
  }
  if (url.pathname === '/__dev/drain') { await s.drain(); res.writeHead(200); return res.end('ok'); }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  const request = new Request(url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
  const response = await s.w.app.handle(request, s.w.ctx);
  const out = {};
  response.headers.forEach((v, k) => { if (k !== 'set-cookie') out[k] = v; });
  const cookies = response.headers.getSetCookie?.() ?? [];
  if (cookies.length) out['set-cookie'] = cookies;
  res.writeHead(response.status, out);
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, '127.0.0.1', () => console.log(`ready ${baseUrl}`));
setInterval(() => s.drain().catch(() => {}), 700).unref?.(); // the "bot" polls on its own, like the real one
