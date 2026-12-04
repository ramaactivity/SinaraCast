-- Threads posts from Studio Konten: scheduled_post.post_type = 'threads' on a
-- platform='threads' channel. Text-only posts have no scheduled_post_media rows.
alter type post_type add value if not exists 'threads';
