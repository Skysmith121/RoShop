-- RoShop initial D1 schema (nine tables). Apply ONCE per database in the Cloudflare dashboard:
-- Workers & Pages > D1 > your database > Console. Paste this whole file and run it.
-- Every statement is idempotent (IF NOT EXISTS), so running it twice is harmless.
-- The Worker never creates or alters tables. It only checks that they exist (/health/database).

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

-- Dashboard -> bot task queue (the Worker never calls the bot; the bot claims tasks).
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

-- Channel and role names/IDs published by the bot (display data only, never used for authorization).
CREATE TABLE IF NOT EXISTS guild_snapshots (
  guild_id    TEXT PRIMARY KEY,
  bot_present INTEGER NOT NULL,
  channels    TEXT NOT NULL,
  roles       TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Single row: the bot's last sign of life.
CREATE TABLE IF NOT EXISTS heartbeat (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  last_seen_at  TEXT NOT NULL,
  discord_state TEXT,
  bot_version   TEXT
);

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

-- One-time request nonces for the bot's signed requests (replay protection that survives restarts).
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
