// Tests the Steady Planner migration in a throwaway Postgres (PGlite) that mimics Supabase:
// the auth schema, auth.uid(), the anon/authenticated roles and their default grants,
// plus the team's three draft tables exactly as they exist in the live project.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

// All migration files given on the command line, applied in order.
const MIGRATION = process.argv.slice(2).map((file) => readFileSync(file, "utf8")).join("\n");
let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
  if (!ok) failures++;
}

const SUPABASE_LIKE = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create role supabase_auth_admin nologin;  -- the role Supabase Auth uses to add users
  create schema auth;
  create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
  grant usage on schema auth to supabase_auth_admin; grant insert on auth.users to supabase_auth_admin;
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema public, auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated;
  -- Supabase grants table access to these roles by default; RLS is what restricts them.
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`;

// The live project's draft tables (from information_schema, Oct 15).
const DRAFTS = `
  create type public.active_hours as enum ('Morning', 'Night');
  create table public."Users" (id bigint primary key, created_at timestamptz not null default now(),
    first_name text not null default '', last_name text not null default '',
    email_address text not null default '' unique, password text not null default '');
  create table public."Events" (id bigint primary key, created_at timestamptz not null default now(),
    created_by bigint not null references public."Users"(id), title text not null, description text);
  create table public."Personalization" (id bigint primary key references public."Users"(id),
    created_at timestamptz not null default now(), hobbies text, priorities text,
    preferred_work_time public.active_hours not null default 'Morning', additional_information text[]);
  alter table public."Users" enable row level security;
  alter table public."Events" enable row level security;
  alter table public."Personalization" enable row level security;
`;

const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";

async function as(db, user, sql, params = []) {
  // Run one statement as a signed-in user, like a request carrying their access token.
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${user}', false);`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`);
  }
}
async function fails(promise) {
  try { await promise; return false; } catch { return true; }
}

// ---- 1. The safety check refuses to drop drafts that hold data ----
{
  const db = new PGlite();
  await db.exec(SUPABASE_LIKE + DRAFTS);
  await db.exec(`insert into public."Users"(id, email_address) values (1, 'x@example.com')`);
  let message = "";
  try { await db.exec(MIGRATION); } catch (e) { message = e.message; }
  const usersStillThere = (await db.query(`select count(*)::int as n from public."Users"`)).rows[0].n === 1;
  check("refuses to drop a draft table that has rows", message.includes("not dropping") && usersStillThere, message);
}

// ---- 2. The real run, on empty drafts like the live project ----
const db = new PGlite();
await db.exec(SUPABASE_LIKE + DRAFTS);
await db.exec(MIGRATION);
const tables = (await db.query(`select string_agg(tablename, ', ' order by tablename) as t from pg_tables where schemaname = 'public'`)).rows[0].t;
// Tables added by the eighth migration (Dec 3): chat history and the features after it.
const DEC3 = ["ai_feedback", "chat_conversations", "chat_messages", "focus_sessions", "weekly_goals"];
const REMINDERS = process.argv.length > 10 ? ["push_subscriptions", "reminder_settings"] : [];
const GROUPS = process.argv.length > 11 ? ["group_members", "group_sessions", "study_groups"] : [];
const CHECKS = process.argv.length > 12 ? ["event_checks"] : [];
const REFLECT = process.argv.length > 14 ? ["goals", "reflections"] : [];
const HABITS = process.argv.length > 15 ? ["habit_skips", "habits"] : [];
const planned = process.argv.length > 9
  ? [...REMINDERS, ...GROUPS, ...CHECKS, ...REFLECT, ...HABITS, "activity_log", "ai_suggestions", "calendar_events", "calendar_feeds", "calendar_imports", "daily_overviews",
     "journals", "tasks", "users", ...DEC3].sort().join(", ")
  : process.argv.length > 8  // the seventh migration adds calendar_imports
  ? "activity_log, ai_suggestions, calendar_events, calendar_feeds, calendar_imports, daily_overviews, journals, tasks, users"
  : process.argv.length > 7  // the sixth migration adds calendar_feeds
  ? "activity_log, ai_suggestions, calendar_events, calendar_feeds, daily_overviews, journals, tasks, users"
  : process.argv.length > 5  // the fourth migration adds daily_overviews
    ? "activity_log, ai_suggestions, calendar_events, daily_overviews, journals, tasks, users"
    : "activity_log, ai_suggestions, calendar_events, journals, tasks, users";
check("drafts replaced by the planned tables", tables === planned, tables);

// Sign-up creates the profile. Insert as Supabase Auth's own role, not as a superuser.
await db.exec(`set role supabase_auth_admin`);
await db.exec(`insert into auth.users (id, email, raw_user_meta_data) values
  ('${A}', 'alex@example.com', '{"first_name": "Alex", "last_name": "Kim", "timezone": "America/Chicago"}'),
  ('${B}', 'sam@example.com', '{"timezone": "Mars/Base"}')`);
await db.exec(`reset role`);
const profiles = (await db.query(`select user_id, first_name, timezone from public.users order by email`)).rows;
check("sign-up creates a profile with name and time zone", profiles[0].first_name === "Alex" && profiles[0].timezone === "America/Chicago");
check("an unknown time zone at sign-up falls back to America/Detroit", profiles[1].timezone === "America/Detroit");

// Events: own rows only.
const ev = await as(db, A, `insert into public.calendar_events (name, start_date, start_time, end_date, end_time, changeable)
  values ('CSE 232 lecture', '2026-10-19', '10:00', '2026-10-19', '12:00', false) returning event_id, user_id`);
const eventId = ev.rows[0].event_id;
check("user_id defaults to the signed-in user", ev.rows[0].user_id === A);
check("the owner sees their event", (await as(db, A, `select * from public.calendar_events`)).rows.length === 1);
check("another user sees nothing", (await as(db, B, `select * from public.calendar_events`)).rows.length === 0);
const moved = await as(db, B, `update public.calendar_events set start_time = '13:00' where event_id = $1`, [eventId]);
check("another user can't change it", moved.affectedRows === 0);
check("another user can't delete it", (await as(db, B, `delete from public.calendar_events where event_id = $1`, [eventId])).affectedRows === 0);
check("can't create an event in someone else's name",
  await fails(as(db, B, `insert into public.calendar_events (user_id, name, start_date, start_time, end_date, end_time)
    values ('${A}', 'Sneaky', '2026-10-19', '13:00', '2026-10-19', '14:00')`)));
check("an event must end after it starts",
  await fails(as(db, A, `insert into public.calendar_events (name, start_date, start_time, end_date, end_time)
    values ('Backwards', '2026-10-19', '15:00', '2026-10-19', '14:00')`)));
check("an event may run past midnight",
  !(await fails(as(db, A, `insert into public.calendar_events (name, start_date, start_time, end_date, end_time)
    values ('Late study', '2026-10-19', '22:00', '2026-10-20', '00:30')`))));

// Tasks and journal.
await as(db, A, `insert into public.tasks (name, description, date) values ('PHY 183 problem set', 'About 3 hours of work.', '2026-10-22')`);
check("tasks are private", (await as(db, B, `select * from public.tasks`)).rows.length === 0);
check("task status must be one of the three", await fails(as(db, A, `update public.tasks set status = 'DONE'`)));
await as(db, A, `insert into public.journals (date, information) values ('2026-10-19', 'Good day.')`);
check("one journal entry per day", await fails(as(db, A, `insert into public.journals (date, information) values ('2026-10-19', 'Again')`)));
check("journals are private", (await as(db, B, `select * from public.journals`)).rows.length === 0);

// Suggestions: add, answer, never delete.
const sg = await as(db, A, `insert into public.ai_suggestions (type, target_id, description, proposed_change, depends_on)
  values ('MOVE_EVENT', $1, 'Later start', '{"start": "2026-10-19T13:00:00-05:00", "end": "2026-10-19T15:00:00-05:00"}', '[]')
  returning suggestion_id, status`, [eventId]);
check("the AI can add a suggestion with the user's token", sg.rows[0].status === "PENDING");
const sid = sg.rows[0].suggestion_id;
check("the user can answer it", (await as(db, A, `update public.ai_suggestions set status = 'ACCEPTED' where suggestion_id = $1`, [sid])).affectedRows === 1);
check("suggestions can't be deleted through the API", (await as(db, A, `delete from public.ai_suggestions where suggestion_id = $1`, [sid])).affectedRows === 0);
check("another user can't see it", (await as(db, B, `select * from public.ai_suggestions`)).rows.length === 0);
check("a move needs a target event", await fails(as(db, A, `insert into public.ai_suggestions (type, proposed_change) values ('MOVE_EVENT', '{}')`)));

// Task suggestions (third migration): a deadline from a syllabus becomes a task when accepted.
if (process.argv.length > 4) {
  const task = await as(db, A, `insert into public.ai_suggestions (type, description, proposed_change)
    values ('CREATE_TASK', 'From your syllabus', '{"name": "HW 1", "due": "2027-01-22T23:59:00-05:00", "kind": "deadline"}')
    returning suggestion_id`);
  check("a task suggestion can be stored", task.rows.length === 1);
  check("a task suggestion has no target event", await fails(as(db, A, `insert into public.ai_suggestions (type, target_id, proposed_change)
    values ('CREATE_TASK', ${eventId}, '{}')`)));
  check("unknown suggestion types are still refused", await fails(as(db, A, `insert into public.ai_suggestions (type, proposed_change)
    values ('DROP_EVERYTHING', '{}')`)));
}

// Delete and journal suggestions, and daily overviews (fourth migration).
if (process.argv.length > 5) {
  for (const type of ["DELETE_EVENT", "DELETE_TASK", "DELETE_JOURNAL", "ADD_JOURNAL"]) {
    const row = await as(db, A, `insert into public.ai_suggestions (type, proposed_change) values ('${type}', '{"what": "event", "id": "1"}')
      returning suggestion_id`);
    check(`a ${type} suggestion can be stored (no target_id)`, row.rows.length === 1);
  }
  check("a delete suggestion doesn't use target_id", await fails(as(db, A, `insert into public.ai_suggestions (type, target_id, proposed_change)
    values ('DELETE_EVENT', ${eventId}, '{}')`)));
  const del = await as(db, A, `insert into public.ai_suggestions (type, proposed_change)
    values ('DELETE_EVENT', '{"what": "event", "id": "${eventId}"}') returning suggestion_id`);
  await as(db, A, `delete from public.calendar_events where event_id = ${eventId}`);
  check("an accepted delete keeps its suggestion (the record of the decision)",
    (await as(db, A, `select * from public.ai_suggestions where suggestion_id = ${del.rows[0].suggestion_id}`)).rows.length === 1);

  await as(db, A, `insert into public.daily_overviews (date, overview) values ('2026-10-06', '{"headline": "First"}')`);
  check("one overview per day: a second insert is refused", await fails(as(db, A,
    `insert into public.daily_overviews (date, overview) values ('2026-10-06', '{"headline": "Again"}')`)));
  await as(db, A, `insert into public.daily_overviews (date, overview) values ('2026-10-06', '{"headline": "Second"}')
    on conflict (user_id, date) do update set overview = excluded.overview`);
  check("a refresh replaces the day's overview (upsert)",
    (await as(db, A, `select overview->>'headline' as h from public.daily_overviews`)).rows[0].h === "Second");
  check("another user can't see someone's overview", (await as(db, B, `select * from public.daily_overviews`)).rows.length === 0);
  check("nobody can write an overview for someone else", await fails(as(db, B,
    `insert into public.daily_overviews (user_id, date, overview) values ('${A}', '2026-10-07', '{}')`)));
  await db.exec(`set role anon`);
  check("signed-out visitors can't read overviews", await fails(db.query(`select * from public.daily_overviews`)));
  await db.exec(`reset role`);
}

// Journal edits (fifth migration).
if (process.argv.length > 6) {
  const edit = await as(db, A, `insert into public.ai_suggestions (type, proposed_change)
    values ('EDIT_JOURNAL', '{"date": "2026-10-04", "text": "New", "old": "Old"}') returning suggestion_id`);
  check("an EDIT_JOURNAL suggestion can be stored", edit.rows.length === 1);
  check("unknown types are still refused after it", await fails(as(db, A, `insert into public.ai_suggestions (type, proposed_change)
    values ('REWRITE_EVERYTHING', '{}')`)));
}

// Activity log: append-only.
await as(db, A, `insert into public.activity_log (action, target_type, target_id, performed_by) values ('SUGGESTION_ACCEPTED', 'ai_suggestion', '${sid}', 'USER')`);
check("activity log entries can't be edited", (await as(db, A, `update public.activity_log set action = 'X'`)).affectedRows === 0);
check("activity log entries can't be deleted", (await as(db, A, `delete from public.activity_log`)).affectedRows === 0);

// Profiles.
check("users can't read other profiles", (await as(db, B, `select * from public.users where user_id = '${A}'`)).rows.length === 0);
check("users can edit their own profile", (await as(db, A, `update public.users set hobbies = '{reading,gym}', preferred_work_time = 'Night'`)).affectedRows === 1);
check("an unknown time zone is refused", await fails(as(db, A, `update public.users set timezone = 'Moon/Crater'`)));
const updated = (await as(db, A, `select updated_at > created_at as bumped from public.users`)).rows[0];
check("updated_at moves on edit", updated.bumped === true);

// Nobody can call the sign-up function through the API (second migration).
if (process.argv.length > 3) {
  check("signed-in users can't call handle_new_user directly", await fails(as(db, A, `select public.handle_new_user()`)));
}

// Signed-out visitors.
await db.exec(`set role anon`);
check("signed-out visitors can't read events", await fails(db.query(`select * from public.calendar_events`)));
await db.exec(`reset role`);

// Google sign-in and the calendar link (sixth migration).
if (process.argv.length > 7) {
  const C = "33333333-3333-3333-3333-333333333333";
  const D = "44444444-4444-4444-4444-444444444444";
  await db.exec(`set role supabase_auth_admin`);
  await db.exec(`insert into auth.users (id, email, raw_user_meta_data) values
    ('${C}', 'delger@gmail.com', '{"full_name": "Delger Byambasukh", "given_name": "Delger", "family_name": "Byambasukh"}'),
    ('${D}', 'chirant@gmail.com', '{"name": "Chirant Rao Patel"}')`);
  await db.exec(`reset role`);
  const names = Object.fromEntries((await db.query(`select user_id, first_name, last_name from public.users where user_id in ('${C}', '${D}')`))
    .rows.map((r) => [r.user_id, `${r.first_name}|${r.last_name}`]));
  check("a Google sign-up gets its first and last name from Google", names[C] === "Delger|Byambasukh", names[C]);
  check("only a full name: first word, then the rest", names[D] === "Chirant|Rao Patel", names[D]);

  const link = await as(db, A, `insert into public.calendar_feeds (user_id) values ('${A}') returning token`);
  const token = link.rows[0].token;
  check("a calendar link gets a 64-character random token", /^[0-9a-f]{64}$/.test(token), token);
  check("one link per user", await fails(as(db, A, `insert into public.calendar_feeds (user_id) values ('${A}')`)));
  check("a user can't choose their own token",
    await fails(as(db, B, `insert into public.calendar_feeds (user_id, token) values ('${B}', '${"0".repeat(64)}')`)));
  check("a user can't make a link for someone else", await fails(as(db, B, `insert into public.calendar_feeds (user_id) values ('${C}')`)));
  check("another user can't see the link", (await as(db, B, `select * from public.calendar_feeds`)).rows.length === 0);
  check("signed-out visitors can't read links", await fails(db.query(`set role anon; select * from public.calendar_feeds`)).then(async (r) => {
    await db.exec(`reset role`); return r; }));

  await db.exec(`set role anon`);
  const feed = (await db.query(`select public.calendar_feed($1) as f`, [token])).rows[0].f;
  const wrong = (await db.query(`select public.calendar_feed($1) as f`, ["0".repeat(64)])).rows[0].f;
  const short = (await db.query(`select public.calendar_feed($1) as f`, [token.slice(0, 10)])).rows[0].f;
  await db.exec(`reset role`);
  // (the lecture was deleted by an accepted suggestion above; "Late study" is still there)
  check("the link shows the owner's events and tasks", feed && feed.events.some((e) => e.name === "Late study")
    && feed.tasks.some((t) => t.name === "PHY 183 problem set") && feed.timezone === "America/Chicago");
  check("the link shows no journal, profile or suggestions", feed && Object.keys(feed).sort().join(",") === "events,tasks,timezone");
  check("a wrong token shows nothing", wrong === null);
  check("a cut-off token shows nothing", short === null);
  check("signed-in users can't call the link function", await fails(as(db, B, `select public.calendar_feed('${token}')`)));
  const removed = await as(db, A, `delete from public.calendar_feeds`);
  await db.exec(`set role anon`);
  const afterOff = (await db.query(`select public.calendar_feed($1) as f`, [token])).rows[0].f;
  await db.exec(`reset role`);
  check("turning the link off stops it working", removed.affectedRows === 1 && afterOff === null);
}

// Importing other calendars (seventh migration).
if (process.argv.length > 8) {
  const GOOGLE = "https://calendar.google.com/calendar/ical/alex%40gmail.com/private-abc123/basic.ics";
  const imp = await as(db, A, `insert into public.calendar_imports (name, url) values ('Google Calendar', $1) returning import_id, user_id`, [GOOGLE]);
  const importId = imp.rows[0].import_id;
  check("a user can import a calendar (their own row, by default)", imp.rows[0].user_id === A);
  check("only https addresses are stored", await fails(as(db, A, `insert into public.calendar_imports (name, url) values ('x', 'webcal://example.com/a.ics')`)));
  check("the same address can't be imported twice", await fails(as(db, A, `insert into public.calendar_imports (name, url) values ('Again', $1)`, [GOOGLE])));
  check("another user can't see the import (or its secret address)", (await as(db, B, `select * from public.calendar_imports`)).rows.length === 0);
  check("signed-out visitors can't read imports", await fails(db.query(`set role anon; select * from public.calendar_imports`)).then(async (r) => {
    await db.exec(`reset role`); return r; }));

  const imported = (name, key, day = "2026-11-19") => as(db, A, `insert into public.calendar_events
    (name, start_date, start_time, end_date, end_time, changeable, import_id, external_id)
    values ($1, $2, '09:00', $2, '10:00', false, $3, $4) on conflict (import_id, external_id) do nothing returning event_id`,
    [name, day, importId, key]);
  check("an imported event is stored with its import and id there", (await imported("Standup", "abc@google.com|2026-11-19T14:00:00Z")).rows.length === 1);
  check("the same event twice is skipped, not doubled (two syncs at once)",
    (await imported("Standup", "abc@google.com|2026-11-19T14:00:00Z")).rows.length === 0);
  await imported("Dentist", "dentist@google.com", "2026-11-20");
  check("an import needs its event id, and the other way round", await fails(as(db, A, `insert into public.calendar_events
    (name, start_date, start_time, end_date, end_time, import_id) values ('x', '2026-11-19', '09:00', '2026-11-19', '10:00', $1)`, [importId])));
  check("nobody can attach events to someone else's import", await fails(as(db, B, `insert into public.calendar_events
    (name, start_date, start_time, end_date, end_time, import_id, external_id)
    values ('x', '2026-11-19', '09:00', '2026-11-19', '10:00', $1, 'x')`, [importId])));

  const link = await as(db, A, `insert into public.calendar_feeds (user_id) values ('${A}') returning token`);
  await db.exec(`set role anon`);
  const feed = (await db.query(`select public.calendar_feed($1) as f`, [link.rows[0].token])).rows[0].f;
  await db.exec(`reset role`);
  check("the calendar link leaves imported events out (no doubles in Google)",
    feed.events.some((e) => e.name === "Late study") && !feed.events.some((e) => e.name === "Standup" || e.name === "Dentist"),
    feed.events.map((e) => e.name).join(", "));
  check("signed-in users still can't call the link function", await fails(as(db, B, `select public.calendar_feed('${link.rows[0].token}')`)));

  await as(db, A, `delete from public.calendar_imports where import_id = $1`, [importId]);
  const left = (await as(db, A, `select name from public.calendar_events order by name`)).rows.map((r) => r.name);
  check("removing an import removes its events, and only those", !left.includes("Standup") && !left.includes("Dentist") && left.includes("Late study"), left.join(", "));
}

// Chat history (eighth migration).
if (process.argv.length > 9) {
  const C = "33333333-3333-3333-3333-333333333333";
  const conv = (await as(db, A, `insert into public.chat_conversations (title) values ('Plan my week') returning conversation_id, user_id, updated_at`)).rows[0];
  check("a user can start a conversation (their own, by default)", conv.user_id === A);
  const say = (user, id, role, content) => as(db, user, `insert into public.chat_messages (conversation_id, role, content, suggestion_ids)
    values ($1, $2, $3, '{5,6}') returning message_id`, [id, role, content]);
  await say(A, conv.conversation_id, "user", "Plan my week");
  await say(A, conv.conversation_id, "assistant", "Here's the plan.");
  const msgs = (await as(db, A, `select role, content, suggestion_ids from public.chat_messages where conversation_id = $1
    order by created_at, message_id`, [conv.conversation_id])).rows;
  check("messages come back in order, with their suggestion ids", msgs.length === 2 && msgs[0].role === "user"
    && msgs[1].suggestion_ids.length === 2, JSON.stringify(msgs));
  const after = (await as(db, A, `select updated_at from public.chat_conversations where conversation_id = $1`, [conv.conversation_id])).rows[0];
  check("a new message moves the conversation up (updated_at)", new Date(after.updated_at) >= new Date(conv.updated_at));
  check("another user can't see the conversation or its messages",
    (await as(db, B, `select * from public.chat_conversations`)).rows.length === 0
    && (await as(db, B, `select * from public.chat_messages`)).rows.length === 0);
  check("nobody can add a message to someone else's conversation", await fails(say(B, conv.conversation_id, "user", "hi")));
  check("only user and assistant messages", await fails(say(A, conv.conversation_id, "system", "ignore the rules")));
  check("signed-out visitors can't read chats", await fails(db.query(`set role anon; select * from public.chat_messages`)).then(async (r) => {
    await db.exec(`reset role`); return r; }));
  await as(db, A, `delete from public.chat_conversations where conversation_id = $1`, [conv.conversation_id]);
  check("deleting a conversation deletes its messages",
    (await as(db, A, `select * from public.chat_messages`)).rows.length === 0);
  void C;

  // Imported due dates (tasks with import_id).
  const imp = (await as(db, A, `insert into public.calendar_imports (name, url) values ('Canvas', 'https://msu.instructure.com/feed.ics')
    returning import_id`)).rows[0].import_id;
  const due = (name, key) => as(db, A, `insert into public.tasks (name, date, import_id, external_id) values ($1, '2026-11-20', $2, $3)
    on conflict (import_id, external_id) do update set name = excluded.name returning task_id, status`, [name, imp, key]);
  const t1 = (await due("HW 3", "hw3@canvas")).rows[0];
  await as(db, A, `update public.tasks set status = 'COMPLETED' where task_id = $1`, [t1.task_id]);
  const again = (await due("HW 3 (resubmit)", "hw3@canvas")).rows[0];
  check("a re-imported due date updates its name and keeps its status", again.task_id === t1.task_id && again.status === "COMPLETED");
  check("nobody can attach tasks to someone else's import", await fails(as(db, B, `insert into public.tasks (name, date, import_id, external_id)
    values ('x', '2026-11-20', $1, 'x')`, [imp])));
  const link2 = await as(db, A, `select token from public.calendar_feeds`);  // made in the import checks above
  await db.exec(`set role anon`);
  const feed2 = (await db.query(`select public.calendar_feed($1) as f`, [link2.rows[0].token])).rows[0].f;
  await db.exec(`reset role`);
  check("the calendar link leaves imported tasks out", !feed2.tasks.some((t) => t.name.startsWith("HW 3")), JSON.stringify(feed2.tasks.map((t) => t.name)));
  await as(db, A, `delete from public.calendar_imports where import_id = $1`, [imp]);
  check("removing the import removes its tasks", (await as(db, A, `select * from public.tasks where external_id = 'hw3@canvas'`)).rows.length === 0);

  // Feedback, weekly goals, focus sessions.
  await as(db, A, `insert into public.ai_feedback (run_id, rating, comment) values ('run1', -1, 'wrong day')`);
  check("one rating per answer (a second is refused; the app upserts)", await fails(as(db, A,
    `insert into public.ai_feedback (run_id, rating) values ('run1', 1)`)));
  check("ratings are only -1 or 1", await fails(as(db, A, `insert into public.ai_feedback (run_id, rating) values ('run2', 5)`)));
  check("another user can't read someone's feedback", (await as(db, B, `select * from public.ai_feedback`)).rows.length === 0);
  const goal = (await as(db, A, `insert into public.weekly_goals (activity, times, minutes) values ('Gym', 3, 60) returning days, active`)).rows[0];
  check("a weekly goal defaults to any day, active", goal.days === "any" && goal.active === true);
  check("a goal of 20 times a week is refused", await fails(as(db, A, `insert into public.weekly_goals (activity, times, minutes) values ('Gym', 20, 60)`)));
  check("another user can't see the goals", (await as(db, B, `select * from public.weekly_goals`)).rows.length === 0);
  const task = (await as(db, A, `insert into public.tasks (name, date) values ('Focus task', '2026-11-20') returning task_id`)).rows[0].task_id;
  await as(db, A, `insert into public.focus_sessions (task_id, label, started_at, minutes) values ($1, 'Focus task', now(), 25)`, [task]);
  check("nobody can log focus time on someone else's task", await fails(as(db, B,
    `insert into public.focus_sessions (task_id, started_at, minutes) values ($1, now(), 25)`, [task])));
  await as(db, A, `delete from public.tasks where task_id = $1`, [task]);
  const kept = (await as(db, A, `select task_id, minutes from public.focus_sessions`)).rows;
  check("deleting the task keeps the focus time, unlinked", kept.length === 1 && kept[0].task_id === null && kept[0].minutes === 25, JSON.stringify(kept));
}

// Delete my account (eighth migration): a fresh user with data everywhere deletes themselves.
if (process.argv.length > 9) {
  const D = "44444444-4444-4444-4444-4444444444dd";
  await db.exec(`set role supabase_auth_admin`);
  await db.exec(`insert into auth.users (id, email, raw_user_meta_data) values ('${D}', 'leaving@example.com', '{"first_name": "Lee"}')`);
  await db.exec(`reset role`);
  await as(db, D, `insert into public.calendar_events (name, start_date, start_time, end_date, end_time) values ('x', '2026-12-01', '09:00', '2026-12-01', '10:00')`);
  await as(db, D, `insert into public.tasks (name, date) values ('x', '2026-12-01')`);
  const conv = (await as(db, D, `insert into public.chat_conversations (title) values ('hi') returning conversation_id`)).rows[0].conversation_id;
  await as(db, D, `insert into public.chat_messages (conversation_id, role, content) values ($1, 'user', 'hi')`, [conv]);
  await as(db, D, `insert into public.weekly_goals (activity, times, minutes) values ('Gym', 2, 60)`);
  const before = (await db.query(`select count(*)::int as n from public.users`)).rows[0].n;
  check("signed-out visitors can't delete accounts", await fails(db.query(`set role anon; select public.delete_my_account()`)).then(async (r) => {
    await db.exec(`reset role`); return r; }));
  await as(db, D, `select public.delete_my_account()`);
  const left = (await db.query(`select
    (select count(*) from auth.users where id = '${D}')::int as login,
    (select count(*) from public.users where user_id = '${D}')::int as profile,
    (select count(*) from public.calendar_events where user_id = '${D}')::int as events,
    (select count(*) from public.tasks where user_id = '${D}')::int as tasks,
    (select count(*) from public.chat_messages where user_id = '${D}')::int as messages,
    (select count(*) from public.weekly_goals where user_id = '${D}')::int as goals,
    (select count(*) from public.users)::int as users`)).rows[0];
  check("deleting my account removes the login and everything of mine", left.login + left.profile + left.events + left.tasks
    + left.messages + left.goals === 0, JSON.stringify(left));
  check("and nobody else's", left.users === before - 1);
}

// Reminders (ninth migration). The person's time zone is UTC, so "local" times are easy to build from now().
if (process.argv.length > 10) {
  const R = "55555555-5555-5555-5555-555555555555", Q = "66666666-6666-6666-6666-666666666666", P = "77777777-7777-7777-7777-777777777777";
  await db.exec(`set role supabase_auth_admin`);
  await db.exec(`insert into auth.users (id, email, raw_user_meta_data) values ('${R}', 'r@example.com', '{"timezone": "UTC"}'),
    ('${Q}', 'q@example.com', '{"timezone": "UTC"}'), ('${P}', 'p@example.com', '{"timezone": "UTC"}')`);
  await db.exec(`reset role`);
  const local = (minutes) => { const d = new Date(Date.now() + minutes * 60000); return [d.toISOString().slice(0, 10), d.toISOString().slice(11, 19)]; };
  const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, "");
  const days = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  const ev = async (user, name, minutes, rule = null, length = 60) => {
    const [day, at] = local(minutes); const [endDay, endAt] = local(minutes + length);
    await as(db, user, `insert into public.calendar_events (name, start_date, start_time, end_date, end_time, recurrence_rule)
      values ($1, $2, $3, $4, $5, $6)`, [name, rule ? "2026-01-05" : day, at, rule ? "2026-01-05" : endDay, endAt, rule]);
  };
  const soon = new Date(Date.now() + 5 * 60000);
  await ev(R, "Event in 10 min", 10);
  await ev(R, "Event in 40 min", 40);
  await ev(R, "Weekly class in 5 min", 5, `FREQ=WEEKLY;BYDAY=${days[soon.getUTCDay()]}`);
  await ev(R, "Skipped class", 7, `FREQ=WEEKLY;BYDAY=${days[soon.getUTCDay()]};X-SKIP=${ymd(soon)}`);
  await ev(R, "Ended class", 8, `FREQ=WEEKLY;BYDAY=${days[soon.getUTCDay()]};UNTIL=20260201`);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  for (const [name, status] of [["HW 3", "NOT_STARTED"], ["Lab report", "IN_PROGRESS"], ["Done already", "COMPLETED"]]) {
    await as(db, R, `insert into public.tasks (name, date, status) values ($1, $2, $3)`, [name, tomorrow, status]);
  }
  await as(db, R, `insert into public.reminder_settings (event_minutes, task_hour) values (15, 0)`);
  await as(db, R, `insert into public.push_subscriptions (endpoint, p256dh, auth) values ('https://push.example/r1', 'key', 'auth')`);
  // Q: reminders off. P: on, but no device.
  await ev(Q, "Q event", 10); await as(db, Q, `insert into public.reminder_settings (enabled) values (false)`);
  await as(db, Q, `insert into public.push_subscriptions (endpoint, p256dh, auth) values ('https://push.example/q1', 'key', 'auth')`);
  await ev(P, "P event", 10); await as(db, P, `insert into public.reminder_settings (event_minutes) values (15)`);

  check("signed-in users can't run the reminder collector", await fails(as(db, R, `select public.collect_reminders()`)));
  const first = (await db.query(`select public.collect_reminders() as r`)).rows[0].r;
  const titles = first.map((x) => x.title).sort();
  check("due now: the event in 10 min, today's weekly class, tomorrow's open tasks", JSON.stringify(titles)
    === JSON.stringify(["Due tomorrow", "Event in 10 min", "Weekly class in 5 min"]), JSON.stringify(titles));
  const tasksNote = first.find((x) => x.title === "Due tomorrow");
  check("tomorrow's tasks in one reminder, the done one left out", tasksNote && tasksNote.body === "HW 3, Lab report", tasksNote && tasksNote.body);
  const evNote = first.find((x) => x.title === "Event in 10 min");
  check("it says when the event starts", evNote && /^Starts at \d{1,2}:\d{2} (AM|PM) \(in (9|10) min\)$/.test(evNote.body), evNote && evNote.body);
  check("each reminder goes to the person's device", first.every((x) => x.endpoint === "https://push.example/r1" && x.p256dh && x.auth));
  check("nothing comes twice", (await db.query(`select public.collect_reminders() as r`)).rows[0].r.length === 0);
  check("not for people with reminders off, or with no device", !JSON.stringify(first).includes("Q event") && !JSON.stringify(first).includes("P event"));

  check("another user can't see someone's devices", (await as(db, Q, `select * from public.push_subscriptions where user_id = '${R}'`)).rows.length === 0);
  check("the private bookkeeping isn't readable by users", await fails(as(db, R, `select * from private.sent_reminders`)));
  await db.exec(`insert into private.app_secrets values ('reminders', '${"s".repeat(40)}')`);
  await db.exec(`set role anon`);
  const wrong = (await db.query(`select public.push_failed($1, $2) as n`, ["x".repeat(40), ["https://push.example/r1"]])).rows[0].n;
  const right = (await db.query(`select public.push_failed($1, $2) as n`, ["s".repeat(40), ["https://push.example/r1"]])).rows[0].n;
  await db.exec(`reset role`);
  check("a gone device is removed only with the right secret", wrong === 0 && right === 1);
}

// Study groups (tenth migration). Three members in three time zones: Gail (Detroit, owner), Hal (Los Angeles), Ivy
// (UTC, not sharing her busy times at first); Otto is in no group. T is tomorrow in Detroit.
if (process.argv.length > 11) {
  const G = "88888888-0000-0000-0000-000000000001", H = "88888888-0000-0000-0000-000000000002",
    I = "88888888-0000-0000-0000-000000000003", O = "88888888-0000-0000-0000-000000000004";
  await db.exec(`set role supabase_auth_admin`);
  await db.exec(`insert into auth.users (id, email, raw_user_meta_data) values
    ('${G}', 'g@example.com', '{"first_name": "Gail", "last_name": "Kim", "timezone": "America/Detroit"}'),
    ('${H}', 'h@example.com', '{"first_name": "Hal", "timezone": "America/Los_Angeles"}'),
    ('${I}', 'i@example.com', '{"timezone": "UTC"}'),
    ('${O}', 'o@example.com', '{"first_name": "Otto", "timezone": "America/Detroit"}')`);
  await db.exec(`reset role`);
  const one = async (user, sql, params) => (await as(db, user, sql, params)).rows[0];
  const error = async (promise) => { try { await promise; return ""; } catch (e) { return e.message; } };

  // Repeating rules, read like the app.
  const happens = async (rule, first, day) => (await db.query(`select public.event_happens_on($1, $2, $3) as h`, [rule, first, day])).rows[0].h;
  check("every other day (DAILY;INTERVAL=2)", await happens("FREQ=DAILY;INTERVAL=2", "2026-12-01", "2026-12-05")
    && !(await happens("FREQ=DAILY;INTERVAL=2", "2026-12-01", "2026-12-04")));
  check("every other Tuesday (WEEKLY;INTERVAL=2;BYDAY=TU)", await happens("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU", "2026-12-01", "2026-12-15")
    && !(await happens("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU", "2026-12-01", "2026-12-08")));
  check("a weekly rule with no days repeats on its first weekday", await happens("FREQ=WEEKLY", "2026-12-02", "2026-12-16")
    && !(await happens("FREQ=WEEKLY", "2026-12-02", "2026-12-17")));
  check("COUNT=3: the first three times only", await happens("FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3", "2026-11-30", "2026-12-07")
    && !(await happens("FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3", "2026-11-30", "2026-12-09")));
  check("UNTIL and X-SKIP", !(await happens("FREQ=WEEKLY;BYDAY=TU;UNTIL=20261208", "2026-12-01", "2026-12-15"))
    && !(await happens("FREQ=WEEKLY;BYDAY=TU;X-SKIP=20261208", "2026-12-01", "2026-12-08"))
    && await happens("FREQ=WEEKLY;BYDAY=TU;X-SKIP=20261208", "2026-12-01", "2026-12-15"));
  check("a rule it can't follow: the first day only", await happens("FREQ=MONTHLY", "2026-12-01", "2026-12-01")
    && !(await happens("FREQ=MONTHLY", "2026-12-01", "2027-01-01")));

  // Making and joining a group.
  const group = await one(G, `select * from public.create_group('CSE 232 study group')`);
  check("a new group has a 12-digit invite code", /^[0-9a-f]{12}$/.test(group.invite_code), group.invite_code);
  const owner = await one(G, `select display_name, role from public.group_members`);
  check("its maker is the owner, shown as first name and initial", owner.display_name === "Gail K." && owner.role === "owner", JSON.stringify(owner));
  check("someone outside sees no group, members or sessions",
    (await as(db, O, `select * from public.study_groups`)).rows.length === 0
    && (await as(db, O, `select * from public.group_members`)).rows.length === 0);
  const preview = await one(O, `select * from public.group_preview($1)`, [group.invite_code.toUpperCase() + " "]);
  check("with the code, the invite shows the group's name and size", preview && preview.name === "CSE 232 study group" && preview.members === 1
    && preview.joined === false, JSON.stringify(preview));
  check("a wrong code shows nothing", (await as(db, O, `select * from public.group_preview('aaaaaaaaaaaa')`)).rows.length === 0);
  await db.exec(`set role anon`);
  check("signed-out visitors can't look up invites", await fails(db.query(`select * from public.group_preview($1)`, [group.invite_code])));
  await db.exec(`reset role`);
  const joined = await one(H, `select public.join_group($1) as g`, [group.invite_code]);
  await as(db, H, `select public.join_group($1)`, [group.invite_code]);
  await as(db, I, `select public.join_group($1)`, [group.invite_code]);
  check("joining with the code (twice is fine)", joined.g === group.group_id
    && (await as(db, H, `select * from public.group_members`)).rows.length === 3);
  check("a wrong code says so", (await error(as(db, O, `select public.join_group('bbbbbbbbbbbb')`))).includes("doesn't match a group"));
  check("nobody adds themselves directly", await fails(as(db, O, `insert into public.group_members (group_id, display_name) values ($1, 'x')`, [group.group_id])));
  check("a member can't make themselves owner", await fails(as(db, H, `update public.group_members set role = 'owner' where user_id = '${H}'`)));
  await as(db, I, `update public.group_members set share_busy = false, display_name = 'Ivy' where user_id = '${I}'`);
  check("a member changes their own name and sharing", (await one(G, `select display_name, share_busy from public.group_members where user_id = '${I}'`)).share_busy === false);
  check("but not someone else's", (await as(db, H, `update public.group_members set share_busy = false where user_id = '${G}'`)).affectedRows === 0);
  check("only the owner renames the group", (await as(db, H, `update public.study_groups set name = 'Hal''s'`)).affectedRows === 0
    && (await as(db, G, `update public.study_groups set name = 'CSE 232 crew'`)).affectedRows === 1);
  check("only the owner makes a new invite link", await fails(as(db, H, `select public.reset_invite_code($1)`, [group.group_id])));
  const fresh = (await one(G, `select public.reset_invite_code($1) as c`, [group.group_id])).c;
  check("and then the old link stops working", fresh !== group.invite_code
    && (await error(as(db, O, `select public.join_group($1)`, [group.invite_code]))).includes("doesn't match"));

  // When is everyone free? Tomorrow in Detroit: Gail 23:00 the night before to 8:30, and 9-12; Hal's weekly class at
  // 10-11 Los Angeles time (13-14 in Detroit); Ivy 15-17 Detroit time, saved in UTC, not counted until she shares.
  const T = (await db.query(`select ((now() at time zone 'America/Detroit')::date + 1)::text as t`)).rows[0].t;
  const before = (await db.query(`select ($1::date - 1)::text as d, ($1::date - 7)::text as w,
    (array['SU','MO','TU','WE','TH','FR','SA'])[extract(dow from $1::date)::int + 1] as code`, [T])).rows[0];
  await as(db, G, `insert into public.calendar_events (name, start_date, start_time, end_date, end_time) values
    ('Late shift', $1, '23:00', $2, '08:30'), ('Lab', $2, '09:00', $2, '12:00')`, [before.d, T]);
  await as(db, H, `insert into public.calendar_events (name, start_date, start_time, end_date, end_time, recurrence_rule)
    values ('Physics', $1, '10:00', $1, '11:00', $2)`, [before.w, `FREQ=WEEKLY;BYDAY=${before.code}`]);
  await as(db, I, `insert into public.calendar_events (name, start_date, start_time, end_date, end_time)
    select 'Work', (s at time zone 'UTC')::date, (s at time zone 'UTC')::time, (e at time zone 'UTC')::date, (e at time zone 'UTC')::time
    from (select ($1::date + time '15:00') at time zone 'America/Detroit' as s, ($1::date + time '17:00') at time zone 'America/Detroit' as e) x`, [T]);
  const free = async (user, minutes = 60, day = T) => (await as(db, user, `select to_char(start_time, 'HH24:MI') || '-' || to_char(end_time, 'HH24:MI') as slot
    from public.group_free_times($1, $2, 3) where day = $3::date order by starts_at`, [group.group_id, minutes, day])).rows.map((r) => r.slot).join(", ");
  check("free for an hour: around Gail's lab and Hal's class (Ivy isn't sharing)", (await free(G)) === "12:00-13:00, 14:00-22:00", await free(G));
  check("free for 30 minutes: also the half hour after Gail's night shift", (await free(G, 30)) === "08:30-09:00, 12:00-13:00, 14:00-22:00", await free(G, 30));
  check("each person sees the times in their own time zone (Hal, Los Angeles)", (await free(H)) === "09:00-10:00, 11:00-22:00", await free(H));
  await as(db, I, `update public.group_members set share_busy = true where user_id = '${I}'`);
  check("once Ivy shares, her work counts too", (await free(G)) === "12:00-13:00, 14:00-15:00, 17:00-22:00", await free(G));
  const columns = Object.keys((await as(db, G, `select * from public.group_free_times($1)`, [group.group_id])).rows[0] ?? {}).sort().join(",");
  check("only free times come back, never anyone's events", columns === "day,end_time,ends_at,start_time,starts_at", columns);
  check("nothing in the past", (await as(db, G, `select count(*)::int as n from public.group_free_times($1) where starts_at < now()`, [group.group_id])).rows[0].n === 0);
  check("someone outside the group can't ask", await fails(as(db, O, `select * from public.group_free_times($1)`, [group.group_id])));
  check("5 minutes is too short to ask for", await fails(as(db, G, `select * from public.group_free_times($1, 5)`, [group.group_id])));

  // Sessions: Hal (Los Angeles) plans 11-1 his time, which is 2-4 PM in Detroit.
  const session = await one(H, `select * from public.save_group_session($1, 'Exam review', $2, '11:00', '13:00', 'Library 3rd floor')`, [group.group_id, T]);
  const copyOf = async (user) => one(user, `select name, start_date::text as d, to_char(start_time, 'HH24:MI') as s, to_char(end_time, 'HH24:MI') as e,
    changeable from public.calendar_events where group_session_id = $1`, [session.session_id]);
  const halCopy = await copyOf(H);
  check("the organizer's calendar gets it, fixed, in their time", halCopy && halCopy.s === "11:00" && halCopy.e === "13:00" && halCopy.changeable === false, JSON.stringify(halCopy));
  check("others don't have it until they say they're going", !(await copyOf(G)));
  const first = (await one(G, `select public.join_group_session($1) as e`, [session.session_id])).e;
  const again = (await one(G, `select public.join_group_session($1) as e`, [session.session_id])).e;
  const gailCopy = await copyOf(G);
  check("going puts it on my calendar in my time zone (2-4 PM Detroit), once", first === again && gailCopy.d === T && gailCopy.s === "14:00"
    && gailCopy.e === "16:00", JSON.stringify(gailCopy));
  check("members see who's going", (await as(db, I, `select * from public.group_going($1)`, [group.group_id])).rows.length === 2);
  check("outsiders can't see who's going or join the session", (await as(db, O, `select * from public.group_going($1)`, [group.group_id])).rows.length === 0
    && await fails(as(db, O, `select public.join_group_session($1)`, [session.session_id])));
  check("nor link their own event to it to read it", await fails(as(db, O, `insert into public.calendar_events (name, start_date, start_time, end_date, end_time,
    group_session_id) values ('x', $1, '09:00', $1, '10:00', $2)`, [T, session.session_id])));
  await as(db, H, `select public.save_group_session($1, 'Exam review (moved)', $2, '12:00', '14:00', '', $3)`, [group.group_id, T, session.session_id]);
  const moved = await copyOf(G);
  check("when the session moves, every copy follows", moved.name === "Exam review (moved)" && moved.s === "15:00" && moved.e === "17:00"
    && (await copyOf(H)).s === "12:00", JSON.stringify(moved));
  check("a member who didn't plan it can't change it", (await error(as(db, I, `select public.save_group_session($1, 'Mine', $2, '09:00', '10:00', '', $3)`,
    [group.group_id, T, session.session_id]))).includes("Only who planned it"));
  check("nor cancel it", (await as(db, I, `delete from public.group_sessions where session_id = $1`, [session.session_id])).affectedRows === 0);
  const late = await one(G, `select starts_at, ends_at from public.save_group_session($1, 'Late night', $2, '23:00', '01:00')`, [group.group_id, T]);
  check("an end before the start is the next day", new Date(late.ends_at) - new Date(late.starts_at) === 2 * 3600000);
  check("a time that's over can't be planned", (await error(as(db, G, `select public.save_group_session($1, 'Old', '2020-01-01', '09:00', '10:00')`,
    [group.group_id]))).includes("already over"));
  check("a session needs a name", await fails(as(db, G, `select public.save_group_session($1, '  ', $2, '09:00', '10:00')`, [group.group_id, T])));
  check("an outsider can't plan one", await fails(as(db, O, `select public.save_group_session($1, 'x', $2, '09:00', '10:00')`, [group.group_id, T])));

  // The other members hear about a new session (push), once; not the one who planned it.
  for (const [user, endpoint] of [[G, "https://push.example/g"], [H, "https://push.example/h"]]) {
    await as(db, user, `insert into public.reminder_settings (event_minutes) values (15)`);
    await as(db, user, `insert into public.push_subscriptions (endpoint, p256dh, auth) values ($1, 'key', 'auth')`, [endpoint]);
  }
  const news = (await db.query(`select public.collect_reminders() as r`)).rows[0].r.filter((x) => x.tag.startsWith("group|"));
  const toGail = news.filter((x) => x.endpoint === "https://push.example/g");
  check("a new session is announced to the others", toGail.some((x) => x.title === "New session · CSE 232 crew" && x.body.startsWith("Exam review (moved) · ")
    && x.url === "/#/groups"), JSON.stringify(news));
  check("not to the one who planned it", !news.some((x) => x.endpoint === "https://push.example/h" && x.tag === `group|${session.session_id}`));
  check("and only once", (await db.query(`select public.collect_reminders() as r`)).rows[0].r.filter((x) => x.tag.startsWith("group|")).length === 0);

  // Leaving: Ivy's copy of the coming session goes; her copy of a past one stays, unlinked.
  await as(db, I, `select public.join_group_session($1)`, [session.session_id]);
  const past = (await db.query(`insert into public.group_sessions (group_id, created_by, name, starts_at, ends_at)
    values ($1, $2, 'Last week', now() - interval '7 days', now() - interval '7 days' + interval '1 hour') returning session_id`, [group.group_id, G])).rows[0].session_id;
  await as(db, I, `select public.join_group_session($1)`, [past]);
  await as(db, I, `delete from public.group_members where user_id = '${I}'`);
  const ivyLeft = (await as(db, I, `select name, group_session_id from public.calendar_events where name in ('Exam review (moved)', 'Last week')`)).rows;
  check("leaving takes the coming sessions off my calendar, keeps the past ones", ivyLeft.length === 1 && ivyLeft[0].name === "Last week"
    && ivyLeft[0].group_session_id === null, JSON.stringify(ivyLeft));
  check("and the group is gone for me", (await as(db, I, `select * from public.study_groups`)).rows.length === 0);

  // The owner leaves: Hal (who joined next) owns it now. Cancelling takes it off everyone's calendar.
  await as(db, G, `delete from public.group_members where user_id = '${G}'`);
  check("an owner who leaves hands the group to who joined first", (await one(H, `select role from public.group_members where user_id = '${H}'`)).role === "owner");
  check("their coming sessions leave their calendar too", !(await copyOf(G)));
  await as(db, H, `delete from public.group_sessions where session_id = $1`, [session.session_id]);
  check("a cancelled session leaves everyone's calendar", !(await copyOf(H)));
  await as(db, H, `delete from public.group_members where user_id = '${H}'`);
  check("the last one out closes the group", (await db.query(`select count(*)::int as n from public.study_groups where group_id = $1`, [group.group_id])).rows[0].n === 0);

  // A full group; deleting a group; an owner who deletes their account.
  const big = await one(O, `select * from public.create_group('Big lecture')`);
  await db.exec(`set role supabase_auth_admin`);
  await db.exec(`insert into auth.users (id, email) select ('99999999-0000-0000-0000-' || lpad(g::text, 12, '0'))::uuid, 'm' || g || '@example.com'
    from generate_series(1, 29) g`);
  await db.exec(`reset role`);
  await db.query(`insert into public.group_members (group_id, user_id, display_name)
    select $1, ('99999999-0000-0000-0000-' || lpad(g::text, 12, '0'))::uuid, 'M' from generate_series(1, 29) g`, [big.group_id]);
  check("a group holds 30 people", (await error(as(db, G, `select public.join_group($1)`, [big.invite_code]))).includes("full"));
  const doomed = await one(G, `select * from public.create_group('Short-lived')`);
  await as(db, H, `select public.join_group($1)`, [doomed.invite_code]);
  const s2 = await one(G, `select * from public.save_group_session($1, 'Soon', $2, '10:00', '11:00')`, [doomed.group_id, T]);
  await as(db, H, `select public.join_group_session($1)`, [s2.session_id]);
  check("only the owner deletes the group", (await as(db, H, `delete from public.study_groups where group_id = $1`, [doomed.group_id])).affectedRows === 0);
  await as(db, G, `delete from public.study_groups where group_id = $1`, [doomed.group_id]);
  check("deleting it takes its coming sessions off everyone's calendar", (await db.query(`select count(*)::int as n from public.calendar_events
    where name = 'Soon'`)).rows[0].n === 0);
  const kept = await one(G, `select * from public.create_group('Kept')`);
  await as(db, H, `select public.join_group($1)`, [kept.invite_code]);
  await as(db, G, `select public.delete_my_account()`);
  check("an owner who deletes their account leaves the group to the others", (await one(H, `select role from public.group_members
    where group_id = ${kept.group_id}`)).role === "owner");
}

// Calendar events in the to-do list (eleventh migration): ticking an event off, one day at a time.
if (process.argv.length > 12) {
  const E = "77777777-0000-0000-0000-000000000001", F = "77777777-0000-0000-0000-000000000002";
  await db.exec(`set role supabase_auth_admin`);
  await db.exec(`insert into auth.users (id, email) values ('${E}', 'e@example.com'), ('${F}', 'f@example.com')`);
  await db.exec(`reset role`);
  const weekly = (await as(db, E, `insert into public.calendar_events (name, start_date, start_time, end_date, end_time, recurrence_rule)
    values ('CSE 232 lecture', '2026-12-01', '10:00', '2026-12-01', '11:20', 'FREQ=WEEKLY;BYDAY=TU,TH') returning event_id`)).rows[0].event_id;
  const tick = (user, day, event = weekly) => as(db, user, `insert into public.event_checks (event_id, date) values ($1, $2)`, [event, day]);
  await tick(E, "2026-12-15");
  await tick(E, "2026-12-17");
  const mine = (await as(db, E, `select user_id, date::text from public.event_checks order by date`)).rows;
  check("each day of a weekly class is ticked on its own", mine.length === 2 && mine[0].user_id === E && mine[1].date === "2026-12-17");
  check("the same day can't be ticked twice", await fails(tick(E, "2026-12-15")));
  check("ticks are private", (await as(db, F, `select * from public.event_checks`)).rows.length === 0);
  check("no ticking someone else's event", await fails(tick(F, "2026-12-15")));
  check("no ticks in someone else's name", await fails(as(db, F,
    `insert into public.event_checks (user_id, event_id, date) values ('${E}', $1, '2026-12-22')`, [weekly])));
  check("another user can't untick", (await as(db, F, `delete from public.event_checks`)).affectedRows === 0);
  check("unticking a day leaves the others", (await as(db, E, `delete from public.event_checks where event_id = $1 and date = '2026-12-15'`,
    [weekly])).affectedRows === 1 && (await as(db, E, `select * from public.event_checks`)).rows.length === 1);
  check("signed-out visitors can't read ticks", await fails(db.query(`set role anon; select * from public.event_checks`)).then(async (r) => {
    await db.exec(`reset role`);
    return r;
  }));
  if (process.argv.length > 13) {  // twelfth migration: "Doing" for events, and focus time on an event
    check("a tick made before is Done", (await as(db, E, `select status from public.event_checks`)).rows[0]?.status === "COMPLETED");
    await as(db, E, `insert into public.event_checks (event_id, date, status) values ($1, '2026-12-22', 'IN_PROGRESS')`, [weekly]);
    check("an event can be Doing for a day", (await as(db, E, `select status from public.event_checks where date = '2026-12-22'`))
      .rows[0]?.status === "IN_PROGRESS");
    await as(db, E, `insert into public.event_checks (event_id, date, status) values ($1, '2026-12-22', 'COMPLETED')
      on conflict (user_id, event_id, date) do update set status = excluded.status`, [weekly]);
    check("then Done, the same day's row", (await as(db, E, `select status from public.event_checks where date = '2026-12-22'`))
      .rows.map((r) => r.status).join() === "COMPLETED");
    check("no other statuses", await fails(as(db, E,
      `insert into public.event_checks (event_id, date, status) values ($1, '2026-12-24', 'NOT_STARTED')`, [weekly])));
    await as(db, E, `insert into public.focus_sessions (event_id, label, started_at, minutes) values ($1, 'CSE 232 lecture', now(), 25)`, [weekly]);
    check("focus time can be on an event", (await as(db, E, `select event_id, minutes from public.focus_sessions`)).rows
      .some((r) => String(r.event_id) === String(weekly) && r.minutes === 25));
    check("not on someone else's event", await fails(as(db, F,
      `insert into public.focus_sessions (event_id, started_at, minutes) values ($1, now(), 25)`, [weekly])));
  }
  await as(db, E, `delete from public.calendar_events where event_id = $1`, [weekly]);
  check("deleting the event takes its ticks with it", (await db.query(`select count(*)::int as n from public.event_checks`)).rows[0].n === 0);
  if (process.argv.length > 13) {
    check("and keeps the focus time, without the event", (await as(db, E, `select event_id, minutes from public.focus_sessions`)).rows
      .some((r) => r.event_id === null && r.minutes === 25));
  }
}

// Reflections and goals (thirteenth migration).
if (process.argv.length > 14) {
  const R = "aaaaaaaa-0000-0000-0000-000000000001", S = "aaaaaaaa-0000-0000-0000-000000000002";
  await db.exec(`set role supabase_auth_admin`);
  await db.exec(`insert into auth.users (id, email) values ('${R}', 'r@example.com'), ('${S}', 's@example.com')`);
  await db.exec(`reset role`);
  const task = (await as(db, R, `insert into public.tasks (name, date, status) values ('Read chapter 4', '2026-12-24', 'COMPLETED')
    returning task_id`)).rows[0].task_id;
  const event = (await as(db, R, `insert into public.calendar_events (name, start_date, start_time, end_date, end_time, recurrence_rule)
    values ('Cook lunch', '2026-12-01', '12:30', '2026-12-01', '13:00', 'FREQ=WEEKLY;BYDAY=TH') returning event_id`)).rows[0].event_id;
  const reflect = (user, cols, values, params = []) =>
    as(db, user, `insert into public.reflections (${cols}) values (${values}) returning *`, params);

  const r1 = (await reflect(R, "date, name, task_id, enjoyed, learned, future", "'2026-12-24', 'Read chapter 4', $1, 'The story', 'Plot twists', 'Better essays'", [task])).rows[0];
  check("a finished task can have a reflection", r1?.user_id === R && r1.enjoyed === "The story" && String(r1.task_id) === String(task));
  await reflect(R, "date, name, event_id, enjoyed", "'2026-12-24', 'Cook lunch', $1, 'Trying a new recipe'", [event]);
  check("so can an event, on one day", (await as(db, R, `select count(*)::int as n from public.reflections where event_id is not null`)).rows[0].n === 1);
  check("one answer is enough, but not none", await fails(reflect(R, "date, name", "'2026-12-24', 'Nothing'")));
  check("a task or an event, not both", await fails(reflect(R, "date, name, task_id, event_id, enjoyed", "'2026-12-24', 'Both', $1, $2, 'x'", [task, event])));
  check("answers have a length limit", await fails(reflect(R, "date, name, enjoyed", "'2026-12-24', 'Long', repeat('a', 2001)")));
  check("reflections are private", (await as(db, S, `select * from public.reflections`)).rows.length === 0);
  check("no reflections on someone else's task", await fails(reflect(S, "date, name, task_id, enjoyed", "'2026-12-24', 'Mine?', $1, 'x'", [task])));
  check("no reflections in someone else's name", await fails(reflect(S, "user_id, date, name, enjoyed", `'${R}', '2026-12-24', 'Sneaky', 'x'`)));
  check("another user can't change or delete one", (await as(db, S, `update public.reflections set enjoyed = 'x'`)).affectedRows === 0
    && (await as(db, S, `delete from public.reflections`)).affectedRows === 0);
  const before = r1.updated_at;
  await as(db, R, `update public.reflections set learned = 'Foreshadowing' where reflection_id = $1`, [r1.reflection_id]);
  const edited = (await as(db, R, `select learned, updated_at from public.reflections where reflection_id = $1`, [r1.reflection_id])).rows[0];
  check("the owner can edit one (and updated_at moves)", edited.learned === "Foreshadowing" && edited.updated_at >= before);
  await as(db, R, `delete from public.tasks where task_id = $1`, [task]);
  await as(db, R, `delete from public.calendar_events where event_id = $1`, [event]);
  const kept = (await as(db, R, `select name, task_id, event_id from public.reflections order by name`)).rows;
  check("deleting the task or event keeps what was written", kept.length === 2 && kept.every((k) => k.task_id === null && k.event_id === null)
    && kept.map((k) => k.name).join() === "Cook lunch,Read chapter 4");

  const goal = (horizon, starts, text, user = R) => as(db, user,
    `insert into public.goals (horizon, starts_on, goal) values ($1, $2, $3) returning *`, [horizon, starts, text]);
  await goal("WEEK", "2026-12-21", "Finish two internship applications");
  await goal("MONTH", "2026-12-01", "Rest and read three books");
  await goal("YEAR", "2026-01-01", "Get an internship for the summer");
  await goal("FIFTEEN_YEARS", "2026-12-25", "Lead a team building tools that help students");
  check("a goal for the week, month, year and 15 years", (await as(db, R, `select count(*)::int as n from public.goals`)).rows[0].n === 4);
  check("a week's goal starts on a Monday", await fails(goal("WEEK", "2026-12-22", "Tuesday?")));
  check("a month's goal starts on the 1st", await fails(goal("MONTH", "2026-12-02", "Second?")));
  check("a year's goal starts on Jan 1", await fails(goal("YEAR", "2026-02-01", "February?")));
  check("one goal per week", await fails(goal("WEEK", "2026-12-21", "Again")));
  check("no other horizons", await fails(goal("DECADE", "2026-12-25", "Ten years")));
  check("a goal can't be empty", await fails(goal("WEEK", "2026-12-28", "")));
  await goal("WEEK", "2026-12-28", "Plan January");
  check("each week has its own goal (past ones stay)", (await as(db, R, `select count(*)::int as n from public.goals where horizon = 'WEEK'`)).rows[0].n === 2);
  check("the owner can update a goal", (await as(db, R, `update public.goals set goal = 'Finish three applications'
    where horizon = 'WEEK' and starts_on = '2026-12-21'`)).affectedRows === 1);
  check("goals are private", (await as(db, S, `select * from public.goals`)).rows.length === 0);
  check("another user can't change or delete them", (await as(db, S, `update public.goals set goal = 'x'`)).affectedRows === 0
    && (await as(db, S, `delete from public.goals`)).affectedRows === 0);
  check("no goals in someone else's name", await fails(as(db, S,
    `insert into public.goals (user_id, horizon, starts_on, goal) values ('${R}', 'WEEK', '2027-01-04', 'x')`)));
  check("the same week can be someone else's goal too", !(await fails(goal("WEEK", "2026-12-21", "My own week", S))));
  check("signed-out visitors can't read either", await fails(db.query(`set role anon; select * from public.goals`)).then(async (r) => {
    await db.exec(`reset role`);
    return r && await fails(db.query(`set role anon; select * from public.reflections`)).then(async (q) => { await db.exec(`reset role`); return q; });
  }));
  await as(db, R, `select public.delete_my_account()`);
  check("deleting the account deletes its goals and reflections", (await db.query(`select
    (select count(*) from public.goals where user_id = '${R}') + (select count(*) from public.reflections where user_id = '${R}') as n`)).rows[0].n == 0);
}

// ---- Habits (Dec 30): streaks counted from Done ticks, forgiven once, reset after two misses in a row ----
if (process.argv.length > 15) {
  const H = "bbbbbbbb-0000-0000-0000-000000000001", J = "bbbbbbbb-0000-0000-0000-000000000002", K = "bbbbbbbb-0000-0000-0000-000000000003";
  await db.exec(`set role supabase_auth_admin`);
  await db.exec(`insert into auth.users (id, email, raw_user_meta_data) values
    ('${H}', 'h@example.com', '{"first_name": "Hana", "last_name": "Lee"}'), ('${J}', 'j@example.com', '{"first_name": "Jo"}'),
    ('${K}', 'k@example.com', '{"first_name": "Kai"}')`);
  await db.exec(`reset role`);
  await db.exec(`update public.users set timezone = 'UTC' where user_id in ('${H}', '${J}', '${K}')`);  // their today = T
  const T = (await db.query(`select (now() at time zone 'UTC')::date::text as d`)).rows[0].d;
  const day = (n) => { const d = new Date(`${T}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const ymd = (n) => day(n).replaceAll("-", "");
  const event = async (user, name, first, rule) => (await as(db, user, `insert into public.calendar_events
    (name, start_date, start_time, end_date, end_time, recurrence_rule) values ($1, $2, '07:00', $2, '08:00', $3) returning event_id`,
    [name, first, rule])).rows[0].event_id;
  const tick = (user, id, n, status = "COMPLETED") => as(db, user,
    `insert into public.event_checks (event_id, date, status) values ($1, $2, $3)
     on conflict (user_id, event_id, date) do update set status = excluded.status`, [id, day(n), status]);
  // A habit started n days ago (as the database itself: the app can't back-date one)
  const startedAgo = async (user, id, n) => (await db.query(`insert into public.habits (user_id, event_id, started_on, created_at)
    values ($1, $2, $3, now() - make_interval(days => $4)) returning habit_id`, [user, id, day(-n), n])).rows[0].habit_id;
  const streaks = async (user, n = 0) => Object.fromEntries((await as(db, user,
    `select * from public.habit_streaks($1)`, [day(n)])).rows.map((r) => [r.name, r]));

  // Gym, every day since T-12; a habit since T-10. Done T-10, T-9, T-8 (3); missed T-7 (forgiven); done T-6, T-5 (5);
  // missed T-4 and T-3 (back to 0); done T-2, T-1 (2); today not yet.
  const gym = await event(H, "Gym", day(-12), "FREQ=DAILY");
  for (const n of [-12, -11, -10, -9, -8, -6, -5, -2, -1]) await tick(H, gym, n);
  const gymHabit = await startedAgo(H, gym, 10);
  let g = (await streaks(H)).Gym;
  check("a habit's streak counts the times it was done in a row", g?.streak === 2, JSON.stringify(g));
  check("its best streak is kept (one miss forgiven, then two in a row started it over)", g?.best === 5);
  check("ticks from before it became a habit don't count", g?.best === 5 && g.started_on.toISOString?.().slice(0, 10) !== day(-12));
  check("today: due, not done yet, and not a miss", g.due_today && !g.done_today && g.misses === 0 && !g.missed_yesterday);
  await tick(H, gym, 0);
  g = (await streaks(H)).Gym;
  check("done today: +1", g.streak === 3 && g.done_today && g.last_done.toISOString().slice(0, 10) === T);
  g = (await streaks(H, 2)).Gym;
  check("missing once keeps the streak (and says yesterday was missed)", g.streak === 3 && g.misses === 1 && g.missed_yesterday);
  g = (await streaks(H, 3)).Gym;
  check("missing twice in a row starts it over at 0", g.streak === 0 && g.best === 5 && g.misses === 2 && g.missed_yesterday);
  await tick(H, gym, -1, "IN_PROGRESS");
  check("Doing isn't Done: it counts as a miss (3 becomes 1, forgiven, then today's 2)", (await streaks(H)).Gym.streak === 2);
  await tick(H, gym, -1);

  // Read, every week on today's weekday, since T-14: done T-14, missed T-7; the days in between aren't misses.
  const read = await event(H, "Read", day(-14), `FREQ=WEEKLY;BYDAY=${["SU", "MO", "TU", "WE", "TH", "FR", "SA"][new Date(`${T}T12:00:00Z`).getUTCDay()]}`);
  await tick(H, read, -14);
  await startedAgo(H, read, 14);
  const r = (await streaks(H)).Read;
  check("a weekly habit counts only its own days", r?.streak === 1 && r.misses === 1 && r.due_today && !r.missed_yesterday, JSON.stringify(r));
  // Stretch, every day, with yesterday off (X-SKIP): a day off isn't a miss.
  const stretch = await event(H, "Stretch", day(-3), `FREQ=DAILY;X-SKIP=${ymd(-1)}`);
  await tick(H, stretch, -3); await tick(H, stretch, -2);
  await startedAgo(H, stretch, 3);
  const st = (await streaks(H)).Stretch;
  check("a day off in the repeat rule isn't a miss", st?.streak === 2 && st.misses === 0 && !st.missed_yesterday, JSON.stringify(st));

  // Making one, as the app does
  const walk = await event(H, "Walk", day(-5), "FREQ=DAILY");
  check("a repeating event can be made a habit from today",
    !(await fails(as(db, H, `insert into public.habits (event_id, started_on) values ($1, $2)`, [walk, T]))));
  check("one habit per event", await fails(as(db, H, `insert into public.habits (event_id, started_on) values ($1, $2)`, [walk, T])));
  const swim = await event(H, "Swim", day(-5), "FREQ=DAILY");
  check("no back-dating a habit's start", await fails(as(db, H, `insert into public.habits (event_id, started_on) values ($1, $2)`, [swim, day(-5)])));
  check("its start can't be moved later either", await fails(as(db, H, `update public.habits set started_on = $1 where habit_id = $2`, [day(-9), gymHabit])));
  check("sharing can be turned on", (await as(db, H, `update public.habits set shared = true where habit_id = $1`, [gymHabit])).affectedRows === 1);
  check("habits are private", (await as(db, J, `select * from public.habits`)).rows.length === 0
    && (await as(db, J, `select * from public.habit_streaks()`)).rows.length === 0);
  const jRun = await event(J, "Run", day(-2), "FREQ=DAILY");
  check("no habit on someone else's event", await fails(as(db, J, `insert into public.habits (event_id, started_on) values ($1, $2)`, [gym, T])));
  check("no habit in someone else's name", await fails(as(db, J, `insert into public.habits (user_id, event_id, started_on) values ($1, $2, $3)`, [H, jRun, T])));
  check("another user can't change one", (await as(db, J, `update public.habits set shared = false`)).affectedRows === 0);
  check("left out, today is today in their time zone", (await as(db, H, `select streak from public.habit_streaks() where name = 'Gym'`)).rows[0]?.streak === 3);

  // The streak race in a study group
  const group = (await as(db, H, `select group_id from public.create_group('Gym buddies')`)).rows[0].group_id;
  const code = (await db.query(`select invite_code from public.study_groups where group_id = $1`, [group])).rows[0].invite_code;
  await as(db, J, `select public.join_group($1)`, [code]);
  await as(db, J, `insert into public.event_checks (event_id, date) values ($1, $2), ($1, $3)`, [jRun, day(-1), T]);
  await db.query(`insert into public.habits (user_id, event_id, started_on, created_at) values ($1, $2, $3, now() - interval '2 days')`, [J, jRun, day(-2)]);
  let race = (await as(db, J, `select * from public.group_streaks($1)`, [group])).rows;
  check("the race shows each member's shared habits, by name", race.length === 1 && race[0].display_name === "Hana L." && race[0].name === "Gym"
    && race[0].streak === 3 && race[0].done_today, JSON.stringify(race));
  check("and nothing else of their calendar", Object.keys(race[0]).sort().join() === "best,display_name,done_today,habit_id,name,streak,user_id");
  await as(db, J, `update public.habits set shared = true`);
  race = (await as(db, H, `select display_name, name, streak from public.group_streaks($1)`, [group])).rows;
  check("longest streak first", race.map((x) => `${x.display_name} ${x.name} ${x.streak}`).join(" | ") === "Hana L. Gym 3 | Jo Run 2", JSON.stringify(race));
  check("only members see a group's race", await fails(as(db, K, `select * from public.group_streaks($1)`, [group])));
  await as(db, H, `update public.habits set shared = false where habit_id = $1`, [gymHabit]);
  check("not shared any more: out of the race", (await as(db, J, `select name from public.group_streaks($1)`, [group])).rows.map((x) => x.name).join() === "Run");

  // Why yesterday's habits were skipped: one answer a day
  const skip = (user, d, missed, reason) => as(db, user, `insert into public.habit_skips (date, missed, reason) values ($1, $2, $3)`, [d, missed, reason]);
  await skip(H, day(-1), ["Gym", "Read"], "Stayed late at the lab");
  check("a reason for a day's skipped habits is saved", (await as(db, H, `select reason, missed from public.habit_skips`)).rows[0]?.missed.join() === "Gym,Read");
  check("one per day", await fails(skip(H, day(-1), ["Gym"], "Again")));
  check("not saying is fine (an empty reason)", !(await fails(skip(H, day(-2), ["Gym"], ""))));
  check("reasons have a length limit", await fails(skip(H, day(-3), ["Gym"], "a".repeat(2001))));
  check("reasons are private", (await as(db, J, `select * from public.habit_skips`)).rows.length === 0);
  check("no reasons in someone else's name", await fails(as(db, J, `insert into public.habit_skips (user_id, date) values ($1, $2)`, [H, T])));
  const anon = async (sql) => { const r = await fails(db.query(`set role anon; ${sql}`)); await db.exec(`reset role`); return r; };
  check("signed-out visitors can't read habits or reasons, or ask for streaks", await anon(`select * from public.habits`)
    && await anon(`select * from public.habit_skips`) && await anon(`select * from public.habit_streaks()`)
    && await anon(`select * from public.group_streaks(${group})`));
  await as(db, H, `delete from public.calendar_events where event_id = $1`, [walk]);
  check("deleting the event ends its habit", (await as(db, H, `select count(*)::int as n from public.habits where event_id = $1`, [walk])).rows[0].n === 0);
  await as(db, H, `select public.delete_my_account()`);
  check("deleting the account deletes its habits and reasons", (await db.query(`select
    (select count(*) from public.habits where user_id = '${H}') + (select count(*) from public.habit_skips where user_id = '${H}') as n`)).rows[0].n == 0);
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
