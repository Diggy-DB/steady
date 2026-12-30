-- Reflections and goals (Dec 25, 2026; one migration, so it's one approval).
--
-- 1. reflections: marking a to-do item Done (a task, or a calendar event on one day) asks three questions: what did
--    you enjoy, what did you learn, how will this help your future goal. The answers are kept with the item's name and
--    day, so deleting the task or event keeps what was written (the link is dropped). The daily overview reads them.
-- 2. goals: one goal for this week, this month and this year, and one for the next 15 years. The app asks for each on
--    the first day of its week (Monday), month and year, and shows them all every time it's opened. Each row is one
--    period's goal, so past weeks' goals stay; editing a goal changes its row.


-- 1. Reflections ---------------------------------------------------------------------------------------------------

create table public.reflections (
  reflection_id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users (user_id) on delete cascade,
  date date not null,                                            -- the day it was done
  name text not null check (name <> '' and length(name) <= 200),  -- what was done (kept if the item is deleted)
  task_id bigint,
  event_id bigint,
  enjoyed text not null default '' check (length(enjoyed) <= 2000),
  learned text not null default '' check (length(learned) <= 2000),
  future text not null default '' check (length(future) <= 2000), -- how it helps their future goal
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (task_id is null or event_id is null),
  check (enjoyed <> '' or learned <> '' or future <> ''),
  -- include user_id, so a reflection can only point at its owner's task or event
  foreign key (task_id, user_id) references public.tasks (task_id, user_id) on delete set null (task_id),
  foreign key (event_id, user_id) references public.calendar_events (event_id, user_id) on delete set null (event_id)
);
create index reflections_by_day on public.reflections (user_id, date);
create trigger reflections_updated_at before update on public.reflections
  for each row execute function public.set_updated_at();
alter table public.reflections enable row level security;
create policy "own reflections" on public.reflections
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.reflections from anon;


-- 2. Goals ---------------------------------------------------------------------------------------------------------

create table public.goals (
  goal_id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users (user_id) on delete cascade,
  horizon text not null check (horizon in ('WEEK', 'MONTH', 'YEAR', 'FIFTEEN_YEARS')),
  -- the first day of the week (a Monday), month (the 1st) or year (Jan 1) it's for; for 15 years, the day it was set
  starts_on date not null,
  goal text not null check (goal <> '' and length(goal) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, horizon, starts_on),
  check (case horizon
    when 'WEEK' then extract(isodow from starts_on) = 1
    when 'MONTH' then extract(day from starts_on) = 1
    when 'YEAR' then extract(doy from starts_on) = 1
    else true end)
);
create index goals_latest on public.goals (user_id, starts_on desc);
create trigger goals_updated_at before update on public.goals
  for each row execute function public.set_updated_at();
alter table public.goals enable row level security;
create policy "own goals" on public.goals
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.goals from anon;
