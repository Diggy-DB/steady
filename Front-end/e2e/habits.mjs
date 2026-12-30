// Habits, streaks and speaking into every long text box, in a real browser (fake database, fake AI, fake microphone).
// The database's habit_streaks() and group_streaks() are stand-ins here that count the same way (daily and weekly
// rules): Done = +1, one miss forgiven, two in a row back to 0. Monday Dec 28, 2026, 9 AM, Detroit.
import { chromium } from "playwright";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555";
const FRIEND = "99999999-0000-0000-0000-000000000001";
const MONDAY = "2026-12-28T09:00:00-05:00";
const TODAY = "2026-12-28";
let failures = 0;
const results = [];
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });

const next = (d, n = 1) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const happens = (e, d) => d >= e.start_date && (/FREQ=DAILY/.test(e.recurrence_rule)
  || (e.recurrence_rule.match(/BYDAY=([A-Z,]+)/)?.[1] ?? "").split(",").includes(DAYS[new Date(`${d}T12:00:00Z`).getUTCDay()]));
// The streak, counted like the database's private.habit_progress
function streaksFor(t, today) {
  return t.habits.map((h) => {
    const e = t.calendar_events.find((x) => String(x.event_id) === String(h.event_id));
    const r = { habit_id: h.habit_id, event_id: h.event_id, name: e.name, shared: Boolean(h.shared), started_on: h.started_on, streak: 0,
      best: 0, misses: 0, last_done: null, due_today: false, done_today: false, missed_yesterday: false };
    for (let d = h.started_on; d <= today; d = next(d)) {
      if (!happens(e, d)) continue;
      const done = t.event_checks.some((c) => String(c.event_id) === String(h.event_id) && c.date === d && (c.status ?? "COMPLETED") === "COMPLETED");
      if (done) { r.streak += 1; r.misses = 0; r.best = Math.max(r.best, r.streak); r.last_done = d; r.done_today = d === today; }
      else if (d < today) { r.misses += 1; if (r.misses >= 2) r.streak = 0; r.missed_yesterday = d === next(today, -1); }
      r.due_today = r.due_today || d === today;
    }
    return r;
  });
}
const rpc = {
  habit_streaks: ({ p_today }, t) => streaksFor(t, p_today),
  group_streaks: (_, t) => [
    { user_id: FRIEND, display_name: "Sam K.", habit_id: 900, name: "Run", streak: 12, best: 12, done_today: true },
    ...streaksFor(t, TODAY).filter((h) => h.shared).map((h) => ({ user_id: USER, display_name: "Delger B.", habit_id: h.habit_id, name: h.name,
      streak: h.streak, best: h.best, done_today: h.done_today })),
  ].sort((a, b) => b.streak - a.streak),
  group_going: () => [],
};
const daily = (id, name, start, end) => ({ event_id: id, user_id: USER, name, start_date: "2026-12-01", start_time: start, end_date: "2026-12-01",
  end_time: end, recurrence_rule: "FREQ=DAILY", changeable: true, created_by: "USER" });
function freshTables({ habits = true, goals = false } = {}) {
  const checks = [];
  for (let d = "2026-12-20"; d <= "2026-12-26"; d = next(d)) checks.push({ user_id: USER, event_id: 1, date: d, status: "COMPLETED" }); // Gym: 7, then a miss
  for (let d = "2026-12-20"; d <= "2026-12-25"; d = next(d)) checks.push({ user_id: USER, event_id: 2, date: d, status: "COMPLETED" }); // Read: 6, then two misses
  return {
    calendar_events: [daily(1, "Gym", "07:00:00", "08:00:00"), daily(2, "Read", "21:00:00", "21:30:00"),
      { ...daily(3, "Piano", "17:00:00", "18:00:00"), recurrence_rule: "FREQ=WEEKLY;BYDAY=MO" }],
    tasks: [], journals: [], ai_suggestions: [], focus_sessions: [], event_checks: checks, reflections: [],
    ...(habits ? { habits: [{ habit_id: 1, user_id: USER, event_id: 1, started_on: "2026-12-20", shared: true },
      { habit_id: 2, user_id: USER, event_id: 2, started_on: "2026-12-20", shared: false }], habit_skips: [] } : {}),
    ...(goals ? { goals: [{ goal_id: 1, user_id: USER, horizon: "YEAR", starts_on: "2026-01-01", goal: "Land a summer internship" },
      { goal_id: 2, user_id: USER, horizon: "FIFTEEN_YEARS", starts_on: "2026-12-25", goal: "Lead a team" }] } : {}),
    study_groups: [{ group_id: 7, name: "Gym buddies", invite_code: "abcdef123456", created_at: "2026-12-01T00:00:00Z" }],
    group_members: [
      { group_id: 7, user_id: USER, display_name: "Delger B.", role: "owner", share_busy: true, joined_at: "2026-12-01T00:00:00Z" },
      { group_id: 7, user_id: FRIEND, display_name: "Sam K.", role: "member", share_busy: true, joined_at: "2026-12-02T00:00:00Z" }],
    group_sessions: [],
  };
}

let words = []; // what /transcribe answers, in order
let calls = {};
async function open(tables, { viewport = { width: 1440, height: 1000 }, withRpc = true, hash = "" } = {}) {
  const ctx = await browser.newContext({ viewport, timezoneId: "America/Detroit" });
  await ctx.addInitScript((user) => localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake",
    token_type: "bearer", expires_in: 3600, expires_at: 4102444800, user: { id: user, email: "t@example.com", aud: "authenticated" } })), USER);
  const page = await ctx.newPage();
  await page.clock.install({ time: new Date(MONDAY) });
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => d.accept());
  await fakeSupabase(page, tables, { user: USER, profile: { user_id: USER, first_name: "Delger", timezone: "America/Detroit",
    additional_information: "I work at the library." }, rpc: withRpc ? rpc : { group_going: () => [] } });
  await page.route("https://fake-ai.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname; const cors = { "access-control-allow-origin": "*" };
    calls[path] = (calls[path] ?? 0) + 1;
    if (path === "/transcribe") return route.fulfill({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify({ text: words.shift() ?? "" }) });
    return route.fulfill({ status: 500, contentType: "application/json", headers: cors, body: "{}" });
  });
  await page.goto(SITE + hash); await page.waitForTimeout(1500);
  return { page, errors, ctx };
}
const say = async (page, button, text) => {
  words.push(text);
  await button.click();
  await page.waitForTimeout(2200);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
};
const strip = (page) => page.locator(".habit-strip .habit-chip").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
// Wide screens: the Habit streaks card under AI suggestions, a row per habit.
const card = (page) => page.locator(".habit-card .habit-row").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));

// ---- The day after skipped habits ----
const tables = freshTables();
const { page, errors } = await open(tables);
{
  const dialog = page.getByRole("dialog", { name: "Yesterday's habits" });
  check("the day after skipped habits, it asks why once, for all of them", await dialog.isVisible()
    && (await dialog.locator(".lede").textContent()).startsWith("You skipped Gym and Read yesterday."));
  const fates = await dialog.locator(".missed-list li").evaluateAll((els) => els.map((e) => [...e.children].map((c) => c.textContent.trim()).join(" ")));
  check("it says which streak is still there and which started over", fates.join(" | ") === "7 Gym still at 7: do it next time to keep it | 0 Read back to 0: missed twice in a row",
    fates.join(" | "));
  check("Save waits for an answer", await dialog.getByRole("button", { name: "Save" }).isDisabled());
  await say(page, dialog.getByRole("button", { name: "Speak: What got in the way?" }), "I stayed late at the lab.");
  await page.waitForFunction(() => document.querySelector(".missed-dialog textarea")?.value === "I stayed late at the lab.", null, { timeout: 5000 });
  check("the answer can be spoken", true);
  calls = {};
  await dialog.getByRole("button", { name: "Save" }).click();
  await page.waitForTimeout(700);
  const skip = tables.habit_skips[0] ?? {};
  check("the answer is saved for yesterday, with the habits' names", tables.habit_skips.length === 1 && skip.date === "2026-12-27"
    && skip.missed.join() === "Gym,Read" && skip.reason === "I stayed late at the lab.", JSON.stringify(tables.habit_skips));
  check("and the daily overview is written again, so it can answer it", calls["/overview/refresh"] === 1, JSON.stringify(calls));
  check("the question goes away", (await page.getByRole("dialog").count()) === 0);
}

// ---- Home: the streaks ----
check("Home shows each habit's streak and today", (await card(page)).join(" | ")
  === "Gym: 7 in a row. Do it today to keep it. | Read: 0 in a row. Today.", (await card(page)).join(" | "));
{
  const firstCol = await page.locator(".day-cols > :first-child").evaluate((col) => [...col.querySelectorAll(":scope > .with-header h2")].map((h) => h.textContent.trim()));
  check("in its own card, right under AI suggestions", firstCol.join(" | ") === "AI suggestions | Habit streaks", firstCol.join(" | "));
  check("not in a strip at the top on wide screens", (await page.locator(".habit-strip").count()) === 0);
  check("the card says how many are done today", (await page.locator(".habit-card .count-badge").getAttribute("aria-label")) === "0 of 2 done today");
  check("and each habit's best", (await page.locator(".habit-card .habit-best").allTextContents()).join() === "best 7,best 6");
}
check("a habit at risk stands out", await page.locator(".habit-row.risk").count() === 1);
const gymRow = page.locator(".task-row", { hasText: "Gym" });
check("its row in the to-do list shows the streak", (await gymRow.locator(".habit-tag").textContent()).trim() === "7");
await gymRow.locator(".check-btn").click(); await page.waitForTimeout(300);
await gymRow.locator(".check-btn").click(); await page.waitForTimeout(800);

// ---- Done: the three questions, spoken ----
{
  const dialog = page.getByRole("dialog", { name: "Nice work!" });
  check("Done asks the three questions", await dialog.isVisible());
  await say(page, dialog.getByRole("button", { name: "Speak: What did you enjoy from this?" }), "The music was great.");
  await page.waitForFunction(() => document.querySelector(".reflect-dialog textarea")?.value === "The music was great.", null, { timeout: 5000 });
  check("each question has its own Speak, and the words go in its box", (await dialog.locator("textarea").nth(1).inputValue()) === "");
  await dialog.getByRole("button", { name: "Save reflection" }).click();
  await page.waitForTimeout(800);
  check("the spoken answer is saved", tables.reflections[0]?.enjoyed === "The music was great.", JSON.stringify(tables.reflections));
}
check("Done: +1, and the streak is safe", (await card(page))[0] === "Gym: 8 in a row. Done today." && (await gymRow.locator(".habit-tag").textContent()).trim() === "8"
  && (await page.locator(".habit-card .count-badge").getAttribute("aria-label")) === "1 of 2 done today", (await card(page)).join(" | "));

// ---- Making a habit from a repeating event ----
await page.locator('button.ev[aria-label^="Piano"]').click();
{
  const dialog = page.getByRole("dialog", { name: "Piano" });
  check("a repeating event offers to become a habit", await dialog.getByRole("button", { name: "Make it a habit" }).isVisible());
  await dialog.getByRole("button", { name: "Make it a habit" }).click();
  await page.waitForTimeout(800);
  const made = tables.habits.find((h) => h.event_id === 3);
  check("counting starts today", made?.started_on === TODAY && !made.shared, JSON.stringify(made));
  check("then the dialog shows its streak", (await dialog.locator(".habit-big").textContent()).replace(/\s+/g, " ").includes("0 in a row"));
  await dialog.getByLabel("Race my study groups").check();
  await page.waitForTimeout(700);
  check("it can be put in the study groups' streak race", tables.habits.find((h) => h.event_id === 3)?.shared === true);
  await dialog.getByRole("button", { name: "Stop counting" }).click();
  await page.waitForTimeout(800);
  check("and stopped (the event stays)", !tables.habits.some((h) => h.event_id === 3) && tables.calendar_events.some((e) => e.event_id === 3)
    && await dialog.getByRole("button", { name: "Make it a habit" }).isVisible());
  await page.keyboard.press("Escape");
}

// Opening the app again: not asked twice
await page.reload(); await page.waitForTimeout(1500);
check("opening the app again doesn't ask again", (await page.getByRole("dialog").count()) === 0);
check("no page errors", errors.length === 0, errors.join(" | "));

// ---- The streak race ----
{
  await page.goto(SITE + "#/groups"); await page.waitForTimeout(1500);
  const race = page.locator(".race-card");
  const rows = () => race.locator(".race-row").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
  check("the group's streak race: names and streaks, longest first", (await rows()).join(" | ")
    === "Place 1: Sam K., Run, 12 in a row, done today | Place 2: you, Gym, 8 in a row, done today", (await rows()).join(" | "));
  check("my row says it's me", (await race.locator(".race-row.me .tag").textContent()) === "You");
  const read = race.locator(".race-mine-list li", { hasText: "Read" });
  check("my habits not in the race can join", (await read.getByRole("button").textContent()) === "Join the race");
  await read.getByRole("button").click();
  await page.waitForTimeout(800);
  check("joining shares it and it shows in the race", tables.habits.find((h) => h.habit_id === 2)?.shared === true
    && (await rows()).at(-1) === "Place 3: you, Read, 0 in a row", (await rows()).join(" | "));
  check("no page errors (race)", errors.length === 0, errors.join(" | "));
}

// ---- Settings: About you, spoken ----
{
  const patches = [];
  page.on("request", (r) => { if (r.method() === "PATCH" && r.url().includes("/rest/v1/users")) patches.push(r.postData()); });
  await page.goto(SITE + "#/settings"); await page.waitForTimeout(1500);
  await say(page, page.getByRole("button", { name: "Speak: Anything Steady should know about you?" }), "I like studying at night.");
  await page.waitForFunction(() => [...document.querySelectorAll("textarea")].some((t) => t.value.endsWith("I like studying at night.")), null, { timeout: 5000 });
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.waitForTimeout(800);
  check("Settings' About you can be spoken, after what's there", patches.some((p) => JSON.parse(p).additional_information
    === "I work at the library. I like studying at night."), patches.join(" | "));
}

// ---- Goals: each box has its own Speak; one recording at a time ----
{
  const t = freshTables({ goals: true });
  t.habit_skips = [{ user_id: USER, date: "2026-12-27", missed: ["Gym", "Read"], reason: "" }]; // asked already
  const { page, errors } = await open(t);
  const dialog = page.getByRole("dialog", { name: "A new week!" });
  check("the goals dialog comes first (no question about habits: asked already)", await dialog.isVisible()
    && (await page.getByRole("dialog", { name: "Yesterday's habits" }).count()) === 0);
  words.push("Read three books.", "Run twice.");
  await dialog.getByRole("button", { name: "Speak: What's your goal for December?" }).click();
  await page.waitForTimeout(2200);
  await dialog.getByRole("button", { name: "Speak: What's your goal for this week?" }).click(); // stops the first
  await page.waitForTimeout(2200);
  check("one recording at a time: the second Speak stops the first", (await dialog.getByRole("button", { name: "Stop", exact: true }).count()) === 1);
  await dialog.getByRole("button", { name: "Stop", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#goal-WEEK")?.value === "Run twice.", null, { timeout: 5000 });
  check("each one's words go in its own box", (await page.locator("#goal-MONTH").inputValue()) === "Read three books.");
  await dialog.getByRole("button", { name: "Save my goals" }).click();
  await page.waitForTimeout(800);
  check("spoken goals are saved", t.goals.some((g) => g.horizon === "WEEK" && g.starts_on === TODAY && g.goal === "Run twice.")
    && t.goals.some((g) => g.horizon === "MONTH" && g.starts_on === "2026-12-01" && g.goal === "Read three books."), JSON.stringify(t.goals));
  check("no page errors (goals)", errors.length === 0, errors.join(" | "));
}

// ---- Not now: asked once, not again ----
{
  const t = freshTables();
  const { page, errors } = await open(t);
  await page.getByRole("dialog", { name: "Yesterday's habits" }).getByRole("button", { name: "Not now" }).click();
  await page.waitForTimeout(600);
  check("Not now counts as asked", t.habit_skips.length === 1 && t.habit_skips[0].reason === "" && (await page.getByRole("dialog").count()) === 0);
  await page.reload(); await page.waitForTimeout(1500);
  check("and it isn't asked again", (await page.getByRole("dialog").count()) === 0);
  check("no page errors (not now)", errors.length === 0, errors.join(" | "));
}

// ---- Before the habits migration: nothing about habits ----
{
  const t = freshTables({ habits: false });
  const { page, errors } = await open(t, { withRpc: false });
  check("before the migration: no question, no streaks", (await page.getByRole("dialog").count()) === 0 && (await page.locator(".habit-strip, .habit-card").count()) === 0
    && (await page.locator(".habit-tag").count()) === 0);
  await page.locator('button.ev[aria-label^="Piano"]').click();
  check("and no habit in the event's dialog", (await page.getByRole("dialog", { name: "Piano" }).getByText("Make it a habit").count()) === 0);
  check("no page errors (before)", errors.length === 0, errors.join(" | "));
}

// ---- A long to-do list scrolls inside its card (wide screens) ----
{
  const t = freshTables();
  t.habit_skips = [{ user_id: USER, date: "2026-12-27", missed: ["Gym", "Read"], reason: "" }];
  for (const id of [1, 2, 3]) t.event_checks.push({ user_id: USER, event_id: id, date: TODAY, status: "COMPLETED" });
  for (let i = 1; i <= 18; i++) t.tasks.push({ task_id: 100 + i, user_id: USER, name: `Task ${String(i).padStart(2, "0")}`, description: "",
    date: TODAY, status: i <= 6 ? "COMPLETED" : "NOT_STARTED", changeable: true, created_by: "USER" });
  const { page, errors } = await open(t);
  const box = page.locator(".day-cols .task-scroll");
  const sizes = await box.evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
  check("a long to-do list scrolls inside its card", sizes.scroll > sizes.client + 100, JSON.stringify(sizes));
  const tall = async (name) => page.locator(".with-header", { has: page.getByRole("heading", { name, exact: true }) }).evaluate((el) => el.offsetHeight);
  const [tasksH, scheduleH] = [await tall("Tasks"), await tall("Schedule")];
  check("and the card is no taller than the schedule", tasksH <= scheduleH + 20, `${tasksH} vs ${scheduleH}`);
  const topRow = () => box.evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    return [...el.querySelectorAll(".task-row")].find((r) => r.getBoundingClientRect().bottom > top + 8)?.querySelector(".task-name").textContent;
  });
  check("it opens at the first thing not done yet", (await topRow()) === "Task 07", await topRow());
  const before = await box.evaluate((el) => el.scrollTop);
  await page.locator(".task-row", { hasText: "Task 07" }).locator(".check-btn").click(); await page.waitForTimeout(500);
  check("ticking something doesn't make it jump", Math.abs((await box.evaluate((el) => el.scrollTop)) - before) < 2);
  await page.getByRole("button", { name: "Task", exact: true }).click();
  await page.getByLabel("Task name", { exact: true }).fill("Call the dentist");
  await page.getByRole("button", { name: "Add task" }).click(); await page.waitForTimeout(800);
  const shown = await box.evaluate((el) => {
    const row = [...el.querySelectorAll(".task-row")].find((r) => r.textContent.includes("Call the dentist"));
    if (!row) return "missing";
    const a = el.getBoundingClientRect(), b = row.getBoundingClientRect();
    return b.top >= a.top - 1 && b.bottom <= a.bottom + 1 ? "visible" : "hidden";
  });
  check("a task just added is shown", shown === "visible", shown);
  check("the list can be reached by keyboard", (await box.getAttribute("tabindex")) === "0" && (await box.getAttribute("role")) === "region");
  check("no page errors (long list)", errors.length === 0, errors.join(" | "));
}

// ---- Phone ----
{
  const t = freshTables();
  t.habit_skips = [{ user_id: USER, date: "2026-12-27", missed: ["Gym", "Read"], reason: "" }];
  const { page, errors } = await open(t, { viewport: { width: 390, height: 844 } });
  check("on the phone: the streaks show", (await strip(page)).length === 2);
  check("as a strip at the top, not the card", (await page.locator(".habit-card").count()) === 0);
  await page.getByRole("button", { name: "Open this day →" }).click(); await page.waitForTimeout(500);
  await page.getByRole("tab", { name: "Tasks" }).click(); await page.waitForTimeout(300);
  check("the day sheet's to-do list scrolls with the sheet, not in a box of its own",
    (await page.locator(".sheet .task-list").count()) === 1 && (await page.locator(".sheet .task-scroll").count()) === 0);
  const fits = await page.locator(".habit-strip").evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  check("and fit the screen (the chips scroll inside)", fits);
  check("no page errors (phone)", errors.length === 0, errors.join(" | "));
}

console.log(results.join("\n")); console.log(failures ? `\n${failures} failed` : "\nAll checks passed");
await browser.close(); process.exit(failures ? 1 : 0);
