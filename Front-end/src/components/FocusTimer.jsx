import { useEffect, useRef, useState } from "react";
import { saveFocusSession } from "../lib/data";
import { Stop, X } from "./ui/icons";

// The focus timer: 25 minutes on one task (a Pomodoro), shown as a bar at the bottom. It's kept in localStorage, so a
// reload or a closed tab doesn't lose it. At zero, or on Stop after at least a minute, the time is saved
// (focus_sessions) and the task (or event, that day) shows how long you've focused on it. Started from a ▶ in the
// to-do list (startFocus).

const KEY = "steady.focus";
export const FOCUS_MINUTES = 25;

function read() {
  try {
    const value = JSON.parse(localStorage.getItem(KEY));
    return value && typeof value.startedAt === "number" ? value : null;
  } catch {
    return null;
  }
}

function write(value) {
  try {
    if (value) localStorage.setItem(KEY, JSON.stringify(value));
    else localStorage.removeItem(KEY);
  } catch {
    // storage blocked: the timer still runs while the page is open
  }
  window.dispatchEvent(new CustomEvent("steady-focus", { detail: value }));
}

// On a task, or on a calendar event in the to-do list ({ event_id, name }).
export function startFocus(item, minutes = FOCUS_MINUTES) {
  write({ task_id: Number(item.task_id) || null, event_id: Number(item.event_id) || null, label: item.name, startedAt: Date.now(), minutes });
}

const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

function FocusTimer({ onSaved }) {
  const [focus, setFocus] = useState(read);
  const [now, setNow] = useState(() => Date.now());
  const [message, setMessage] = useState("");
  const finishing = useRef(false);

  useEffect(() => {
    const update = (e) => {
      setFocus(e.detail ?? read());
      setMessage("");
      setNow(Date.now());
    };
    window.addEventListener("steady-focus", update);
    return () => window.removeEventListener("steady-focus", update);
  }, []);

  useEffect(() => {
    if (!focus) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [focus]);

  async function finish(save) {
    if (!focus || finishing.current) return;
    finishing.current = true;
    const ended = focus;
    const minutes = Math.min(ended.minutes, Math.floor((Date.now() - ended.startedAt) / 60000));
    write(null);
    setFocus(null);
    try {
      if (save && minutes >= 1) {
        await saveFocusSession({ task_id: ended.task_id, event_id: ended.event_id ?? null, label: ended.label,
          started_at: new Date(ended.startedAt).toISOString(), minutes });
        onSaved?.();
        setMessage(minutes >= ended.minutes
          ? `Done: ${minutes} minutes on ${ended.label}. Take a 5-minute break.`
          : `Saved ${minutes} minute${minutes === 1 ? "" : "s"} on ${ended.label}.`);
      } else if (save) {
        setMessage("Less than a minute, so nothing was saved.");
      }
    } catch (err) {
      setMessage(`Couldn't save the focus time: ${err.message}`);
    } finally {
      finishing.current = false;
    }
  }

  const left = focus ? Math.max(0, focus.minutes * 60 - Math.floor((now - focus.startedAt) / 1000)) : 0;
  useEffect(() => {
    if (focus && left === 0) finish(true);
  }, [focus, left]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!focus && !message) return null;
  return (
    <div className="focus-bar box" role="status" aria-live="polite">
      {focus ? (
        <>
          <span className="focus-time" aria-label={`${clock(left)} left`}>{clock(left)}</span>
          <span className="focus-label">Focus: <strong>{focus.label}</strong></span>
          <button type="button" className="btn small" onClick={() => finish(true)}><Stop width={16} height={16} /> Stop &amp; save</button>
          <button type="button" className="btn small surface" onClick={() => finish(false)}>Cancel</button>
        </>
      ) : (
        <>
          <span className="focus-label">{message}</span>
          <button type="button" className="btn icon-btn surface" onClick={() => setMessage("")} aria-label="Close"><X /></button>
        </>
      )}
    </div>
  );
}

export default FocusTimer;
