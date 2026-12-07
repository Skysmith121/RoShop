-- RoShop: WIPE the D1 database (test data only). Run this in the Cloudflare dashboard:
-- Workers & Pages > D1 > your database > Console. It removes EVERY RoShop table, index and trigger, old and new,
-- so it works on the old nine-table schema and on the new one. Then run fresh.sql, then verify.sql.
-- THIS DESTROYS ALL DATA IN THESE TABLES. Never run it against a database holding real orders.
-- Every statement uses IF EXISTS, so running it twice (or on an empty database) is harmless.
-- If the console rejects a long paste, run it in two or three pieces; the order below is safe at every cut.

-- Triggers (the schema has none today; listed so a future one cannot survive a wipe)
-- (none)

-- Indexes
DROP INDEX IF EXISTS one_open_batch_per_shop;
DROP INDEX IF EXISTS transactions_by_batch;
DROP INDEX IF EXISTS bot_tasks_one_active;
DROP INDEX IF EXISTS bot_tasks_claim;
DROP INDEX IF EXISTS bot_tasks_by_guild;
DROP INDEX IF EXISTS sessions_expiry;
DROP INDEX IF EXISTS nonces_expiry;
DROP INDEX IF EXISTS shop_webhooks_by_webhook_id;
DROP INDEX IF EXISTS snapshots_expiry;
DROP INDEX IF EXISTS tickets_by_channel;
DROP INDEX IF EXISTS tickets_by_guild_status;
DROP INDEX IF EXISTS tickets_open_by_customer;
DROP INDEX IF EXISTS ticket_locks_expiry;
DROP INDEX IF EXISTS order_drafts_by_user;
DROP INDEX IF EXISTS order_drafts_expiry;
DROP INDEX IF EXISTS ticket_timers_due;

-- Tables: children first, so foreign keys never block a drop
DROP TABLE IF EXISTS ticket_timers;
DROP TABLE IF EXISTS ticket_locks;
DROP TABLE IF EXISTS order_drafts;
DROP TABLE IF EXISTS tickets;
DROP TABLE IF EXISTS transactions;
DROP TABLE IF EXISTS archive_batches;
DROP TABLE IF EXISTS shop_webhooks;
DROP TABLE IF EXISTS bot_tasks;
DROP TABLE IF EXISTS guild_snapshots;
DROP TABLE IF EXISTS endpoint_status;
DROP TABLE IF EXISTS heartbeat;       -- old schema only (replaced by endpoint_status)
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS request_nonces;
DROP TABLE IF EXISTS shops;
