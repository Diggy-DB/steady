import { useEffect, useState } from "react";
import { ai } from "../../lib/ai";
import { loadGoals } from "../../lib/data";
import { Calendar, X } from "../ui/icons";

// "Plan my week": the AI server plans the weekly goals and this week's tasks (code, not the chat), as suggestions.
// From Sunday 6 PM to the end of Monday, a prompt offers it once a week while there are active goals.

const pad = (n) => String(n).padStart(2, "0");
// The Monday of the week that's being planned (Sunday evening: the coming one), as YYYY-MM-DD.
export function weekKey(now = new Date()) {
  const d = new Date(now);
  if (d.getDay() === 0 && d.getHours() >= 18) d.setDate(d.getDate() + 1);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const promptTime = (now = new Date()) => (now.getDay() === 0 && now.getHours() >= 18) || now.getDay() === 1;
const storageKey = (week) => `steady.weekPlanned.${week}`;

function PlanWeek({ onPlanned }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [failed, setFailed] = useState(false);
  const [prompt, setPrompt] = useState(false);

  useEffect(() => {
    let planned = false;
    try {
      planned = localStorage.getItem(storageKey(weekKey())) === "1";
    } catch {
      // storage blocked: just offer it
    }
    if (!promptTime() || planned) return;
    loadGoals().then((goals) => setPrompt(goals.some((g) => g.active !== false))).catch(() => {});
  }, []);

  function done() {
    setPrompt(false);
    try {
      localStorage.setItem(storageKey(weekKey()), "1");
    } catch {
      // fine
    }
  }

  async function plan() {
    setBusy(true);
    setResult("");
    setFailed(false);
    try {
      const answer = await ai.planWeek();
      setResult(answer.summary);
      done();
      onPlanned?.();
    } catch (err) {
      setFailed(true);
      setResult(`Couldn't plan the week: ${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="plan-week">
      {prompt && (
        <div className="plan-prompt" role="status">
          <span>A new week. Plan your weekly goals?</span>
          <button type="button" className="btn icon-btn surface" onClick={done} aria-label="Not this week"><X /></button>
        </div>
      )}
      <button type="button" className="btn surface" onClick={plan} disabled={busy}>
        <Calendar width={18} height={18} /> {busy ? "Planning your week…" : "Plan my week"}
      </button>
      {result && <p className={failed ? "alert" : "note"} role={failed ? "alert" : "status"}>{result}</p>}
    </div>
  );
}

export default PlanWeek;
