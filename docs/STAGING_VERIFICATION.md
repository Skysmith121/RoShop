# Staging verification

Automated tests in this project run on **simulations** (a SQLite stand-in for D1 and a fake Discord). They prove
the logic and wiring but **not** how real Cloudflare D1, real Discord and real Render behave. This checklist does.
Work through it on **staging** (separate Worker, separate D1 database, separate Discord application and test server,
separate Render service) and record each result. Do not use production for any of this.

Send the results back (copy the report from part A and your Pass/Fail notes from part B) and anything that fails
gets fixed before production.

## A. Real D1 checks (about 2 minutes)

Runs RoShop's real database, queue, session, webhook, archive and crypto code inside a real Worker against your real
staging D1 database.

1. Apply `database/schema/0001_initial.sql` to the **staging** D1 database (see DEPLOY.md step 2).
2. In `wrangler.verify.jsonc` put your **staging** Database ID. Create a second Worker from the same GitHub repo with deploy command
   `npx wrangler deploy --config wrangler.verify.jsonc` (this deploys the Worker named `roshop-verify`).
3. In that Worker add the secret `VERIFY_TOKEN` (any 16+ random characters).
4. Open its `workers.dev` address, enter the token, press **Run all**.
5. Expect every line to be PASS and a final **ALL CHECKS PASSED**. Copy the **Report** box and send it back.
6. Delete the `roshop-verify` Worker afterwards.

What it proves (each a separate line):
`runtime` (Node compatibility available) · `schema_present` · `param_types_and_unicode` · `foreign_keys_enforced` ·
`constraint_error_detected` (real D1 error text is recognised) · `enqueue_dedupe_and_partial_index` ·
`claim_returning_and_leasing` (UPDATE … RETURNING works) · `lease_expiry_and_fencing` · `head_of_line_ordering` ·
`retry_backoff_and_expiry` · `claim_concurrency_inside_one_worker` · **`claim_race_across_requests`** (12 simultaneous
requests lease 12 distinct tasks; this is the real concurrency test) · `nonce_replay` · `oauth_state_one_time` ·
`session_encryption_roundtrip` · `webhook_store` · `archive_flow` (100 records, download, confirm, cleanup, exact totals) ·
`crypto_in_worker` (HMAC and AES-GCM in the real runtime) · `scheduled_job`.

## B. End-to-end on a staging Discord server

Prepare: staging Worker deployed and healthy, staging bot running on Render with the same secret, a **test Discord
server** where you are the owner, plus two spare Discord accounts: **Helper** (will get roles) and **Customer**.

| # | Do this | Expect | Result |
|---|---|---|---|
| 1 | Open `/health` and `/health/database` on the Worker | `ok` and `ok` | |
| 2 | Log in with Discord | You land on your server list. Login works with the redirect `BASE_URL/auth/callback`. Browser address bar shows no token | |
| 3 | In a private window, open the dashboard and look at the **Network** tab (F12) while logged in | No response contains a Discord token or webhook URL | |
| 4 | Choose the server → add the bot (invite button) → **Create my shop** | Progress "Waiting for the bot…", then the shop opens. In Discord: a private "RoShop Orders" category and a private payment-config channel exist | |
| 5 | As owner, **Access**: choose a ticket-staff role (give it to Helper); grant a different role `view` + `transactions.history` | Saves; a login within 10 minutes was required | |
| 6 | Log in as **Helper** (has only the ticket-staff role) | Helper does **not** see the dashboard server (no access granted) | |
| 7 | Give **Helper** an Administrator role in Discord, nothing else | Still no dashboard access, and in a ticket the RoShop staff buttons are refused ("not allowed") | |
| 8 | **Settings**: add payment method "GCash"; in Discord run `/roshop-qr` as owner and upload an image | QR is posted in the private channel; Helper running `/roshop-qr` is refused | |
| 9 | **Shop panel**: publish in a public channel | Panel appears; publishing again edits the same message (no duplicate) | |
| 10 | As **Customer**, press the panel button, fill the form | A private ticket appears with the order, payment instructions and QR. Only Customer and staff roles see it | |
| 11 | Customer uploads an image in the ticket. As Helper (ticket staff) press **Payment Proof** | Only Helper sees: "Payment proof attachment received. Payment has not been verified." Nothing is posted in the ticket. Customer pressing it is refused | |
| 12 | Customer presses **I've Sent Payment**; Helper presses **Payment Verified** | Status moves to Processing Order | |
| 13 | Helper presses **Mark Successful** | Refused (ticket-staff cannot resolve). Owner presses it | Transaction recorded once, ticket closes. Dashboard Transactions shows it | |
| 14 | Place a second order. After "Mark Successful", **stop the Worker** (or break `BOT_TO_DASHBOARD_SECRET`) before it records, then **restart the bot on Render** | Ticket stays "Resolution Pending"; after fixing the Worker and the restart it completes **once** and closes | |
| 15 | While waiting in step 14, check the dashboard Transactions | No duplicate record for that order | |
| 16 | **Notifications**: pick a **private** channel → Set up webhook → Send test message | "The webhook is ready"; test message arrives. Pick the same channel again → no second webhook appears in Discord | |
| 17 | Remove the webhook | Gone in Discord and in the dashboard | |
| 18 | Wait 11 minutes (or log in, then wait) and try to change a payment method | "Please confirm it is you"; after confirming you can save | |
| 19 | Remove a role from Helper in Discord while Helper is logged in | Helper's next dashboard action is refused immediately | |
| 20 | Resolve 100 orders (or use a test data tool) → Transactions → download archive → confirm | File contains only reference IDs and times; after confirm the list is cleared; totals unchanged | |
| 21 | Turn **Message Content Intent OFF** in the Developer Portal, restart the bot | Bot stays online; Payment Proof says detection is unavailable | |
| 22 | Check Render logs | No tokens, webhook URLs or order details appear | |
| 23 | Open the dashboard on a phone | Pages fit the screen and every button works | |

If any step differs from "Expect", note exactly what you saw and the time; the Worker has logs under **Observability** and
the bot under Render **Logs**.
