import { supabase } from "./supabase";
import { expandEvent, ruleUntil } from "./recurrence";

// Everyday reads and writes go straight to Supabase. Row Level Security makes sure
// each user only ever gets their own rows, so no user id is needed in these queries.

const pad = (n) => String(n).padStart(2, "0");
export const dateString = (year, month, day) => `${year}-${pad(month + 1)}-${pad(day)}`; // month is 0-11

function check({ data, error }) {
  if (error) throw new Error(error.message);
  return data;
}

// Postgres returns times as "10:00:00"; the screens show "10:00".
const shortTimes = (event) => ({
  ...event,
  start_time: event.start_time.slice(0, 5),
  end_time: event.end_time.slice(0, 5),
});

export async function loadMonth(year, month) {
  const first = dateString(year, month, 1);
  const last = dateString(year, month, new Date(year, month + 1, 0).getDate());
  const [events, repeating, tasks, journals, checks, reflections] = await Promise.all([
    // (by end_date: an event from the night before the 1st that runs past midnight shows on the 1st too)
    supabase.from("calendar_events").select("*").is("recurrence_rule", null)
      .gte("end_date", first).lte("start_date", last).order("start_date").order("start_time"),
    // Weekly classes and other repeating events that started by the end of the month: shown on each day they happen.
    supabase.from("calendar_events").select("*").not("recurrence_rule", "is", null).lte("start_date", last),
    supabase.from("tasks").select("*").gte("date", first).lte("date", last).order("date"),
    supabase.from("journals").select("*").gte("date", first).lte("date", last),
    // Events ticked off in the to-do list, one row per event and day.
    supabase.from("event_checks").select("event_id, date, status").gte("date", first).lte("date", last),
    // What was written after finishing to-do items (enjoyed, learned, future goal), by the day they were done.
    supabase.from("reflections").select("*").gte("date", first).lte("date", last),
  ]);
  const all = [...check(events), ...check(repeating).flatMap((row) => expandEvent(row, first, last))]
    .map(shortTimes)
    .sort((a, b) => (a.start_date + a.start_time).localeCompare(b.start_date + b.start_time));
  // (before the event_checks migration is applied, no ticks rather than no month; before the reflections one, null:
  // marking something done doesn't ask the three questions)
  return { events: all, tasks: check(tasks), journals: check(journals), checks: checks.error ? [] : checks.data,
    reflections: reflections.error ? null : reflections.data };
}

// The signed-in user's profile (public.users). The database made it at sign-up, from the sign-up form.
export async function loadProfile() {
  const { data: { user } } = await supabase.auth.getUser();
  return check(await supabase.from("users").select("*").eq("user_id", user.id).single());
}

export async function saveProfile(userId, changes) {
  return check(await supabase.from("users").update(changes).eq("user_id", userId).select().single());
}

export async function addEvent(event) {
  const row = check(await supabase.from("calendar_events").insert(event).select().single());
  return shortTimes(row);
}

// `overnight` (for a repeating series, whose first day isn't known on screen): the end day is the stored first day,
// or the day after it. A series' new last day can't be before its first day (it would never happen: delete it instead).
export async function updateEvent(eventId, changes) {
  let update = changes;
  if ("overnight" in changes) {
    const { overnight, ...rest } = changes;
    const row = check(await supabase.from("calendar_events").select("start_date").eq("event_id", eventId).single());
    const until = rest.recurrence_rule ? ruleUntil(rest.recurrence_rule) : "";
    if (until && until < row.start_date) {
      const first = new Date(`${row.start_date}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
      throw new Error(`It first happens on ${first}, so it can't end before that. To remove it, delete it instead.`);
    }
    const end = new Date(`${row.start_date}T12:00:00`);
    if (overnight) end.setDate(end.getDate() + 1);
    update = { ...rest, end_date: dateString(end.getFullYear(), end.getMonth(), end.getDate()) };
  }
  return shortTimes(check(await supabase.from("calendar_events").update(update).eq("event_id", eventId).select().single()));
}

export async function deleteEvent(eventId) {
  check(await supabase.from("calendar_events").delete().eq("event_id", eventId));
}

export async function addTask(task) {
  return check(await supabase.from("tasks").insert(task).select().single());
}

export async function updateTask(taskId, changes) {
  return check(await supabase.from("tasks").update(changes).eq("task_id", taskId).select().single());
}

export async function deleteTask(taskId) {
  check(await supabase.from("tasks").delete().eq("task_id", taskId));
}

// A calendar event's status in the to-do list on one day (each day of a weekly class on its own), like a task's:
// "IN_PROGRESS" (Doing) or "COMPLETED" (Done) is a row; null (To do) is no row.
export async function setEventStatus(eventId, date, status) {
  if (!status) {
    check(await supabase.from("event_checks").delete().eq("event_id", eventId).eq("date", date));
    return;
  }
  check(await supabase.from("event_checks").upsert({ event_id: eventId, date, status }, { onConflict: "user_id,event_id,date" }));
}

// One journal entry per day (the database enforces it): edit the day's entry if it
// exists, otherwise create it.
export async function saveJournal(date, information, journalId) {
  const query = journalId
    ? supabase.from("journals").update({ information }).eq("journal_id", journalId)
    : supabase.from("journals").insert({ date, information });
  return check(await query.select().single());
}

export async function deleteJournal(journalId) {
  check(await supabase.from("journals").delete().eq("journal_id", journalId));
}

// ---- Added for the redesign (reads only; the queries above are unchanged) ----

// The AI's suggestions still waiting for an answer, for the Home suggestions card. Read straight from
// Supabase (Row Level Security keeps them private), so the card shows even when the AI server is off;
// Accept and Decline still go through the AI service, which checks them again first.
export async function loadPendingSuggestions() {
  const rows = check(
    await supabase.from("ai_suggestions").select("*").eq("status", "PENDING").order("created_at", { ascending: true }),
  );
  const now = Date.now();
  return rows
    .filter((s) => !s.expires_at || new Date(s.expires_at).getTime() > now) // too late to be useful
    .map((s) => ({ ...s, suggestion_id: String(s.suggestion_id), target_id: s.target_id == null ? null : String(s.target_id) }));
}

// Fixed weekly commitments (classes, shifts): repeating events the AI may not move, for Settings.
export async function loadCommitments() {
  return check(
    await supabase.from("calendar_events").select("*").eq("changeable", false).not("recurrence_rule", "is", null)
      .order("start_time"),
  );
}


// ---- The calendar link (calendar_feeds): one secret link per user for Apple Calendar, Google Calendar and
// Outlook. The database makes the token; the Edge Function calendar-feed serves the .ics file.

export const calendarLinkUrl = (token) =>
  `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/calendar-feed?token=${token}`;

export async function loadCalendarLink() {
  const { data, error } = await supabase.from("calendar_feeds").select("token, created_at").maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

export async function createCalendarLink(userId) {
  const { data, error } = await supabase.from("calendar_feeds").insert({ user_id: userId }).select("token, created_at").single();
  if (error) throw new Error(error.message);
  return data;
}

export async function deleteCalendarLink(userId) {
  const { error } = await supabase.from("calendar_feeds").delete().eq("user_id", userId);
  if (error) throw new Error(error.message);
}


// ---- Imported calendars (calendar_imports): Google Calendar, iCloud, Outlook, ... The AI server downloads them and
// saves their events (ai.importCalendar / ai.syncCalendars); listing and removing go straight to Supabase. The secret
// address isn't read back: the page doesn't need it.

export async function loadCalendarImports() {
  return check(
    await supabase.from("calendar_imports").select("import_id, name, last_checked_at, last_synced_at, last_error, created_at")
      .order("created_at"),
  );
}

// Removes the import and, in the database, every event it brought in. Nothing changes in the other calendar.
export async function deleteCalendarImport(importId) {
  check(await supabase.from("calendar_imports").delete().eq("import_id", importId));
}


// ---- Weekly goals (weekly_goals): "Gym 3 times a week, an hour each"; "Plan my week" plans them (AI server). ----

export async function loadGoals() {
  return check(await supabase.from("weekly_goals").select("*").order("created_at"));
}

export async function addGoal(goal) {
  return check(await supabase.from("weekly_goals").insert(goal).select().single());
}

export async function updateGoal(goalId, changes) {
  return check(await supabase.from("weekly_goals").update(changes).eq("goal_id", goalId).select().single());
}

export async function deleteGoal(goalId) {
  check(await supabase.from("weekly_goals").delete().eq("goal_id", goalId));
}


// ---- Focus sessions (focus_sessions): time actually spent, from the focus timer. ----

export async function saveFocusSession({ task_id = null, event_id = null, label = "", started_at, minutes }) {
  // (event_id only when there is one, so focusing on a task still works before the Dec 21 migration)
  const row = { task_id, label: label.slice(0, 200), started_at, minutes, ...(event_id ? { event_id } : {}) };
  check(await supabase.from("focus_sessions").insert(row));
}

// Minutes focused per task id, for the tasks shown.
export async function loadFocusTotals(taskIds) {
  if (!taskIds.length) return {};
  const rows = check(await supabase.from("focus_sessions").select("task_id, minutes").in("task_id", taskIds));
  const totals = {};
  for (const r of rows) totals[r.task_id] = (totals[r.task_id] ?? 0) + r.minutes;
  return totals;
}

// Minutes focused on events, per event and day ("eventId|YYYY-MM-DD", the day it was started on): a weekly class's
// time shows on the day it was spent.
export async function loadEventFocus(eventIds) {
  if (!eventIds.length) return {};
  const rows = check(await supabase.from("focus_sessions").select("event_id, minutes, started_at").in("event_id", eventIds));
  const totals = {};
  for (const r of rows) {
    const d = new Date(r.started_at);
    const key = `${r.event_id}|${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    totals[key] = (totals[key] ?? 0) + r.minutes;
  }
  return totals;
}


// ---- Reflections (reflections): after a to-do item is marked Done, what was enjoyed, learned, and how it helps a
// future goal. Linked to the task, or to the event on that day; the name and day are kept with it. ----

const REFLECTION_FIELDS = ["enjoyed", "learned", "future"];

// Adds or edits one; with every answer empty, an existing one is deleted (null) and a new one isn't saved.
export async function saveReflection({ reflection_id = null, date, name, task_id = null, event_id = null, ...answers }) {
  const texts = Object.fromEntries(REFLECTION_FIELDS.map((k) => [k, (answers[k] ?? "").trim().slice(0, 2000)]));
  const empty = REFLECTION_FIELDS.every((k) => !texts[k]);
  if (reflection_id) {
    if (empty) {
      check(await supabase.from("reflections").delete().eq("reflection_id", reflection_id));
      return null;
    }
    return check(await supabase.from("reflections").update(texts).eq("reflection_id", reflection_id).select().single());
  }
  if (empty) return null;
  const row = { date, name: name.slice(0, 200), ...texts, ...(task_id ? { task_id } : {}), ...(event_id ? { event_id } : {}) };
  return check(await supabase.from("reflections").insert(row).select().single());
}


// ---- Goals (goals): this week's, month's and year's, and the 15-year one (src/lib/goals.js). ----

// The latest goals, newest first: plenty for the current ones and the ones before them. Throws before the migration.
export async function loadPeriodGoals() {
  return check(await supabase.from("goals").select("*").order("starts_on", { ascending: false }).limit(60));
}

// Sets a period's goal (adding or replacing it); an empty goal deletes it (null).
export async function savePeriodGoal(horizon, startsOn, goal) {
  const text = goal.trim().slice(0, 1000);
  if (!text) {
    check(await supabase.from("goals").delete().eq("horizon", horizon).eq("starts_on", startsOn));
    return null;
  }
  return check(await supabase.from("goals").upsert({ horizon, starts_on: startsOn, goal: text }, { onConflict: "user_id,horizon,starts_on" })
    .select().single());
}


// ---- Habits (habits, habit_skips): a repeating event whose Done ticks make a streak. The database counts the
// streaks (habit_streaks), so the app, the AI and the study groups' streak race all see the same numbers. ----

// "Can't find the function / table": the habits migration isn't applied yet.
const missing = (error) => /could not find the (function|table)|does not exist|PGRST20[25]/i.test(`${error?.code} ${error?.message}`);

// My habits and their streaks on my `today`, or null before the habits migration (then nothing about habits shows).
export async function loadHabits(today) {
  const { data, error } = await supabase.rpc("habit_streaks", { p_today: today });
  if (error) {
    if (missing(error)) return null;
    throw new Error(error.message);
  }
  return Array.isArray(data) ? data : null;
}

// Counting starts today: earlier ticks don't count.
export async function startHabit(eventId, today) {
  check(await supabase.from("habits").insert({ event_id: eventId, started_on: today }));
}

export async function stopHabit(habitId) {
  check(await supabase.from("habits").delete().eq("habit_id", habitId));
}

// In (or out of) my study groups' streak race.
export async function shareHabit(habitId, shared) {
  check(await supabase.from("habits").update({ shared }).eq("habit_id", habitId));
}

// Was I already asked why I skipped that day's habits? (A row, even with no reason, means yes.) Can't tell: yes.
export async function habitSkipAsked(date) {
  const { data, error } = await supabase.from("habit_skips").select("date").eq("date", date);
  return Boolean(error) || data.length > 0;
}

// The answer ("" = asked, chose not to say), with the names of the habits skipped that day.
export async function saveHabitSkip(date, missed, reason) {
  check(await supabase.from("habit_skips").upsert({ date, missed, reason: reason.trim().slice(0, 2000) }, { onConflict: "user_id,date" }));
}


// ---- Weekly review: one week's events, tasks, focus time, journal days and AI suggestions. ----

export async function loadWeek(monday) {
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(`${monday}T12:00:00`);
    d.setDate(d.getDate() + i);
    return dateString(d.getFullYear(), d.getMonth(), d.getDate());
  });
  const [first, last] = [days[0], days[6]];
  const startIso = new Date(`${first}T00:00:00`).toISOString();
  const endIso = new Date(`${last}T23:59:59`).toISOString();
  const [events, repeating, tasks, focus, journals, suggestions] = await Promise.all([
    supabase.from("calendar_events").select("*").is("recurrence_rule", null).gte("end_date", first).lte("start_date", last),
    supabase.from("calendar_events").select("*").not("recurrence_rule", "is", null).lte("start_date", last),
    supabase.from("tasks").select("*").gte("date", first).lte("date", last),
    supabase.from("focus_sessions").select("*").gte("started_at", startIso).lte("started_at", endIso),
    supabase.from("journals").select("date").gte("date", first).lte("date", last),
    supabase.from("ai_suggestions").select("status, created_at").gte("created_at", startIso).lte("created_at", endIso),
  ]);
  return {
    days,
    events: [...check(events), ...check(repeating).flatMap((row) => expandEvent(row, first, last))].map(shortTimes),
    tasks: check(tasks),
    focus: check(focus),
    journals: check(journals),
    suggestions: check(suggestions),
  };
}


// ---- Your data (Settings): download everything, or delete the account. ----

// Every row of one of the user's tables (Row Level Security returns only theirs), 1000 at a time: the API's limit.
// `own`: a column that must be the user's id, for tables that also show other people's rows (study groups).
async function allRows(table, columns = "*", own = null, userId = null) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    let query = supabase.from(table).select(columns);
    if (own) query = query.eq(own, userId);
    const page = check(await query.range(from, from + 999));
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

// Secret links (an imported calendar's address, the calendar link's token) are left out, in case the file is shared.
// Tables from the newest migration are left out until it's applied (the API says it can't find them).
const NEWER_TABLES = ["reflections", "goals", "habits", "habit_skips"];
export const EXPORT_TABLES = {
  users: "*", calendar_events: "*", tasks: "*", journals: "*", ai_suggestions: "*", activity_log: "*",
  daily_overviews: "*", chat_conversations: "*", chat_messages: "*", ai_feedback: "*", weekly_goals: "*",
  focus_sessions: "*", event_checks: "*", reflections: "*", goals: "*", habits: "*", habit_skips: "*", calendar_imports: "import_id, name, last_synced_at, last_error, created_at",
  // Study groups: the groups I'm in (not their invite codes), my membership, and the sessions I planned.
  study_groups: "group_id, name, created_at", group_members: ["*", "user_id"], group_sessions: ["*", "created_by"],
};

export async function exportMyData(memories = null) {
  const data = { exported_at: new Date().toISOString(), app: "Steady Planner" };
  const { data: { user } } = await supabase.auth.getUser();
  for (const [table, spec] of Object.entries(EXPORT_TABLES)) {
    const [columns, own] = Array.isArray(spec) ? spec : [spec, null];
    try {
      data[table] = await allRows(table, columns, own, user?.id);
    } catch (err) {
      if (!NEWER_TABLES.includes(table) || !/could not find the table|does not exist/i.test(err.message)) throw err;
    }
  }
  data.ai_memories = memories ?? "The AI server wasn't reachable, so what it remembers isn't included.";
  return data;
}

// Deletes the signed-in account and everything of theirs (delete_my_account in the database), then signs out.
export async function deleteMyAccount() {
  const { error } = await supabase.rpc("delete_my_account");
  if (error) throw new Error(error.message);
  await supabase.auth.signOut();
}
