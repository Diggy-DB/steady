// Repeating events: the calendar_events.recurrence_rule column, read the same way as the AI does
// (ai/src/ai/recurrence.py). A rule is a small part of iCalendar's RRULE, e.g.
// "FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20270430;X-SKIP=20270309,20270311" (X-SKIP: days with no class).

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]; // JavaScript's getDay() order
const LIMIT = 1000;

const toDate = (text) => new Date(Number(text.slice(0, 4)), Number(text.slice(4, 6)) - 1, Number(text.slice(6, 8)));
const pad = (n) => String(n).padStart(2, "0");
export const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromIso = (text) => new Date(Number(text.slice(0, 4)), Number(text.slice(5, 7)) - 1, Number(text.slice(8, 10)));

export function parseRule(rule) {
  const parts = Object.fromEntries(
    rule.replace(/^RRULE:/, "").split(";").filter((p) => p.includes("=")).map((p) => p.split("=", 2)),
  );
  if (!["DAILY", "WEEKLY"].includes(parts.FREQ)) return null; // a rule we can't follow: show the first day only
  return {
    freq: parts.FREQ,
    interval: Math.max(1, Number(parts.INTERVAL ?? 1)),
    days: parts.BYDAY ? parts.BYDAY.split(",").map((d) => WEEKDAYS.indexOf(d.slice(-2))) : [],
    until: parts.UNTIL ? toDate(parts.UNTIL) : null,
    count: parts.COUNT ? Number(parts.COUNT) : null,
    skip: new Set((parts["X-SKIP"] ?? "").split(",").filter(Boolean).map((d) => isoDay(toDate(d)))),
  };
}

// Every day ("YYYY-MM-DD") the event happens, from its first day through `last` ("YYYY-MM-DD").
export function repeatDays(firstDay, rule, last) {
  const r = parseRule(rule);
  if (!r) return [firstDay];
  const first = fromIso(firstDay);
  const weekdays = r.days.length ? r.days : [first.getDay()];
  const lastDate = r.until && r.until < fromIso(last) ? r.until : fromIso(last);
  const mondayOffset = (first.getDay() + 6) % 7;
  const weekStart = new Date(first.getFullYear(), first.getMonth(), first.getDate() - mondayOffset);
  const found = [];
  let counted = 0;
  for (let d = new Date(first); d <= lastDate && counted < LIMIT; d.setDate(d.getDate() + 1)) {
    if (r.count !== null && counted >= r.count) break;
    const daysIn = Math.round((d - first) / 86400000);
    const weeksIn = Math.floor(Math.round((d - weekStart) / 86400000) / 7);
    const happens = r.freq === "DAILY" ? daysIn % r.interval === 0 : weekdays.includes(d.getDay()) && weeksIn % r.interval === 0;
    if (happens) {
      counted += 1;
      if (!r.skip.has(isoDay(d))) found.push(isoDay(d));
    }
  }
  return found;
}

// ---- Making and changing rules (the event forms) ----

const MONDAY_FIRST = [1, 2, 3, 4, 5, 6, 0];
const ORDER = ["FREQ", "INTERVAL", "BYDAY", "COUNT", "UNTIL", "X-SKIP"];
const ruleParts = (rule) => Object.fromEntries(
  rule.replace(/^RRULE:/, "").split(";").filter((p) => p.includes("=")).map((p) => p.split("=", 2)),
);
const joinParts = (parts) => [...ORDER, ...Object.keys(parts).filter((k) => !ORDER.includes(k))]
  .filter((k) => parts[k]).map((k) => `${k}=${parts[k]}`).join(";");
const byDay = (days) => MONDAY_FIRST.filter((d) => days.includes(d)).map((d) => WEEKDAYS[d]).join(",");

// Every week on `days` (getDay numbers, 0 = Sunday), through `until` ("YYYY-MM-DD", the last day; "" = no end).
export const weeklyRule = (days, until = "") => joinParts({ FREQ: "WEEKLY", BYDAY: byDay(days), UNTIL: until.replaceAll("-", "") });

// The same rule with new days (weekly rules only) and a new last day ("" = no end). Everything else stays: the days
// with no class (X-SKIP), every other week (INTERVAL).
export function changeRule(rule, { days, until = "" }) {
  const parts = ruleParts(rule);
  if (days && parts.FREQ === "WEEKLY") parts.BYDAY = byDay(days);
  parts.UNTIL = until.replaceAll("-", "");
  if (parts.UNTIL) delete parts.COUNT; // a rule ends by a count or by a day, not both
  return joinParts(parts);
}

// A rule's last day ("YYYY-MM-DD", or "" if it has none) and its weekdays (getDay numbers; none for a daily rule).
export const ruleUntil = (rule) => {
  const r = parseRule(rule ?? "");
  return r?.until ? isoDay(r.until) : "";
};
export const ruleWeekdays = (rule) => parseRule(rule ?? "")?.days ?? [];

// The first day on or after `day` ("YYYY-MM-DD") that falls on one of `days`: where a new weekly series starts.
export function firstOn(day, days) {
  const d = fromIso(day);
  for (let i = 0; i < 6 && !days.includes(d.getDay()); i++) d.setDate(d.getDate() + 1);
  return isoDay(d);
}

// A repeating event's copies for each day it happens between two days (inclusive), as rows like the
// database's. Each copy keeps the series' event_id, so deleting one deletes the series, and its length: one that
// runs past midnight (sleep, 11:30 PM to 7:30 AM) ends the next day in every copy.
export function expandEvent(row, firstDay, lastDay) {
  if (!row.recurrence_rule) return [row];
  const nights = Math.round((fromIso(row.end_date || row.start_date) - fromIso(row.start_date)) / 86400000);
  return repeatDays(row.start_date, row.recurrence_rule, lastDay)
    .filter((day) => day >= firstDay)
    .map((day) => {
      const end = fromIso(day);
      end.setDate(end.getDate() + nights);
      return { ...row, start_date: day, end_date: isoDay(end), repeats: true };
    });
}

// "Tue/Thu until Apr 30" for a rule, for cards and the day view.
export function describeRule(rule) {
  const r = parseRule(rule);
  if (!r) return "Repeats";
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const days = r.freq === "DAILY" ? "Every day" : r.days.length ? r.days.map((d) => names[d]).join("/") : "Weekly";
  const until = r.until ? ` until ${r.until.toLocaleDateString([], { month: "short", day: "numeric" })}` : "";
  const skips = r.skip.size ? `, except ${[...r.skip].map((d) => fromIso(d).toLocaleDateString([], { month: "short", day: "numeric" })).join(", ")}` : "";
  return `${days}${until}${skips}`;
}
