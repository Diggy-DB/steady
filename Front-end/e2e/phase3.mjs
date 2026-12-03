// Weekly goals, Plan my week, the focus timer and the weekly review, in a real browser (fake database and AI).
import { chromium } from "playwright";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555";
let results = [], failures = 0;
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch();
const pad = (n) => String(n).padStart(2, "0");
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

async function setup(tables, clock) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await ctx.addInitScript((user) => localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600 + 10 ** 7, user: { id: user, email: "t@example.com", aud: "authenticated" } })), USER);
  const page = await ctx.newPage();
  if (clock) await page.clock.install({ time: clock });
  const errors = []; page.on("pageerror", (e) => errors.push(e.message)); page.on("dialog", (d) => d.accept());
  await fakeSupabase(page, tables, { user: USER, profile: { user_id: USER, first_name: "Delger", timezone: "America/Detroit" } });
  const calls = [];
  await page.route("https://fake-ai.test/**", (route) => {
    const path = new URL(route.request().url()).pathname; calls.push(path);
    const body = path === "/plan-week" ? { suggested: 4, summary: "Suggested 4 block(s) for this week. Review them in Suggestions: nothing changes until you accept.", goals: [], work: [] } : { detail: "x" };
    return route.fulfill({ status: path === "/plan-week" ? 200 : 500, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body) });
  });
  return { page, errors, calls, ctx };
}

// ---- Weekly goals in Settings ----
{
  const tables = { weekly_goals: [] };
  const { page, errors } = await setup(tables);
  await page.goto(SITE + "#/settings"); await page.waitForTimeout(1200);
  await page.fill("#goal-activity", "Gym"); await page.fill("#goal-times", "3"); await page.fill("#goal-minutes", "60");
  await page.click("button:has-text('Add goal')"); await page.waitForTimeout(400);
  check("a goal is added and listed", tables.weekly_goals.length === 1 && tables.weekly_goals[0].times === 3
    && (await page.locator(".goal-list li").innerText()).includes("3× a week · 60 min"), JSON.stringify(tables.weekly_goals));
  await page.fill("#goal-activity", "  "); await page.click("button:has-text('Add goal')");
  check("an empty activity is refused", await page.getByText("Name the activity").isVisible());
  await page.click("button:has-text('Pause')"); await page.waitForTimeout(300);
  check("pause marks it paused", tables.weekly_goals[0].active === false && (await page.locator(".goal-list li.paused").count()) === 1);
  await page.click("button:has-text('Resume')"); await page.waitForTimeout(300);
  check("resume makes it active again", tables.weekly_goals[0].active === true);
  await page.click("button[aria-label='Delete the goal Gym']"); await page.waitForTimeout(300);
  check("delete removes it", tables.weekly_goals.length === 0 && (await page.locator(".goal-list li").count()) === 0);
  check("settings: no page errors", errors.length === 0, errors.join(" | "));
}

// ---- Plan my week, and the Sunday-evening prompt ----
{
  const tables = { weekly_goals: [{ goal_id: 1, user_id: USER, activity: "Gym", times: 3, minutes: 60, days: "any", active: true, created_at: "2026-11-01" }], ai_suggestions: [] };
  const sunday = new Date(2026, 11, 6, 19, 0);  // Sunday Dec 6, 7 PM
  const { page, errors, calls } = await setup(tables, sunday);
  await page.goto(SITE); await page.waitForTimeout(1500);
  check("Sunday evening with goals: the prompt shows", await page.getByText("A new week. Plan your weekly goals?").isVisible());
  await page.click("button:has-text('Plan my week')");
  await page.getByText("Suggested 4 block(s)").waitFor({ timeout: 5000 });
  check("Plan my week calls the server and shows its summary", calls.includes("/plan-week"));
  check("after planning, the prompt is gone", !(await page.getByText("A new week. Plan your weekly goals?").isVisible()));
  await page.reload(); await page.waitForTimeout(1500);
  check("and stays gone this week", !(await page.getByText("A new week. Plan your weekly goals?").isVisible()));
  check("plan: no page errors", errors.length === 0, errors.join(" | "));
}
{
  const tables = { weekly_goals: [{ goal_id: 1, user_id: USER, activity: "Gym", times: 3, minutes: 60, days: "any", active: true }] };
  const { page } = await setup(tables, new Date(2026, 11, 9, 12, 0));  // a Wednesday
  await page.goto(SITE); await page.waitForTimeout(1500);
  check("mid-week: no prompt, but the button is there", !(await page.getByText("A new week").isVisible()) && await page.getByText("Plan my week").isVisible());
}

// ---- The focus timer ----
{
  const start = new Date(2026, 11, 9, 14, 0);
  const tables = { tasks: [{ task_id: 7, user_id: USER, name: "CSE 232 project", description: "About 3 hours of work.", date: iso(start), status: "NOT_STARTED", changeable: true, created_by: "USER" }], focus_sessions: [] };
  const { page, errors } = await setup(tables, start);
  await page.goto(SITE); await page.waitForTimeout(1500);
  await page.click("button[aria-label='Focus on CSE 232 project for 25 minutes']");
  check("▶ starts a 25-minute focus bar", (await page.locator(".focus-time").innerText()) === "25:00" && await page.getByText("Focus: CSE 232 project").isVisible());
  await page.clock.fastForward("05:00");
  await page.reload(); await page.waitForTimeout(1500);
  check("it survives a reload and keeps counting", /^19:5\d|^20:00$/.test(await page.locator(".focus-time").innerText()), await page.locator(".focus-time").innerText());
  await page.click("button:has-text('Stop & save')"); await page.waitForTimeout(600);
  check("Stop & save keeps the minutes so far", tables.focus_sessions.length === 1 && tables.focus_sessions[0].minutes === 5 && tables.focus_sessions[0].task_id === 7, JSON.stringify(tables.focus_sessions));
  check("the task shows its focused time", await page.getByText("⏱ 5 min focused").isVisible());
  await page.click("button[aria-label='Focus on CSE 232 project for 25 minutes']");
  await page.clock.fastForward("25:01"); await page.waitForTimeout(800);
  check("at 0:00 it saves 25 minutes and suggests a break", tables.focus_sessions.length === 2 && tables.focus_sessions[1].minutes === 25
    && await page.getByText("Take a 5-minute break").isVisible(), JSON.stringify(tables.focus_sessions));
  check("the task's total adds up", await page.getByText("⏱ 30 min focused").isVisible());
  await page.click("button[aria-label='Focus on CSE 232 project for 25 minutes']");
  await page.click(".focus-bar button:has-text('Cancel')"); await page.waitForTimeout(300);
  check("Cancel saves nothing", tables.focus_sessions.length === 2 && (await page.locator(".focus-time").count()) === 0);
  check("focus: no page errors", errors.length === 0, errors.join(" | "));
}

// ---- The weekly review ----
{
  const now = new Date(2026, 11, 9, 12, 0);  // Wednesday Dec 9; the week is Mon Dec 7 - Sun Dec 13
  const at = (day, hh) => new Date(2026, 11, day, hh, 0).toISOString();
  const ev = (id, name, day, s, e) => ({ event_id: id, user_id: USER, name, start_date: `2026-12-${pad(day)}`, start_time: s, end_date: `2026-12-${pad(day)}`, end_time: e, recurrence_rule: null, changeable: true });
  const tables = {
    calendar_events: [ev(1, "CSE 232 lecture", 7, "10:00:00", "11:20:00"), ev(2, "CSE 232 project work", 8, "13:00:00", "15:00:00"), ev(3, "Gym", 9, "18:00:00", "19:00:00"), ev(4, "Old thing", 1, "09:00:00", "10:00:00")],
    tasks: [{ task_id: 1, user_id: USER, name: "HW 3", date: "2026-12-08", status: "COMPLETED" }, { task_id: 2, user_id: USER, name: "Lab report", date: "2026-12-11", status: "NOT_STARTED" }],
    focus_sessions: [{ session_id: 1, user_id: USER, task_id: 2, label: "Lab report", started_at: at(8, 15), minutes: 50 }, { session_id: 2, user_id: USER, task_id: 1, label: "HW 3", started_at: at(9, 9), minutes: 25 }],
    journals: [{ journal_id: 1, user_id: USER, date: "2026-12-07" }, { journal_id: 2, user_id: USER, date: "2026-12-09" }],
    ai_suggestions: [{ suggestion_id: 1, user_id: USER, status: "ACCEPTED", created_at: at(8, 10) }, { suggestion_id: 2, user_id: USER, status: "DECLINED", created_at: at(8, 11) }, { suggestion_id: 3, user_id: USER, status: "ACCEPTED", created_at: at(1, 11) }],
  };
  const { page, errors } = await setup(tables, now);
  await page.goto(SITE); await page.waitForTimeout(1200);
  await page.click("a[aria-label='Weekly review']"); await page.waitForTimeout(1200);
  const tiles = (await page.locator(".stat-tile").allInnerTexts()).map((t) => t.replace(/\s+/g, " "));
  check("tasks done tile", tiles[0].includes("1 / 2") && tiles[0].includes("50%"), tiles[0]);
  check("focus time tile (this week only)", tiles[1].includes("1 h 15 min") && tiles[1].includes("Lab report"), tiles[1]);
  check("journal tile with 7 day dots", tiles[2].includes("2 / 7 days") && (await page.locator(".dot").count()) === 7 && (await page.locator(".dot.on").count()) === 2, tiles[2]);
  check("AI suggestions tile (this week only)", tiles[3].includes("1 accepted") && tiles[3].includes("1 declined"), tiles[3]);
  const bars = (await page.locator(".hbars li").allInnerTexts()).map((t) => t.replace(/\s+/g, " "));
  check("time by course groups CSE 232's events, longest first", bars[0].startsWith("CSE 232") && bars[0].includes("3 h 20 min") && bars[1].startsWith("Gym") && !bars.join().includes("Old thing"), JSON.stringify(bars));
  const days = await page.locator(".vbar-col").evaluateAll((cols) => cols.map((c) => c.getAttribute("aria-label")));
  check("focus by day: 7 labelled bars", days.length === 7 && days[1] === "Tue: 50 min" && days[2] === "Wed: 25 min", JSON.stringify(days));
  check("this week: Next is disabled", await page.locator("button[aria-label='Next week']").isDisabled());
  await page.click("button[aria-label='Previous week']"); await page.waitForTimeout(800);
  check("Previous week shows that week", (await page.locator(".week-label").innerText()) === "Nov 30 – Dec 6"
    && (await page.locator(".hbars li").allInnerTexts()).join().includes("Old thing"), await page.locator(".week-label").innerText());
  if (process.argv[3]) await page.screenshot({ path: process.argv[3], fullPage: true });
  check("review: no page errors", errors.length === 0, errors.join(" | "));
}
console.log(results.join("\n")); console.log(failures ? `\n${failures} failed` : "\nAll checks passed");
await browser.close(); process.exit(failures ? 1 : 0);
