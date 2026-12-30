import { supabase } from "./supabase";
import { clockText } from "./onboarding";

// Study groups (supabase/migrations/20261205120000_study_groups.sql). Lists come straight from the tables (Row Level
// Security shows only my groups); everything that needs care happens in the database's functions: joining with a code,
// planning a session in my time zone, putting it on my calendar, and finding when everyone is free (only free times
// come back, never anyone's events).

function check({ data, error }) {
  if (error) throw new Error(error.message);
  return data;
}

export const MAX_MEMBERS = 30;

// The link to send: this site's address with #/groups?join=<code>.
export const inviteLink = (code) => `${window.location.origin}${window.location.pathname}#/groups?join=${code}`;

// The code in an invite link (#/groups?join=abc123...), or "".
export function codeFromHash(hash = window.location.hash) {
  const query = hash.split("?")[1] ?? "";
  return (new URLSearchParams(query).get("join") ?? "").trim().toLowerCase().replace(/[^0-9a-f]/g, "").slice(0, 12);
}

// Every group I'm in, with how many people are in each.
export async function listGroups() {
  const [groups, members] = await Promise.all([
    supabase.from("study_groups").select("*").order("created_at"),
    supabase.from("group_members").select("group_id"),
  ]);
  const counts = {};
  for (const m of check(members)) counts[m.group_id] = (counts[m.group_id] ?? 0) + 1;
  return check(groups).map((g) => ({ ...g, members: counts[g.group_id] ?? 1 }));
}

// One group: its members (first to join first), its sessions (soonest first) and who's going to each.
export async function loadGroup(groupId) {
  const [members, sessions, going] = await Promise.all([
    supabase.from("group_members").select("*").eq("group_id", groupId).order("joined_at"),
    supabase.from("group_sessions").select("*").eq("group_id", groupId).order("starts_at"),
    supabase.rpc("group_going", { p_group_id: groupId }),
  ]);
  return { members: check(members), sessions: check(sessions), going: check(going) ?? [] };
}

// The group's streak race: every member's shared habits, longest streak first ({ user_id, display_name, name, streak,
// best, done_today }). null before the habits migration (no such function): then there's no race to show.
export async function loadStreakRace(groupId) {
  const { data, error } = await supabase.rpc("group_streaks", { p_group_id: groupId });
  if (error) {
    if (/could not find the function|does not exist|PGRST202/i.test(`${error.code} ${error.message}`)) return null;
    throw new Error(error.message);
  }
  return Array.isArray(data) ? data : null;
}

export async function createGroup(name) {
  return check(await supabase.rpc("create_group", { p_name: name }));
}

// Before joining from a link: { group_id, name, members, joined }, or null when the code is wrong or old.
export async function previewInvite(code) {
  const rows = check(await supabase.rpc("group_preview", { p_code: code }));
  return (Array.isArray(rows) ? rows[0] : rows) ?? null;
}

export async function joinGroup(code) {
  return check(await supabase.rpc("join_group", { p_code: code }));
}

export async function renameGroup(groupId, name) {
  check(await supabase.from("study_groups").update({ name }).eq("group_id", groupId));
}

export async function newInviteCode(groupId) {
  return check(await supabase.rpc("reset_invite_code", { p_group_id: groupId }));
}

export async function deleteGroup(groupId) {
  check(await supabase.from("study_groups").delete().eq("group_id", groupId));
}

// Leave (my own row) or, for the owner, remove someone. The database takes their coming sessions off their calendar.
export async function removeMember(groupId, userId) {
  check(await supabase.from("group_members").delete().eq("group_id", groupId).eq("user_id", userId));
}

// My name in the group and whether my busy times count.
export async function updateMe(groupId, userId, changes) {
  check(await supabase.from("group_members").update(changes).eq("group_id", groupId).eq("user_id", userId));
}

// When everyone is free, in my time zone: [{ day, start_time, end_time, starts_at, ends_at }].
export async function findFreeTimes(groupId, { minutes = 60, days = 7, dayStart = "08:00", dayEnd = "22:00" } = {}) {
  return check(await supabase.rpc("group_free_times", {
    p_group_id: groupId, p_minutes: minutes, p_days: days, p_day_start: dayStart, p_day_end: dayEnd,
  })) ?? [];
}

// Plan a session (no sessionId) or change one. Day and times are in my time zone; an end before the start is the
// next day. A new session goes on my calendar too.
export async function saveSession(groupId, { name, day, start, end, place = "" }, sessionId = null) {
  return check(await supabase.rpc("save_group_session", {
    p_group_id: groupId, p_name: name, p_day: day, p_start: start, p_end: end, p_place: place, p_session_id: sessionId,
  }));
}

export async function cancelSession(sessionId) {
  check(await supabase.from("group_sessions").delete().eq("session_id", sessionId));
}

// "I'm going": a copy on my calendar. "Not going": my copy deleted (it's my own calendar row).
export async function goToSession(sessionId) {
  return check(await supabase.rpc("join_group_session", { p_session_id: sessionId }));
}

export async function notGoing(sessionId) {
  check(await supabase.from("calendar_events").delete().eq("group_session_id", sessionId));
}


// ---- Times in my time zone (the profile's, the same one my calendar uses) ----

const pad = (n) => String(n).padStart(2, "0");

// A moment's day and time where I am: { day: "2026-12-04", time: "14:00" }.
export function localParts(iso, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(iso));
  const get = (type) => parts.find((p) => p.type === type)?.value ?? "00";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour") === "24" ? "00" : get("hour")}:${get("minute")}` };
}

// "Fri, Dec 4" for a day ("2026-12-04").
export const dayText = (day) =>
  new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });

// "Fri, Dec 4 · 2:00 PM – 4:00 PM" (and the end's day when it's another one).
export function sessionWhen(session, timeZone) {
  const start = localParts(session.starts_at, timeZone);
  const end = localParts(session.ends_at, timeZone);
  return `${dayText(start.day)} · ${clockText(start.time)} – ${clockText(end.time)}${end.day !== start.day ? ` (${dayText(end.day)})` : ""}`;
}

// "2:00 PM – 10:00 PM" for a free time ("14:00:00", "22:00:00"); a stretch to midnight ends at "12:00 AM".
export const slotText = (slot) => `${clockText(slot.start_time.slice(0, 5))} – ${clockText(slot.end_time.slice(0, 5))}`;

// "HH:MM" plus some minutes, on a 24-hour clock ("23:30" + 60 -> "00:30").
export function addMinutes(hhmm, minutes) {
  const total = (Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)) + minutes) % (24 * 60);
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

// Free times by day, for the list: [["2026-12-04", [slot, ...]], ...].
export function byDay(slots) {
  const days = new Map();
  for (const s of slots) days.set(s.day, [...(days.get(s.day) ?? []), s]);
  return [...days.entries()];
}
