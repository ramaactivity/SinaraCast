-- 2026-12-12: Vercel Hobby "Fluid Active CPU" hit 75% of its 4h/30d limit. Almost all of
-- it was /api/cron being called every minute (plus a forgotten duplicate job in the old
-- Supabase project, now disabled) only to find nothing to do: in a 6-hour sample 171 of
-- 171 ticks had zero work.
--
-- Fix: Postgres decides every minute whether the tick has anything to do, and pg_cron
-- only calls Vercel when it does. The check costs nothing on Vercel.
--
-- 1. sinaracast_tick_counts(): the "is anything due?" counters, moved out of
--    sinaracast_tick_plan unchanged so the route and the gate share one definition.
-- 2. sinaracast_tick_plan(): same output as before (claim + counters).
-- 3. sinaracast_tick_gate(p_now): true when the route would do something this minute.
--    Fails open (returns true) on any error, so a broken gate never stops publishing.

CREATE OR REPLACE FUNCTION public.sinaracast_tick_counts(p_today text, p_stale timestamp with time zone)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select jsonb_build_object(
    'stuck_posts', (
      select count(*) from scheduled_post
      where status = 'publishing' and scheduled_at < p_stale),

    'stuck_runs', (
      select count(*) from post_run
      where status = 'publishing' and created_at < p_stale and scheduled_post_id is null),

    'resume_runs', (
      select count(*) from post_run
      where status = 'publishing' and ig_media_id is not null and created_at >= p_stale),

    'due_posts', (
      select count(*) from scheduled_post
      where status = 'scheduled' and scheduled_at <= now()),

    'token_due', (
      select count(*) from channel
      where platform in ('instagram', 'threads') and token_status = 'connected'
        and archived_at is null and access_token is not null
        and (token_expires_at is null or token_expires_at <= now() + interval '10 days')),

    'plan_metrics_due', (
      select count(*) from content_plan
      where auto_managed
        and status::text = 'posted'
        and platform::text = 'instagram'
        and format::text = any (array['feed','reels','carousel','video','single_image'])
        and metrics_source::text <> 'manual'   -- NULL ikut tersaring, sama seperti .neq() di PostgREST
        and post_run_id is not null
        and posted_at >= now() - interval '30 days'
        and (metrics_updated_at is null or metrics_updated_at <= now() - interval '24 hours')),

    -- Cerminan aturan di refreshRunMetricsDue: Story punya jendela 20 jam, feed/reels/
    -- Threads disegarkan sehari sekali, dan baris TikTok (platform lain) perlu dibekukan.
    'run_metrics_due', (
      select count(*)
      from post_run r
      left join scheduled_post sp on sp.id = r.scheduled_post_id
      left join channel c on c.id = r.channel_id
      where r.status = 'published' and r.metrics_final = false and r.ig_media_id is not null
        and (
          c.platform is null or c.platform not in ('instagram', 'threads')
          or coalesce(sp.post_type::text, 'story') = 'tiktok_video'
          or case
               when r.rule_id is not null or coalesce(sp.post_type::text, 'story') = 'story'
                 then r.published_at <= now() - interval '20 hours'
               else (r.metrics_pulled_at is null
                     or r.metrics_pulled_at <= now() - interval '24 hours')
             end
        )),

    'followers_due', (
      select count(*) from channel c
      where c.token_status = 'connected' and c.archived_at is null
        and not exists (
          select 1 from follower_snapshot f
          where f.channel_id = c.id and f.snap_date = p_today::date)),

    'special_sync_due', (
      select count(*) from app_user u
      where not exists (
        select 1 from app_settings s
        where s.owner_id = u.id and s.special_sync_on = p_today::date)),

    'special_reminder_due', (
      select count(*) from app_user u
      where not exists (
        select 1 from app_settings s
        where s.owner_id = u.id and s.special_reminder_on = p_today::date))
  );
$function$;

REVOKE ALL ON FUNCTION public.sinaracast_tick_counts(text, timestamp with time zone) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.sinaracast_tick_plan(p_today text, p_stale timestamp with time zone, p_minute timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_rows int;
begin
  -- Klaim menit ini. Kalau baris untuk menit yang sama sudah ada, berarti eksekusi
  -- lain sudah memegangnya → pemanggil berhenti tanpa mengerjakan apa pun.
  insert into public.cron_tick (minute_bucket)
  values (date_trunc('minute', p_minute))
  on conflict (minute_bucket) do nothing;
  get diagnostics v_rows = row_count;

  if v_rows = 0 then
    return jsonb_build_object('claimed', false);
  end if;

  delete from public.cron_tick where minute_bucket < now() - interval '1 day';

  return jsonb_build_object('claimed', true) || public.sinaracast_tick_counts(p_today, p_stale);
end;
$function$;

-- Mirrors route.js: isFireDay() + slotTimesFor() + the per-slot claim_key, for Instagram
-- channels that are connected, not paused, not archived, owner not in Mode Libur.
-- A slot keeps the gate open from its time until grace+1 minutes later (the extra minute
-- lets the route flag a missed run), but only while its claim_key is still free, so a slot
-- that already published costs no further ticks.
-- Everything the route does that is not modelled here (Mode Libur auto-resume, expiring
-- rules, day-level skip bookkeeping, catching up a missed slot) runs on the 10-minute
-- heartbeat, which lines up with the route's own `nowMin % 10 === 0` check.
CREATE OR REPLACE FUNCTION public.sinaracast_tick_gate(p_now timestamp with time zone DEFAULT now())
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_now timestamp := p_now at time zone 'Asia/Jakarta';
  v_today date := (p_now at time zone 'Asia/Jakarta')::date;
  v_min int := extract(hour from v_now)::int * 60 + extract(minute from v_now)::int;
  v_dow int := extract(dow from v_now)::int;          -- 0 = Minggu, sama dengan getUTCDay()
  v_weekend boolean := extract(dow from v_now)::int in (0, 6);
  v_counts jsonb;
begin
  if v_min % 10 = 0 then
    return true;
  end if;

  v_counts := public.sinaracast_tick_counts(v_today::text, p_now - interval '10 minutes');
  -- Pengingat Hari Spesial baru dikirim mulai 08:00 WIB (route.js), jadi sebelum itu
  -- angkanya memang > 0 tapi tidak ada kerjaan.
  if v_min < 8 * 60 then
    v_counts := v_counts - 'special_reminder_due';
  end if;
  if exists (select 1 from jsonb_each_text(v_counts) where value::bigint > 0) then
    return true;
  end if;

  return exists (
    select 1
    from recurring_rule r
    join channel c on c.id = r.channel_id
    left join app_settings s on s.owner_id = c.owner_id
    cross join lateral (
      select case when r.mode::text = 'schedule'
               then case when v_weekend then r.weekend_times else r.weekday_times end
               else r.post_times end as arr,
             case when r.mode::text = 'schedule'
               then case when v_weekend then r.weekend_time else r.weekday_time end
               else r.post_time end as single
    ) pick
    cross join lateral (
      select distinct to_char(t, 'HH24:MI') as hhmm,
             extract(hour from t)::int * 60 + extract(minute from t)::int as m
      from unnest(case when coalesce(cardinality(pick.arr), 0) > 0 then pick.arr
                       else array_remove(array[pick.single], null) end) t
    ) sl
    where r.active and r.archived_at is null
      and c.platform = 'instagram' and c.token_status = 'connected'
      and not c.paused and c.archived_at is null
      and not coalesce(s.pause_all, false)
      and (r.start_date is null or v_today >= r.start_date)
      and (r.end_date is null or v_today <= r.end_date)
      and (
        r.cadence_type::text = 'daily'
        or (r.cadence_type::text = 'weekdays' and v_dow = any (r.weekdays))
        or (r.cadence_type::text = 'every_n_days'
            and v_today - coalesce(r.start_date, (r.created_at at time zone 'Asia/Jakarta')::date) >= 0
            and (v_today - coalesce(r.start_date, (r.created_at at time zone 'Asia/Jakarta')::date))
                % coalesce(nullif(r.interval_days, 0), 2) = 0)
      )
      and v_min between sl.m and sl.m + coalesce(r.grace_minutes, 30) + 1
      and not exists (
        select 1 from post_run p
        where p.claim_key = 'auto:' || r.id || ':' || v_today || ':' || sl.hhmm)
  );
exception when others then
  return true; -- fail open: a broken gate must never stop publishing
end;
$function$;

REVOKE ALL ON FUNCTION public.sinaracast_tick_gate(timestamp with time zone) FROM PUBLIC, anon, authenticated;
