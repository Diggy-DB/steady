import { useCallback, useEffect, useState } from "react";
import AppHeader from "../components/home/AppHeader";
import Modal from "../components/ui/Modal";
import { StreakRace } from "../components/Habits";
import { Alert, Box, Card, Field, Skeleton } from "../components/ui";
import { ArrowLeft, Calendar, Check, Copy, LogOut, Pencil, Plus, Refresh, Trash, Users, X } from "../components/ui/icons";
import {
  MAX_MEMBERS, addMinutes, byDay, cancelSession, codeFromHash, createGroup, dayText, deleteGroup, findFreeTimes,
  goToSession, inviteLink, joinGroup, listGroups, loadGroup, localParts, newInviteCode, notGoing, previewInvite,
  removeMember, renameGroup, saveSession, sessionWhen, slotText, updateMe,
} from "../lib/groups";
import { clockText } from "../lib/onboarding";
import { go } from "../lib/route";
import "../styles/groups.css";

// Study groups (#/groups, and #/groups?join=<code> from an invite link): make a group, send its link, find a time
// when everyone is free, and plan sessions that go on each member's own calendar. Nobody sees anyone's calendar:
// the database returns free times only, counting those who share their busy times. Each group also has a streak race:
// the habits its members chose to share, longest streak first (Habits.jsx).

const LENGTHS = [[30, "30 min"], [60, "1 hour"], [90, "1.5 hours"], [120, "2 hours"], [180, "3 hours"]];
const SPANS = [[3, "3 days"], [7, "7 days"], [14, "2 weeks"]];
const FROM = ["06:00", "07:00", "08:00", "09:00", "10:00", "12:00"];
const UNTIL = ["17:00", "18:00", "20:00", "22:00", "24:00"];
const people = (n) => `${n} ${n === 1 ? "person" : "people"}`;
const names = (list) => (list.length <= 2 ? list.join(" and ") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`);
const LAST = "steady.lastGroup";

function remembered() {
  try {
    return Number(localStorage.getItem(LAST)) || null;
  } catch {
    return null;
  }
}

function Groups({ profile, onCalendarChanged, habits = null, onShareHabit }) {
  const me = profile?.user_id;
  const zone = profile?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [groups, setGroups] = useState(null); // null = loading
  const [selected, setSelected] = useState(remembered);
  const [error, setError] = useState("");
  const [code, setCode] = useState(codeFromHash);

  const refresh = useCallback(async (pick) => {
    try {
      const list = await listGroups();
      setGroups(list);
      setSelected((current) => {
        const want = pick ?? current;
        return list.some((g) => g.group_id === want) ? want : list[0]?.group_id ?? null;
      });
      setError("");
    } catch (err) {
      setGroups((g) => g ?? []);
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    const onHash = () => setCode(codeFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    try {
      if (selected) localStorage.setItem(LAST, String(selected));
    } catch {
      // fine: the first group opens next time
    }
  }, [selected]);

  const group = groups?.find((g) => g.group_id === selected);

  return (
    <div className="page groups">
      <AppHeader profile={profile} />
      <div className="review-title">
        <a className="btn small surface" href="#/"><ArrowLeft width={16} height={16} /> Home</a>
        <h1>Study groups</h1>
      </div>
      {error && <Alert action={<button type="button" className="btn small surface" onClick={() => refresh()}>Try again</button>}>{error}</Alert>}
      {code && (
        <InviteCard key={code} code={code} onDone={(groupId) => {
          go("groups");
          if (groupId) refresh(groupId);
        }} />
      )}

      <div className="groups-grid">
        <Box className="groups-side" as="aside" aria-label="Your groups">
          <h2 className="side-title"><Users /> Your groups</h2>
          {groups === null ? (
            <Skeleton height={90} />
          ) : groups.length === 0 ? (
            <p className="empty">No groups yet. Make one and send its invite link to your classmates.</p>
          ) : (
            <ul className="group-list">
              {groups.map((g) => (
                <li key={g.group_id}>
                  <button type="button" className="group-pick" aria-pressed={g.group_id === selected} onClick={() => setSelected(g.group_id)}>
                    <strong>{g.name}</strong>
                    <span className="hint">{people(g.members)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <NewGroup onMade={(made) => refresh(made.group_id)} />
          <JoinWithCode onJoined={(groupId) => refresh(groupId)} />
        </Box>

        {group ? (
          <GroupDetail key={group.group_id} group={group} me={me} zone={zone}
            onGroupsChanged={refresh} onCalendarChanged={onCalendarChanged} habits={habits} onShareHabit={onShareHabit} />
        ) : groups !== null && (
          <Box className="groups-empty">
            <h2>Plan study sessions together</h2>
            <p>Make a group for a class, send the invite link, and Steady finds the times when everyone is free. Nobody
              sees what's on your calendar: only the free times are shared, and only if you want.</p>
          </Box>
        )}
      </div>
    </div>
  );
}

// From an invite link: "Join CSE 232 study group? 4 people".
function InviteCard({ code, onDone }) {
  const [preview, setPreview] = useState(undefined); // undefined = loading, null = no such group
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    previewInvite(code).then(setPreview).catch((err) => {
      setPreview(null);
      setError(err.message);
    });
  }, [code]);

  async function join() {
    setBusy(true);
    setError("");
    try {
      onDone(await joinGroup(code));
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <Box className="invite-card" role="region" aria-label="Invitation">
      {preview === undefined ? (
        <Skeleton height={40} />
      ) : preview === null ? (
        <>
          <p><strong>This invite link doesn't work.</strong> It may be mistyped, or the group made a new one. Ask for a fresh link.</p>
          <button type="button" className="btn small surface" onClick={() => onDone(null)}>OK</button>
        </>
      ) : preview.joined ? (
        <>
          <p>You're already in <strong>{preview.name}</strong>.</p>
          <button type="button" className="btn small" onClick={() => onDone(preview.group_id)}>Open it</button>
        </>
      ) : (
        <>
          <p>Join <strong>{preview.name}</strong>? {people(preview.members)} so far. They'll see your name, the sessions you go to,
            and when you're free (never what's on your calendar; you can turn that off).</p>
          <div className="btn-row">
            <button type="button" className="btn green" onClick={join} disabled={busy || preview.members >= MAX_MEMBERS}>
              <Check width={18} height={18} /> {busy ? "Joining…" : "Join group"}
            </button>
            <button type="button" className="btn surface" onClick={() => onDone(null)} disabled={busy}>Not now</button>
          </div>
          {preview.members >= MAX_MEMBERS && <p className="note">This group is full ({MAX_MEMBERS} people).</p>}
        </>
      )}
      {error && <p className="alert" role="alert">{error}</p>}
    </Box>
  );
}

function NewGroup({ onMade }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function make(e) {
    e.preventDefault();
    if (!name.trim()) return setError("Name the group, e.g. CSE 232 study group.");
    setBusy(true);
    setError("");
    try {
      onMade(await createGroup(name.trim()));
      setName("");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="side-form" onSubmit={make} noValidate>
      <Field label="New group" value={name} maxLength={80} placeholder="e.g. CSE 232 study group" onChange={(e) => setName(e.target.value)} />
      <button type="submit" className="btn small" disabled={busy}><Plus width={16} height={16} /> {busy ? "Making…" : "Make group"}</button>
      {error && <p className="alert" role="alert">{error}</p>}
    </form>
  );
}

function JoinWithCode({ onJoined }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function join(e) {
    e.preventDefault();
    const code = codeFromHash(`?join=${text.includes("join=") ? text.split("join=")[1] : text}`);
    if (code.length !== 12) return setError("Paste the invite link, or its 12-character code.");
    setBusy(true);
    setError("");
    try {
      onJoined(await joinGroup(code));
      setText("");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="side-form" onSubmit={join} noValidate>
      <Field label="Join with an invite" value={text} placeholder="Paste the link or code" onChange={(e) => setText(e.target.value)} />
      <button type="submit" className="btn small surface" disabled={busy}>{busy ? "Joining…" : "Join"}</button>
      {error && <p className="alert" role="alert">{error}</p>}
    </form>
  );
}

function GroupDetail({ group, me, zone, onGroupsChanged, onCalendarChanged, habits, onShareHabit }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [planning, setPlanning] = useState(null); // the session form's starting values, or null when closed

  const load = useCallback(async () => {
    try {
      setData(await loadGroup(group.group_id));
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }, [group.group_id]);

  useEffect(() => {
    load();
  }, [load]);

  // Run a change, then reload the group (and the calendar, when a copy came or went).
  async function act(change, { calendar = false, groups = false } = {}) {
    setError("");
    try {
      await change();
      await load();
      if (calendar) onCalendarChanged?.();
      if (groups) await onGroupsChanged();
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    }
  }

  if (!data) {
    return <div className="group-main">{error ? <Alert>{error}</Alert> : <><Skeleton height={200} /><Skeleton height={160} /></>}</div>;
  }

  const mine = data.members.find((m) => m.user_id === me);
  const owner = mine?.role === "owner";
  const nameOf = (id) => data.members.find((m) => m.user_id === id)?.display_name;

  async function leave() {
    const last = data.members.length === 1;
    if (!window.confirm(last ? `Leave "${group.name}"? You're the last one in it, so the group closes.`
      : `Leave "${group.name}"? Its coming sessions come off your calendar.`)) return;
    await act(() => removeMember(group.group_id, me), { calendar: true, groups: true });
  }

  async function remove() {
    if (!window.confirm(`Delete "${group.name}" for everyone? Its coming sessions come off everyone's calendar.`)) return;
    await act(() => deleteGroup(group.group_id), { calendar: true, groups: true });
  }

  return (
    <div className="group-main">
      {error && <Alert>{error}</Alert>}
      <MembersCard group={group} data={data} me={me} owner={owner} mine={mine} act={act} onLeave={leave} onDelete={remove} />
      {onShareHabit && <StreakRace groupId={group.group_id} me={me} habits={habits} onShare={onShareHabit} />}
      <FreeTimes group={group} data={data} me={me} onPlan={(slot, minutes) => setPlanning({
        name: "Study session", day: slot.day, start: slot.start_time.slice(0, 5), end: addMinutes(slot.start_time.slice(0, 5), minutes), place: "",
      })} />
      <SessionsCard data={data} me={me} owner={owner} zone={zone} nameOf={nameOf} act={act}
        onPlan={() => setPlanning({ name: "Study session", day: "", start: "18:00", end: "19:00", place: "" })}
        onEdit={(s) => {
          const start = localParts(s.starts_at, zone);
          setPlanning({ id: s.session_id, name: s.name, day: start.day, start: start.time, end: localParts(s.ends_at, zone).time, place: s.place });
        }} />
      {planning && (
        <SessionForm initial={planning} zone={zone} onClose={() => setPlanning(null)}
          onSave={async (fields) => {
            await saveSession(group.group_id, fields, planning.id ?? null);
            await load();
            onCalendarChanged?.();
          }} />
      )}
    </div>
  );
}

function MembersCard({ group, data, me, owner, mine, act, onLeave, onDelete }) {
  const [copied, setCopied] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [groupName, setGroupName] = useState(group.name);
  const [myName, setMyName] = useState(mine?.display_name ?? "");
  const [sharing, setSharing] = useState(mine?.share_busy ?? true); // flips at once; back if saving fails
  const link = inviteLink(group.invite_code);

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      document.getElementById("invite-link")?.select(); // no clipboard access: select it to copy by hand
    }
  }

  return (
    <Card title={group.name} color="yellow" icon={<Users />} headingLevel={2} className="group-card"
      actions={owner && !renaming && (
        <button type="button" className="btn small surface" onClick={() => setRenaming(true)}><Pencil width={16} height={16} /> Rename</button>
      )}>
      {renaming && (
        <form className="inline-form" onSubmit={async (e) => {
          e.preventDefault();
          if (groupName.trim() && await act(() => renameGroup(group.group_id, groupName.trim()), { groups: true })) setRenaming(false);
        }}>
          <Field label="Group name" value={groupName} maxLength={80} onChange={(e) => setGroupName(e.target.value)} />
          <button type="submit" className="btn small"><Check width={16} height={16} /> Save</button>
          <button type="button" className="btn small surface" onClick={() => setRenaming(false)}>Cancel</button>
        </form>
      )}

      <div className="field">
        <label htmlFor="invite-link">Invite link</label>
        <div className="invite-row">
          <input id="invite-link" className="inp mono" value={link} readOnly onFocus={(e) => e.target.select()} />
          <button type="button" className="btn small" onClick={copy}><Copy width={16} height={16} /> {copied ? "Copied" : "Copy"}</button>
          {owner && (
            <button type="button" className="btn small surface" title="Make a new link; the old one stops working"
              onClick={() => window.confirm("Make a new invite link? The old one stops working (people already in stay).")
                && act(() => newInviteCode(group.group_id), { groups: true })}>
              <Refresh width={16} height={16} /> New link
            </button>
          )}
        </div>
        <p className="hint">Anyone with this link can join (up to {MAX_MEMBERS} people). Send it in your class chat.</p>
      </div>

      <ul className="member-list" aria-label="Members">
        {data.members.map((m) => (
          <li key={m.user_id}>
            <span className="member-name">{m.display_name}{m.user_id === me && <span className="hint"> (you)</span>}</span>
            {m.role === "owner" && <span className="tag fill-yellow">Owner</span>}
            {!m.share_busy && <span className="tag" title="Their busy times aren't counted when looking for a free time">Not sharing</span>}
            {owner && m.user_id !== me && (
              <button type="button" className="btn icon-btn surface" aria-label={`Remove ${m.display_name} from the group`}
                onClick={() => window.confirm(`Remove ${m.display_name} from "${group.name}"?`) && act(() => removeMember(group.group_id, m.user_id), { groups: true })}>
                <X />
              </button>
            )}
          </li>
        ))}
      </ul>

      {mine && (
        <div className="me-box">
          <label className="check-label">
            <input type="checkbox" checked={sharing} onChange={async (e) => {
              const on = e.target.checked;
              setSharing(on);
              if (!(await act(() => updateMe(group.group_id, me, { share_busy: on })))) setSharing(!on);
            }} />
            <span>Count my busy times when the group looks for a free time</span>
          </label>
          <p className="hint">Only that you're busy counts, never what it is. Off: free times ignore your calendar.</p>
          <form className="inline-form" onSubmit={(e) => {
            e.preventDefault();
            if (myName.trim() && myName.trim() !== mine.display_name) act(() => updateMe(group.group_id, me, { display_name: myName.trim() }));
          }}>
            <Field label="Your name in this group" value={myName} maxLength={60} onChange={(e) => setMyName(e.target.value)} />
            <button type="submit" className="btn small surface" disabled={!myName.trim() || myName.trim() === mine.display_name}>Save name</button>
          </form>
        </div>
      )}

      <div className="btn-row">
        <button type="button" className="btn surface" onClick={onLeave}><LogOut width={18} height={18} /> Leave group</button>
        {owner && <button type="button" className="btn orange" onClick={onDelete}><Trash width={18} height={18} /> Delete group</button>}
      </div>
    </Card>
  );
}

function FreeTimes({ group, data, me, onPlan }) {
  const [minutes, setMinutes] = useState(60);
  const [days, setDays] = useState(7);
  const [from, setFrom] = useState("08:00");
  const [until, setUntil] = useState("22:00");
  const [slots, setSlots] = useState(null); // null = not looked yet
  const [asked, setAsked] = useState(60);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const counted = data.members.filter((m) => m.share_busy || m.user_id === me);
  const left = data.members.filter((m) => !m.share_busy && m.user_id !== me).map((m) => m.display_name);

  async function look(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      setSlots(await findFreeTimes(group.group_id, { minutes, days, dayStart: from, dayEnd: until }));
      setAsked(minutes);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Find a time" color="blue" icon={<Calendar />} headingLevel={2}>
      <form className="free-form" onSubmit={look}>
        <Field as="select" label="How long" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
          {LENGTHS.map(([m, label]) => <option key={m} value={m}>{label}</option>)}
        </Field>
        <Field as="select" label="In the next" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {SPANS.map(([d, label]) => <option key={d} value={d}>{label}</option>)}
        </Field>
        <Field as="select" label="From" value={from} onChange={(e) => setFrom(e.target.value)}>
          {FROM.map((t) => <option key={t} value={t}>{clockText(t)}</option>)}
        </Field>
        <Field as="select" label="Until" value={until} onChange={(e) => setUntil(e.target.value)}>
          {UNTIL.map((t) => <option key={t} value={t}>{t === "24:00" ? "Midnight" : clockText(t)}</option>)}
        </Field>
        <button type="submit" className="btn" disabled={busy}>{busy ? "Looking…" : "Find times"}</button>
      </form>
      <p className="hint">
        Counting {counted.length === data.members.length ? `everyone's calendar (${people(counted.length)})` : `${counted.length} of ${data.members.length} calendars`}
        {left.length > 0 && `: ${names(left)} ${left.length === 1 ? "doesn't" : "don't"} share busy times`}. Only free times are shown, never anyone's events.
      </p>
      {error && <p className="alert" role="alert">{error}</p>}
      {slots !== null && (slots.length === 0 ? (
        <p className="empty">No time when everyone is free for {LENGTHS.find(([m]) => m === asked)?.[1]}. Try a shorter session, more days, or later hours.</p>
      ) : (
        <ul className="free-days" aria-label="Times when everyone is free">
          {byDay(slots).map(([day, list]) => (
            <li key={day}>
              <span className="free-day">{dayText(day)}</span>
              <ul className="free-slots">
                {list.map((s) => (
                  <li key={s.starts_at}>
                    <span className="mono">{slotText(s)}</span>
                    <button type="button" className="btn small surface" onClick={() => onPlan(s, asked)}
                      aria-label={`Plan a session ${dayText(day)} at ${clockText(s.start_time.slice(0, 5))}`}>
                      <Plus width={14} height={14} /> Plan here
                    </button>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      ))}
    </Card>
  );
}

function SessionsCard({ data, me, owner, zone, nameOf, act, onPlan, onEdit }) {
  const now = Date.now();
  const upcoming = data.sessions.filter((s) => new Date(s.ends_at).getTime() > now);
  const past = data.sessions.filter((s) => new Date(s.ends_at).getTime() <= now).reverse();
  const goingTo = (s) => data.going.filter((g) => g.session_id === s.session_id).map((g) => g.user_id);

  const row = (s, isPast) => {
    const going = goingTo(s);
    const imGoing = going.includes(me);
    const canChange = s.created_by === me || owner;
    return (
      <li key={s.session_id} className={isPast ? "past" : ""}>
        <div className="session-top">
          <strong>{s.name}</strong>
          {imGoing && !isPast && <span className="tag fill-green"><Check /> On your calendar</span>}
        </div>
        <span className="mono">{sessionWhen(s, zone)}</span>
        {s.place && <span className="hint">{s.place}</span>}
        <span className="hint">
          Planned by {nameOf(s.created_by) ?? "someone who left"} · Going: {going.length ? names(going.map((id) => nameOf(id) ?? "?")) : "nobody yet"}
        </span>
        {!isPast && (
          <div className="btn-row">
            {imGoing ? (
              <button type="button" className="btn small surface" onClick={() => act(() => notGoing(s.session_id), { calendar: true })}>Not going</button>
            ) : (
              <button type="button" className="btn small green" onClick={() => act(() => goToSession(s.session_id), { calendar: true })}>
                <Check width={16} height={16} /> I'm going
              </button>
            )}
            {canChange && (
              <>
                <button type="button" className="btn small surface" onClick={() => onEdit(s)}><Pencil width={16} height={16} /> Edit</button>
                <button type="button" className="btn small orange"
                  onClick={() => window.confirm(`Cancel "${s.name}"? It comes off everyone's calendar.`) && act(() => cancelSession(s.session_id), { calendar: true })}>
                  <Trash width={16} height={16} /> Cancel session
                </button>
              </>
            )}
          </div>
        )}
      </li>
    );
  };

  return (
    <Card title="Sessions" color="green" icon={<Calendar />} headingLevel={2}
      actions={<button type="button" className="btn small surface" onClick={onPlan}><Plus width={16} height={16} /> Plan a session</button>}>
      {upcoming.length === 0 ? (
        <p className="empty">No sessions coming up. Find a time above, or plan one.</p>
      ) : (
        <ul className="session-list" aria-label="Coming sessions">{upcoming.map((s) => row(s, false))}</ul>
      )}
      <p className="hint">Saying you're going puts it on your calendar, fixed, so Steady plans around it. If it changes, your calendar follows.</p>
      {past.length > 0 && (
        <details className="past-sessions">
          <summary>Past sessions ({past.length})</summary>
          <ul className="session-list">{past.slice(0, 20).map((s) => row(s, true))}</ul>
        </details>
      )}
    </Card>
  );
}

function SessionForm({ initial, zone, onSave, onClose }) {
  const [fields, setFields] = useState(() => ({ ...initial, day: initial.day || localParts(new Date(Date.now() + 86400000).toISOString(), zone).day }));
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const set = (key) => (e) => setFields((f) => ({ ...f, [key]: e.target.value }));
  const overnight = fields.end && fields.start && fields.end < fields.start;

  async function save(e) {
    e.preventDefault();
    if (!fields.name.trim()) return setProblem("Give the session a name.");
    if (!fields.day || !fields.start || !fields.end) return setProblem("Pick a day, a start and an end.");
    if (fields.start === fields.end) return setProblem("It has to end at a different time than it starts.");
    setSaving(true);
    setProblem("");
    try {
      await onSave({ ...fields, name: fields.name.trim(), place: fields.place.trim() });
      onClose();
    } catch (err) {
      setProblem(err.message);
      setSaving(false);
    }
  }

  return (
    <Modal title={initial.id ? "Change the session" : "Plan a session"} color="green" onClose={onClose}>
      <form className="add-form" style={{ border: "none", padding: 0 }} onSubmit={save} noValidate>
        <Field label="What" value={fields.name} maxLength={100} onChange={set("name")} placeholder="e.g. Exam 2 review" />
        <Field label="Day" type="date" value={fields.day} onChange={set("day")} />
        <div className="row2">
          <Field label="Starts" type="time" value={fields.start} onChange={set("start")} />
          <Field label="Ends" type="time" value={fields.end} onChange={set("end")} />
        </div>
        {overnight && <p className="note">Ends the next day, at {clockText(fields.end)}.</p>}
        <Field label="Where (optional)" value={fields.place} maxLength={200} onChange={set("place")} placeholder="e.g. Library 3rd floor, or a Zoom link" />
        <p className="hint">Times are in your time zone ({zone.replace(/_/g, " ")}). Everyone sees them in theirs.</p>
        {problem && <p className="alert" role="alert">{problem}</p>}
        <div className="btn-row">
          <button type="submit" className="btn green" disabled={saving}><Check width={18} height={18} /> {saving ? "Saving…" : initial.id ? "Save changes" : "Plan it"}</button>
          <button type="button" className="btn surface" onClick={onClose} disabled={saving}>Cancel</button>
        </div>
      </form>
    </Modal>
  );
}

export default Groups;
