-- RoShop consolidated D1 schema for the Cloudflare-only setup (Discord HTTP Interactions, no Render, no Gateway).
-- Thirteen tables. Replaces 0001_initial.sql. Apply ONCE per database in the Cloudflare dashboard:
-- Workers & Pages > D1 > your database > Console. Run delete.sql first if the database still holds the old schema,
-- then paste this whole file and run it, then run verify.sql (it must list 13 tables).
-- Every statement is idempotent (IF NOT EXISTS), so running it twice is harmless.
-- The Worker never creates or alters tables. It only checks that they exist (/health/database).
-- All timestamps are ISO-8601 UTC text. Discord IDs are text (they exceed 53 bits).

-- ---------------------------------------------------------------------------------------------------------------
-- Shops, orders ledger and archives (unchanged from the old schema)
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS shops (
  guild_id   TEXT PRIMARY KEY,
  config     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archive_batches (
  archive_id       TEXT PRIMARY KEY,
  guild_id         TEXT NOT NULL REFERENCES shops(guild_id),
  status           TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'completed')),
  record_count     INTEGER NOT NULL DEFAULT 0,
  successful_count INTEGER NOT NULL DEFAULT 0,
  failed_count     INTEGER NOT NULL DEFAULT 0,
  max_processed_at TEXT,
  created_at       TEXT NOT NULL,
  confirmed_at     TEXT,
  completed_at     TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS one_open_batch_per_shop
  ON archive_batches (guild_id) WHERE status IN ('pending', 'confirmed');

CREATE TABLE IF NOT EXISTS transactions (
  guild_id     TEXT NOT NULL REFERENCES shops(guild_id),
  reference_id TEXT NOT NULL,
  outcome      TEXT NOT NULL CHECK (outcome IN ('successful', 'failed')),
  processed_at TEXT NOT NULL,
  archive_id   TEXT REFERENCES archive_batches(archive_id),
  PRIMARY KEY (guild_id, reference_id)
);

CREATE INDEX IF NOT EXISTS transactions_by_batch
  ON transactions (guild_id, archive_id, processed_at);

-- ---------------------------------------------------------------------------------------------------------------
-- Dashboard jobs. The Worker now runs these itself (right after the request, and again from the cron trigger if one
-- did not finish). The table stays as the job ledger: it gives the dashboard task status, de-duplication, attempt
-- counting and expiry. The lease columns now fence two Worker invocations from running the same job twice.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bot_tasks (
  task_id          TEXT PRIMARY KEY,
  guild_id         TEXT NOT NULL,
  type             TEXT NOT NULL CHECK (type IN ('setup_guild', 'sync_shop', 'publish_panel', 'refresh_guild_info', 'ensure_webhook', 'remove_webhook')),
  payload          TEXT NOT NULL,
  dedupe_key       TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('queued', 'leased', 'succeeded', 'failed', 'expired', 'dead')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 8,
  available_at     TEXT NOT NULL,
  lease_id         TEXT,
  lease_expires_at TEXT,
  result           TEXT,
  error_code       TEXT,
  error_message    TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  expires_at       TEXT NOT NULL,
  completed_at     TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS bot_tasks_one_active
  ON bot_tasks (guild_id, dedupe_key) WHERE status IN ('queued', 'leased');
CREATE INDEX IF NOT EXISTS bot_tasks_claim ON bot_tasks (status, available_at);
CREATE INDEX IF NOT EXISTS bot_tasks_by_guild ON bot_tasks (guild_id, created_at);

-- ---------------------------------------------------------------------------------------------------------------
-- Cache of what Discord says about a guild, filled on demand with REST reads (no Gateway events any more).
-- Display data only. owner_id is a hint: sensitive actions still ask Discord live and never trust this row alone.
-- Rows past expires_at are re-read from Discord the next time they are needed.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS guild_snapshots (
  guild_id    TEXT PRIMARY KEY,
  bot_present INTEGER NOT NULL,
  owner_id    TEXT,
  channels    TEXT NOT NULL,
  roles       TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS snapshots_expiry ON guild_snapshots (expires_at);

-- Single row for the dashboard's HTTP endpoint indicator (replaces the old Gateway "bot online" heartbeat).
-- The Worker stamps last_interaction_at on every verified interaction, last_ping_at when Discord pings the endpoint,
-- and last_error_* when a request fails signature verification or a handler fails.
CREATE TABLE IF NOT EXISTS endpoint_status (
  id                  INTEGER PRIMARY KEY CHECK (id = 1),
  last_interaction_at TEXT,
  last_ping_at        TEXT,
  last_error_at       TEXT,
  last_error_code     TEXT,
  updated_at          TEXT NOT NULL
);

-- ---------------------------------------------------------------------------------------------------------------
-- Dashboard login
-- ---------------------------------------------------------------------------------------------------------------

-- OAuth login states (kind = 'oauth') and dashboard sessions (kind = 'user').
-- Only a SHA-256 hash of the session identifier is stored. The Discord access token is encrypted.
CREATE TABLE IF NOT EXISTS sessions (
  session_hash     TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('oauth', 'user')),
  csrf             TEXT,
  user_id          TEXT,
  user_name        TEXT,
  avatar           TEXT,
  token_ciphertext TEXT,
  token_iv         TEXT,
  key_version      INTEGER,
  created_at       TEXT NOT NULL,
  expires_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);

-- One row per interaction already handled (nonce = the Discord interaction id). Discord can deliver the same
-- interaction twice; the second delivery finds its row and is ignored. Rows are purged after expires_at.
CREATE TABLE IF NOT EXISTS request_nonces (
  nonce      TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS nonces_expiry ON request_nonces (expires_at);

-- At most one RoShop-managed notification webhook per shop. The token is encrypted (AES-256-GCM).
CREATE TABLE IF NOT EXISTS shop_webhooks (
  guild_id          TEXT PRIMARY KEY REFERENCES shops(guild_id),
  channel_id        TEXT NOT NULL,
  webhook_id        TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  secret_iv         TEXT NOT NULL,
  key_version       INTEGER NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('active', 'stale')),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS shop_webhooks_by_webhook_id ON shop_webhooks (webhook_id);

-- ---------------------------------------------------------------------------------------------------------------
-- Tickets (new). Discord has no server memory for a stateless Worker, so the facts that decide who may click what
-- live here instead of in bot memory.
-- ---------------------------------------------------------------------------------------------------------------

-- One row per order ticket. The claim and review fields below are the authority for the button rules
-- (claimed staff verify payments; the owner or transaction-resolvers decide success/fail), checked together with the
-- clicker's interaction.member roles. Payment-method choice and proof bookkeeping stay in the ticket message footer.
CREATE TABLE IF NOT EXISTS tickets (
  ticket_id        TEXT PRIMARY KEY,
  guild_id         TEXT NOT NULL REFERENCES shops(guild_id),
  channel_id       TEXT NOT NULL,
  message_id       TEXT,
  customer_id      TEXT NOT NULL,
  service_id       TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('Order Submitted', 'Awaiting Payment', 'Payment Proof Submitted', 'Payment Under Review', 'Awaiting Fulfillment', 'Fulfillment In Progress', 'Closed')),
  claimer_id       TEXT,
  reviewer_id      TEXT,
  fulfiller_id     TEXT,
  proof_message_id TEXT,
  rejections       INTEGER NOT NULL DEFAULT 0,
  resolution       TEXT,    -- JSON {referenceId, processedAt, outcome, ambiguous, force, done}; null until success/fail is pressed
  version          INTEGER NOT NULL DEFAULT 1,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  closed_at        TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS tickets_by_channel ON tickets (channel_id);
CREATE INDEX IF NOT EXISTS tickets_by_guild_status ON tickets (guild_id, status);
CREATE INDEX IF NOT EXISTS tickets_open_by_customer ON tickets (guild_id, customer_id) WHERE status <> 'Closed';

-- Per-ticket click lock: takes the place of the bot's in-memory per-ticket queue, so two clicks on the same ticket
-- cannot run at once. A handler takes the row (insert, or take over an expired one), works, then deletes it.
-- expires_at is a short safety limit so a crashed invocation can never lock a ticket for good.
CREATE TABLE IF NOT EXISTS ticket_locks (
  ticket_id   TEXT PRIMARY KEY,
  holder      TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ticket_locks_expiry ON ticket_locks (expires_at);

-- Order-confirmation drafts: what the customer entered and the looked-up Roblox account, waiting for "Confirm".
-- Takes the place of the bot's in-memory drafts. A draft is used at most once (state moves to 'creating' atomically).
CREATE TABLE IF NOT EXISTS order_drafts (
  draft_id   TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  service_id TEXT NOT NULL,
  game_key   TEXT,
  state      TEXT NOT NULL CHECK (state IN ('looking_up', 'confirm', 'creating', 'done')),
  payload    TEXT NOT NULL,  -- JSON: validated order values, price lines, looked-up profile
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS order_drafts_by_user ON order_drafts (guild_id, user_id);
CREATE INDEX IF NOT EXISTS order_drafts_expiry ON order_drafts (expires_at);

-- Timers the cron trigger acts on once due_at has passed. Takes the place of the bot's in-memory timers.
--   unpaid_close     close a ticket that never got a payment proof inside the shop's timeout
--   close_delete     delete or lock the channel after the order finished (the close delay)
--   resolution_retry retry recording a success/fail result that did not save
CREATE TABLE IF NOT EXISTS ticket_timers (
  ticket_id  TEXT NOT NULL REFERENCES tickets(ticket_id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('unpaid_close', 'close_delete', 'resolution_retry')),
  due_at     TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (ticket_id, kind)
);

CREATE INDEX IF NOT EXISTS ticket_timers_due ON ticket_timers (due_at);
