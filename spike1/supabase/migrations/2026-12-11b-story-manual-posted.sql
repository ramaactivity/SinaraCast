-- "Sudah diposting" button on the Telegram reminder of a manual Story: the owner
-- confirms they posted it from the Instagram app. NULL = reminded, not confirmed.
alter table scheduled_post add column if not exists manual_posted_at timestamptz;
