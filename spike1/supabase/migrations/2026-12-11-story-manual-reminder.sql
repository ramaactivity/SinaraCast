-- Story "posting manual": Instagram's API cannot add music, polls, questions or
-- other stickers. For those Stories the engine does NOT publish; at the scheduled
-- time it sends the file + sticker note (stored in caption, unused by IG Stories)
-- to the owner's Telegram, and the owner posts it from the Instagram app.
-- Status then becomes 'published' (the system's job is done); the UI shows it as
-- "Diingatkan" because manual_post is true.
alter table scheduled_post add column if not exists manual_post boolean not null default false;
