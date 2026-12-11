-- Ringkasan totals per account per WIB month, computed in the DB.
-- The app only loads the latest 150 post_run rows, so "Semua waktu" used to cover ~2 weeks.
-- SECURITY INVOKER (default): post_run RLS (owner_rw) still limits rows to the caller's accounts.
create or replace function public.sinaracast_run_stats(p_channel_ids uuid[])
returns table (
  channel_id uuid, ym text, posts bigint, with_metrics bigint,
  views bigint, reach bigint, likes bigint, comments bigint, shares bigint, saves bigint, replies bigint
)
language sql stable
as $$
  select r.channel_id,
         to_char(coalesce(r.published_at, r.scheduled_at, r.created_at) at time zone 'Asia/Jakarta', 'YYYY-MM') as ym,
         count(*) as posts,
         count(*) filter (where coalesce(r.m_views, r.m_reach, r.m_likes, r.m_comments, r.m_shares, r.m_saves, r.m_replies) is not null) as with_metrics,
         coalesce(sum(r.m_views), 0)::bigint, coalesce(sum(r.m_reach), 0)::bigint, coalesce(sum(r.m_likes), 0)::bigint,
         coalesce(sum(r.m_comments), 0)::bigint, coalesce(sum(r.m_shares), 0)::bigint, coalesce(sum(r.m_saves), 0)::bigint,
         coalesce(sum(r.m_replies), 0)::bigint
  from post_run r
  where r.status = 'published' and r.channel_id = any(p_channel_ids)
  group by 1, 2
$$;
revoke all on function public.sinaracast_run_stats(uuid[]) from public, anon;
grant execute on function public.sinaracast_run_stats(uuid[]) to authenticated;
