# Testing

## Automated tests (simulation)

`npm test` runs the whole suite on Node 22 with no network and no accounts. Cloudflare D1 is replaced by a SQLite
stand-in (`test/helpers/fakeD1Binding.js`) and Discord by a fake world (`test/helpers/fakeDiscord.js`). The real
Worker app and the real bot logic run on top of them, talking to each other through real signed requests.

| File | Covers |
|---|---|
| `database.test.js` | Transactions, archive state machine and recovery after interruption at every step, schema check, D1 adapter |
| `queue.test.js` | Task queue: dedupe, ordering, leasing, fencing, backoff, expiry, retention |
| `worker.test.js` | Login, sessions, live authorization, every permission scope, re-authentication, setup, access page |
| `worker2.test.js` | Dashboard API behaviour, validation, archive over the API, failure handling, rate limiting |
| `botapi.test.js` | The bot's signed API, replay protection, task effects, webhook credentials, notifications, scheduled purge |
| `bot.test.js` | Ticket lifecycle, orders, resolution and recovery, panel, QR command, health |
| `bot2.test.js` | Granular ticket/transaction permissions, Payment Proof, queue re-authorization, webhooks, snapshots, sweeper, intents |
| `resolution.test.js`, `shared.test.js` | Resolution rules, permission helpers, validation, config, signing, logging |
| `startup.test.js` | Real bot process start/stop, Worker entry module |

## Real-browser UI check (simulation backend)

```
node test/browser/devServer.js 4173 &
python3 test/browser/ui_check.py
```
Drives the real dashboard files in Chromium against the same fakes: pages render, queued actions show progress,
permissions hide sections, the re-login prompt appears, no console or CSP errors, phone layout.

## What simulations do NOT prove

Real D1 behaviour (concurrency, `RETURNING`, error text, limits), real Discord behaviour (interactions, intents,
permissions, rate limits), Cloudflare's runtime (Node compatibility, asset serving, headers, cron, rate-limit
binding), and Render's. Those are verified in staging: **[STAGING_VERIFICATION.md](STAGING_VERIFICATION.md)**.
