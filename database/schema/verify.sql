-- Run this after applying fresh.sql. It must return exactly 13 rows.
SELECT name FROM sqlite_master
WHERE type = 'table' AND name IN
  ('shops','archive_batches','transactions','bot_tasks','guild_snapshots','endpoint_status','sessions','request_nonces','shop_webhooks','tickets','ticket_locks','order_drafts','ticket_timers')
ORDER BY name;
