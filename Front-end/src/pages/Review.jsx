import { useEffect, useState } from "react";
import AppHeader from "../components/home/AppHeader";
import { Alert, Box, Skeleton } from "../components/ui";
import { ArrowLeft, ChevronLeft, ChevronRight } from "../components/ui/icons";
import { weekKey } from "../components/home/PlanWeek";
import { loadWeek } from "../lib/data";
import "../styles/review.css";

// The weekly review (#/review): one week at a glance. Totals are number tiles; time by course is a bar list with
// its numbers written out; focus by day is seven bars (each with its value on hover and for screen readers). One
// chart color (--chart, checked for contrast in light and dark), text in text colors.

const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const COURSE = /^([A-Z]{2,4})\s+(\d{3}[A-Z]?)\b/;

const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
export const hm = (minutes) => {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`;
};
const addDays = (iso, days) => {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const shiftWeek = (monday, weeks) => addDays(monday, weeks * 7);
const longDay = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

// "CSE 232 lecture" -> "CSE 232"; "Gym" -> "Gym".
export const courseOf = (name) => {
  const m = COURSE.exec(name.trim());
  return m ? `${m[1]} ${m[2]}` : name.trim().slice(0, 40);
};

export function summarize(week) {
  const byCourse = {};
  for (const e of week.events) {
    let length = minutesOf(e.end_time) - minutesOf(e.start_time);
    if (e.end_date > e.start_date || length <= 0) length += 24 * 60; // past midnight
    byCourse[courseOf(e.name)] = (byCourse[courseOf(e.name)] ?? 0) + length;
  }
  const courses = Object.entries(byCourse).sort((a, b) => b[1] - a[1]);
  const top = courses.slice(0, 7);
  const other = courses.slice(7).reduce((sum, [, m]) => sum + m, 0);
  if (other) top.push(["Other", other]);

  const focusByDay = week.days.map(() => 0);
  const focusByTask = {};
  for (const f of week.focus) {
    const d = new Date(f.started_at);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const i = week.days.indexOf(iso);
    if (i >= 0) focusByDay[i] += f.minutes;
    const label = f.label || "Other";
    focusByTask[label] = (focusByTask[label] ?? 0) + f.minutes;
  }
  const journalDays = new Set(week.journals.map((j) => j.date));
  return {
    courses: top,
    calendarMinutes: courses.reduce((sum, [, m]) => sum + m, 0),
    tasksDue: week.tasks.length,
    tasksDone: week.tasks.filter((t) => t.status === "COMPLETED").length,
    focusByDay,
    focusTotal: focusByDay.reduce((a, b) => a + b, 0),
    topFocus: Object.entries(focusByTask).sort((a, b) => b[1] - a[1]).slice(0, 3),
    journal: week.days.map((d) => journalDays.has(d)),
    accepted: week.suggestions.filter((s) => s.status === "ACCEPTED").length,
    declined: week.suggestions.filter((s) => s.status === "DECLINED").length,
  };
}

function Tile({ label, value, sub }) {
  return (
    <Box className="stat-tile">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      {sub && <span className="stat-sub">{sub}</span>}
    </Box>
  );
}

function Review({ profile }) {
  const [monday, setMonday] = useState(() => weekKey());
  const [week, setWeek] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    setWeek(null);
    setError("");
    loadWeek(monday).then(setWeek).catch((err) => setError(err.message));
  }, [monday]);

  const s = week && summarize(week);
  const thisWeek = monday === weekKey();
  const maxCourse = s ? Math.max(1, ...s.courses.map(([, m]) => m)) : 1;
  const maxFocus = s ? Math.max(1, ...s.focusByDay) : 1;

  return (
    <div className="page review">
      <AppHeader profile={profile} />
      <div className="review-title">
        <a className="btn small surface" href="#/"><ArrowLeft width={16} height={16} /> Home</a>
        <h1>Weekly review</h1>
        <div className="week-nav">
          <button type="button" className="btn icon-btn surface" onClick={() => setMonday(shiftWeek(monday, -1))} aria-label="Previous week"><ChevronLeft /></button>
          <span className="mono week-label">{thisWeek ? "This week" : `${longDay(monday)} – ${longDay(addDays(monday, 6))}`}</span>
          <button type="button" className="btn icon-btn surface" onClick={() => setMonday(shiftWeek(monday, 1))} aria-label="Next week" disabled={thisWeek}><ChevronRight /></button>
        </div>
      </div>
      {error && <Alert>{error}</Alert>}
      {!s ? (
        !error && <><Skeleton height={110} /><Skeleton height={260} /></>
      ) : (
        <>
          <div className="stat-row">
            <Tile label="Tasks done" value={`${s.tasksDone} / ${s.tasksDue}`} sub={s.tasksDue ? `${Math.round((100 * s.tasksDone) / s.tasksDue)}% of what was due` : "nothing was due"} />
            <Tile label="Focus time" value={hm(s.focusTotal)} sub={s.topFocus[0] ? `most on ${s.topFocus[0][0]}` : "start one from a task's ▶"} />
            <Tile label="Journal" value={`${s.journal.filter(Boolean).length} / 7 days`} sub={
              <span className="dots" aria-label={`Journal written on ${s.journal.filter(Boolean).length} of 7 days`}>
                {s.journal.map((on, i) => <span key={DAY_NAMES[i]} className={`dot ${on ? "on" : ""}`} title={`${DAY_NAMES[i]}: ${on ? "written" : "no entry"}`} />)}
              </span>} />
            <Tile label="AI suggestions" value={`${s.accepted} accepted`} sub={`${s.declined} declined`} />
          </div>

          <Box className="with-header review-card">
            <div className="card-header fill-blue"><h2>Time on the calendar</h2><span className="mono">{hm(s.calendarMinutes)}</span></div>
            <div className="card-body">
              {s.courses.length === 0 ? <p className="empty">Nothing on the calendar this week.</p> : (
                <ul className="hbars" aria-label="Hours on the calendar by course or activity">
                  {s.courses.map(([name, minutes]) => (
                    <li key={name}>
                      <span className="hbar-label">{name}</span>
                      <span className="hbar-track"><span className="hbar" style={{ width: `${(100 * minutes) / maxCourse}%` }} /></span>
                      <span className="hbar-value mono">{hm(minutes)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Box>

          <Box className="with-header review-card">
            <div className="card-header fill-green"><h2>Focus by day</h2><span className="mono">{hm(s.focusTotal)}</span></div>
            <div className="card-body">
              {s.focusTotal === 0 ? <p className="empty">No focus sessions this week. Start one with ▶ on a task.</p> : (
                <>
                  <div className="vbars" role="list" aria-label="Minutes focused per day">
                    {s.focusByDay.map((minutes, i) => (
                      <div key={DAY_NAMES[i]} className="vbar-col" role="listitem" tabIndex={0}
                        aria-label={`${DAY_NAMES[i]}: ${hm(minutes)}`} title={`${DAY_NAMES[i]} ${longDay(week.days[i])}: ${hm(minutes)}`}>
                        <span className="vbar-track"><span className="vbar" style={{ height: `${(100 * minutes) / maxFocus}%` }} /></span>
                        <span className="vbar-day">{DAY_NAMES[i]}</span>
                      </div>
                    ))}
                  </div>
                  <p className="note">Most focus: {s.topFocus.map(([label, m]) => `${label} (${hm(m)})`).join(", ")}.</p>
                </>
              )}
            </div>
          </Box>
        </>
      )}
    </div>
  );
}

export default Review;
