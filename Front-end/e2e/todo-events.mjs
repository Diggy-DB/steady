// Calendar events in the to-do list, in a real browser against a fake database: each day's events show in its to-do
// list and can be ticked off there (one day at a time), while staying in the calendar; tasks stay out of the calendar.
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
  journals: [], ai_suggestions: [], event_checks: [],
};
let failures = 0;
const results = [];
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch();

async function open(viewport) {
  const ctx = await browser.newContext({ viewport });
  await ctx.addInitScript((user) => localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user, email: "t@example.com", aud: "authenticated" } })), USER);
  const page = await ctx.newPage();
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

  await page.getByRole("button", { name: /CSE 232 lecture.*Change status/ }).click(); await page.waitForTimeout(600);
  check("ticking an event off saves it for that day", tables.event_checks.length === 1 && String(tables.event_checks[0].event_id) === "2"
    && tables.event_checks[0].date === today, JSON.stringify(tables.event_checks));
  check("and shows it done", (await rows.nth(0).getAttribute("class")).includes("done") && (await page.locator(".progress-row .mono").innerText()) === "1/3 DONE");
  check("the event stays in the calendar", (await page.locator(".timeline .ev", { hasText: "CSE 232 lecture" }).count()) === 1);
  check("tasks aren't in the calendar", (await page.locator(".timeline .ev", { hasText: "Read chapter 4" }).count()) === 0);

  await page.getByRole("button", { name: /CSE 232 lecture.*Change status/ }).click(); await page.waitForTimeout(600);
  check("ticking it again unticks it", tables.event_checks.length === 0 && !(await rows.nth(0).getAttribute("class")).includes("done"));

  await page.getByRole("button", { name: /Study session.*Change status/ }).click(); await page.waitForTimeout(600);
  await page.reload(); await page.waitForTimeout(1500);
  check("a tick is still there after reloading", (await page.locator(".task-list .task-row", { hasText: "Study session" }).getAttribute("class")).includes("done"));
  check("no page errors (desktop)", errors.length === 0, errors.join("; "));
}

// Phone: the day card counts events too, and the day sheet's Tasks tab lists them.
{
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
