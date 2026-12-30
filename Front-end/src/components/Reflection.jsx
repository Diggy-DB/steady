import { useState } from "react";
import { Field } from "./ui";
import Modal from "./ui/Modal";
import { Check } from "./ui/icons";
import { currentGoals } from "../lib/goals";

// Marking a to-do item Done (a task, or a calendar event on one day) asks three questions, so finishing something is
// also a moment to notice what was good about it. Skipping is fine; a done item's 💡 asks again later. The daily
// overview reads the answers. `item`: { name, date, task_id | event_id }; `existing`: a reflection to change.

const QUESTIONS = [
  ["enjoyed", "What did you enjoy from this?", "e.g. Trying a new recipe"],
  ["learned", "What did you learn from this?", "e.g. Prep the night before saves 20 minutes"],
  ["future", "How will this help your future goal?", "e.g. Cooking at home saves money for the trip"],
];

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function ReflectionDialog({ item, existing = null, goals = null, onSave, onClose }) {
  const [answers, setAnswers] = useState(() => Object.fromEntries(QUESTIONS.map(([k]) => [k, existing?.[k] ?? ""])));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  // The goals it could help with, under the third question.
  const current = goals ? currentGoals(goals, today()) : null;
  const goalHint = current && [["WEEK", "this week"], ["FIFTEEN_YEARS", "in 15 years"]]
    .filter(([h]) => current[h].current).map(([h, label]) => `${label}: “${current[h].current.goal}”`).join(" · ");

  async function save(e) {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      await onSave({ ...item, reflection_id: existing?.reflection_id ?? null, ...answers });
      onClose();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }

  return (
    <Modal title={existing ? "Your reflection" : "Nice work!"} color="green" className="reflect-dialog" onClose={onClose}>
      <form className="reflect-form" onSubmit={save} noValidate>
        <p className="reflect-item">
          <span className="check done" aria-hidden="true"><Check /></span>
          <strong>{item.name}</strong>
          <span className="status-chip done">Done</span>
        </p>
        {QUESTIONS.map(([key, label, example]) => (
          <Field key={key} as="textarea" rows={2} maxLength={2000} label={label} placeholder={example} value={answers[key]}
            onChange={(e) => setAnswers((a) => ({ ...a, [key]: e.target.value }))}
            hint={key === "future" && goalHint ? `Your goals, ${goalHint}` : undefined} />
        ))}
        {error && <p className="alert" role="alert">{error}</p>}
        <div className="btn-row">
          <button type="submit" className="btn green" disabled={saving}>
            <Check width={18} height={18} /> {saving ? "Saving…" : existing ? "Save" : "Save reflection"}
          </button>
          <button type="button" className="btn surface" onClick={onClose} disabled={saving}>{existing ? "Cancel" : "Skip"}</button>
        </div>
      </form>
    </Modal>
  );
}

export default ReflectionDialog;
