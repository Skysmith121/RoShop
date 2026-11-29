# Deploying RoShop (no terminal needed)

You will create: a **Discord application**, a **D1 database**, the **dashboard Worker** (from GitHub), and the
**bot on Render**. Do everything once for **staging** (a test copy), verify it
([STAGING_VERIFICATION.md](STAGING_VERIFICATION.md)), then repeat for **production**. This is a fresh install:
there is no data to migrate or back up.

> Do not deploy to production until staging has passed the verification checklist.

## 0. Put the code on GitHub
Create a private GitHub repository and upload this project (the contents of this ZIP) to it.

## 1. Discord application
1. <https://discord.com/developers/applications> → **New Application**. (Use a separate one for staging.)
2. **General Information**: copy the **Application ID**.
3. **Bot** tab: **Reset Token** and copy the **bot token** (keep it secret). Under **Privileged Gateway Intents** switch **Message Content Intent ON** (needed so staff can check payment-proof attachments).
4. **OAuth2** tab: copy the **Client Secret**. Under **Redirects** add `YOUR_DASHBOARD_URL/auth/callback` (you will know the URL after step 3; come back and add it).

## 2. D1 database
1. Cloudflare dashboard → **Storage & Databases → D1 → Create database** (name `roshop-staging`, later `roshop`). Copy its **Database ID**.
2. Open the database → **Console**. Paste the whole contents of `database/schema/0001_initial.sql` and **Run**. (If the console rejects the long paste, run the file in pieces: one `CREATE …;` statement at a time.)
3. Paste `database/schema/verify.sql` and run it. It must list **9** tables.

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
   * `BOT_TO_DASHBOARD_SECRET` → a random string of at least 40 characters (you will paste the SAME value into Render).
   * `ENCRYPTION_KEY` → a different random string of at least 32 characters. **Keep a copy in a password manager**: webhook and session tokens are encrypted with it.
   * To make a random string: press F12 in your browser, open **Console**, run `btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(48))))`, copy the result.
5. Check `YOUR_DASHBOARD_URL/health` (should say `{"http":"ok"}`) and `/health/database` (should say `"database":"ok"`).

Rate limiting uses `ratelimits` bindings in `wrangler.jsonc` (needs Wrangler 4.36+, which Cloudflare's build uses by default). The `namespace_id` values must be unique in your account; change them if deploy complains.

## 4. Bot on Render
1. Render → **New → Web Service** → your repo. Runtime **Node**, build `npm install`, start `node bot/index.js`, health check path `/health`. (Or use `render.yaml`.)
2. Environment variables: `DISCORD_BOT_TOKEN`, `DASHBOARD_URL` (the Worker address), `BOT_TO_DASHBOARD_SECRET` (same as the Worker), `NODE_VERSION=22`.
3. Keep it awake: on the free plan, ping `…/health` every ~10 minutes (for example with cron-job.org). The 750 free hours are shared by every free service in the workspace; one always-on bot uses nearly all of them.
4. In the logs you should see `discord ready` and `shop configurations loaded`. If it says the Message Content intent is not enabled, switch it on in the Developer Portal and restart.

## 5. First use
1. Open the dashboard, log in with Discord, choose your server → **Add bot to server** (the button builds the correct invite, including **Manage Webhooks**).
2. **Create my shop**. The bot creates a private "RoShop Orders" category and a private payment-configuration channel.
3. **Access** page: choose the ticket-staff roles and grant roles the permissions you want.
4. **Settings**: add a payment method. In Discord, as the server owner, run `/roshop-qr` to upload its QR code.
5. **Shop panel**: publish it in a public channel.
6. Optional: **Notifications**: pick a **private** staff channel and set up the webhook.

## Updating or rotating
* Code changes: push to GitHub; Cloudflare and Render redeploy automatically.
* Rotating `ENCRYPTION_KEY`: set the new value as `ENCRYPTION_KEY` and `ENCRYPTION_KEY_VERSION=2`, and put the old value in `ENCRYPTION_KEY_PREVIOUS` with `ENCRYPTION_KEY_PREVIOUS_VERSION=1`. Sessions simply expire; set the webhook up again from the dashboard to re-encrypt it.
