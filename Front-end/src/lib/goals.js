// Goals for this week, month and year, and one for the next 15 years (table goals). Each week, month and year has its
// own row, keyed by its first day: a Monday (weeks start on Monday, like the Weekly review), the 1st, Jan 1. The
// 15-year goal is one row, keyed by the day it was set ("by 2041" counts from there).

const pad = (n) => String(n).padStart(2, "0");
export const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const noon = (iso) => new Date(`${iso}T12:00:00`);

// Biggest first: the order they're read in.
export const HORIZONS = ["FIFTEEN_YEARS", "YEAR", "MONTH", "WEEK"];

// The first day of the week, month or year `today` ("YYYY-MM-DD") is in; null for the 15-year goal.
export function periodStart(horizon, today) {
  const d = noon(today);
  if (horizon === "WEEK") d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  else if (horizon === "MONTH") d.setDate(1);
  else if (horizon === "YEAR") d.setMonth(0, 1);
  else return null;
  return isoDay(d);
}

const short = (iso) => noon(iso).toLocaleDateString([], { month: "short", day: "numeric" });

// What a period is called: "Dec 21 – 27", "December", "2026", "By 2041".
export function periodName(horizon, start) {
  if (horizon === "WEEK") {
    const end = noon(start);
    end.setDate(end.getDate() + 6);
    const sameMonth = end.getMonth() === noon(start).getMonth();
    return `${short(start)} – ${sameMonth ? end.getDate() : short(isoDay(end))}`;
  }
  if (horizon === "MONTH") return noon(start).toLocaleDateString([], { month: "long" });
  if (horizon === "YEAR") return start.slice(0, 4);
  return `By ${Number(start.slice(0, 4)) + 15}`;
}

export const LABEL = { FIFTEEN_YEARS: "In 15 years", YEAR: "This year", MONTH: "This month", WEEK: "This week" };
export const COLOR = { FIFTEEN_YEARS: "pink", YEAR: "yellow", MONTH: "blue", WEEK: "green" };

// The question asked when this period has no goal yet.
export function question(horizon, today) {
  if (horizon === "WEEK") return "What's your goal for this week?";
  if (horizon === "MONTH") return `What's your goal for ${periodName("MONTH", periodStart("MONTH", today))}?`;
  if (horizon === "YEAR") return `What's your goal for ${today.slice(0, 4)}?`;
  return "Where do you want to be in 15 years?";
}

// For each horizon: this period's goal (or null), and the most recent earlier one, shown as a reminder when asking.
// `rows` are newest first (loadPeriodGoals). The 15-year goal is whichever was set last.
export function currentGoals(rows, today) {
  const out = {};
  for (const horizon of HORIZONS) {
    const mine = rows.filter((g) => g.horizon === horizon).sort((a, b) => b.starts_on.localeCompare(a.starts_on));
    const start = periodStart(horizon, today);
    const current = start === null ? mine[0] ?? null : mine.find((g) => g.starts_on === start) ?? null;
    const previous = start === null ? null : mine.find((g) => g.starts_on < start) ?? null;
    out[horizon] = { start: current?.starts_on ?? start ?? today, current, previous };
  }
  return out;
}

// Which periods begin today and still have no goal, for the dialog's greeting.
export function newPeriods(goals, today) {
  return ["YEAR", "MONTH", "WEEK"].filter((h) => periodStart(h, today) === today && !goals[h].current);
}
