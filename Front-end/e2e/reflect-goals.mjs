// Goals and reflections, in a real browser against a fake database. Goals: the dialog opens every time the app is
// opened (and after 30+ minutes away), asks for a new week's, month's and year's goal on its first day, and every goal
// can be changed; the strip on Home shows the nearest one. Reflections: marking a task or an event Done asks three
// questions once, saved with it; a done item's 💡 asks later or opens the answers again. Before the migration (no
// such tables), neither shows. The browser runs in Detroit time, at fixed moments.
import { chromium } from "playwright";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555";
const MONDAY = "2026-12-28T09:00:00-05:00"; // the first day of a week
const NEW_YEAR = "2027-01-01T09:00:00-05:00"; // a Friday: a new year and month, the same week
let failures = 0;
const results = [];
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch();

function freshTables({ goals = true } = {}) {
  return {
    calendar_events: [{ event_id: 1, user_id: USER, name: "Cook lunch", start_date: "2026-12-28", start_time: "12:30:00", end_date: "2026-12-28",
      end_time: "13:00:00", recurrence_rule: null, changeable: true, created_by: "USER" }],
    tasks: [{ task_id: 5, user_id: USER, name: "Read chapter 4", description: "", date: "2026-12-28", status: "NOT_STARTED", changeable: true, created_by: "USER" }],
    journals: [], ai_suggestions: [], event_checks: [], focus_sessions: [], reflections: [],
    goals: goals ? [
      { goal_id: 1, user_id: USER, horizon: "FIFTEEN_YEARS", starts_on: "2026-12-25", goal: "Lead a team that builds tools for students" },
      { goal_id: 2, user_id: USER, horizon: "YEAR", starts_on: "2026-01-01", goal: "Land a summer internship" },
      { goal_id: 3, user_id: USER, horizon: "MONTH", starts_on: "2026-12-01", goal: "Rest and read three books" },
      { goal_id: 4, user_id: USER, horizon: "WEEK", starts_on: "2026-12-21", goal: "Finish two internship applications" },
    ] : [],
  };
}

async function open(tables, { viewport = { width: 1440, height: 1000 }, time = MONDAY } = {}) {
  const ctx = await browser.newContext({ viewport, timezoneId: "America/Detroit" });
  await ctx.addInitScript((user) => localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer", expires_in: 3600, expires_at: 4102444800, user: { id: user, email: "t@example.com", aud: "authenticated" } })), USER);
  const page = await ctx.newPage();
  await page.clock.install({ time: new Date(time) });
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await fakeSupabase(page, tables, { user: USER, profile: { user_id: USER, first_name: "Delger", timezone: "America/Detroit" } });
  await page.route("https://fake-ai.test/**", (r) => r.fulfill({ status: 500, body: "{}", headers: { "access-control-allow-origin": "*" } }));
  await page.goto(SITE); await page.waitForTimeout(1500);
  return { page, errors, ctx };
}
const visibility = (page, state) => page.evaluate((s) => {
  Object.defineProperty(document, "visibilityState", { value: s, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}, state);
const texts = (locator) => locator.evaluateAll((els) => els.map((e) => e.textContent.trim()));

// ---- Goals: Monday, a new week ----
const tables = freshTables();
const { page, errors } = await open(tables);
{
  const dialog = page.getByRole("dialog", { name: "A new week!" });
  check("opening the app shows the goals, and asks for the new week's on Monday", await dialog.isVisible());
  check("biggest first: 15 years, this year, this month, this week",
    (await texts(dialog.locator(".goal-card .tag"))).join(" | ") === "In 15 years | This year | This month | This week");
  check("each with its period", (await texts(dialog.locator(".goal-when"))).join(" | ") === "By 2041 | 2026 | December | Dec 28 – Jan 3",
    (await texts(dialog.locator(".goal-when"))).join(" | "));
  check("the goals already set are there to read", (await texts(dialog.locator(".goal-text"))).join(" | ")
    === "Lead a team that builds tools for students | Land a summer internship | Rest and read three books");
  const week = dialog.getByLabel("What's your goal for this week?", { exact: true });
  check("it starts in the new week's goal", await week.evaluate((el) => el === document.activeElement));
  check("with last week's goal as a reminder", (await dialog.locator(".goal-card").nth(3).innerText()).includes("Your last one (Dec 21 – 27): Finish two internship applications"));
  check("nothing typed yet: the button says you've read them", (await dialog.locator('button[type="submit"]').innerText()).trim() === "I've read my goals");
  await week.fill("Plan January and rest");
  check("something typed: it saves", (await dialog.locator('button[type="submit"]').innerText()).trim() === "Save my goals");
  await dialog.locator('button[type="submit"]').click(); await page.waitForTimeout(600);
  const saved = tables.goals.find((g) => g.horizon === "WEEK" && g.starts_on === "2026-12-28");
  check("the new week's goal is saved for this week (Monday)", saved?.goal === "Plan January and rest" && tables.goals.length === 5, JSON.stringify(saved));
  check("and the dialog closes", (await page.getByRole("dialog").count()) === 0);
  const strip = page.locator(".goal-strip");
  check("Home shows this week's goal", (await strip.locator(".tag").textContent()) === "This week"
    && (await strip.locator("strong").textContent()) === "Plan January and rest", await strip.innerText());

  await strip.getByRole("button", { name: "All goals" }).click(); await page.waitForTimeout(300);
  const all = page.getByRole("dialog", { name: "Your goals" });
  check("All goals opens them again", await all.isVisible() && (await all.locator(".goal-text").count()) === 4);
  await all.getByRole("button", { name: "Change your goal for this month" }).click();
  const month = all.getByLabel("What's your goal for December?", { exact: true });
  check("a goal can be changed", (await month.inputValue()) === "Rest and read three books" && await month.evaluate((el) => el === document.activeElement),
    `${await month.inputValue()} | focused: ${await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName)}`);
  await month.fill("Rest, and read three books");
  await all.getByRole("button", { name: "Save my goals" }).click(); await page.waitForTimeout(600);
  check("the change is saved in the same row", tables.goals.length === 5 && tables.goals.find((g) => g.goal_id === 3)?.goal === "Rest, and read three books");

  await page.reload(); await page.waitForTimeout(1500);
  const again = page.getByRole("dialog", { name: "Your goals" });
  check("opening the app again shows them again, all set", await again.isVisible() && (await again.locator("textarea").count()) === 0);
  await again.getByRole("button", { name: "I've read my goals" }).click(); await page.waitForTimeout(300);
  check("reading them changes nothing", (await page.getByRole("dialog").count()) === 0 && tables.goals.length === 5);

  await visibility(page, "hidden"); await page.clock.fastForward("05:00"); await visibility(page, "visible"); await page.waitForTimeout(500);
  check("a few minutes away doesn't ask again", (await page.getByRole("dialog").count()) === 0);
  await visibility(page, "hidden"); await page.clock.fastForward("31:00"); await visibility(page, "visible"); await page.waitForTimeout(800);
  check("coming back after half an hour counts as opening it", await page.getByRole("dialog", { name: "Your goals" }).isVisible());
  await page.keyboard.press("Escape"); await page.waitForTimeout(300);
  check("Escape closes it", (await page.getByRole("dialog").count()) === 0);
}

// ---- Reflections ----
{
  const rows = page.locator(".task-list .task-row");
  const taskRow = rows.filter({ hasText: "Read chapter 4" });
  const task = page.getByRole("button", { name: /Read chapter 4: .*Change status/ });
  await task.click(); await page.waitForTimeout(400);
  check("Doing doesn't ask anything", (await page.getByRole("dialog").count()) === 0);
  await task.click(); await page.waitForTimeout(400);
  const ask = page.getByRole("dialog", { name: "Nice work!" });
  check("marking a task Done asks the three questions", await ask.isVisible() && (await ask.locator(".reflect-item").innerText()).includes("Read chapter 4")
    && await ask.getByLabel("What did you enjoy from this?", { exact: true }).isVisible() && await ask.getByLabel("What did you learn from this?", { exact: true }).isVisible()
    && await ask.getByLabel("How will this help your future goal?", { exact: true }).isVisible());
  check("the task is Done already", tables.tasks[0].status === "COMPLETED");
  check("the goals it could help with are under the third question", (await ask.innerText()).includes("this week: “Plan January and rest”")
    && (await ask.innerText()).includes("in 15 years: “Lead a team that builds tools for students”"));
  await ask.getByLabel("What did you enjoy from this?", { exact: true }).fill("The plot twist in chapter 4");
  await ask.getByLabel("What did you learn from this?", { exact: true }).fill("How foreshadowing works");
  await ask.getByLabel("How will this help your future goal?", { exact: true }).fill("Better essays this semester");
  await ask.getByRole("button", { name: "Save reflection" }).click(); await page.waitForTimeout(600);
  const r = tables.reflections[0];
  check("the answers are saved with the task and its day", tables.reflections.length === 1 && String(r.task_id) === "5" && !("event_id" in r)
    && r.date === "2026-12-28" && r.name === "Read chapter 4" && r.enjoyed === "The plot twist in chapter 4"
    && r.learned === "How foreshadowing works" && r.future === "Better essays this semester", JSON.stringify(r));
  check("the row shows what they enjoyed", (await taskRow.innerText()).includes("Enjoyed: The plot twist in chapter 4"));
  await taskRow.getByRole("button", { name: "Your reflection on Read chapter 4" }).click(); await page.waitForTimeout(300);
  const mine = page.getByRole("dialog", { name: "Your reflection" });
  check("its 💡 opens the answers", (await mine.getByLabel("What did you learn from this?", { exact: true }).inputValue()) === "How foreshadowing works");
  await mine.getByLabel("What did you learn from this?", { exact: true }).fill("How foreshadowing sets up a twist");
  await mine.getByRole("button", { name: "Save", exact: true }).click(); await page.waitForTimeout(600);
  check("and changes them in the same row", tables.reflections.length === 1 && tables.reflections[0].learned === "How foreshadowing sets up a twist");

  await task.click(); await page.waitForTimeout(300); await task.click(); await page.waitForTimeout(300); await task.click(); await page.waitForTimeout(400);
  check("Done again later doesn't ask again", tables.tasks[0].status === "COMPLETED" && (await page.getByRole("dialog").count()) === 0);

  const lunch = page.getByRole("button", { name: /Cook lunch.*Change status/ });
  await lunch.click(); await page.waitForTimeout(300); await lunch.click(); await page.waitForTimeout(400);
  check("marking an event Done asks too", await page.getByRole("dialog", { name: "Nice work!" }).isVisible());
  await page.getByRole("button", { name: "Skip" }).click(); await page.waitForTimeout(300);
  check("Skip saves nothing", tables.reflections.length === 1 && (await page.getByRole("dialog").count()) === 0);
  const lunchRow = rows.filter({ hasText: "Cook lunch" });
  await lunchRow.getByRole("button", { name: "Reflect on Cook lunch" }).click(); await page.waitForTimeout(300);
  await page.getByLabel("What did you enjoy from this?", { exact: true }).fill("Trying a new recipe");
  await page.getByRole("button", { name: "Save reflection" }).click(); await page.waitForTimeout(600);
  const ev = tables.reflections.find((x) => String(x.event_id) === "1");
  check("a skipped one can be answered later from its 💡, saved with the event and the day", ev?.date === "2026-12-28" && ev.enjoyed === "Trying a new recipe"
    && ev.learned === "" && !("task_id" in ev), JSON.stringify(ev));
  await lunchRow.getByRole("button", { name: "Your reflection on Cook lunch" }).click(); await page.waitForTimeout(300);
  await page.getByLabel("What did you enjoy from this?", { exact: true }).fill("");
  await page.getByRole("button", { name: "Save", exact: true }).click(); await page.waitForTimeout(600);
  check("emptying every answer deletes it", tables.reflections.length === 1 && await lunchRow.getByRole("button", { name: "Reflect on Cook lunch" }).isVisible());
  check("no page errors", errors.length === 0, errors.join("; "));
}

// ---- New year's day: a new year and month, still the same week ----
{
  const t = freshTables();
  t.goals.push({ goal_id: 5, user_id: USER, horizon: "WEEK", starts_on: "2026-12-28", goal: "Plan January and rest" });
  const { page: p, errors: e } = await open(t, { time: NEW_YEAR });
  const dialog = p.getByRole("dialog", { name: "Happy new year!" });
  check("on Jan 1 it greets the new year", await dialog.isVisible());
  check("and asks for the year's and the month's goals", (await dialog.locator("textarea").count()) === 2
    && await dialog.getByLabel("What's your goal for 2027?", { exact: true }).isVisible() && await dialog.getByLabel("What's your goal for January?", { exact: true }).isVisible());
  check("saying what they're for", (await dialog.locator(".lede").innerText()).includes("Set your goal for 2027 and January"));
  check("with last year's as a reminder", (await dialog.locator(".goal-card").nth(1).innerText()).includes("Your last one (2026): Land a summer internship"));
  check("this week's goal still counts (the week began Monday)", (await texts(dialog.locator(".goal-text"))).includes("Plan January and rest"));
  await dialog.getByLabel("What's your goal for 2027?", { exact: true }).fill("Get the internship and do great at it");
  await dialog.getByRole("button", { name: "Save my goals" }).click(); await p.waitForTimeout(600);
  check("only what was typed is saved (January waits for next time)", t.goals.some((g) => g.horizon === "YEAR" && g.starts_on === "2027-01-01"
    && g.goal === "Get the internship and do great at it") && !t.goals.some((g) => g.horizon === "MONTH" && g.starts_on === "2027-01-01"));
  check("no page errors (new year)", e.length === 0, e.join("; "));
}

// ---- A new account: nothing set yet ----
{
  const t = freshTables({ goals: false });
  const { page: p } = await open(t);
  const dialog = p.getByRole("dialog", { name: "Set your goals" });
  check("a new account is asked for all four", await dialog.isVisible() && (await dialog.locator("textarea").count()) === 4
    && await dialog.getByLabel("Where do you want to be in 15 years?", { exact: true }).isVisible());
  check("and can come back to it later", (await dialog.locator('button[type="submit"]').innerText()).trim() === "Later");
  await dialog.locator('button[type="submit"]').click(); await p.waitForTimeout(300);
  check("Home then invites them to set goals", (await p.locator(".goal-strip").innerText()).includes("Set your goals") && t.goals.length === 0);
}

// ---- Before the migration: no goals table, no reflections table ----
{
  const t = freshTables();
  delete t.goals; delete t.reflections;
  const { page: p, errors: e } = await open(t);
  check("no goals table: no dialog and no strip", (await p.getByRole("dialog").count()) === 0 && (await p.locator(".goal-strip").count()) === 0);
  const task = p.getByRole("button", { name: /Read chapter 4: .*Change status/ });
  await task.click(); await p.waitForTimeout(300); await task.click(); await p.waitForTimeout(400);
  check("no reflections table: Done just marks it done", t.tasks[0].status === "COMPLETED" && (await p.getByRole("dialog").count()) === 0
    && (await p.getByRole("button", { name: /Reflect on/ }).count()) === 0);
  check("no page errors (before the migration)", e.length === 0, e.join("; "));
}

// ---- Phone ----
{
  const t = freshTables();
  const { page: p, errors: e } = await open(t, { viewport: { width: 390, height: 844 } });
  const dialog = p.getByRole("dialog", { name: "A new week!" });
  const box = await dialog.boundingBox();
  check("the goals fit on a phone", box && box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
  await dialog.getByRole("button", { name: "I've read my goals" }).click(); await p.waitForTimeout(300);
  await p.getByRole("button", { name: "Open this day →" }).click(); await p.waitForTimeout(500);
  await p.getByRole("tab", { name: "Tasks" }).click(); await p.waitForTimeout(300);
  const task = p.getByRole("button", { name: /Read chapter 4: .*Change status/ });
  await task.click(); await p.waitForTimeout(300); await task.click(); await p.waitForTimeout(400);
  const ask = p.getByRole("dialog", { name: "Nice work!" });
  check("on a phone, the questions open over the day", await ask.isVisible());
  await ask.getByLabel("What did you enjoy from this?", { exact: true }).fill("Reading on the bus");
  await ask.getByRole("button", { name: "Save reflection" }).click(); await p.waitForTimeout(600);
  check("and are saved", t.reflections.length === 1 && t.reflections[0].enjoyed === "Reading on the bus");
  check("no page errors (phone)", e.length === 0, e.join("; "));
}

await browser.close();
console.log(results.join("\n"));
process.exit(failures ? 1 : 0);
