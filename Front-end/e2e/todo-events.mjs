// Calendar events in the to-do list, in a real browser against a fake database: each day's events show in its to-do
// list and go To do › Doing › Done there like tasks (one day at a time), with the focus timer's ▶, while staying in the
// calendar; tasks stay out of the calendar.
import { chromium } from "playwright";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555";
const pad = (n) => String(n).padStart(2, "0");
const d = new Date(); const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const weekday = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"][d.getDay()];
const tables = {
  calendar_events: [
    { event_id: 1, user_id: USER, name: "Study session", start_date: today, start_time: "13:00:00", end_date: today, end_time: "15:00:00", recurrence_rule: null, changeable: true, created_by: "USER" },
    { event_id: 2, user_id: USER, name: "CSE 232 lecture", start_date: today, start_time: "10:00:00", end_date: today, end_time: "11:20:00", recurrence_rule: `FREQ=WEEKLY;BYDAY=${weekday}`, changeable: false, created_by: "USER" },
  ],
  tasks: [{ task_id: 5, user_id: USER, name: "Read chapter 4", description: "", date: today, status: "NOT_STARTED", changeable: true, created_by: "USER" }],
  journals: [], ai_suggestions: [], event_checks: [], focus_sessions: [],
};
let failures = 0;
const results = [];
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch();

async function open(viewport, clock = false) {
  const ctx = await browser.newContext({ viewport });
  await ctx.addInitScript((user) => localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user, email: "t@example.com", aud: "authenticated" } })), USER);
  const page = await ctx.newPage();
  if (clock) await page.clock.install({ time: new Date() });
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await fakeSupabase(page, tables, { user: USER, profile: { user_id: USER, first_name: "Delger", timezone: "America/Detroit" } });
  await page.route("https://fake-ai.test/**", (r) => r.fulfill({ status: 500, body: "{}", headers: { "access-control-allow-origin": "*" } }));
  await page.goto(SITE); await page.waitForTimeout(1500);
  return { page, errors };
}

// Desktop.
{
  const { page, errors } = await open({ width: 1440, height: 1000 });
  const rows = page.locator(".task-list .task-row");
  const names = await rows.locator(".task-name").allInnerTexts();
  check("the day's events are in the to-do list, by time, before its tasks", names.join(" | ") === "CSE 232 lecture | Study session | Read chapter 4", names.join(" | "));
  const first = (await rows.nth(0).innerText()).replace(/\s+/g, " ");
  check("an event row shows its times and that it's an event", /10:00 AM – 11:20 AM/.test(first) && /event/i.test(first), first);
  check("counted with the tasks", (await page.locator(".progress-row .mono").innerText()) === "0/3 DONE");

  const lecture = page.getByRole("button", { name: /CSE 232 lecture.*Change status/ });
  const chip = async () => (await rows.nth(0).locator(".status-chip").innerText()).toLowerCase();
  await lecture.click(); await page.waitForTimeout(600);
  check("an event goes to Doing first, saved for that day", tables.event_checks.length === 1 && String(tables.event_checks[0].event_id) === "2"
    && tables.event_checks[0].date === today && tables.event_checks[0].status === "IN_PROGRESS" && await chip() === "doing"
    && (await rows.nth(0).getAttribute("class")).includes("doing"), JSON.stringify(tables.event_checks));
  check("Doing isn't done yet", (await page.locator(".progress-row .mono").innerText()) === "0/3 DONE");
  await lecture.click(); await page.waitForTimeout(600);
  check("then Done (the same row)", tables.event_checks.length === 1 && tables.event_checks[0].status === "COMPLETED"
    && (await rows.nth(0).getAttribute("class")).includes("done") && (await page.locator(".progress-row .mono").innerText()) === "1/3 DONE",
    JSON.stringify(tables.event_checks));
  check("a done event has no ▶", (await rows.nth(0).getByRole("button", { name: /^Focus on/ }).count()) === 0);
  check("the event stays in the calendar", (await page.locator(".timeline .ev", { hasText: "CSE 232 lecture" }).count()) === 1);
  check("tasks aren't in the calendar", (await page.locator(".timeline .ev", { hasText: "Read chapter 4" }).count()) === 0);

  await lecture.click(); await page.waitForTimeout(600);
  check("then back to To do", tables.event_checks.length === 0 && await chip() === "to do" && !(await rows.nth(0).getAttribute("class")).includes("done"));

  await page.getByRole("button", { name: /Study session.*Change status/ }).click(); await page.waitForTimeout(400);
  await page.getByRole("button", { name: /Study session.*Change status/ }).click(); await page.waitForTimeout(600);
  await page.reload(); await page.waitForTimeout(1500);
  check("a status is still there after reloading", (await page.locator(".task-list .task-row", { hasText: "Study session" }).getAttribute("class")).includes("done"));
  tables.event_checks.push({ user_id: USER, event_id: 2, date: today });  // ticked before Doing existed: no status
  await page.reload(); await page.waitForTimeout(1500);
  check("an older tick (no status) shows as Done", (await rows.nth(0).getAttribute("class")).includes("done"));
  check("no page errors (desktop)", errors.length === 0, errors.join("; "));
}

// The focus timer on an event: its ▶, saved with the event, and the minutes on that day's row.
{
  tables.event_checks = [];
  const { page, errors } = await open({ width: 1440, height: 1000 }, true);
  const row = page.locator(".task-list .task-row", { hasText: "CSE 232 lecture" });
  await row.getByRole("button", { name: "Focus on CSE 232 lecture for 25 minutes" }).click();
  check("an event's ▶ starts the focus timer", await page.getByText("Focus: CSE 232 lecture").isVisible());
  await page.clock.fastForward("05:00");
  await page.click("button:has-text('Stop & save')"); await page.waitForTimeout(800);
  check("the time is saved with the event", tables.focus_sessions.length === 1 && String(tables.focus_sessions[0].event_id) === "2"
    && tables.focus_sessions[0].task_id === null && tables.focus_sessions[0].minutes === 5, JSON.stringify(tables.focus_sessions));
  check("and shows on the event's row for today", /5 min focused/.test(await row.innerText()), (await row.innerText()).replace(/\s+/g, " "));
  check("no page errors (focus)", errors.length === 0, errors.join("; "));
}

// Phone: the day card counts events too (Done ones, not Doing), and the day sheet's Tasks tab lists them.
{
  tables.event_checks = [{ user_id: USER, event_id: 1, date: today, status: "COMPLETED" }, { user_id: USER, event_id: 2, date: today, status: "IN_PROGRESS" }];
  const { page, errors } = await open({ width: 390, height: 844 });
  check("the phone's day card counts events with tasks", await page.getByText("1/3 done").isVisible());
  await page.click("text=Open this day");
  await page.getByRole("tab", { name: "Tasks" }).click(); await page.waitForTimeout(300);
  const names = await page.locator(".sheet .task-list .task-name").allInnerTexts();
  check("the day sheet's Tasks tab lists the events", names.includes("CSE 232 lecture") && names.includes("Study session"), names.join(" | "));
  check("no page errors (phone)", errors.length === 0, errors.join("; "));
}

await browser.close();
console.log(results.join("\n"));
process.exit(failures ? 1 : 0);
