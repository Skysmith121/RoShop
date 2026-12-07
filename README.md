# RoShop

Discord-first shop management for Roblox sellers. Customers order inside Discord; staff handle orders in
private tickets; the owner runs the shop from a web dashboard.

* **Dashboard**: a Cloudflare **Worker** (web pages, API, Discord login) with a Cloudflare **D1** database.
* **Discord side**: the same Worker. Discord sends commands, buttons and forms to `POST /discord` (signature-checked, no
  Gateway, no bot process); the Worker answers at once and finishes the work afterwards, calling Discord's REST API directly.
* Orders, tickets, click locks, drafts and timers live in D1; the existing five-minute cron trigger closes, retries and cleans up.

> **Existing production deployments:** Do not edit `wrangler.jsonc` or run `database/schema/delete.sql` or
> `database/schema/fresh.sql` against the production D1 database. This overhaul adds tables and changes the
> `guild_snapshots` schema; see [docs/DEPLOY.md](docs/DEPLOY.md) for the required manual, non-destructive migration
> assessment and the configured Discord Interactions Endpoint URL.

```
 owner/staff browser ──▶  Cloudflare Worker  ◀── signed interactions (Discord → POST /discord) ──  Discord
                              │  (pages, API, login, tickets, cron)                              ▲
                              ▼                                                                  │
                        Cloudflare D1                          Worker ── REST (Bot token) ───────┘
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
* One Discord login covers the whole dashboard. Sessions last 7 days from login (never longer than Discord's own access token)
  and end on logout, on expiry, or as soon as Discord stops accepting the token. Sensitive changes (setup, access, staff roles,
  payment methods, webhook, archive confirmation) are still owner/role-checked live on every request. To also ask for a recent
  login on those, set `REAUTH_WINDOW_MINUTES` (for example `10`); leave it unset or `0` for one login per session.
* `/roshop-qr` (uploading a payment QR) is for the server owner only.

## Privacy

D1 holds shop settings, resolved-transaction records, task and ticket state, channel/role names for the dashboard's
pickers, temporary order-confirmation drafts (which expire), login sessions (with the user's Discord token **encrypted**),
one-time request nonces, and the notification webhook (token **encrypted**). The ticket's order message and payment-proof
image stay in the private Discord channel; D1 stores ticket identifiers and workflow state, not the image or message text.
Notifications never include customer order details or payment proof.

## Set it up

1. Follow **[docs/DEPLOY.md](docs/DEPLOY.md)** (no terminal needed).
2. Before relying on it, run the checks in **[docs/STAGING_VERIFICATION.md](docs/STAGING_VERIFICATION.md)** on a staging copy.
3. **[docs/REPORT.md](docs/REPORT.md)** lists exactly what has and has not been verified.

## Repository layout

| Path | What it is |
|---|---|
| `worker/` | The Cloudflare Worker: pipeline, login, live authorization, dashboard API, signed bot API, notifications, scheduled maintenance |
| `database/` | Database code and `schema/fresh.sql` (the thirteen tables), `delete.sql` (wipe) and `verify.sql`, applied by hand |
| `bot/` | The Discord bot: tickets, queue worker, webhooks, snapshots, recovery |
| `shared/` | Code used by both: constants, validation, permissions (RBAC), encryption, request signing |
| `dashboard/` | The web pages (plain HTML/CSS/JS, no build step) |
| `verify/` | Staging verification Worker (run against a throwaway staging database only) |
| `test/` | Automated tests (simulated Cloudflare/Discord) and a real-browser UI check |
| `wrangler.jsonc` | Worker configuration (production and `staging`) |
| `render.yaml` | Old Render configuration (not used once Discord points at the Worker) |

## Everyday commands

```
npm test              # automated tests (simulation; needs Node 22)
npm run dev:ui        # local dashboard on fakes, for the browser check
npm run test:ui       # real-browser check (needs Python Playwright and Chromium)
```

## Troubleshooting

* **Dashboard says "not configured correctly"** - a Worker setting or secret is missing or invalid. Check the required
  Worker settings and secrets listed in [docs/DEPLOY.md](docs/DEPLOY.md). Values are never shown in the error.
* **`/health/database` says `schema_missing`** - inspect the deployed schema and prepare a reviewed, non-destructive
  migration. Do not run `database/schema/delete.sql` or `database/schema/fresh.sql` against an existing database.
* **Status dot offline on the dashboard** - Discord has not contacted `POST /discord` yet. Check `DISCORD_PUBLIC_KEY` and
  `DISCORD_TOKEN`, the Interactions Endpoint URL in the Developer Portal, and that commands were registered.
* **Login fails** - the redirect URL in the Discord Developer Portal must be exactly `BASE_URL/auth/callback`.
* **Payment Proof says "unavailable"** - switch on **Message Content Intent** for the application in the Developer Portal.
* **Someone cannot open the dashboard** - the owner must grant their role access on the Access page. Being an
  administrator in Discord is not enough.
