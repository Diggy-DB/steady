-- Chat history, and the features built on Dec 3, 2026 (one migration, so it's one approval).
--
-- 1. chat_conversations / chat_messages: the AI chat's conversations, like Claude's history. The chat opens a new
--    conversation each time the app starts; past ones are listed in History, can be opened, continued and deleted.
--    Only the person who had a conversation can read it.


-- 1. Chat history ------------------------------------------------------------------------------------------------

create table public.chat_conversations (
  conversation_id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users (user_id) on delete cascade,
  title text not null default 'New chat' check (title <> '' and length(title) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (conversation_id, user_id)  -- lets messages point at (conversation_id, user_id) below
);
create index chat_conversations_recent on public.chat_conversations (user_id, updated_at desc);

create table public.chat_messages (
  message_id bigint generated always as identity primary key,
  conversation_id bigint not null,
  user_id uuid not null default auth.uid(),
  role text not null check (role in ('user', 'assistant')),
  content text not null check (length(content) <= 60000),
  suggestion_ids bigint[] not null default '{}',  -- the suggestion cards under an answer (their status is read live)
  run_id text,                                     -- the AI run that wrote an answer (for feedback and debugging)
  error boolean not null default false,            -- "Sorry, something went wrong": not sent back to the AI
  created_at timestamptz not null default now(),
  -- includes user_id, so a message can only go into its owner's conversation
  foreign key (conversation_id, user_id) references public.chat_conversations (conversation_id, user_id) on delete cascade
);
create index chat_messages_in_order on public.chat_messages (conversation_id, created_at, message_id);

-- A new message moves its conversation to the top of History.
create function public.touch_conversation() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  update public.chat_conversations set updated_at = now() where conversation_id = new.conversation_id;
  return new;
end $$;
create trigger chat_messages_touch after insert on public.chat_messages
  for each row execute function public.touch_conversation();

alter table public.chat_conversations enable row level security;
alter table public.chat_messages enable row level security;
create policy "own conversations" on public.chat_conversations
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own chat messages" on public.chat_messages
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.chat_conversations, public.chat_messages from anon;


-- 2. Feedback on the AI's answers (👍 / 👎 in the chat): real failures become new eval cases. One rating per
--    answer (changing it replaces it). Only the person who gave it can read it; the team reads them in the dashboard:
--      select f.created_at, f.rating, f.comment, f.question, f.answer, f.run_id from ai_feedback f
--      where f.rating < 0 order by f.created_at desc;

create table public.ai_feedback (
  feedback_id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users (user_id) on delete cascade,
  run_id text not null check (length(run_id) <= 64),
  rating smallint not null check (rating in (-1, 1)),
  comment text not null default '' check (length(comment) <= 1000),
  question text not null default '' check (length(question) <= 4000),
  answer text not null default '' check (length(answer) <= 8000),
  created_at timestamptz not null default now(),
  unique (user_id, run_id)
);
alter table public.ai_feedback enable row level security;
create policy "own feedback" on public.ai_feedback
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.ai_feedback from anon;


-- 3. Due dates from school calendars (D2L, Canvas, ...) come in as tasks, tagged with their import like imported
--    events: a sync updates their name and date but never their status, and removing the import removes them.

alter table public.tasks
  add column import_id bigint,
  add column external_id text check (length(external_id) <= 1000),
  add constraint tasks_import foreign key (import_id, user_id)
    references public.calendar_imports (import_id, user_id) on delete cascade,
  add constraint tasks_import_key unique (import_id, external_id),
  add constraint tasks_import_both check ((import_id is null) = (external_id is null));

-- The calendar link leaves imported tasks out too (they're in the calendar they came from).
create or replace function public.calendar_feed(feed_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'timezone', u.timezone,
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', e.event_id, 'name', e.name, 'start_date', e.start_date, 'start_time', e.start_time,
          'end_date', e.end_date, 'end_time', e.end_time, 'recurrence_rule', e.recurrence_rule,
          'changeable', e.changeable, 'updated_at', e.updated_at)
        order by e.start_date, e.start_time)
      from public.calendar_events e
      where e.user_id = f.user_id and e.import_id is null
        and (e.recurrence_rule is not null or e.end_date >= current_date - 90)), '[]'::jsonb),
    'tasks', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', t.task_id, 'name', t.name, 'date', t.date, 'status', t.status, 'updated_at', t.updated_at)
        order by t.date)
      from public.tasks t
      where t.user_id = f.user_id and t.import_id is null and t.date >= current_date - 90), '[]'::jsonb))
  from public.calendar_feeds f
  join public.users u on u.user_id = f.user_id
  where length(feed_token) = 64 and f.token = feed_token
$$;
revoke execute on function public.calendar_feed(text) from public, authenticated;
grant execute on function public.calendar_feed(text) to anon;


-- 4. Weekly goals ("Gym 3 times a week, an hour each"). "Plan my week" plans them with the chat's own planning
--    tools, counting what's already booked (ai/src/ai/weekly.py). Paused goals are kept but not planned.

create table public.weekly_goals (
  goal_id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users (user_id) on delete cascade,
  activity text not null check (activity <> '' and length(activity) <= 80),
  times smallint not null check (times between 1 and 14),
  minutes smallint not null check (minutes between 15 and 240),
  days text not null default 'any' check (days in ('any', 'weekdays', 'weekend')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table public.weekly_goals enable row level security;
create policy "own weekly goals" on public.weekly_goals
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.weekly_goals from anon;


-- 5. Focus sessions (the focus timer): time actually spent, mostly on a task. The task link includes user_id, so a
--    session can only point at its owner's task; deleting the task keeps the time and drops the link.

alter table public.tasks add constraint tasks_id_user unique (task_id, user_id);
create table public.focus_sessions (
  session_id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users (user_id) on delete cascade,
  task_id bigint,
  label text not null default '' check (length(label) <= 200),
  started_at timestamptz not null,
  minutes smallint not null check (minutes between 1 and 600),
  created_at timestamptz not null default now(),
  foreign key (task_id, user_id) references public.tasks (task_id, user_id) on delete set null (task_id)
);
create index focus_sessions_by_time on public.focus_sessions (user_id, started_at);
alter table public.focus_sessions enable row level security;
create policy "own focus sessions" on public.focus_sessions
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.focus_sessions from anon;


-- 6. Delete my account (Settings). The signed-in person deletes their own login; everything of theirs goes with it
--    (public.users is deleted with the login, and every table cascades from public.users). The website needs no admin
--    key: this runs as the function's owner, and only ever on the caller's own account.

create function public.delete_my_account() returns void
language sql security definer set search_path = '' as $$
  delete from auth.users where id = (select auth.uid());
$$;
revoke execute on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
