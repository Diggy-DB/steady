import { useEffect, useState } from "react";
import { addGoal, deleteGoal, loadGoals, updateGoal } from "../lib/data";
import { Alert, Skeleton } from "./ui";
import { Plus, Trash } from "./ui/icons";

// Settings › Weekly goals: things to do a number of times every week ("Gym · 3× a week · 60 min"). "Plan my week"
// on Home plans the missing ones, counting what's already on the calendar; a paused goal isn't planned.

const DAYS = { any: "any day", weekdays: "weekdays", weekend: "weekend" };

const isActive = (g) => g.active !== false; // a goal is active unless paused

export const describeGoal = (g) => `${g.times}× a week · ${g.minutes} min${g.days !== "any" ? ` · ${DAYS[g.days]}` : ""}`;

function WeeklyGoals() {
  const [goals, setGoals] = useState(null); // null = loading
  const [error, setError] = useState("");
  const [activity, setActivity] = useState("");
  const [times, setTimes] = useState(3);
  const [minutes, setMinutes] = useState(60);
  const [days, setDays] = useState("any");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    loadGoals().then(setGoals).catch((err) => {
      setGoals([]);
      setError(err.message);
    });
  }, []);

  async function add(e) {
    e.preventDefault();
    if (!activity.trim()) return setError("Name the activity, e.g. Gym or Study.");
    setBusy(true);
    setError("");
    try {
      const goal = await addGoal({ activity: activity.trim(), times: Number(times), minutes: Number(minutes), days, active: true });
      setGoals((all) => [...all, goal]);
      setActivity("");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function toggle(goal) {
    try {
      const saved = await updateGoal(goal.goal_id, { active: !isActive(goal) });
      setGoals((all) => all.map((g) => (g.goal_id === goal.goal_id ? saved : g)));
    } catch (err) {
      setError(err.message);
    }
  }

  async function remove(goal) {
    if (!window.confirm(`Delete the goal "${goal.activity}"? Sessions already on your calendar stay.`)) return;
    try {
      await deleteGoal(goal.goal_id);
      setGoals((all) => all.filter((g) => g.goal_id !== goal.goal_id));
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <>
      <p>Things you want to do every week. <strong>Plan my week</strong> on Home fits in the ones that are missing,
        counting what's already on your calendar.</p>
      {error && <Alert>{error}</Alert>}
      {goals === null ? (
        <Skeleton height={44} />
      ) : goals.length > 0 && (
        <ul className="goal-list">
          {goals.map((g) => (
            <li key={g.goal_id} className={isActive(g) ? "" : "paused"}>
              <span className="goal-info"><strong>{g.activity}</strong><span className="hint">{describeGoal(g)}{isActive(g) ? "" : " · paused"}</span></span>
              <button type="button" className="btn small surface" onClick={() => toggle(g)}>{isActive(g) ? "Pause" : "Resume"}</button>
              <button type="button" className="btn icon-btn surface" onClick={() => remove(g)} aria-label={`Delete the goal ${g.activity}`}><Trash /></button>
            </li>
          ))}
        </ul>
      )}
      <form className="goal-form" onSubmit={add}>
        <div className="field">
          <label htmlFor="goal-activity">Activity</label>
          <input id="goal-activity" className="inp" value={activity} onChange={(e) => setActivity(e.target.value)} placeholder="e.g. Gym" maxLength={80} />
        </div>
        <div className="field">
          <label htmlFor="goal-times">Times a week</label>
          <input id="goal-times" className="inp" type="number" min={1} max={14} value={times} onChange={(e) => setTimes(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="goal-minutes">Minutes</label>
          <input id="goal-minutes" className="inp" type="number" min={15} max={240} step={15} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="goal-days">Days</label>
          <select id="goal-days" className="inp" value={days} onChange={(e) => setDays(e.target.value)}>
            {Object.entries(DAYS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <button type="submit" className="btn" disabled={busy}><Plus width={18} height={18} /> Add goal</button>
      </form>
    </>
  );
}

export default WeeklyGoals;
