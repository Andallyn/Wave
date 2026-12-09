-- Apply schema.sql before enabling this job on a Supabase project.
create extension if not exists pg_cron with schema pg_catalog;

select cron.schedule(
  'wave-due-reminders',
  '*/5 * * * *',
  'select public.wave_run_due_reminders();'
);
