# Deploying RoShop (no terminal needed)

The Worker serves the dashboard and can answer Discord directly using HTTP Interactions. The instructions below describe
a fresh installation; an existing production deployment must follow the safety notes before any deployment or database
change.

> **Existing production deployment:** Do not edit `wrangler.jsonc` as part of this overhaul. Keep its active Worker,
> D1 binding/database ID, variables, and cron schedule unchanged. Do not run `database/schema/delete.sql` or
> `database/schema/fresh.sql` against an existing database. This overhaul adds five D1 tables and changes the
> `guild_snapshots` schema; an explicit, reviewed, non-destructive migration is required before the new ticket and
> snapshot workflows can run against production. No migration is applied by this code update.
>
> The existing configured Worker base URL is `https://roshop.kurtlouie69.workers.dev`; the Discord Interactions
> Endpoint URL, after deployment and configuration have been verified, is
> `https://roshop.kurtlouie69.workers.dev/discord`. Do not change Discord Developer Portal settings automatically.
> Keep any existing Render service unchanged; service decommissioning is a separate decision.

For a genuinely new installation, you may create a separate test copy, verify it
([STAGING_VERIFICATION.md](STAGING_VERIFICATION.md)), then set up production independently.

## 0. Put the code on GitHub
Create a private GitHub repository and upload this project (the contents of this ZIP) to it.

## 1. Discord application
1. <https://discord.com/developers/applications> → **New Application**. (Use a separate one for staging.)
2. **General Information**: copy the **Application ID**.
2b. Also on **General Information**, copy the **Public Key** (used to check that requests really come from Discord).
3. **Bot** tab: **Reset Token** and copy the **bot token** (keep it secret). Under **Privileged Gateway Intents** switch **Message Content Intent ON**. It is still required: it lets the Worker see a customer's payment-proof image when they press Submit, and it is the condition for the automatic closing of unpaid tickets.
4. **OAuth2** tab: copy the **Client Secret**. Under **Redirects** add `YOUR_DASHBOARD_URL/auth/callback` (you will know the URL after step 3; come back and add it).

## 2. D1 database
1. Cloudflare dashboard → **Storage & Databases → D1 → Create database** (name `roshop-staging`, later `roshop`). Copy its **Database ID**.
2. Open the new database → **Console** and paste the whole of `database/schema/fresh.sql`. `delete.sql` is destructive and is not needed for a new empty database. Never use either file to replace an existing production schema.
3. Paste `database/schema/verify.sql` and run it. It must list **13** tables.

## 3. Dashboard Worker (from GitHub)
1. Edit `wrangler.jsonc` in GitHub:
   * `d1_databases[0].database_id` (production) or `env.staging.d1_databases[0].database_id` (staging) → your Database ID.
   * `DISCORD_CLIENT_ID` → your Application ID.
   * `BASE_URL` → leave the placeholder for now (see below).
2. Cloudflare → **Workers & Pages → Create → Import a repository** → pick your repo.
   * Build command: leave empty. **Deploy command**: `npx wrangler deploy` (production) or `npx wrangler deploy --env staging` (staging).
3. After the first deploy, open the Worker → **Settings → Domains & Routes** and copy the `…workers.dev` address.
   Put it in `wrangler.jsonc` as `BASE_URL` (no trailing slash), commit, and let it redeploy. Add `BASE_URL/auth/callback` to the Discord redirects (step 1.4).
4. Worker → **Settings → Variables and Secrets → Add → Secret**:
   * `DISCORD_CLIENT_SECRET` → the OAuth2 client secret.
   * `DISCORD_TOKEN` → the bot token from step 1.3.
   * `DISCORD_PUBLIC_KEY` → the Public Key from step 1.2b.
   * `BOT_TO_DASHBOARD_SECRET` → keep the existing value configured on both the Worker and any existing bot service; it authenticates signed bot-to-Worker API requests.
   * `ENCRYPTION_KEY` → a different random string of at least 32 characters. **Keep a copy in a password manager**: webhook and session tokens are encrypted with it.
   * To make a random string: press F12 in your browser, open **Console**, run `btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(48))))`, copy the result.
5. Check `YOUR_DASHBOARD_URL/health` (should say `{"http":"ok"}`) and `/health/database` (should say `"database":"ok"`).

Rate limiting uses `ratelimits` bindings in `wrangler.jsonc` (needs Wrangler 4.36+, which Cloudflare's build uses by default). The `namespace_id` values must be unique in your account; change them if deploy complains.

## 4. Connect Discord HTTP Interactions
Discord sends every command, button and form to the Worker at `POST /discord`.
1. **Publish the slash commands** (once, and again whenever `worker/commands.js` changes). On any computer with Node 22:
   `DISCORD_TOKEN=<bot token> DISCORD_CLIENT_ID=<Application ID> npm run register-commands`
2. In the Developer Portal → **General Information → Interactions Endpoint URL**, enter `YOUR_DASHBOARD_URL/discord` and **Save**. Discord sends a signed test request first; the save only works when `DISCORD_PUBLIC_KEY` is set correctly and the Worker is deployed.
3. Run a command, press a button, then open the dashboard: the status indicator turns green after Discord's first request.
4. Do not stop or modify an existing Render service as part of this code update. Any cutover or decommissioning requires a separate, manually verified decision.
5. The Worker's configured cron trigger runs every 5 minutes in this repository: it closes tickets after their close delay, closes **unpaid tickets that have no receipt image** after 30 minutes (only while the Message Content intent is on), retries unsaved results and clears expired rows. The Worker does not sleep, so no uptime pinger is needed.

## 5. First use
1. Open the dashboard, log in with Discord, choose your server → **Add bot to server** (the button builds the correct invite, including **Manage Webhooks**).
2. **Create my shop**. The bot creates a private "RoShop Orders" category and a private payment-configuration channel.
3. **Access** page: choose the ticket-staff roles and grant roles the permissions you want.
4. **Settings**: add a payment method. In Discord, as the server owner, run `/roshop-qr` to upload its QR code.
5. **Shop panel**: publish it in a public channel.
6. Optional: **Notifications**: pick a **private** staff channel and set up the webhook.

## Updating or rotating
* Code changes: push to GitHub; Cloudflare redeploys automatically.
* Rotating `ENCRYPTION_KEY`: set the new value as `ENCRYPTION_KEY` and `ENCRYPTION_KEY_VERSION=2`, and put the old value in `ENCRYPTION_KEY_PREVIOUS` with `ENCRYPTION_KEY_PREVIOUS_VERSION=1`. Sessions simply expire; set the webhook up again from the dashboard to re-encrypt it.
