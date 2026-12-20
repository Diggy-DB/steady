-- Calendar events in the to-do list (Dec 20, 2026). Each day's to-do list shows that day's events too, and they can be
-- ticked off. Events stay in the calendar; tasks stay out of it (they can be done any time that day).
--
-- A tick is one row per event and day, so each week of a weekly class is ticked on its own. Nothing else changes:
-- deleting an event takes its ticks with it, an imported calendar's sync keeps its events' ids (so their ticks stay),
-- and a tick left on a day an event no longer falls on is simply not shown.

-- Lets event_checks point at (event_id, user_id) below: a tick can only be on one of your own events.
alter table public.calendar_events add constraint calendar_events_id_user unique (event_id, user_id);

create table public.event_checks (
  user_id uuid not null default auth.uid() references public.users (user_id) on delete cascade,
  event_id bigint not null,
  date date not null,  -- the day it was done (for a weekly class, that week's)
  created_at timestamptz not null default now(),
  primary key (user_id, event_id, date),
  foreign key (event_id, user_id) references public.calendar_events (event_id, user_id) on delete cascade
);
alter table public.event_checks enable row level security;
create policy "own event checks" on public.event_checks
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.event_checks from anon;
