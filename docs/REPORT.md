# RoShop implementation report

Status: **implemented and tested in simulation; NOT yet deployed or verified on real Cloudflare, Discord or Render.**
The build environment has no network access and no accounts, so it could not deploy a staging copy or run the real
checks. Everything needed to do that is included (configuration, schema, a verification Worker and a checklist). Nothing
below is claimed as verified unless it says so.

## What was built (Phase 1; Phase 2 is separate and not included)

* **Cloudflare Worker dashboard** on native D1 bindings: Discord login (one-time state, `__Host-` cookies, 4-hour absolute
  sessions, user token stored encrypted, refresh token discarded), **live authorization** on every request, the dashboard API,
  the bot's signed API with **persistent replay protection**, notifications, security headers, rate limiting, scheduled maintenance.
* **Fresh nine-table D1 schema** (`database/schema/0001_initial.sql`), applied by hand once. No migrations, no runtime schema creation.
* **Task queue in D1** (`setup_guild`, `sync_shop`, `publish_panel`, `refresh_guild_info`, `ensure_webhook`, `remove_webhook`):
  leases with fencing ids, per-guild ordering, dedupe, backoff, expiry, idempotent acknowledgement, adaptive polling (30 s idle, 3 s busy).
* **Bot (Render)**: outbound-only; queue worker with **execution-time re-authorization**; snapshots and heartbeat; health-only HTTP server;
  Message Content intent with preflight and fallback; 60-second resolution sweeper and 15-minute / on-reconnect ticket rescan.
* **Permissions**: owner-only setup, Access page, 8 scopes, ticket-staff roles = `tickets.manage` only, Administrator grants nothing,
  live re-check when resolving, 10-minute re-authentication for sensitive changes, staff-only ephemeral **Payment Proof** button.
* **Webhooks**: discovery or creation, reuse by application id, duplicate-safe across retries and restarts, AES-256-GCM at rest bound to its row,
  never sent to the browser, removal limited to RoShop-created webhooks, old webhook removed when the channel changes, test message.
* **Notifications**: fixed templates, one attempt plus at most one retry on an explicit Discord 429, never blocks core operations.
* **Dashboard UI**: queued-action progress, re-login prompt, permission-aware navigation, Access and Notifications pages.
* **Staging verification Worker** and checklist.

## Test record (simulations)

| Suite | Result |
|---|---|
| Backend: `npm test` (10 files, fake D1 + fake Discord, real Worker and bot logic) | **196 / 196 pass** (final full run) |
| Real-browser UI check (Chromium, fake backend) | **14 / 14 pass** |
| Staging verification kit dry-run against the fake D1 (checks the kit itself) | all checks pass, race 12/12 |

Per file: bot 23, bot2 31, botapi 31, database 21, queue 12, resolution 17, shared 19, startup 5, worker 27, worker2 10.

These prove logic, wiring, permission rules, failure handling and (for the UI) real-browser rendering. They do **not** prove real-service behaviour.

## NOT verified (needs staging; see STAGING_VERIFICATION.md)

* Real D1: `UPDATE … RETURNING`, the partial unique indexes, concurrent claims, error text recognition, parameter binding, foreign keys, console paste of the schema. (Part A of the checklist.)
* Cloudflare runtime: Node compatibility (`createHmac`, `timingSafeEqual`, `createHash`), static assets served with security headers, cron trigger, rate-limit binding, `waitUntil`, Worker CPU time on the free plan. (Part A covers the crypto; the rest is Part B.)
* Real Discord: live ownership lookup via the guild list (`after`/`limit` trick, with a scan fallback), single-member REST fetch **without** the Guild Members intent, webhook tokens returned when listing webhooks, per-channel webhook limit, modal/button behaviour, Message Content attachment access, rate limits for per-request live checks from Cloudflare addresses.
* Real Render: process start/stop, the intent preflight and fallback restart in `bot/index.js` (only the pieces are unit-tested), sleeping behaviour.
* The dashboard in real mobile browsers (a 390 px Chromium layout was checked).

If a Discord behaviour above does not hold, the code fails **closed** (access denied or task retried/failed with a clear message); it never fails open.

## Engineering decisions made (no approval needed, but you should know)

1. `/roshop-qr` is **server owner only**: changing a payment QR is a sensitive change and Discord has no equivalent of the dashboard's 10-minute re-login.
2. Ticket-staff roles are edited only on the owner-only Access page (removed from Settings), with a recent login.
3. The bot's permission pre-check uses its synced copy of the config (so a newly granted role works within seconds of the sync), while **resolving** re-reads the config live and fails closed if it cannot.
4. One webhook per shop. Changing channel queues removal of the old RoShop webhook (exact id, RoShop-created only).
5. A published panel whose acknowledgement was lost is **reused**, not duplicated (the bot finds its own panel in the channel).
6. Setup success also queues a `sync_shop` so the bot learns the new shop.
7. Settings saves that change the panel text queue a panel update only if the person also holds `panel.publish`; otherwise the dashboard says so.

## Known limitations

* Payment Proof looks at the newest 200 messages of the ticket; older proof is reported as not found (the reply says so).
* The 30-second polling idle interval means a task queued while the bot is idle can wait up to about 30 seconds (the UI says so).
* A notification can be missed if the Worker stops between recording a transaction and notifying (at-most-once by design).
* Config saves are last-write-wins (no revision column, by your decision).
* Free-plan Render sleeps a quiet service; keep the `/health` ping.

## Blockers (genuine, not worked around)

* No network or credentials in the build environment, so the staging deployment, real D1 checks, real Discord checks and a Render run could not be performed here.
* Values only you have are placeholders in `wrangler.jsonc` / `wrangler.verify.jsonc`: Database IDs, `BASE_URL`, `DISCORD_CLIENT_ID`. Rate-limit `namespace_id` values (48201/48202, staging 48211/48212) must be unique in your Cloudflare account.

## What you do next

1. Follow DEPLOY.md for **staging**. 2. Run STAGING_VERIFICATION.md part A, then part B. 3. Send back the report and any failures.
4. Only after all pass, repeat DEPLOY.md for production. No production deployment has been made.
