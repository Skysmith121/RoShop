-- Run this after applying 0001_initial.sql. It must return exactly 9 rows.
SELECT name FROM sqlite_master
WHERE type = 'table' AND name IN
  ('shops','archive_batches','transactions','bot_tasks','guild_snapshots','heartbeat','sessions','request_nonces','shop_webhooks')
ORDER BY name;
