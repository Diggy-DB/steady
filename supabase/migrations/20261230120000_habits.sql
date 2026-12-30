-- Habits and streaks (Dec 30, 2026). Any repeating event can be made a habit ("Gym", every Mon, Wed and Fri). Each
-- time it comes round and is marked Done in the to-do list (event_checks), its streak goes up by one. Missing it once
-- is forgiven; missing it twice in a row starts the streak over at 0. Counting starts on the day it became a habit.
--
-- The streak is worked out here, from the event's repeat rule (event_happens_on: the same reading as the app, the AI
-- and reminders) and its Done ticks, so the app, the AI's daily overview and the study groups' streak race all see
-- the same number, and a tick from anywhere (the app, the Reminders sync) counts.
--
-- A habit can be shared: then the members of my study groups see its name and streak in the group's streak race
-- (group_streaks), and nothing else of my calendar. Off by default.
--
-- After a day with missed habits, the app asks once why (one question for all of them, not one each). The answer
-- goes in habit_skips, which the daily overview reads; an empty reason means "asked, chose not to say".
--
-- Needs 20261205120000_study_groups.sql (event_happens_on, groups) and 20261221120000_event_status_and_focus.sql.


-- 1. Habits ---------------------------------------------------------------------------------------------------------

create table public.habits (
  habit_id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users (user_id) on delete cascade,
  event_id bigint not null,
  started_on date not null default current_date,  -- the app sends the user's own today
  shared boolean not null default false,          -- in my study groups' streak race
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, event_id),
  -- counting starts when it becomes a habit: no back-dating (a day either side, for time zones)
  check (started_on between (created_at at time zone 'UTC')::date - 1 and (created_at at time zone 'UTC')::date + 1),
  -- only one of my own events; deleting the event ends the habit
  foreign key (event_id, user_id) references public.calendar_events (event_id, user_id) on delete cascade
);
create trigger habits_updated_at before update on public.habits
  for each row execute function public.set_updated_at();
alter table public.habits enable row level security;
create policy "own habits" on public.habits
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.habits from anon;
revoke update on public.habits from authenticated;
grant update (shared) on public.habits to authenticated;  -- the start day and the event stay as they were


-- 2. Why habits were skipped, one answer a day ------------------------------------------------------------------------

create table public.habit_skips (
  user_id uuid not null default auth.uid() references public.users (user_id) on delete cascade,
  date date not null,                                   -- the day the habits were missed
  missed text[] not null default '{}' check (cardinality(missed) <= 50),  -- their names then
  reason text not null default '' check (length(reason) <= 2000),          -- '' = chose not to say
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, date)
);
create trigger habit_skips_updated_at before update on public.habit_skips
  for each row execute function public.set_updated_at();
alter table public.habit_skips enable row level security;
create policy "own habit skips" on public.habit_skips
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.habit_skips from anon;


-- 3. The streak ------------------------------------------------------------------------------------------------------

-- One habit's streak on a day, walking every day it came round from its start: Done = +1; missed = forgiven once,
-- twice in a row = back to 0. Today's time doesn't count as missed until the day is over. At most 10 years back.
create function private.habit_progress(p_habit_id bigint, p_today date)
returns table (streak integer, best integer, misses integer, last_done date, due_today boolean, done_today boolean,
               missed_yesterday boolean)
language plpgsql stable set search_path = '' as $$
declare
  h record;
  done date[];
  d date;
begin
  streak := 0; best := 0; misses := 0; last_done := null;
  due_today := false; done_today := false; missed_yesterday := false;
  select hb.user_id, hb.event_id, hb.started_on, e.start_date, e.recurrence_rule into h
    from public.habits hb join public.calendar_events e on e.event_id = hb.event_id and e.user_id = hb.user_id
   where hb.habit_id = p_habit_id;
  if found then
    select coalesce(array_agg(c.date), '{}') into done from public.event_checks c
     where c.user_id = h.user_id and c.event_id = h.event_id and c.status = 'COMPLETED'
       and c.date between h.started_on and p_today;
    d := greatest(h.started_on, h.start_date, p_today - 3660);
    while d <= p_today loop
      if public.event_happens_on(h.recurrence_rule, h.start_date, d) then
        if d = any(done) then
          streak := streak + 1; misses := 0; best := greatest(best, streak); last_done := d;
          done_today := d = p_today;
        elsif d < p_today then
          misses := misses + 1;
          if misses >= 2 then streak := 0; end if;
          missed_yesterday := d = p_today - 1;
        end if;
        due_today := due_today or d = p_today;
      end if;
      d := d + 1;
    end loop;
  end if;
  return next;
end $$;
revoke execute on function private.habit_progress(bigint, date) from public;

-- My habits and their streaks. p_today: my today (the app sends it); left out, it's today in my time zone.
create function public.habit_streaks(p_today date default null)
returns table (habit_id bigint, event_id bigint, name text, shared boolean, started_on date, streak integer, best integer,
               misses integer, last_done date, due_today boolean, done_today boolean, missed_yesterday boolean)
language sql stable security definer set search_path = '' as $$
  select h.habit_id, h.event_id, e.name, h.shared, h.started_on,
         p.streak, p.best, p.misses, p.last_done, p.due_today, p.done_today, p.missed_yesterday
  from public.habits h
  join public.calendar_events e on e.event_id = h.event_id and e.user_id = h.user_id
  join public.users u on u.user_id = h.user_id
  cross join lateral private.habit_progress(h.habit_id, coalesce(p_today, (now() at time zone u.timezone)::date)) p
  where h.user_id = (select auth.uid())
  order by h.created_at, h.habit_id
$$;
revoke execute on function public.habit_streaks(date) from public, anon;
grant execute on function public.habit_streaks(date) to authenticated;

-- A study group's streak race: every member's shared habits, longest streak first, each on that member's own today.
-- Members only; what they see is each person's name in the group, the habit's name and its streak.
create function public.group_streaks(p_group_id bigint)
returns table (user_id uuid, display_name text, habit_id bigint, name text, streak integer, best integer, done_today boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_sign_in();
  if not public.is_group_member(p_group_id) then
    raise exception 'Only the group''s members see its streak race' using errcode = '42501';
  end if;
  return query
    select m.user_id, m.display_name, h.habit_id, e.name, p.streak, p.best, p.done_today
    from public.group_members m
    join public.habits h on h.user_id = m.user_id and h.shared
    join public.calendar_events e on e.event_id = h.event_id and e.user_id = h.user_id
    join public.users u on u.user_id = m.user_id
    cross join lateral private.habit_progress(h.habit_id, (now() at time zone u.timezone)::date) p
    where m.group_id = p_group_id
    order by p.streak desc, p.best desc, m.display_name, e.name;
end $$;
revoke execute on function public.group_streaks(bigint) from public, anon;
grant execute on function public.group_streaks(bigint) to authenticated;
