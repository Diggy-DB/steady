import { useEffect, useRef, useState } from "react";
import { Box } from "./ui";
import Modal from "./ui/Modal";
import { Check, Pencil, Target } from "./ui/icons";
import { VoiceField, useVoiceBusy } from "./Dictation";
import { COLOR, HORIZONS, LABEL, currentGoals, newPeriods, periodName, question } from "../lib/goals";

// Goals: one for this week, month and year, and one for the next 15 years. The dialog opens every time the app is
// opened (App), so they're read before the day starts; on the first day of a week (Monday), month or year it asks for
// the new period's goal. Every goal can be changed from here. The strip on Home keeps the nearest one in sight.

const NAMES = { YEAR: (today) => today.slice(0, 4), MONTH: (_, goals) => periodName("MONTH", goals.MONTH.start), WEEK: () => "this week" };

export function GoalsDialog({ rows, today, onSave, onClose }) {
  const goals = currentGoals(rows, today);
  const fresh = newPeriods(goals, today);
  const missing = HORIZONS.filter((h) => !goals[h].current);
  const [editing, setEditing] = useState(() => new Set(missing)); // the cards showing a text box
  const [drafts, setDrafts] = useState(() => Object.fromEntries(HORIZONS.map((h) => [h, goals[h].current?.goal ?? ""])));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [opened, setOpened] = useState(null); // the goal just opened for changing: its box takes the focus
  const [listening, track] = useVoiceBusy(); // Save waits for spoken words
  const form = useRef(null);
  const changed = HORIZONS.filter((h) => editing.has(h) && drafts[h].trim() !== (goals[h].current?.goal ?? ""));

  // Start in the first empty goal, else on the button (the Modal would pick the first pencil).
  useEffect(() => {
    (form.current?.querySelector("textarea") ?? form.current?.querySelector('button[type="submit"]'))?.focus();
  }, []);

  function edit(horizon) {
    setEditing((s) => new Set([...s, horizon]));
    setOpened(horizon);
  }

  async function finish(e) {
    e.preventDefault();
    if (listening) return;
    setSaving(true);
    setError("");
    try {
      for (const h of changed) await onSave(h, goals[h].start, drafts[h]); // empty: an old goal is removed
      onClose();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }

  const none = missing.length === HORIZONS.length; // a new account, whatever the day
  const title = none ? "Set your goals" : fresh.includes("YEAR") ? "Happy new year!" : fresh.includes("MONTH") ? "A new month!"
    : fresh.includes("WEEK") ? "A new week!" : "Your goals";
  const lede = none
    ? "Write down where you're headed, from this week all the way to 15 years from now. Steady shows them every time you open it."
    : fresh.length
      ? `A fresh start. Set your goal for ${fresh.map((h) => NAMES[h](today, goals)).join(" and ")}, then read the rest once more.`
      : "Read them once more, and remind yourself why today matters.";

  return (
    <Modal title={title} icon={<Target />} color="pink" className="wide goals-dialog" onClose={onClose}>
      <form ref={form} className="goals-form" onSubmit={finish} noValidate>
        <p className="lede">{lede}</p>
        <ol className="goal-cards">
          {HORIZONS.map((h) => {
            const g = goals[h];
            const open = editing.has(h);
            return (
              <li key={h} className={`goal-card ${open ? "editing" : ""}`}>
                <div className="goal-card-head">
                  <span className={`tag fill-${COLOR[h]}`}>{LABEL[h]}</span>
                  <span className="goal-when">{periodName(h, g.start)}</span>
                  {g.current && !open && (
                    <button type="button" className="ghost-btn" onClick={() => edit(h)} aria-label={`Change your goal for ${LABEL[h].toLowerCase()}`}
                      title="Change it">
                      <Pencil />
                    </button>
                  )}
                </div>
                {open ? (
                  <VoiceField id={`goal-${h}`} rows={2} maxLength={1000} label={question(h, today)} value={drafts[h]} autoFocus={opened === h}
                    onValue={(v) => setDrafts((d) => ({ ...d, [h]: v }))} onActive={track(h)}
                    placeholder={h === "FIFTEEN_YEARS" ? "e.g. Leading a team that builds tools for students" : "Something you can finish or feel"}
                    hint={!g.current && g.previous ? `Your last one (${periodName(h, g.previous.starts_on)}): ${g.previous.goal}` : undefined} />
                ) : (
                  <p className="goal-text">{g.current.goal}</p>
                )}
              </li>
            );
          })}
        </ol>
        {error && <p className="alert" role="alert">{error}</p>}
        <div className="btn-row">
          <button type="submit" className="btn big" disabled={saving || listening}>
            <Check width={20} height={20} />
            {saving ? "Saving…" : changed.length ? "Save my goals" : none ? "Later" : "I've read my goals"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// Home: the nearest goal that's set (this week's, else this month's, ...), and a button for all of them.
export function GoalStrip({ rows, today, onOpen, className = "" }) {
  if (!rows) return null; // no goals table yet
  const goals = currentGoals(rows, today);
  const shown = [...HORIZONS].reverse().find((h) => goals[h].current);
  return (
    <Box className={`goal-strip ${className}`} aria-label="Your goals">
      <span className="goal-strip-icon fill-pink" aria-hidden="true"><Target /></span>
      {shown ? (
        <p className="goal-strip-text">
          <span className={`tag fill-${COLOR[shown]}`}>{LABEL[shown]}</span>
          <strong>{goals[shown].current.goal}</strong>
        </p>
      ) : (
        <p className="goal-strip-text"><strong>Set your goals</strong> for this week, month and year, and for 15 years from now.</p>
      )}
      <button type="button" className="btn small surface" onClick={onOpen}>{shown ? "All goals" : "Set goals"}</button>
    </Box>
  );
}
