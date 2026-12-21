-- Events in the to-do list get what tasks have (Dec 21, 2026): "Doing" as well as "Done", and the focus timer.
--
-- 1. An event's tick for a day is now "Doing" (IN_PROGRESS) or "Done" (COMPLETED); no row is still "To do", like a
--    task's NOT_STARTED. Ticks made before this stay Done.
alter table public.event_checks
  add column status text not null default 'COMPLETED' check (status in ('IN_PROGRESS', 'COMPLETED'));

-- 2. Focus time on an event (the focus timer's ▶ on an event in the to-do list), so its row can show how long you
--    focused that day. Like a task's: it can only point at your own event, and deleting the event keeps the time.
alter table public.focus_sessions
  add column event_id bigint,
  add constraint focus_sessions_event foreign key (event_id, user_id)
    references public.calendar_events (event_id, user_id) on delete set null (event_id);
