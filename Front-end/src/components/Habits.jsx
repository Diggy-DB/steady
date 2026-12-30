import { useCallback, useEffect, useState } from "react";
import { Box, Card, Skeleton } from "./ui";
import Modal from "./ui/Modal";
import { Check, Flame, Lock } from "./ui/icons";
import { VoiceField, useVoiceBusy } from "./Dictation";
import { loadStreakRace } from "../lib/groups";

// Habits: any repeating event can be one. Each time it comes round and is marked Done, its streak goes up by one;
// missing it once is forgiven, missing it twice in a row starts it over at 0. The database counts (habit_streaks), so
// the app, the AI's daily overview and the study groups' streak race all see the same numbers. `habits` is null
// before the habits migration: then none of this shows.

const names = (list) => (list.length <= 2 ? list.join(" and ") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`);

// What to say about a habit today, and its look: done, at risk (missed last time), due, or not today.
export function habitState(h) {
  if (h.done_today) return ["Done today", "done"];
  if (h.streak > 0 && h.misses === 1) return [h.due_today ? "Do it today to keep it" : "Missed last time", "risk"];
  if (h.due_today) return ["Today", "due"];
  return ["Not today", "rest"];
}

// After a miss: is the streak still there, or did it start over?
function afterMiss(h) {
  if (h.streak > 0) return `still at ${h.streak}: do it next time to keep it`;
  if (h.best > 0) return "back to 0: missed twice in a row";
  return "no streak yet";
}

// Home on wide screens: a card under AI suggestions, one row per habit with its streak, how today stands and its best.
export function HabitCard({ habits, hasRepeating, className = "" }) {
  if (!habits || (!habits.length && !hasRepeating)) return null;
  const due = habits.filter((h) => h.due_today).length;
  const done = habits.filter((h) => h.done_today).length;
  return (
    <Card title="Habit streaks" color="orange" icon={<Flame />} className={`habit-card ${className}`}
      actions={due > 0 && <span className="count-badge" aria-label={`${done} of ${due} done today`}>{done}/{due}</span>}>
      {habits.length ? (
        <ul className="habit-list">
          {habits.map((h) => {
            const [state, look] = habitState(h);
            return (
              <li key={h.habit_id} className={`habit-row ${look}`} aria-label={`${h.name}: ${h.streak} in a row. ${state}.`}>
                <span className="habit-count" aria-hidden="true"><Flame /> {h.streak}</span>
                <span className="habit-row-text" aria-hidden="true">
                  <strong>{h.name}</strong>
                  <span>{state}</span>
                </span>
                {h.best > 0 && <span className="habit-best" title="Your longest streak">best {h.best}</span>}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="empty">No habits yet. Open a repeating event in the schedule and tap <strong>Make it a habit</strong>.</p>
      )}
      <p className="note">Done adds one. Miss once and it waits for you; miss twice in a row and it starts over.</p>
    </Card>
  );
}

// Home on the phone: each habit's streak and how today stands, in a strip that scrolls sideways.
export function HabitStrip({ habits, hasRepeating, className = "" }) {
  if (!habits || (!habits.length && !hasRepeating)) return null;
  return (
    <Box className={`habit-strip ${className}`} aria-label="Your habits">
      <span className="goal-strip-icon fill-orange" aria-hidden="true"><Flame /></span>
      {habits.length ? (
        <ul className="habit-chips">
          {habits.map((h) => {
            const [state, look] = habitState(h);
            return (
              <li key={h.habit_id} className={`habit-chip ${look}`} aria-label={`${h.name}: ${h.streak} in a row. ${state}.`}>
                <span className="habit-count" aria-hidden="true"><Flame /> {h.streak}</span>
                <span className="habit-chip-text" aria-hidden="true">
                  <strong>{h.name}</strong>
                  <span>{state}</span>
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="goal-strip-text"><strong>Start a streak.</strong> Open a repeating event and tap Make it a habit.</p>
      )}
    </Box>
  );
}

// In a repeating event's dialog: make it a habit, or see its streak, share it with study groups, stop counting.
export function HabitSection({ event, habit, onStart, onStop, onShare }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [shared, setShared] = useState(Boolean(habit?.shared)); // flips at once; back if saving fails
  useEffect(() => setShared(Boolean(habit?.shared)), [habit?.shared]);

  async function run(change, undo) {
    setBusy(true);
    setError("");
    try {
      await change();
    } catch (err) {
      undo?.();
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (!habit) {
    return (
      <div className="habit-box">
        <p className="habit-box-text"><strong>Make it a habit?</strong> Each time you mark it Done, your streak goes up by one.
          Miss once and it waits for you; miss twice in a row and it starts over.</p>
        <button type="button" className="btn orange" disabled={busy} onClick={() => run(() => onStart(event.event_id))}>
          <Flame width={18} height={18} /> Make it a habit
        </button>
        {error && <p className="alert" role="alert">{error}</p>}
      </div>
    );
  }
  const [state] = habitState(habit);
  return (
    <div className="habit-box on">
      <p className="habit-big">
        <Flame /> <strong>{habit.streak}</strong> in a row <span className="mono">best {habit.best}</span>
      </p>
      <p className="habit-box-text">{state}. {habit.misses === 1 && habit.streak > 0
        ? "You missed it last time: one more miss in a row starts it over."
        : "Mark it Done in the to-do list each time to add one."}</p>
      <label className="check-label">
        <input type="checkbox" checked={shared} disabled={busy}
          onChange={(e) => {
            const on = e.target.checked;
            setShared(on);
            run(() => onShare(habit.habit_id, on), () => setShared(!on));
          }} />
        <span>Race my study groups (they see its name and streak)</span>
      </label>
      <button type="button" className="btn small surface" disabled={busy}
        onClick={() => window.confirm(`Stop counting your ${event.name} streak? The event stays on your calendar.`)
          && run(() => onStop(habit.habit_id))}>
        Stop counting
      </button>
      {error && <p className="alert" role="alert">{error}</p>}
    </div>
  );
}

// The day after a miss: one question for all of yesterday's skipped habits (not one each), asked once. Not now (or
// closing it) counts as asked. The daily overview reads the answer.
export function MissedHabitsDialog({ habits, onSave, onSkip }) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [listening, track] = useVoiceBusy();

  async function save(e) {
    e.preventDefault();
    if (!reason.trim() || listening) return;
    setSaving(true);
    setError("");
    try {
      await onSave(reason);
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }

  return (
    <Modal title="Yesterday's habits" icon={<Flame />} color="orange" className="missed-dialog" onClose={onSkip}>
      <form className="missed-form" onSubmit={save} noValidate>
        <p className="lede">You skipped {names(habits.map((h) => h.name))} yesterday. That happens. What got in the way?</p>
        <ul className="missed-list">
          {habits.map((h) => (
            <li key={h.habit_id}>
              <span className="habit-count"><Flame /> {h.streak}</span>
              <strong>{h.name}</strong>
              <span className="missed-after">{afterMiss(h)}</span>
            </li>
          ))}
        </ul>
        <VoiceField label="What got in the way?" rows={3} maxLength={2000} value={reason} onValue={setReason} onActive={track("reason")}
          placeholder="e.g. I stayed late at the lab and was too tired" autoFocus
          hint="One answer for all of them. Steady reads it to help you plan around it." />
        {error && <p className="alert" role="alert">{error}</p>}
        <div className="btn-row">
          <button type="submit" className="btn green" disabled={saving || listening || !reason.trim()}>
            <Check width={18} height={18} /> {saving ? "Saving…" : "Save"}
          </button>
          <button type="button" className="btn surface" onClick={onSkip} disabled={saving}>Not now</button>
        </div>
      </form>
    </Modal>
  );
}

// A study group's streak race: every member's shared habits, longest streak first, by name; and my own habits, to
// put in the race or take out (sharing is the same in all my groups).
export function StreakRace({ groupId, me, habits, onShare }) {
  const [race, setRace] = useState(undefined); // undefined: loading; null: no habits yet (before the migration)
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(null); // the habit being put in or taken out

  const load = useCallback(async () => {
    try {
      setRace(await loadStreakRace(groupId));
      setError("");
    } catch (err) {
      setError(err.message);
      setRace((r) => r ?? []);
    }
  }, [groupId]);
  useEffect(() => {
    load();
  }, [load]);

  if (race === null || habits === null) return null;

  async function toggle(h) {
    setBusy(h.habit_id);
    setError("");
    try {
      await onShare(h.habit_id, !h.shared);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card title="Streak race" color="orange" icon={<Flame />} headingLevel={2} className="race-card">
      {race === undefined ? <Skeleton height={120} /> : race.length ? (
        <ol className="race-list">
          {race.map((r) => {
            const rank = 1 + race.filter((x) => x.streak > r.streak).length; // ties share a place
            const mine = r.user_id === me;
            return (
              <li key={r.habit_id} className={`race-row ${mine ? "me" : ""}`}
                aria-label={`Place ${rank}: ${mine ? "you" : r.display_name}, ${r.name}, ${r.streak} in a row${r.done_today ? ", done today" : ""}`}>
                <span className={`race-rank place-${Math.min(rank, 4)}`} aria-hidden="true">{rank}</span>
                <span className="race-who" aria-hidden="true">
                  <strong>{r.display_name}</strong>
                  {mine && <span className="tag fill-yellow">You</span>}
                  <span className="race-habit">{r.name}</span>
                </span>
                <span className="race-side" aria-hidden="true">
                  {r.done_today && <span className="status-chip done">Done today</span>}
                  <span className="race-streak"><Flame /> {r.streak}</span>
                </span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="empty">No one's racing yet. Put one of your habits in the race to start.</p>
      )}
      {error && <p className="alert" role="alert">{error}</p>}
      <div className="race-mine">
        <h3>Your habits</h3>
        {habits.length ? (
          <ul className="race-mine-list">
            {habits.map((h) => (
              <li key={h.habit_id}>
                <span className="habit-count"><Flame /> {h.streak}</span>
                <strong>{h.name}</strong>
                <button type="button" className={`btn small ${h.shared ? "green" : "surface"}`} aria-pressed={h.shared}
                  disabled={busy === h.habit_id} onClick={() => toggle(h)}>
                  {h.shared ? <><Check width={16} height={16} /> In the race</> : "Join the race"}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="hint">No habits yet. On Home, open a repeating event and tap Make it a habit.</p>
        )}
        <p className="note"><Lock /> The group sees each shared habit's name and streak, nothing else. It's the same in all your groups.</p>
      </div>
    </Card>
  );
}
