-- 2026-12-12: cron.job_run_details had grown to 96 of the database's 114 MB (one row per
-- minute since June, never pruned). Keep 7 days; runs daily at 03:17 WIB, inside Postgres
-- (no Vercel call). Approved by Rama; first purge removed 195,517 rows, VACUUM FULL brought
-- the database to 22 MB. cron.schedule with an existing name updates that job.
select cron.schedule('sinaracast-purge-cron-log', '17 20 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$);
