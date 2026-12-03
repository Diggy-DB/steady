import { useEffect, useState } from "react";
import {
  REMINDER_DEFAULTS, deviceSubscription, isInstalled, isIphone, loadReminderSettings, pushConfigured, pushSupported,
  saveReminderSettings, turnOffReminders, turnOnReminders,
} from "../lib/push";
import { Alert, Skeleton } from "./ui";
import { Check } from "./ui/icons";

// Settings › Reminders: push notifications before events and about tomorrow's tasks, per device. The choices are
// saved for the person (every device of theirs that's on gets the same reminders).

const BEFORE = [5, 10, 15, 30, 60];
const HOURS = [null, 18, 19, 20, 21, 22];
const hourText = (h) => (h === null ? "Off" : `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`);

function Reminders() {
  const [on, setOn] = useState(undefined); // undefined = checking this device
  const [settings, setSettings] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const supported = pushSupported();

  useEffect(() => {
    if (!pushConfigured || !supported) return;
    deviceSubscription().then((s) => setOn(Boolean(s))).catch(() => setOn(false));
    loadReminderSettings().then(setSettings).catch((err) => {
      setSettings(REMINDER_DEFAULTS);
      setError(err.message);
    });
  }, [supported]);

  async function run(action) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(`Couldn't change reminders: ${err.message}.`);
    } finally {
      setBusy(false);
    }
  }

  const turnOn = () => run(async () => {
    await turnOnReminders();
    await saveReminderSettings({ ...settings, enabled: true });
    setOn(true);
  });
  const turnOff = () => run(async () => {
    await turnOffReminders();
    setOn(false);
  });
  const change = (field, value) => run(async () => {
    const next = { ...settings, [field]: value };
    await saveReminderSettings(next);
    setSettings(next);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  });

  if (!pushConfigured) return <p className="hint">Reminders aren't set up on this server yet.</p>;
  if (!supported) {
    return isIphone() && !isInstalled() ? (
      <p>On iPhone, reminders work from the Home Screen app: tap <strong>Share › Add to Home Screen</strong>, open Steady
        from there, then turn reminders on here.</p>
    ) : <p className="hint">This browser can't show notifications. Try Chrome, Edge, Firefox or Safari.</p>;
  }
  return (
    <>
      {error && <Alert>{error}</Alert>}
      <p>A notification before each event, and the evening before tasks are due, even when Steady is closed.</p>
      {on === undefined || settings === null ? (
        <Skeleton height={44} />
      ) : (
        <>
          <div className="account-line">
            <span className="who">{on ? <><Check width={18} height={18} /> On for this device</> : "Off on this device"}</span>
            {on ? (
              <button type="button" className="btn small surface" onClick={turnOff} disabled={busy}>Turn off</button>
            ) : (
              <button type="button" className="btn small" onClick={turnOn} disabled={busy}>{busy ? "Turning on…" : "Turn on reminders"}</button>
            )}
          </div>
          <div className="row2">
            <div className="field">
              <label htmlFor="remind-before">Before each event</label>
              <select id="remind-before" className="inp" value={settings.event_minutes} disabled={busy}
                onChange={(e) => change("event_minutes", Number(e.target.value))}>
                {BEFORE.map((m) => <option key={m} value={m}>{m} minutes</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="remind-tasks">Tomorrow's tasks, at</label>
              <select id="remind-tasks" className="inp" value={settings.task_hour ?? ""} disabled={busy}
                onChange={(e) => change("task_hour", e.target.value === "" ? null : Number(e.target.value))}>
                {HOURS.map((h) => <option key={hourText(h)} value={h ?? ""}>{hourText(h)}</option>)}
              </select>
            </div>
          </div>
          {saved && <p className="hint" role="status">Saved.</p>}
        </>
      )}
    </>
  );
}

export default Reminders;
