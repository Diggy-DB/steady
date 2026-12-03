-- Reminders as push notifications (Dec 3, 2026): "CSE 232 lecture in 15 minutes", "Due tomorrow: HW 3, Lab report".
--
-- How it works, with no admin key anywhere:
--   1. Each device that turns reminders on (Settings) saves its push subscription (push_subscriptions). Each person
--      picks how long before an event, and at what hour to hear about tomorrow's tasks (reminder_settings).
--   2. Every 5 minutes Supabase's scheduler (pg_cron, set up once by supabase/setup/setup_reminders.sh) calls
--      collect_reminders(): the reminders now due, each marked as sent so it never comes twice, and posts them to the
--      Edge Function send-reminders (pg_net), with a shared secret.
--   3. The function sends them with the VAPID keys. A device that's gone (the push service says 404 / 410) is removed
--      with push_failed(secret, endpoints).


-- 1. What each device and person chose -----------------------------------------------------------------------

create table public.push_subscriptions (
  subscription_id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users (user_id) on delete cascade,
  endpoint text not null unique check (endpoint ~ '^https://' and length(endpoint) <= 1000),
  p256dh text not null check (length(p256dh) between 1 and 200),
  auth text not null check (length(auth) between 1 and 100),
  created_at timestamptz not null default now()
);
alter table public.push_subscriptions enable row level security;
create policy "own push subscriptions" on public.push_subscriptions
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.push_subscriptions from anon;

create table public.reminder_settings (
  user_id uuid primary key default auth.uid() references public.users (user_id) on delete cascade,
  enabled boolean not null default true,
  event_minutes smallint not null default 15 check (event_minutes between 5 and 120),  -- before each event
  task_hour smallint default 20 check (task_hour between 0 and 23),                    -- tomorrow's tasks; null = never
  updated_at timestamptz not null default now()
);
alter table public.reminder_settings enable row level security;
create policy "own reminder settings" on public.reminder_settings
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.reminder_settings from anon;


-- 2. Bookkeeping only the database itself reads (the private schema isn't served by the API) ---------------------

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
create table private.sent_reminders (
  user_id uuid not null references public.users (user_id) on delete cascade,
  ref text not null,  -- 'event|<id>|<date>' or 'tasks|<date>'
  sent_at timestamptz not null default now(),
  primary key (user_id, ref)
);
create table private.app_secrets (name text primary key, value text not null);  -- set by the setup script, not in git


-- 3. The reminders due now --------------------------------------------------------------------------------------
-- An event: from event_minutes before it starts until it starts (a missed scheduler run still reminds, late).
-- Weekly classes (the app's FREQ=WEEKLY;BYDAY=...;UNTIL=...;X-SKIP=... rules) count on their days.
-- Tomorrow's tasks: once a day, from task_hour (local) on, if any are due tomorrow and not done.

create function public.collect_reminders() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  found jsonb;
begin
  with people as (
    select r.user_id, r.event_minutes, r.task_hour, u.timezone,
           (now() at time zone u.timezone) as local_now
    from public.reminder_settings r
    join public.users u on u.user_id = r.user_id
    where r.enabled and exists (select 1 from public.push_subscriptions s where s.user_id = r.user_id)
  ),
  days as (  -- today and tomorrow, local (an event 10 minutes after midnight is reminded the evening before)
    select p.*, d::date as day
    from people p, generate_series(p.local_now::date, p.local_now::date + 1, interval '1 day') d
  ),
  happening as (
    select d.user_id, d.event_minutes, e.event_id, e.name, d.day,
           ((d.day + e.start_time) at time zone d.timezone) as starts_at, d.timezone
    from days d
    join public.calendar_events e on e.user_id = d.user_id
    where (e.recurrence_rule is null and e.start_date = d.day)
       or (e.recurrence_rule ~ '^FREQ=WEEKLY' and e.start_date <= d.day
           and position((array['SU','MO','TU','WE','TH','FR','SA'])[extract(dow from d.day)::int + 1]
                        in coalesce(substring(e.recurrence_rule from 'BYDAY=([A-Z,]+)'), '')) > 0
           and (substring(e.recurrence_rule from 'UNTIL=([0-9]{8})') is null
                or to_date(substring(e.recurrence_rule from 'UNTIL=([0-9]{8})'), 'YYYYMMDD') >= d.day)
           and position(to_char(d.day, 'YYYYMMDD') in coalesce(substring(e.recurrence_rule from 'X-SKIP=([0-9,]+)'), '')) = 0)
  ),
  event_due as (
    select h.user_id, 'event|' || h.event_id || '|' || h.day as ref,
           h.name as title,
           'Starts at ' || to_char(h.starts_at at time zone h.timezone, 'FMHH12:MI AM') ||
             ' (in ' || greatest(1, ceil(extract(epoch from h.starts_at - now()) / 60))::int || ' min)' as body
    from happening h
    where h.starts_at > now() and h.starts_at <= now() + make_interval(mins => h.event_minutes)
  ),
  task_due as (
    select p.user_id, 'tasks|' || (p.local_now::date + 1) as ref,
           'Due tomorrow' as title,
           string_agg(t.name, ', ' order by t.name) as body
    from people p
    join public.tasks t on t.user_id = p.user_id and t.date = p.local_now::date + 1 and t.status <> 'COMPLETED'
    where p.task_hour is not null and extract(hour from p.local_now) >= p.task_hour
    group by p.user_id, p.local_now
  ),
  fresh as (  -- each reminder once: the ones not sent before are recorded now and go out
    insert into private.sent_reminders (user_id, ref)
    select user_id, ref from (select user_id, ref from event_due union all select user_id, ref from task_due) due
    on conflict do nothing
    returning user_id, ref
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth,
           'title', r.title, 'body', left(r.body, 300), 'tag', f.ref, 'url', '/')), '[]'::jsonb)
  into found
  from fresh f
  join (select * from event_due union all select * from task_due) r on r.user_id = f.user_id and r.ref = f.ref
  join public.push_subscriptions s on s.user_id = f.user_id;

  delete from private.sent_reminders where sent_at < now() - interval '3 days';  -- old bookkeeping
  return found;
end $$;
revoke execute on function public.collect_reminders() from public, anon, authenticated;  -- the scheduler only


-- 4. A device that's gone: the Edge Function reports it, with the shared secret --------------------------------

create function public.push_failed(secret text, endpoints text[]) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  removed integer := 0;
begin
  if secret is null or length(secret) < 32
     or secret is distinct from (select value from private.app_secrets where name = 'reminders') then
    return 0;
  end if;
  delete from public.push_subscriptions where endpoint = any(endpoints);
  get diagnostics removed = row_count;
  return removed;
end $$;
revoke execute on function public.push_failed(text, text[]) from public, authenticated;
grant execute on function public.push_failed(text, text[]) to anon;
