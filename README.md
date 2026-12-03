# RoShop

Discord-first shop management for Roblox sellers. Customers order inside Discord; staff handle orders in
private tickets; the owner runs the shop from a web dashboard.

* **Dashboard**: a Cloudflare **Worker** (web pages, API, Discord login) with a Cloudflare **D1** database.
* **Bot**: a Node.js Discord bot (discord.js) hosted on **Render**.
* The dashboard never calls the bot, and the bot holds no database credentials. The bot makes **outbound** calls
  only: it claims queued tasks, reports results, records transactions and publishes channel/role names.

```
 owner/staff browser ──▶  Cloudflare Worker  ◀── signed HTTPS (outbound only) ──  Discord bot (Render)
                              │  (web pages, API, login, queue)                        │
                              ▼                                                        ▼
                        Cloudflare D1                                               Discord
```

## What it does

* **Orders**: a panel in your server (a button, or a menu for several services) opens a form; the bot creates a
  private ticket with the order and your payment instructions and QR code.
* **Ticket flow**: Awaiting Payment → Verifying Payment → Processing Order → resolved (successful or failed).
  A resolved order is recorded once (stable reference ID, safe to retry, survives restarts) and the ticket closes.
* **Payment proof**: customers upload screenshots straight into their ticket. Staff press **Payment Proof** to
  check, privately, that an attachment exists (the answer is visible only to them; it never says the payment is verified).
* **Transactions and archives**: the dashboard shows lifetime totals. Every 100 resolved orders can be downloaded as
  a small file (reference IDs and times only) and then cleared. Totals stay exact.
* **Notifications** (optional): new orders and resolved transactions can be posted to a private staff channel through a
  webhook RoShop creates itself.

## Who can do what (permissions)

* The **server owner** can do everything and is the only person who can set the shop up, choose which roles get access,
  and choose the ticket-staff roles.
* Everything else is granted by the owner to **Discord roles**, on the **Access** page, one permission at a time:
  `view`, `tickets.manage`, `transactions.resolve`, `transactions.history`, `settings.edit`, `panel.publish`,
  `archive.manage`, `webhooks.manage`.
* **Discord's Administrator permission grants nothing in RoShop.**
* A **ticket-staff role** carries only `tickets.manage` (see tickets, verify or reject payments, check payment proof).
  It cannot resolve orders or open the dashboard unless the owner also grants that.
* Nobody can resolve their own order.
* Access is checked against Discord **live on every request** (current membership and roles), and queued bot tasks are
  checked **again when the bot runs them**. If Discord cannot confirm, nothing is shown or done.
* Sensitive changes (setup, access, staff roles, payment methods, webhook, archive confirmation) need a Discord login
  from the **last 10 minutes**. Sessions last 7 days from login (never longer than Discord's own access token).
* `/roshop-qr` (uploading a payment QR) is for the server owner only.

## Privacy

D1 holds: shop settings, resolved-transaction records (reference ID, outcome, time), archive bookkeeping, the task queue,
channel/role names for the dashboard's pickers, the bot's heartbeat, login sessions (identity and login time only, with the
user's Discord token **encrypted**), one-time request nonces, and the notification webhook (token **encrypted**).
It holds **no** customer names, Roblox usernames, order details, ticket text, payment proof or payment credentials.
Those live only in the private Discord ticket. Notifications never include them either.

## Set it up

1. Follow **[docs/DEPLOY.md](docs/DEPLOY.md)** (no terminal needed).
2. Before relying on it, run the checks in **[docs/STAGING_VERIFICATION.md](docs/STAGING_VERIFICATION.md)** on a staging copy.
3. **[docs/REPORT.md](docs/REPORT.md)** lists exactly what has and has not been verified.

## Repository layout

| Path | What it is |
|---|---|
| `worker/` | The Cloudflare Worker: pipeline, login, live authorization, dashboard API, signed bot API, notifications, scheduled maintenance |
| `database/` | Database code and `schema/0001_initial.sql` (the nine tables, applied by hand once) |
| `bot/` | The Discord bot: tickets, queue worker, webhooks, snapshots, recovery |
| `shared/` | Code used by both: constants, validation, permissions (RBAC), encryption, request signing |
| `dashboard/` | The web pages (plain HTML/CSS/JS, no build step) |
| `verify/` | Staging verification Worker (run against a throwaway staging database only) |
| `test/` | Automated tests (simulated Cloudflare/Discord) and a real-browser UI check |
| `wrangler.jsonc` | Worker configuration (production and `staging`) |
| `render.yaml` | Render configuration for the bot |

## Everyday commands

```
npm test              # automated tests (simulation; needs Node 22)
npm run dev:ui        # local dashboard on fakes, for the browser check
npm run test:ui       # real-browser check (needs Python Playwright and Chromium)
```

## Troubleshooting

* **Dashboard says "not configured correctly"** - a Worker setting or secret is missing or invalid. Check `BASE_URL`,
  `DISCORD_CLIENT_ID` and the three secrets. Values are never shown in the error.
* **`/health/database` says `schema_missing`** - paste `database/schema/0001_initial.sql` into the D1 console.
* **"Bot offline" on the dashboard** - the bot has not contacted the Worker for 90 seconds. Check Render logs and
  that `DASHBOARD_URL` and `BOT_TO_DASHBOARD_SECRET` match the Worker.
* **Login fails** - the redirect URL in the Discord Developer Portal must be exactly `BASE_URL/auth/callback`.
* **Payment Proof says "unavailable"** - switch on **Message Content Intent** for the bot in the Developer Portal and restart the bot.
* **Someone cannot open the dashboard** - the owner must grant their role access on the Access page. Being an
  administrator in Discord is not enough.
