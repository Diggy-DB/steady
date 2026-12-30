import { useCallback, useEffect, useRef, useState } from "react";
import Login from "./pages/Login";
import Signup from "./pages/Signup";
import Home from "./pages/Home";
import Settings from "./pages/Settings";
import Review from "./pages/Review";
import Groups from "./pages/Groups";
import { Skeleton } from "./components/ui";
import { GoalsDialog } from "./components/Goals";
import { MissedHabitsDialog } from "./components/Habits";
import { profileIsEmpty } from "./lib/profile";
import { applyOnboarding, takePending } from "./lib/onboarding";
import { GOOGLE_PENDING, keepInviteForLogin, takeInvite, takeReturnTo, usesGoogle } from "./lib/auth";
import { DETECTED_ZONE } from "./components/profile";
import { go, useRoute } from "./lib/route";
import { ai } from "./lib/ai";
import { supabase } from "./lib/supabase";
import {
  addEvent,
  addTask,
  deleteEvent,
  deleteJournal,
  deleteTask,
  habitSkipAsked,
  loadCalendarImports,
  loadHabits,
  loadMonth,
  loadPeriodGoals,
  loadPendingSuggestions,
  updateEvent,
  loadProfile,
  saveJournal,
  savePeriodGoal,
  saveProfile,
  saveHabitSkip,
  saveReflection,
  setEventStatus,
  shareHabit,
  startHabit,
  stopHabit,
  updateTask,
} from "./lib/data";

// Away from the app this long (the phone's app in the background, another tab): coming back counts as opening it.
const AWAY_MS = 30 * 60 * 1000;
const isoOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const todayIso = () => isoOf(new Date());
const yesterdayIso = () => {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return isoOf(d);
};

// The app shell: who is signed in, which page (#/login, #/signup, #/, #/settings, #/review, #/groups), and the data and handlers
// the pages share. The handlers are the same as before the redesign; only the pages around them are new.
function App() {
  const today = new Date();
  const route = useRoute();
  const [session, setSession] = useState(undefined); // undefined = still checking
  const [shown, setShown] = useState({ year: today.getFullYear(), month: today.getMonth() });
  const [data, setData] = useState({ events: [], tasks: [], journals: [], checks: [], reflections: null });
  const [error, setError] = useState("");
  const [profile, setProfile] = useState(null);
  const [suggestions, setSuggestions] = useState([]);
  const [overview, setOverview] = useState(null);
  const [overviewBusy, setOverviewBusy] = useState("loading"); // "loading" | "refreshing" | ""
  const [overviewError, setOverviewError] = useState("");
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [goals, setGoals] = useState(null); // null until loaded (or no goals table yet: no dialog, no strip)
  const [goalsOpen, setGoalsOpen] = useState(false);
  const [habits, setHabits] = useState(null); // my habits and streaks; null before the habits migration (nothing shows)
  const [missed, setMissed] = useState(null); // yesterday's skipped habits, to ask why once: { date, habits }

  // Keep track of who is signed in.
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: listener } = supabase.auth.onAuthStateChange((_event, newSession) => setSession(newSession));
    return () => listener.subscription.unsubscribe();
  }, []);

  // Back from Google after connecting it in Settings: open Settings again. Signed in after opening a study group's
  // invite link while signed out: back to the invite.
  useEffect(() => {
    if (!session) return;
    const invite = takeInvite();
    if (invite) {
      window.location.hash = invite;
      return;
    }
    const page = takeReturnTo();
    if (page) go(page);
  }, [session]);

  // Signed in on the log-in or sign-up page: go home. Signed out anywhere else: go to log in (an invite link waits).
  useEffect(() => {
    // (by the address, not `route`: the effect above may have just opened a waiting invite instead)
    if (session && (route === "login" || route === "signup") && /^#\/(login|signup)/.test(window.location.hash)) go("home");
    if (session === null && route !== "login" && route !== "signup") {
      if (route === "groups") keepInviteForLogin(window.location.hash);
      go("login");
    }
  }, [session, route]);

  // Load the shown month's events, tasks and journal entries from Supabase.
  const reload = useCallback(async () => {
    try {
      setData(await loadMonth(shown.year, shown.month));
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }, [shown]);

  const reloadSuggestions = useCallback(async () => {
    try {
      setSuggestions(await loadPendingSuggestions());
    } catch {
      // the suggestions card just stays as it was
    }
  }, []);

  useEffect(() => {
    if (session) reload();
  }, [session, reload]);

  // The profile, once per sign-in. Answers from sign-up that waited for the email confirmation (or for a Google
  // sign-up) are saved first.
  const userId = session?.user?.id;
  const userEmail = session?.user?.email;
  useEffect(() => {
    if (!userId) return;
    const user = session.user;
    (async () => {
      const google = usesGoogle(user);
      const pending = takePending(userEmail) ?? (google ? takePending(GOOGLE_PENDING) : null);
      // Google sends no time zone, so a brand-new Google account starts in the database's default zone: use this
      // browser's instead (sign-up answers set it too, below).
      const isNew = Date.now() - new Date(user.created_at).getTime() < 10 * 60 * 1000;
      if (google && isNew && !pending && !user.user_metadata?.timezone) {
        try {
          await saveProfile(userId, { timezone: DETECTED_ZONE });
        } catch {
          // they can pick it in Settings
        }
      }
      if (pending) {
        try {
          await applyOnboarding(userId, pending);
          reload();
        } catch (err) {
          setError(`Couldn't save your sign-up answers: ${err.message}`);
        }
      }
      try {
        setProfile(await loadProfile());
      } catch (err) {
        setError(`Couldn't load your profile: ${err.message}`);
      }
      try {
        setBannerDismissed(localStorage.getItem(`steady.profileLater.${userId}`) === "1");
      } catch {
        // storage blocked: just show it again
      }
    })();
    reloadSuggestions();
  }, [userId, userEmail]); // eslint-disable-line react-hooks/exhaustive-deps

  // Imported calendars (Google, iCloud, Outlook): bring them up to date when the app opens, at most once an hour
  // each. Quietly: if the AI server is off, the events from the last sync stay, and the next opening tries again.
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    if (!userId) return;
    (async () => {
      try {
        const imports = await loadCalendarImports();
        const stale = imports.some((i) => !i.last_checked_at || Date.now() - new Date(i.last_checked_at).getTime() > 3_600_000);
        if (!stale) return;
        const results = await ai.syncCalendars({ older_than_minutes: 60 });
        if (results.some((r) => r.changed || r.removed)) reloadRef.current();
      } catch {
        // no imports table yet, or the AI server is off: try again next time
      }
    })();
  }, [userId]);

  // Habits' streaks, counted by the database: read when the app opens, and again after anything that changes them.
  const refreshHabits = useCallback(async () => {
    try {
      setHabits(await loadHabits(todayIso()));
    } catch {
      // offline for a moment: the streaks shown stay
    }
  }, []);

  // Opening the app the day after skipped habits: ask why, once (after the goals). Asked already, or no habits: not.
  const checkHabits = useCallback(async () => {
    try {
      const rows = await loadHabits(todayIso());
      setHabits(rows);
      const skipped = (rows ?? []).filter((h) => h.missed_yesterday);
      const day = yesterdayIso();
      if (skipped.length && !(await habitSkipAsked(day))) setMissed({ date: day, habits: skipped });
    } catch {
      // try again next time the app opens
    }
  }, []);

  // Goals: read every time the app is opened, and when coming back to it after a while (AWAY_MS), on any page.
  useEffect(() => {
    if (!userId) return undefined;
    let hiddenSince = null;
    const open = async () => {
      checkHabits();
      try {
        setGoals(await loadPeriodGoals());
        setGoalsOpen(true);
      } catch {
        setGoals(null); // the goals table isn't there yet
      }
    };
    open();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") hiddenSince = Date.now();
      else if (hiddenSince !== null) {
        if (Date.now() - hiddenSince >= AWAY_MS) open();
        hiddenSince = null;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [userId, checkHabits]);

  // A habit made, stopped, or put in (or out of) the study groups' streak race. Throws, so the dialog can say why.
  async function handleStartHabit(eventId) {
    await startHabit(eventId, todayIso());
    await refreshHabits();
  }
  async function handleStopHabit(habitId) {
    await stopHabit(habitId);
    await refreshHabits();
  }
  async function handleShareHabit(habitId, shared) {
    await shareHabit(habitId, shared);
    await refreshHabits();
  }

  // Why yesterday's habits were skipped: saved, and the daily overview written again so it can answer it.
  async function answerMissed(reason) {
    await saveHabitSkip(missed.date, missed.habits.map((h) => h.name), reason);
    setMissed(null);
    loadOverview(true);
  }
  function skipMissed() {
    const asked = missed;
    setMissed(null);
    saveHabitSkip(asked.date, asked.habits.map((h) => h.name), "").catch(() => {}); // not asked again (unless this fails)
  }

  // Throws, so the dialog can say what went wrong.
  async function handleSaveGoal(horizon, startsOn, text) {
    const saved = await savePeriodGoal(horizon, startsOn, text);
    setGoals((all) => [...(all ?? []).filter((g) => !(g.horizon === horizon && g.starts_on === startsOn)), ...(saved ? [saved] : [])]
      .sort((a, b) => b.starts_on.localeCompare(a.starts_on)));
  }

  // Today's overview of yesterday (written once a day by the AI service, then saved).
  const loadOverview = useCallback(async (refresh = false) => {
    setOverviewBusy(refresh ? "refreshing" : "loading");
    setOverviewError("");
    try {
      setOverview(refresh ? await ai.refreshOverview() : await ai.overview());
    } catch (err) {
      setOverviewError(err.message);
    } finally {
      setOverviewBusy("");
    }
  }, []);

  useEffect(() => {
    if (userId) loadOverview();
  }, [userId, loadOverview]);

  function dismissBanner() {
    setBannerDismissed(true);
    try {
      localStorage.setItem(`steady.profileLater.${userId}`, "1");
    } catch {
      // storage blocked: fine
    }
  }

  async function handleAddEvent(newEvent) {
    try {
      const saved = await addEvent(newEvent);
      if (saved.recurrence_rule) await reload(); // a repeating event: shown on every day it happens
      else setData((d) => ({ ...d, events: [...d.events, saved] }));
    } catch (err) {
      setError(err.message);
    }
  }

  // Throws, so the edit form can show what went wrong; reloads the month so a moved or repeating event shows right.
  async function handleUpdateEvent(id, changes) {
    await updateEvent(id, changes);
    await reload();
    if (habits) refreshHabits(); // a habit's days may have changed
  }

  async function handleDeleteEvent(id) {
    try {
      await deleteEvent(id);
      setData((d) => ({ ...d, events: d.events.filter((e) => e.event_id !== id) }));
      if (habits?.some((h) => String(h.event_id) === String(id))) refreshHabits(); // its habit went with it
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleAddTask(newTask) {
    try {
      const saved = await addTask(newTask);
      setData((d) => ({ ...d, tasks: [...d.tasks, saved] }));
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleUpdateTask(id, changes) {
    try {
      const saved = await updateTask(id, changes);
      setData((d) => ({ ...d, tasks: d.tasks.map((t) => (t.task_id === id ? saved : t)) }));
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleDeleteTask(id) {
    try {
      await deleteTask(id);
      setData((d) => ({ ...d, tasks: d.tasks.filter((t) => t.task_id !== id) }));
    } catch (err) {
      setError(err.message);
    }
  }

  // A calendar event ticked off (or not) in the day's to-do list. It shows at once and goes back if saving fails.
  // An event's status in the to-do list for one day: null (To do), "IN_PROGRESS" (Doing) or "COMPLETED" (Done).
  async function handleEventStatus(eventId, date, status) {
    const same = (c) => String(c.event_id) === String(eventId) && c.date === date;
    const before = data.checks.find(same)?.status ?? null;
    const show = (value) => setData((d) => ({
      ...d, checks: [...d.checks.filter((c) => !same(c)), ...(value ? [{ event_id: eventId, date, status: value }] : [])],
    }));
    show(status);
    try {
      await setEventStatus(eventId, date, status);
      if (habits?.some((h) => String(h.event_id) === String(eventId))) refreshHabits(); // its streak
    } catch (err) {
      show(before);
      setError(err.message);
    }
  }

  // A reflection on something done (the three questions); throws, so the dialog can say what went wrong.
  async function handleSaveReflection(fields) {
    const saved = await saveReflection(fields);
    setData((d) => ({
      ...d,
      reflections: [...(d.reflections ?? []).filter((r) => r.reflection_id !== fields.reflection_id), ...(saved ? [saved] : [])],
    }));
  }

  async function handleSaveJournal(date, information, journalId) {
    try {
      const saved = await saveJournal(date, information, journalId);
      setData((d) => ({ ...d, journals: [...d.journals.filter((j) => j.journal_id !== saved.journal_id), saved] }));
      ai.rememberJournal(saved.journal_id).catch(() => {}); // let Steady learn from it, in the background
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    }
  }

  async function handleDeleteJournal(id) {
    try {
      await deleteJournal(id);
      setData((d) => ({ ...d, journals: d.journals.filter((j) => j.journal_id !== id) }));
      ai.forgetJournal(id).catch(() => {}); // and forget what it taught
    } catch (err) {
      setError(err.message);
    }
  }

  function changeMonth(step) {
    setShown(({ year, month }) => {
      const first = new Date(year, month + step, 1);
      return { year: first.getFullYear(), month: first.getMonth() };
    });
  }

  // Still checking who is signed in: page-shaped placeholders, no spinner.
  if (session === undefined) {
    return (
      <div className="home" aria-busy="true">
        <Skeleton height={64} />
        <div className="top-row">
          <Skeleton height={320} className="hero" />
          <Skeleton height={320} className="month" />
        </div>
      </div>
    );
  }
  if (!session) return route === "signup" ? <Signup /> : <Login />;

  const waiting = <div className="page" aria-busy="true"><Skeleton height={64} /><Skeleton height={400} /></div>;
  let page;
  if (route === "review") page = <Review profile={profile} />;
  else if (route === "groups") {
    page = profile ? <Groups profile={profile} onCalendarChanged={reload} habits={habits} onShareHabit={handleShareHabit} /> : waiting;
  }
  else if (route === "settings") {
    page = profile ? <Settings profile={profile} email={session.user.email} onSaved={setProfile} onCalendarChanged={reload} /> : waiting;
  } else {
    page = (
      <Home
        profile={profile}
        data={data}
        error={error}
        shown={shown}
        onChangeMonth={changeMonth}
        suggestions={suggestions}
        onSuggestionsChanged={reloadSuggestions}
        reload={() => {
          reload();
          reloadSuggestions();
        }}
        overview={overview}
        overviewBusy={overviewBusy}
        overviewError={overviewError}
        onRefreshOverview={() => loadOverview(true)}
        profileBanner={profile && profileIsEmpty(profile) && !bannerDismissed}
        onDismissBanner={dismissBanner}
        goals={goals}
        onOpenGoals={() => setGoalsOpen(true)}
        habits={habits}
        handlers={{
          onAddEvent: handleAddEvent,
          onDeleteEvent: handleDeleteEvent,
          onUpdateEvent: handleUpdateEvent,
          onAddTask: handleAddTask,
          onUpdateTask: handleUpdateTask,
          onDeleteTask: handleDeleteTask,
          onEventStatus: handleEventStatus,
          onSaveReflection: handleSaveReflection,
          onSaveJournal: handleSaveJournal,
          onDeleteJournal: handleDeleteJournal,
          onStartHabit: handleStartHabit,
          onStopHabit: handleStopHabit,
          onShareHabit: handleShareHabit,
        }}
      />
    );
  }

  // The goals dialog opens over whichever page the app was opened on; then, after skipped habits, the question why.
  return (
    <>
      {page}
      {goalsOpen && goals && <GoalsDialog rows={goals} today={todayIso()} onSave={handleSaveGoal} onClose={() => setGoalsOpen(false)} />}
      {missed && !(goalsOpen && goals) && <MissedHabitsDialog habits={missed.habits} onSave={answerMissed} onSkip={skipMissed} />}
    </>
  );
}

export default App;
