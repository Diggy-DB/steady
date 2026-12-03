-- Study groups (Dec 5, 2026): plan study sessions with classmates.
--
-- A group has a name and a secret invite code: anyone with the code (the invite link) can join, up to 30 people.
-- Members see each other's names (as each chose to show it), the group's sessions, who's going, and the times when
-- everyone is free. Nobody sees anyone else's calendar: group_free_times() works the free times out inside the
-- database and returns only those, counting the members who share their busy times (share_busy: on by default,
-- each member's own choice). Event names never leave their owner's calendar.
--
-- A session ("CSE 232 exam review, Thu 7-9 PM") is saved once, as a moment in time. Each member who's going gets a
-- copy on their own calendar (calendar_events.group_session_id), in their own time zone, fixed (the AI plans around
-- it and never suggests moving it). When the session changes, every copy follows; when it's cancelled, the copies of
-- a session not over yet go. Leaving a group removes your copies of its sessions still to come; past ones stay.
--
-- Also here: new sessions are announced to the other members by push (collect_reminders, replaced), and repeating
-- events are read the same way as the app and the AI everywhere in the database (event_happens_on: every day, every
-- other week, a set number of times), so reminders now follow those too.
--
-- Needs 20261204120000_reminders.sql (the private schema and collect_reminders).


-- 1. Repeating events, read like src/lib/recurrence.js and ai/src/ai/recurrence.py --------------------------------
-- A rule is a small part of iCalendar's RRULE: FREQ=DAILY|WEEKLY, INTERVAL, BYDAY, UNTIL, COUNT, and the app's own
-- X-SKIP (days off, e.g. spring break). A rule it can't follow means the first day only, like the app.

create function public.rule_matches_day(freq text, every integer, byday text, first_day date, day date) returns boolean
language sql immutable set search_path = '' as $$
  select case freq
    when 'DAILY' then (day - first_day) % every = 0
    else (case when coalesce(byday, '') = ''
               then extract(dow from day) = extract(dow from first_day)
               else exists (select 1 from unnest(string_to_array(byday, ',')) d
                            where right(d, 2) = (array['SU','MO','TU','WE','TH','FR','SA'])[extract(dow from day)::int + 1]) end)
         and ((day - (first_day - (extract(isodow from first_day)::int - 1))) / 7) % every = 0
  end
$$;

create function public.event_happens_on(rule text, first_day date, day date) returns boolean
language plpgsql immutable set search_path = '' as $$
declare
  parts text := regexp_replace(coalesce(rule, ''), '^RRULE:', '');
  freq text := substring(parts from '(?:^|;)FREQ=([A-Z]+)');
  every integer := greatest(1, coalesce(substring(parts from '(?:^|;)INTERVAL=([0-9]{1,4})(?:;|$)')::integer, 1));
  byday text := substring(parts from '(?:^|;)BYDAY=([A-Z0-9,+-]+)');
  until_text text := substring(parts from '(?:^|;)UNTIL=([0-9]{8})');
  skip text := coalesce(substring(parts from '(?:^|;)X-SKIP=([0-9,]+)'), '');
  times integer := substring(parts from '(?:^|;)COUNT=([0-9]{1,4})(?:;|$)')::integer;
  counted integer := 0;
  d date;
begin
  if rule is null or freq is null or freq not in ('DAILY', 'WEEKLY') then
    return day = first_day;
  end if;
  if day < first_day or (until_text is not null and day > to_date(until_text, 'YYYYMMDD'))
     or not public.rule_matches_day(freq, every, byday, first_day, day) then
    return false;
  end if;
  if times is not null then  -- COUNT: the first n times (a skipped day still counts, as in the app)
    d := first_day;
    while d <= day and counted <= times and counted < 1000 loop
      if public.rule_matches_day(freq, every, byday, first_day, d) then counted := counted + 1; end if;
      d := d + 1;
    end loop;
    if counted > times then return false; end if;
  end if;
  return not (to_char(day, 'YYYYMMDD') = any(string_to_array(skip, ',')));
end $$;


-- 2. Groups and their members -------------------------------------------------------------------------------------

create table public.study_groups (
  group_id bigint generated always as identity primary key,
  name text not null check (btrim(name) <> '' and length(name) <= 80),
  -- the secret in the invite link: 12 random hex digits (the first 12 of a random UUID's are all random)
  invite_code text not null unique default substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)
    check (invite_code ~ '^[0-9a-f]{12}$'),
  created_at timestamptz not null default now()
);

create table public.group_members (
  group_id bigint not null references public.study_groups (group_id) on delete cascade,
  user_id uuid not null default auth.uid() references public.users (user_id) on delete cascade,
  display_name text not null check (btrim(display_name) <> '' and length(display_name) <= 60),  -- what the others see
  role text not null default 'member' check (role in ('owner', 'member')),
  share_busy boolean not null default true,  -- count my busy times when the group looks for a free time
  joined_at timestamptz not null default now(),
  primary key (group_id, user_id)
);
create index group_members_user on public.group_members (user_id);

-- Am I in this group / do I own it? (security definer: the policies below ask about group_members itself)
create function public.is_group_member(p_group_id bigint) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.group_members m where m.group_id = p_group_id and m.user_id = (select auth.uid()))
$$;
create function public.is_group_owner(p_group_id bigint) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.group_members m
                 where m.group_id = p_group_id and m.user_id = (select auth.uid()) and m.role = 'owner')
$$;
revoke execute on function public.is_group_member(bigint), public.is_group_owner(bigint) from public, anon;
grant execute on function public.is_group_member(bigint), public.is_group_owner(bigint) to authenticated;

alter table public.study_groups enable row level security;
create policy "members see their groups" on public.study_groups
  for select to authenticated using (public.is_group_member(group_id));
create policy "the owner renames the group" on public.study_groups
  for update to authenticated using (public.is_group_owner(group_id)) with check (public.is_group_owner(group_id));
create policy "the owner deletes the group" on public.study_groups
  for delete to authenticated using (public.is_group_owner(group_id));
revoke all on public.study_groups from anon;
revoke insert, update on public.study_groups from authenticated;  -- made by create_group(); only the name changes
grant update (name) on public.study_groups to authenticated;

alter table public.group_members enable row level security;
create policy "members see each other" on public.group_members
  for select to authenticated using (public.is_group_member(group_id));
create policy "members change their own name and sharing" on public.group_members
  for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "leave, or the owner removes someone" on public.group_members
  for delete to authenticated using (user_id = (select auth.uid()) or public.is_group_owner(group_id));
revoke all on public.group_members from anon;
revoke insert, update on public.group_members from authenticated;  -- joining is join_group(code)
grant update (display_name, share_busy) on public.group_members to authenticated;


-- 3. Sessions, and each member's copy on their calendar -----------------------------------------------------------

create table public.group_sessions (
  session_id bigint generated always as identity primary key,
  group_id bigint not null references public.study_groups (group_id) on delete cascade,
  created_by uuid default auth.uid() references public.users (user_id) on delete set null,
  name text not null check (btrim(name) <> '' and length(name) <= 100),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  place text not null default '' check (length(place) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at and ends_at <= starts_at + interval '12 hours')
);
create index group_sessions_group on public.group_sessions (group_id, starts_at);
create trigger group_sessions_updated_at before update on public.group_sessions
  for each row execute function public.set_updated_at();

alter table public.group_sessions enable row level security;
create policy "members see the sessions" on public.group_sessions
  for select to authenticated using (public.is_group_member(group_id));
create policy "who planned it, or the owner, cancels it" on public.group_sessions
  for delete to authenticated
  using ((created_by = (select auth.uid()) and public.is_group_member(group_id)) or public.is_group_owner(group_id));
revoke all on public.group_sessions from anon;
revoke insert, update on public.group_sessions from authenticated;  -- save_group_session() turns local times into moments

alter table public.calendar_events
  add column group_session_id bigint references public.group_sessions (session_id) on delete set null,
  add constraint calendar_events_group_session unique (group_session_id, user_id);  -- (its index finds the copies)

-- A copy can only point at a session of one of its owner's groups (otherwise anyone could link a copy to a stranger's
-- session id and read its name and times as the copy follows it).
create function private.check_group_copy() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.group_session_id is not null and not exists (
       select 1 from public.group_sessions s
       join public.group_members m on m.group_id = s.group_id and m.user_id = new.user_id
       where s.session_id = new.group_session_id) then
    raise exception 'That group session isn''t in one of your groups' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger calendar_events_group_copy before insert or update of group_session_id, user_id on public.calendar_events
  for each row execute function private.check_group_copy();

-- When a session changes, every copy follows (each in its owner's time zone).
create function private.group_session_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.calendar_events e
  set name = new.name,
      start_date = (new.starts_at at time zone u.timezone)::date, start_time = (new.starts_at at time zone u.timezone)::time,
      end_date = (new.ends_at at time zone u.timezone)::date, end_time = (new.ends_at at time zone u.timezone)::time
  from public.users u
  where e.group_session_id = new.session_id and u.user_id = e.user_id;
  return null;
end $$;
create trigger group_sessions_copies_follow after update of name, starts_at, ends_at on public.group_sessions
  for each row execute function private.group_session_changed();

-- A cancelled session that isn't over yet leaves everyone's calendar; a past one stays there, no longer linked.
create function private.group_session_cancelled() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.ends_at > now() then
    delete from public.calendar_events where group_session_id = old.session_id;
  end if;
  return old;
end $$;
create trigger group_sessions_cancelled before delete on public.group_sessions
  for each row execute function private.group_session_cancelled();

-- Someone left (or was removed, or deleted their account): their copies of sessions still to come go, past ones stay.
-- The last one out closes the group; an owner who leaves hands it to whoever joined first.
create function private.group_member_left() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.calendar_events e using public.group_sessions s
  where e.group_session_id = s.session_id and s.group_id = old.group_id and e.user_id = old.user_id and s.ends_at > now();
  update public.calendar_events e set group_session_id = null from public.group_sessions s
  where e.group_session_id = s.session_id and s.group_id = old.group_id and e.user_id = old.user_id;
  if not exists (select 1 from public.group_members m where m.group_id = old.group_id) then
    delete from public.study_groups g where g.group_id = old.group_id;
  elsif old.role = 'owner' and not exists (select 1 from public.group_members m where m.group_id = old.group_id and m.role = 'owner') then
    update public.group_members m set role = 'owner'
    where m.group_id = old.group_id
      and m.user_id = (select f.user_id from public.group_members f where f.group_id = old.group_id
                       order by f.joined_at, f.user_id limit 1);
  end if;
  return null;
end $$;
create trigger group_members_left after delete on public.group_members
  for each row execute function private.group_member_left();

revoke execute on function private.check_group_copy(), private.group_session_changed(), private.group_session_cancelled(),
  private.group_member_left() from public;


-- 4. What the app calls ---------------------------------------------------------------------------------------------

-- "Alex K." from the profile ("Member" if there's no name yet); each member can change theirs later.
create function private.display_name_of(who uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(nullif(left(btrim(u.first_name || case when btrim(u.last_name) <> ''
                                                    then ' ' || left(btrim(u.last_name), 1) || '.' else '' end), 60), ''),
                  'Member')
  from public.users u where u.user_id = who
$$;
revoke execute on function private.display_name_of(uuid) from public;

create function private.require_sign_in() returns uuid
language plpgsql stable set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in first' using errcode = '42501';
  end if;
  return auth.uid();
end $$;
revoke execute on function private.require_sign_in() from public;

-- A new group, with me as its owner.
create function public.create_group(p_name text) returns public.study_groups
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := private.require_sign_in();
  made public.study_groups;
begin
  if (select count(*) from public.group_members m where m.user_id = me) >= 20 then
    raise exception 'You''re in 20 groups already. Leave one first.' using errcode = '54000';
  end if;
  insert into public.study_groups (name) values (btrim(coalesce(p_name, ''))) returning * into made;
  insert into public.group_members (group_id, user_id, display_name, role)
  values (made.group_id, me, private.display_name_of(me), 'owner');
  return made;
end $$;

-- Before joining from an invite link: the group's name and size (nothing else, and only with the right code).
create function public.group_preview(p_code text) returns table (group_id bigint, name text, members integer, joined boolean)
language sql stable security definer set search_path = '' as $$
  select g.group_id, g.name, (select count(*)::integer from public.group_members m where m.group_id = g.group_id),
         exists (select 1 from public.group_members m where m.group_id = g.group_id and m.user_id = (select auth.uid()))
  from public.study_groups g
  where (select auth.uid()) is not null and g.invite_code = lower(btrim(p_code))
$$;

create function public.join_group(p_code text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := private.require_sign_in();
  target bigint;
begin
  select g.group_id into target from public.study_groups g where g.invite_code = lower(btrim(coalesce(p_code, '')));
  if target is null then
    raise exception 'That invite code doesn''t match a group. Ask for a new link.' using errcode = 'P0002';
  end if;
  if exists (select 1 from public.group_members m where m.group_id = target and m.user_id = me) then
    return target;
  end if;
  if (select count(*) from public.group_members m where m.group_id = target) >= 30 then
    raise exception 'This group is full (30 people).' using errcode = '54000';
  end if;
  if (select count(*) from public.group_members m where m.user_id = me) >= 20 then
    raise exception 'You''re in 20 groups already. Leave one first.' using errcode = '54000';
  end if;
  insert into public.group_members (group_id, user_id, display_name) values (target, me, private.display_name_of(me));
  return target;
end $$;

-- The owner makes a new invite link; the old one stops working.
create function public.reset_invite_code(p_group_id bigint) returns text
language plpgsql security definer set search_path = '' as $$
declare
  code text;
begin
  update public.study_groups g set invite_code = substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)
  where g.group_id = p_group_id and public.is_group_owner(p_group_id)
  returning g.invite_code into code;
  if code is null then
    raise exception 'Only the group''s owner can make a new invite link' using errcode = '42501';
  end if;
  return code;
end $$;

-- Put a session on my calendar ("I'm going"). Saying it twice is fine.
create function public.join_group_session(p_session_id bigint) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := private.require_sign_in();
  s public.group_sessions;
  zone text;
  copy_id bigint;
begin
  select * into s from public.group_sessions where session_id = p_session_id;
  if not found or not public.is_group_member(s.group_id) then
    raise exception 'That session isn''t in one of your groups' using errcode = '42501';
  end if;
  select e.event_id into copy_id from public.calendar_events e where e.group_session_id = p_session_id and e.user_id = me;
  if copy_id is not null then
    return copy_id;
  end if;
  select u.timezone into zone from public.users u where u.user_id = me;
  insert into public.calendar_events (user_id, name, start_date, start_time, end_date, end_time, changeable, created_by,
                                      group_session_id)
  values (me, s.name, (s.starts_at at time zone zone)::date, (s.starts_at at time zone zone)::time,
          (s.ends_at at time zone zone)::date, (s.ends_at at time zone zone)::time, false, 'USER', p_session_id)
  returning event_id into copy_id;
  return copy_id;
end $$;

-- Plan a session (p_session_id null) or change one, in my own time zone: a day, a start and an end (an end at or
-- before the start is the next day). A new session goes on my calendar too.
create function public.save_group_session(p_group_id bigint, p_name text, p_day date, p_start time, p_end time,
                                          p_place text default '', p_session_id bigint default null)
returns public.group_sessions
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := private.require_sign_in();
  zone text;
  starts timestamptz;
  ends timestamptz;
  saved public.group_sessions;
begin
  if not public.is_group_member(p_group_id) then
    raise exception 'You''re not in this group' using errcode = '42501';
  end if;
  select u.timezone into zone from public.users u where u.user_id = me;
  starts := (p_day + p_start) at time zone zone;
  ends := (p_day + p_end + case when p_end <= p_start then interval '1 day' else interval '0' end) at time zone zone;
  if p_session_id is null then
    if ends <= now() then
      raise exception 'That time is already over' using errcode = '22023';
    end if;
    insert into public.group_sessions (group_id, created_by, name, starts_at, ends_at, place)
    values (p_group_id, me, btrim(coalesce(p_name, '')), starts, ends, btrim(coalesce(p_place, '')))
    returning * into saved;
    perform public.join_group_session(saved.session_id);
  else
    update public.group_sessions s
    set name = btrim(coalesce(p_name, '')), starts_at = starts, ends_at = ends, place = btrim(coalesce(p_place, ''))
    where s.session_id = p_session_id and s.group_id = p_group_id
      and (s.created_by = me or public.is_group_owner(p_group_id))
    returning * into saved;
    if not found then
      raise exception 'Only who planned it, or the group''s owner, can change it' using errcode = '42501';
    end if;
  end if;
  return saved;
end $$;

-- Who's going to each session of a group (whose calendar has a copy).
create function public.group_going(p_group_id bigint) returns table (session_id bigint, user_id uuid)
language sql stable security definer set search_path = '' as $$
  select e.group_session_id, e.user_id
  from public.calendar_events e
  join public.group_sessions s on s.session_id = e.group_session_id
  join public.group_members m on m.group_id = s.group_id and m.user_id = e.user_id
  where s.group_id = p_group_id and public.is_group_member(p_group_id)
$$;

-- When everyone is free: from now through the next p_days days, between p_day_start and p_day_end in my time zone,
-- the stretches of at least p_minutes when no counted member has anything on their calendar. Counted: the members
-- who share their busy times, and me. Only the free times come back, never anyone's events.
create function public.group_free_times(p_group_id bigint, p_minutes integer default 60, p_days integer default 7,
                                        p_day_start time default '08:00', p_day_end time default '22:00')
returns table (day date, start_time time, end_time time, starts_at timestamptz, ends_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  me uuid := private.require_sign_in();
  zone text;
  today date;
  soonest timestamptz := date_bin('15 minutes', now() + interval '15 minutes' - interval '1 microsecond',
                                  timestamptz '2000-01-01 00:00:00+00');
begin
  if not public.is_group_member(p_group_id) then
    raise exception 'You''re not in this group' using errcode = '42501';
  end if;
  if p_minutes is null or p_minutes not between 15 and 480 or p_days is null or p_days not between 1 and 14
     or p_day_start is null or p_day_end is null or p_day_end <= p_day_start then
    raise exception 'Pick 15 minutes to 8 hours, 1 to 14 days, and a day that ends after it starts' using errcode = '22023';
  end if;
  select u.timezone into zone from public.users u where u.user_id = me;
  today := (now() at time zone zone)::date;
  return query
  with counted as (
    select m.user_id, u.timezone
    from public.group_members m join public.users u on u.user_id = m.user_id
    where m.group_id = p_group_id and (m.share_busy or m.user_id = me)
  ),
  around as (  -- a little wider than the search: members elsewhere in the world, events from the night before
    select g::date as d from generate_series(today - 2, today + p_days + 1, interval '1 day') g
  ),
  busy as (
    select (e.start_date + e.start_time) at time zone c.timezone as lo, (e.end_date + e.end_time) at time zone c.timezone as hi
    from public.calendar_events e join counted c on c.user_id = e.user_id
    where e.recurrence_rule is null and e.end_date >= today - 2 and e.start_date <= today + p_days + 1
    union all
    select (a.d + e.start_time) at time zone c.timezone, (a.d + (e.end_date - e.start_date) + e.end_time) at time zone c.timezone
    from public.calendar_events e join counted c on c.user_id = e.user_id cross join around a
    where e.recurrence_rule is not null and e.start_date <= a.d
      and public.event_happens_on(e.recurrence_rule, e.start_date, a.d)
  ),
  taken as (  -- (lo < hi: a clock change can squeeze a short event to nothing)
    select coalesce(range_agg(tstzrange(b.lo, b.hi)), '{}'::tstzmultirange) as m from busy b where b.lo < b.hi
  ),
  windows as (
    select greatest((w.d::date + p_day_start) at time zone zone, soonest) as lo, (w.d::date + p_day_end) at time zone zone as hi
    from generate_series(today, today + p_days - 1, interval '1 day') w(d)
  ),
  free as (
    select unnest(tstzmultirange(tstzrange(w.lo, w.hi)) - (select t.m from taken t)) as f
    from windows w where w.lo < w.hi
  )
  select (lower(f.f) at time zone zone)::date, (lower(f.f) at time zone zone)::time, (upper(f.f) at time zone zone)::time,
         lower(f.f), upper(f.f)
  from free f
  where upper(f.f) - lower(f.f) >= make_interval(mins => p_minutes)
  order by lower(f.f);
end $$;

revoke execute on function public.create_group(text), public.group_preview(text), public.join_group(text),
  public.reset_invite_code(bigint), public.join_group_session(bigint),
  public.save_group_session(bigint, text, date, time, time, text, bigint), public.group_going(bigint),
  public.group_free_times(bigint, integer, integer, time, time) from public, anon;
grant execute on function public.create_group(text), public.group_preview(text), public.join_group(text),
  public.reset_invite_code(bigint), public.join_group_session(bigint),
  public.save_group_session(bigint, text, date, time, time, text, bigint), public.group_going(bigint),
  public.group_free_times(bigint, integer, integer, time, time) to authenticated;


-- 5. Reminders: repeating events read like the app, and new group sessions announced --------------------------------
-- Same as 20261204120000_reminders.sql, except: repeating events use event_happens_on (every day, every other week,
-- COUNT), and the other members of a group hear about a new session within minutes of it being planned (once).

create or replace function public.collect_reminders() returns jsonb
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
       or (e.recurrence_rule is not null and e.start_date <= d.day
           and public.event_happens_on(e.recurrence_rule, e.start_date, d.day))
  ),
  event_due as (
    select h.user_id, 'event|' || h.event_id || '|' || h.day as ref,
           h.name as title,
           'Starts at ' || to_char(h.starts_at at time zone h.timezone, 'FMHH12:MI AM') ||
             ' (in ' || greatest(1, ceil(extract(epoch from h.starts_at - now()) / 60))::int || ' min)' as body,
           '/' as url
    from happening h
    where h.starts_at > now() and h.starts_at <= now() + make_interval(mins => h.event_minutes)
  ),
  task_due as (
    select p.user_id, 'tasks|' || (p.local_now::date + 1) as ref,
           'Due tomorrow' as title,
           string_agg(t.name, ', ' order by t.name) as body,
           '/' as url
    from people p
    join public.tasks t on t.user_id = p.user_id and t.date = p.local_now::date + 1 and t.status <> 'COMPLETED'
    where p.task_hour is not null and extract(hour from p.local_now) >= p.task_hour
    group by p.user_id, p.local_now
  ),
  group_news as (  -- a session planned in the last 30 minutes by someone else, still to come
    select p.user_id, 'group|' || s.session_id as ref,
           'New session · ' || g.name as title,
           s.name || ' · ' || to_char(s.starts_at at time zone p.timezone, 'Dy Mon FMDD, FMHH12:MI AM') as body,
           '/#/groups' as url
    from people p
    join public.group_members m on m.user_id = p.user_id
    join public.group_sessions s on s.group_id = m.group_id
    join public.study_groups g on g.group_id = s.group_id
    where s.created_at > now() - interval '30 minutes' and s.starts_at > now() and s.created_by is distinct from p.user_id
  ),
  due as (
    select * from event_due union all select * from task_due union all select * from group_news
  ),
  fresh as (  -- each reminder once: the ones not sent before are recorded now and go out
    insert into private.sent_reminders (user_id, ref)
    select due.user_id, due.ref from due
    on conflict do nothing
    returning user_id, ref
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth,
           'title', left(r.title, 120), 'body', left(r.body, 300), 'tag', f.ref, 'url', r.url)), '[]'::jsonb)
  into found
  from fresh f
  join due r on r.user_id = f.user_id and r.ref = f.ref
  join public.push_subscriptions s on s.user_id = f.user_id;

  delete from private.sent_reminders where sent_at < now() - interval '3 days';  -- old bookkeeping
  return found;
end $$;
revoke execute on function public.collect_reminders() from public, anon, authenticated;  -- the scheduler only
