// The bot's only HTTP surface: health checks (for the uptime pinger). There are no inbound control
// endpoints; the dashboard never calls the bot.
import { createServer } from 'node:http';

export function createBotServer({ runtime, logger }) {
  function status() {
    const d = runtime.discord;
    return { http: 'ok', discord: d.state, ready: d.connected, messageContent: runtime.features.messageContent, shops: runtime.shops.size, openTickets: runtime.tickets.size };
  }

  const server = createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === '/health') return send(200, { http: 'ok' });
    if (req.method === 'GET' && path === '/health/discord') { const s = status(); return send(s.ready ? 200 : 503, { discord: s.discord }); }
    return send(404, { error: 'not_found' });
  });
  server.requestTimeout = 10_000;
  server.on('error', (e) => logger.error('health server error', { error: e }));

  return {
    server,
    listen: (port) => new Promise((resolve) => server.listen(port, '0.0.0.0', () => resolve(server.address().port))),
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}
