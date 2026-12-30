import { useEffect, useId, useRef, useState } from "react";
import { Field, ProgressBar } from "../ui";
import Modal from "../ui/Modal";
import { Bulb, Check, Flame, Lock, Mic, Pencil, Play, Plus, Repeat, Trash, Users } from "../ui/icons";
import { HabitSection } from "../Habits";
import { Dictation, addWords } from "../Dictation";
import { startFocus } from "../FocusTimer";
import { canRecord } from "../../lib/useRecorder";
import ReflectionDialog from "../Reflection";
import { changeRule, describeRule, firstOn, parseRule, ruleUntil, ruleWeekdays, weeklyRule } from "../../lib/recurrence";
import { describeSuggestion, suggestionDay } from "../../lib/suggestions";

// The selected day's calendar, tasks and journal. Desktop shows them as cards side by side; the phone shows
// them in the day sheet's tabs. Every change goes through the same handlers the old day pop-up used.

const HOUR_PX = 44;
const COLORS = ["blue", "orange", "green", "purple"];
const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const clock = (hhmm) => {
  const h = Number(hhmm.slice(0, 2));
  return `${h % 12 || 12}:${hhmm.slice(3, 5)}${h < 12 || h === 24 ? " AM" : " PM"}`;
};
// The event's times; an event cut at midnight (eventsOn) keeps its real ones: "11:00 PM – 1:00 AM Thu".
const span = (e) => e.when ?? `${clock(e.start_time)} – ${clock(e.end_time)}`;
const weekday = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { weekday: "short" });
// A stable color per event, from its id.
const colorOf = (id) => COLORS[[...String(id)].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % COLORS.length];
const localHHMM = (iso) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const pad = (n) => String(n).padStart(2, "0");
const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

// The day's events, earliest first. One that runs past midnight shows on every day it covers, cut at midnight
// (00:00 to 24:00 on that day), with its real times in `when`.
export function eventsOn(events, date) {
  return events
    .filter((e) => {
      const last = e.end_date || e.start_date;
      if (e.start_date === date) return true;
      return e.start_date < date && last >= date && !(last === date && e.end_time.slice(0, 5) === "00:00");
    })
    .map((e) => {
      const last = e.end_date || e.start_date;
      const starts = e.start_date === date;
      const ends = last === date;
      if (starts && ends) return e;
      const when = `${clock(e.start_time)}${starts ? "" : ` ${weekday(e.start_date)}`} – ${clock(e.end_time)}${ends ? "" : ` ${weekday(last)}`}`;
      return { ...e, start_time: starts ? e.start_time : "00:00", end_time: ends ? e.end_time : "24:00", when };
    })
    .sort((a, b) => a.start_time.localeCompare(b.start_time));
}

// Pending calendar suggestions for this day, as ghost blocks ("Proposed: ...").
function ghostsOn(suggestions, date, events) {
  return suggestions
    .filter((s) => s.status === "PENDING" && (s.type === "CREATE_EVENT" || s.type === "MOVE_EVENT") && !s.proposed_change.recurrence_rule
      && suggestionDay(s) === date)
    .map((s) => {
      const target = events.find((e) => String(e.event_id) === String(s.target_id));
      return {
        id: `ghost-${s.suggestion_id}`,
        name: s.type === "MOVE_EVENT" ? (target ? target.name : "moved event") : s.proposed_change.name,
        start_time: localHHMM(s.proposed_change.start),
        end_time: localHHMM(s.proposed_change.end),
      };
    });
}

// Side-by-side lanes for events that overlap.
function lanes(items) {
  const out = [];
  let group = [];
  let groupEnd = -1;
  const flush = () => {
    const ends = [];
    for (const item of group) {
      let lane = ends.findIndex((end) => end <= minutes(item.start_time));
      if (lane === -1) lane = ends.length;
      ends[lane] = minutes(item.end_time);
      out.push({ ...item, lane });
    }
    const count = ends.length;
    for (const o of out.slice(out.length - group.length)) o.lanes = count;
    group = [];
  };
  for (const item of items) {
    if (minutes(item.start_time) >= groupEnd && group.length) flush();
    group.push(item);
    groupEnd = Math.max(groupEnd, minutes(item.end_time));
  }
  if (group.length) flush();
  return out;
}

function EventBlock({ e, style, onOpen }) {
  const fixed = !e.changeable;
  const short = style && style.height < 38;
  return (
    <button type="button" className={`ev ${short ? "short" : ""} ${fixed ? "fixed striped" : `fill-${colorOf(e.event_id)}`}`} style={style}
      onClick={() => onOpen(e)} aria-label={`${e.name}, ${span(e)}${fixed ? ", fixed" : ""}`} title={`${e.name} · ${span(e)}`}>
      <span className="t">{fixed && <Lock label="Fixed" />}{e.name}</span>
      <span className="m">{span(e)}</span>
    </button>
  );
}

// The whole day, 12 AM to 12 AM, in a box that scrolls. It opens at the part that matters: around now (today),
// else just before the first event, else 8 AM.
export function Timeline({ date, events, suggestions, onOpenEvent }) {
  const items = eventsOn(events, date);
  const ghosts = ghostsOn(suggestions, date, events);
  const first = 0;
  const last = 24;
  const top = (hhmm) => ((minutes(hhmm) - first * 60) * HOUR_PX) / 60;
  const height = (e) => Math.max(22, ((minutes(e.end_time) - minutes(e.start_time)) * HOUR_PX) / 60);
  const place = (e) => ({
    top: top(e.start_time), height: height(e),
    left: `calc(${(100 / e.lanes) * e.lane}% + 6px)`, width: `calc(${100 / e.lanes}% - 10px)`,
  });

  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const showNow = date === todayIso() && nowMin >= first * 60 && nowMin <= last * 60;

  const scroller = useRef(null);
  const earliest = items.length ? minutes(items[0].start_time) : null;
  useEffect(() => {
    if (!scroller.current) return;
    const current = new Date();
    const minute = date === todayIso() ? current.getHours() * 60 + current.getMinutes() - 90
      : earliest !== null ? earliest - 30 : 8 * 60;
    scroller.current.scrollTop = Math.max(0, (minute * HOUR_PX) / 60);
  }, [date, earliest]);

  return (
    <div className="timeline-scroll" ref={scroller} tabIndex={0} role="region" aria-label="The day, hour by hour. Scroll for earlier and later.">
      <div className="timeline" style={{ height: (last - first) * HOUR_PX }}>
        {Array.from({ length: last - first + 1 }, (_, i) => first + i).map((h) => (
          <div key={h} aria-hidden="true">
            <span className="hour" style={{ top: (h - first) * HOUR_PX }}>{`${h % 12 || 12} ${h < 12 || h === 24 ? "AM" : "PM"}`}</span>
            <span className="grid-line" style={{ top: (h - first) * HOUR_PX }} />
          </div>
        ))}
        {lanes(items).map((e) => <EventBlock key={`${e.event_id}-${e.start_date}`} e={e} style={place(e)} onOpen={onOpenEvent} />)}
        {lanes(ghosts).map((g) => (
          <div key={g.id} className={`ev ghost ${place(g).height < 38 ? "short" : ""}`} style={place(g)}>
            <span className="t">Proposed: {g.name}</span>
            <span className="m">{span(g)}</span>
          </div>
        ))}
        {showNow && (
          <div className="now-line" style={{ top: ((nowMin - first * 60) * HOUR_PX) / 60 }}>
            <span className="now-tag">NOW</span>
          </div>
        )}
      </div>
    </div>
  );
}

// Phone: the day as a list, with a NOW row at the current time.
export function Agenda({ date, events, onOpenEvent }) {
  const items = eventsOn(events, date);
  const now = new Date();
  const nowText = `${now.getHours() % 12 || 12}:${pad(now.getMinutes())}`;
  const nowHHMM = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const isToday = date === todayIso();
  const rows = [];
  let nowShown = !isToday;
  for (const e of items) {
    if (!nowShown && e.start_time > nowHHMM) {
      rows.push(<li key="now" className="now-row"><span className="now-tag">NOW {nowText}</span><span className="bar" /></li>);
      nowShown = true;
    }
    rows.push(
      <li key={`${e.event_id}-${e.start_date}`}>
        <span className="when">{clock(e.start_time)}</span>
        <EventBlock e={e} onOpen={onOpenEvent} />
      </li>,
    );
  }
  if (!nowShown && items.length) rows.push(<li key="now" className="now-row"><span className="now-tag">NOW {nowText}</span><span className="bar" /></li>);
  if (!items.length) return <p className="empty">No events this day. Enjoy the open space.</p>;
  return <ul className="agenda">{rows}</ul>;
}

const WEEK = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [0, "Sun"]];
const weekdayOf = (iso) => new Date(`${iso}T12:00:00`).getDay();

// "Repeat every week": on which days, and until when (optional). `value`: { repeats, days (getDay numbers, or null
// for a daily series, which has no days to pick), until ("YYYY-MM-DD"; "" = no end) }. `toggle`: show the checkbox
// (a series being edited stays a series).
function RepeatFields({ value, onChange, toggle = true }) {
  const daysLabel = useId();
  const set = (changes) => onChange({ ...value, ...changes });
  const flip = (d) => set({ days: value.days.includes(d) ? value.days.filter((x) => x !== d) : [...value.days, d] });
  return (
    <>
      {toggle && (
        <label className="check-label">
          <input type="checkbox" checked={value.repeats} onChange={(e) => set({ repeats: e.target.checked })} />
          <span>Repeat every week</span>
        </label>
      )}
      {value.repeats && (
        <>
          {value.days && (
            <div className="field">
              <span className="field-label" id={daysLabel}>On</span>
              <div className="day-toggles" role="group" aria-labelledby={daysLabel}>
                {WEEK.map(([d, label]) => (
                  <button key={d} type="button" aria-pressed={value.days.includes(d)} onClick={() => flip(d)} aria-label={label}>
                    {label.slice(0, 2)}
                  </button>
                ))}
              </div>
            </div>
          )}
          <Field label="Until (optional)" type="date" value={value.until} onChange={(e) => set({ until: e.target.value })}
            hint="The last day it happens. Leave it empty to keep repeating." />
        </>
      )}
    </>
  );
}

// What's wrong with a repeat, if anything, for a series that would start on `first`.
function repeatProblem(repeat, first) {
  if (!repeat.repeats) return "";
  if (repeat.days && repeat.days.length === 0) return "Pick at least one day it repeats on.";
  if (repeat.until && repeat.until < first) return "It can't end before the first day it happens.";
  return "";
}

export function AddEventDialog({ date, onAdd, onClose }) {
  const [name, setName] = useState("");
  const [startTime, setStartTime] = useState("09:00");
  const [endTime, setEndTime] = useState("10:00");
  const [isFixed, setIsFixed] = useState(false);
  const [repeat, setRepeat] = useState({ repeats: false, days: [weekdayOf(date)], until: "" });
  const [problem, setProblem] = useState("");

  function handleAdd(e) {
    e.preventDefault();
    if (name.trim() === "") return setProblem("Give the event a name.");
    if (endTime <= startTime) return setProblem("It has to end after it starts.");
    // A weekly series starts on the first of its days from this day on.
    const first = repeat.repeats && repeat.days.length ? firstOn(date, repeat.days) : date;
    const issue = repeatProblem(repeat, first);
    if (issue) return setProblem(issue);
    onAdd({
      name, start_time: startTime, end_time: endTime, start_date: first, end_date: first,
      recurrence_rule: repeat.repeats ? weeklyRule(repeat.days, repeat.until) : null, changeable: !isFixed, created_by: "USER",
    });
    onClose();
  }

  return (
    <Modal title="Add event" color="blue" onClose={onClose}>
      <form className="add-form" style={{ border: "none", padding: 0 }} onSubmit={handleAdd} noValidate>
        <Field label="Event name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Study session" />
        <div className="row2">
          <Field label="Starts" type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
          <Field label="Ends" type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} />
        </div>
        <label className="check-label">
          <input type="checkbox" checked={isFixed} onChange={(e) => setIsFixed(e.target.checked)} />
          <span>Fixed (the AI can't move it)</span>
        </label>
        <RepeatFields value={repeat} onChange={setRepeat} />
        {problem && <p className="alert" role="alert">{problem}</p>}
        <button type="submit" className="btn"><Plus width={18} height={18} /> Add event</button>
      </form>
    </Modal>
  );
}

// The day `iso` plus `days` ("2026-12-07" + 1 -> "2026-12-08").
const addDays = (iso, days) => {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

// An event's details; Delete; and Edit (name, day, times, fixed). Imported events are read-only (they follow the
// calendar they came from). A repeating class is edited as a whole series. `original` is the event as stored: what's
// on screen may be cut at midnight (eventsOn), and the form needs its real times. A repeating event can be made a
// habit here (`habits`: null before the habits migration).
export function EventDialog({ event, original = event, onDelete, onUpdate, onClose, habits = null, onStartHabit, onStopHabit, onShareHabit }) {
  const fixed = !event.changeable;
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(original.name);
  const [day, setDay] = useState(original.start_date);
  const [startTime, setStartTime] = useState(original.start_time.slice(0, 5));
  const [endTime, setEndTime] = useState(original.end_time.slice(0, 5));
  const [isFixed, setIsFixed] = useState(!original.changeable);
  // A series' days (none to pick for a daily one) and last day; a one-off event starts as "doesn't repeat".
  const daily = original.repeats && parseRule(original.recurrence_rule)?.freq === "DAILY";
  const [repeat, setRepeat] = useState(() => {
    const days = original.repeats ? ruleWeekdays(original.recurrence_rule) : [];
    return {
      repeats: Boolean(original.repeats),
      days: daily ? null : days.length ? days : [weekdayOf(original.start_date)],
      until: original.repeats ? ruleUntil(original.recurrence_rule) : "",
    };
  });
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const overnight = endTime <= startTime;

  async function save(e) {
    e.preventDefault();
    if (name.trim() === "") return setProblem("Give the event a name.");
    if (endTime === startTime) return setProblem("It has to end at a different time than it starts.");
    // A one-off event moves to the chosen day (or, now repeating, to the first of its days from then on). A series keeps
    // its first day: what's on screen is one week's copy (with that week's date), so the stored first day is left alone
    // and only the end day follows `overnight`; its rule gets the new days and last day, and keeps its skipped days.
    const fields = { name: name.trim(), start_time: startTime, end_time: endTime, changeable: !isFixed };
    const first = !original.repeats && repeat.repeats && repeat.days.length ? firstOn(day, repeat.days) : day;
    const issue = repeatProblem(repeat, original.repeats ? "" : first);
    if (issue) return setProblem(issue);
    setSaving(true);
    setProblem("");
    try {
      await onUpdate(event.event_id, original.repeats
        ? { ...fields, overnight, recurrence_rule: changeRule(original.recurrence_rule, repeat) }
        : { ...fields, start_date: first, end_date: overnight ? addDays(first, 1) : first,
          ...(repeat.repeats ? { recurrence_rule: weeklyRule(repeat.days, repeat.until) } : {}) });
      onClose();
    } catch (err) {
      setProblem(err.message);
      setSaving(false);
    }
  }

  if (editing) {
    return (
      <Modal title={`Edit ${original.repeats ? "every week" : "event"}`} color="blue" onClose={onClose}>
        <form className="add-form" style={{ border: "none", padding: 0 }} onSubmit={save} noValidate>
          <Field label="Event name" value={name} onChange={(e) => setName(e.target.value)} />
          {original.repeats ? (
            <p className="note"><Repeat /> {describeRule(original.recurrence_rule)}: the changes apply to every week.</p>
          ) : (
            <Field label={repeat.repeats ? "Starting" : "Day"} type="date" value={day} onChange={(e) => setDay(e.target.value)} />
          )}
          <div className="row2">
            <Field label="Starts" type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
            <Field label="Ends" type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} />
          </div>
          {overnight && endTime !== startTime && <p className="note">Ends the next day, at {clock(endTime)}.</p>}
          <label className="check-label">
            <input type="checkbox" checked={isFixed} onChange={(e) => setIsFixed(e.target.checked)} />
            <span>Fixed (the AI can't move it)</span>
          </label>
          <RepeatFields value={repeat} onChange={setRepeat} toggle={!original.repeats} />
          {problem && <p className="alert" role="alert">{problem}</p>}
          <div className="btn-row">
            <button type="submit" className="btn" disabled={saving}><Check width={18} height={18} /> {saving ? "Saving…" : "Save"}</button>
            <button type="button" className="btn surface" onClick={() => setEditing(false)} disabled={saving}>Cancel</button>
          </div>
        </form>
      </Modal>
    );
  }

  return (
    <Modal title={event.name} color={fixed ? "purple" : colorOf(event.event_id)} onClose={onClose}>
      <p className="mono">{span(event)}</p>
      {event.repeats && <p className="note"><Repeat /> {describeRule(event.recurrence_rule)}</p>}
      {event.import_id ? (
        <p className="note"><Lock /> From a calendar you imported. Change or delete it there; Steady follows on its own.
          The AI plans around it and never suggests moving it.</p>
      ) : event.group_session_id ? (
        <p className="note"><Users /> A study group session. Whoever planned it changes it in <a href="#/groups">Study groups</a>,
          and your calendar follows. The AI plans around it.</p>
      ) : fixed && <p className="note"><Lock /> Fixed. The AI never suggests moving it.</p>}
      {event.repeats && habits && onStartHabit && !event.import_id && !event.group_session_id && (
        <HabitSection event={event} habit={habits.find((h) => String(h.event_id) === String(event.event_id)) ?? null}
          onStart={onStartHabit} onStop={onStopHabit} onShare={onShareHabit} />
      )}
      {!event.import_id && (
        <div className="btn-row">
          {onUpdate && !event.group_session_id && (
            <button type="button" className="btn surface" onClick={() => setEditing(true)}>
              <Pencil width={18} height={18} /> {event.repeats ? "Edit every week" : "Edit"}
            </button>
          )}
          <button type="button" className="btn orange"
            onClick={() => {
              if (!event.repeats || window.confirm(`Delete "${event.name}" on every day it repeats?`)) {
                onDelete(event.event_id);
                onClose();
              }
            }}>
            <Trash width={18} height={18} /> {event.group_session_id ? "Not going" : event.repeats ? "Delete every week" : "Delete event"}
          </button>
        </div>
      )}
    </Modal>
  );
}

const NEXT = { NOT_STARTED: "IN_PROGRESS", IN_PROGRESS: "COMPLETED", COMPLETED: "NOT_STARTED" };
const CHIP = { NOT_STARTED: ["To do", ""], IN_PROGRESS: ["Doing", "doing"], COMPLETED: ["Done", "done"] };

const focusedText = (minutes) => (minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60 ? `${minutes % 60} min` : ""}`.trim() : `${minutes} min`);

// An event's status in the to-do list on a day, like a task's: no row is "To do"; a row is Doing or Done (a tick made
// before Doing existed has no status: Done).
export function eventStatus(checks, eventId, date) {
  const row = checks.find((c) => c.date === date && String(c.event_id) === String(eventId));
  return row ? row.status ?? "COMPLETED" : "NOT_STARTED";
}

// The day's to-do list: its calendar events first, at their times (they stay in the calendar too; their status
// changes nothing there), then its tasks (which aren't in the calendar: they can be done any time that day). Both go
// To do › Doing › Done, and both have the focus timer's ▶. Marking one Done asks what was enjoyed and learned
// (Reflection), once; a done one's 💡 opens it again. `reflections` is null until that table exists: no questions.
export function TaskList({
  date, tasks, events = [], checks = [], onEventStatus, onUpdateTask, onDeleteTask, onAddTask, adding, setAdding, focused = {},
  focusedEvents = {}, reflections = null, onSaveReflection, goals = null, habits = null, scroll = false,
}) {
  const mine = tasks.filter((t) => t.date === date);
  // Each event once: an overnight one (sleep) is on the list of the day it starts, not again the morning after.
  const dayEvents = onEventStatus ? eventsOn(events, date).filter((e) => e.start_date === date
    || !events.some((o) => o.event_id === e.event_id && o.start_date === date)) : [];
  const total = dayEvents.length + mine.length;
  const done = mine.filter((t) => t.status === "COMPLETED").length
    + dayEvents.filter((e) => eventStatus(checks, e.event_id, date) === "COMPLETED").length;
  const [name, setName] = useState("");
  const [details, setDetails] = useState("");
  const [reflecting, setReflecting] = useState(null); // { item, existing }
  const canReflect = Array.isArray(reflections) && Boolean(onSaveReflection);
  const reflectionOf = (item) => (canReflect ? reflections.find((r) => (item.task_id
    ? String(r.task_id) === String(item.task_id) : String(r.event_id) === String(item.event_id) && r.date === item.date)) ?? null : null);
  // Done for the first time: the three questions (not again once answered).
  const askIfDone = (next, item) => {
    if (next === "COMPLETED" && canReflect && !reflectionOf(item)) setReflecting({ item, existing: null });
  };
  const reflectButton = (item) => {
    const mine = reflectionOf(item);
    return (
      <button type="button" className={`ghost-btn ${mine ? "reflected" : ""}`} onClick={() => setReflecting({ item, existing: mine })}
        aria-label={mine ? `Your reflection on ${item.name}` : `Reflect on ${item.name}`} title={mine ? "Your reflection" : "Reflect"}>
        <Bulb />
      </button>
    );
  };
  const reflectedText = (item) => {
    const mine = reflectionOf(item);
    if (!mine) return null;
    return <span className="task-desc reflected">💡 {mine.enjoyed ? `Enjoyed: ${mine.enjoyed}` : mine.learned ? `Learned: ${mine.learned}` : "Reflected"}</span>;
  };

  // `scroll` (Home on wide screens): the list scrolls inside its card, like the schedule. A day opens at the first thing
  // not done yet (once each time the day is picked, not again on every tick); a task just added is shown (it's last).
  const scroller = useRef(null);
  const openedFor = useRef(null);
  const added = useRef(false);
  useEffect(() => {
    const box = scroller.current;
    if (!scroll || !box || total === 0 || openedFor.current === date) return;
    openedFor.current = date;
    const next = box.querySelector(".task-row:not(.done)");
    box.scrollTop = next ? next.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 4 : 0;
  }, [scroll, date, total]);
  useEffect(() => {
    if (added.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    added.current = false;
  }, [mine.length]);

  function handleAdd(e) {
    e.preventDefault();
    if (name.trim() === "") return;
    added.current = true;
    // The same new task as the old day pop-up.
    onAddTask({ name, description: details, date, status: "NOT_STARTED", changeable: true, created_by: "USER" });
    setName("");
    setDetails("");
    setAdding(false);
  }

  return (
    <>
      {total > 0 && (
        <div className="progress-row">
          <ProgressBar value={done} max={total} label={`${done} of ${total} done`} />
          <span className="mono">{done}/{total} DONE</span>
        </div>
      )}
      {total === 0 ? (
        <p className="empty">No tasks yet. Add one or ask Steady.</p>
      ) : (
        <div {...(scroll ? { className: "task-scroll", ref: scroller, tabIndex: 0, role: "region",
          "aria-label": "The day's to-do list. Scroll for more." } : {})}>
        <ul className="task-list">
          {dayEvents.map((e) => {
            const status = eventStatus(checks, e.event_id, date);
            const [label, cls] = CHIP[status];
            const next = NEXT[status];
            const minutes = focusedEvents[`${e.event_id}|${date}`];
            const item = { name: e.name, date, event_id: e.event_id };
            const habit = habits?.find((h) => String(h.event_id) === String(e.event_id));
            return (
              <li key={`event-${e.event_id}`} className={`task-row ${cls}`}>
                <button type="button" className="check-btn" aria-label={`${e.name}, ${span(e)}: ${label}. Change status`}
                  onClick={() => {
                    onEventStatus(e.event_id, date, next === "NOT_STARTED" ? null : next);
                    askIfDone(next, item);
                  }}>
                  <span className={`check ${cls}`}><Check /></span>
                </button>
                <span className="task-main">
                  <span className="task-name">{e.name}</span>
                  <span className="task-desc">{span(e)}</span>
                  {minutes > 0 && <span className="task-desc focused">⏱ {focusedText(minutes)} focused</span>}
                  {status === "COMPLETED" && reflectedText(item)}
                </span>
                <span className="task-side">
                  {habit ? (
                    <span className="tag fill-orange habit-tag" title={`A habit: ${habit.streak} in a row`} aria-label={`Habit, ${habit.streak} in a row`}>
                      <Flame /> {habit.streak}
                    </span>
                  ) : <span className="tag fill-blue" title="From your calendar: it stays there too">Event</span>}
                  <span className={`status-chip ${cls}`}>{label}</span>
                  {status === "COMPLETED" && canReflect && reflectButton(item)}
                  {status !== "COMPLETED" && (
                    <button type="button" className="ghost-btn" onClick={() => startFocus({ event_id: e.event_id, name: e.name })}
                      aria-label={`Focus on ${e.name} for 25 minutes`} title="Focus for 25 minutes">
                      <Play />
                    </button>
                  )}
                </span>
              </li>
            );
          })}
          {mine.map((t) => {
            const [label, cls] = CHIP[t.status] ?? CHIP.NOT_STARTED;
            const item = { name: t.name, date, task_id: t.task_id };
            return (
              <li key={t.task_id} className={`task-row ${cls}`}>
                <button type="button" className="check-btn" aria-label={`${t.name}: ${label}. Change status`}
                  onClick={() => {
                    const next = NEXT[t.status] ?? "IN_PROGRESS";
                    onUpdateTask(t.task_id, { status: next });
                    askIfDone(next, item);
                  }}>
                  <span className={`check ${cls}`}><Check /></span>
                </button>
                <span className="task-main">
                  <span className="task-name">{t.name}</span>
                  {t.description && <span className="task-desc">{t.description}</span>}
                  {focused[t.task_id] > 0 && <span className="task-desc focused">⏱ {focusedText(focused[t.task_id])} focused</span>}
                  {t.status === "COMPLETED" && reflectedText(item)}
                </span>
                <span className="task-side">
                  {t.created_by === "AI" && <span className="tag fill-purple">AI</span>}
                  {t.import_id && <span className="tag fill-blue" title="From a calendar you imported (D2L, Canvas, ...)">Imported</span>}
                  <span className={`status-chip ${cls}`}>{label}</span>
                  {t.status === "COMPLETED" && canReflect && reflectButton(item)}
                  {t.status !== "COMPLETED" && (
                    <button type="button" className="ghost-btn" onClick={() => startFocus(t)} aria-label={`Focus on ${t.name} for 25 minutes`}
                      title="Focus for 25 minutes">
                      <Play />
                    </button>
                  )}
                  {!t.import_id && ( // an imported due date follows its calendar; ticking it off still works
                    <button type="button" className="ghost-btn" onClick={() => onDeleteTask(t.task_id)} aria-label={`Delete task ${t.name}`}>
                      <Trash />
                    </button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
        </div>
      )}
      {adding && (
        <form className="add-form" onSubmit={handleAdd}>
          <Field label="Task name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          <Field label="Details" value={details} onChange={(e) => setDetails(e.target.value)} placeholder="e.g. About 3 hours of work" />
          <div className="row">
            <button type="submit" className="btn green" disabled={!name.trim()}><Plus width={18} height={18} /> Add task</button>
            <button type="button" className="btn surface" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>
      )}
      {reflecting && (
        <ReflectionDialog item={reflecting.item} existing={reflecting.existing} goals={goals} onSave={onSaveReflection}
          onClose={() => setReflecting(null)} />
      )}
    </>
  );
}

export function JournalView({ date, journals, onSaveJournal, onDeleteJournal, editing, setEditing }) {
  const journal = journals.find((j) => j.date === date);
  const [text, setText] = useState(journal?.information ?? "");
  const [saved, setSaved] = useState(false);
  const [speakNow, setSpeakNow] = useState(false); // "Speak entry": open the box and start listening
  const [voiceBusy, setVoiceBusy] = useState(false); // listening, or writing down what was said

  // Another day selected, or the entry changed (e.g. a journal note from the AI was accepted).
  useEffect(() => {
    setText(journal?.information ?? "");
    setSaved(false);
  }, [date, journal?.information]);

  useEffect(() => {
    if (!editing) setSpeakNow(false);
  }, [editing]);

  async function handleSave() {
    if (text.trim() === "" || voiceBusy) return;
    const ok = await onSaveJournal(date, text, journal?.journal_id);
    setSaved(ok);
    if (ok) setEditing(false);
  }

  if (editing) {
    return (
      <>
        <Field label="How did today go?" as="textarea" value={text} onChange={(e) => { setText(e.target.value); setSaved(false); }}
          autoFocus={!speakNow} />
        <Dictation onText={(words) => { setText((before) => addWords(before, words)); setSaved(false); }} onActive={setVoiceBusy}
          autoStart={speakNow} />
        <div className="add-form row" style={{ border: "none", padding: 0, flexDirection: "row", flexWrap: "wrap" }}>
          <button type="button" className="btn green" onClick={handleSave} disabled={!text.trim() || voiceBusy}><Check width={18} height={18} /> Save</button>
          <button type="button" className="btn surface" onClick={() => setEditing(false)}>Cancel</button>
          {journal && (
            <button type="button" className="btn orange" onClick={() => { onDeleteJournal(journal.journal_id); setEditing(false); }}>
              <Trash width={18} height={18} /> Delete
            </button>
          )}
        </div>
      </>
    );
  }
  return (
    <>
      {journal ? <p className="entry">{journal.information}</p> : <p className="empty">No journal entry yet. How did today go?</p>}
      {saved && <p className="note" role="status"><Check /> Saved</p>}
      {!journal && (
        <div className="journal-start">
          <button type="button" className="btn surface" onClick={() => setEditing(true)}>
            <Pencil width={18} height={18} /> Write entry
          </button>
          {canRecord() && (
            <button type="button" className="btn surface" onClick={() => { setSpeakNow(true); setEditing(true); }}>
              <Mic width={18} height={18} /> Speak entry
            </button>
          )}
        </div>
      )}
      <p className="note"><Lock /> Private to you. Used only to personalize your feedback.</p>
    </>
  );
}

// The suggestions on a given day first, then the rest by date.
export function sortSuggestions(suggestions, date) {
  return [...suggestions].sort((a, b) => {
    const da = suggestionDay(a) ?? "9999";
    const db = suggestionDay(b) ?? "9999";
    return (db === date) - (da === date) || da.localeCompare(db);
  });
}

export { describeSuggestion };
