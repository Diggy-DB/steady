// Repeating events with a last day ("repeat until"), in a real browser against a fake database: adding a weekly event,
// changing a series' last day (its skipped days kept), turning a one-off event into a weekly one, a fixed
// commitment with a last day in Settings, and a nightly event that runs past midnight.
import { chromium } from "playwright";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555";
const pad = (n) => String(n).padStart(2, "0");
const iso = (x) => `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
const plus = (days) => { const x = new Date(); x.setDate(x.getDate() + days); return iso(x); };
const today = plus(0);
const CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const todayDay = new Date().getDay();
const otherDay = (todayDay + 2) % 7;
const byDay = (days) => [1, 2, 3, 4, 5, 6, 0].filter((d) => days.includes(d)).map((d) => CODES[d]).join(",");
const tables = {
  calendar_events: [
    { event_id: 1, user_id: USER, name: "Study session", start_date: today, start_time: "13:00:00", end_date: today, end_time: "15:00:00", recurrence_rule: null, changeable: true, created_by: "USER" },
    { event_id: 2, user_id: USER, name: "CSE 232 lecture", start_date: today, start_time: "10:00:00", end_date: today, end_time: "11:20:00", recurrence_rule: `FREQ=WEEKLY;BYDAY=${CODES[todayDay]};X-SKIP=20991231`, changeable: false, created_by: "USER" },
  ],
  tasks: [], journals: [], ai_suggestions: [], event_checks: [],
};
let failures = 0;
const results = [];
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
await ctx.addInitScript((user) => localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user, email: "t@example.com", aud: "authenticated" } })), USER);
const page = await ctx.newPage();
const errors = []; page.on("pageerror", (e) => errors.push(e.message));
await fakeSupabase(page, tables, { user: USER, profile: { user_id: USER, first_name: "Delger", timezone: "America/Detroit" } });
await page.route("https://fake-ai.test/**", (r) => r.fulfill({ status: 500, body: "{}", headers: { "access-control-allow-origin": "*" } }));
await page.goto(SITE); await page.waitForTimeout(1500);
const ev = (name) => page.locator(".timeline .ev", { hasText: name }).first();
const modal = page.locator(".modal");
const row = (id) => tables.calendar_events.find((e) => e.event_id === id);

// 1. "+ Event", repeating every week until a last day.
await page.locator("button.btn.small", { hasText: /^\s*Event\s*$/ }).click();
await modal.getByLabel("Event name").fill("Gym");
await modal.locator("input[type=time] >> nth=0").fill("07:00");
await modal.locator("input[type=time] >> nth=1").fill("08:00");
check("no repeat options until 'Repeat every week' is ticked", (await modal.getByLabel("Until (optional)").count()) === 0);
await modal.getByLabel("Repeat every week").check();
check("the day it's added on is picked already", (await modal.getByRole("button", { name: NAMES[todayDay], exact: true }).getAttribute("aria-pressed")) === "true");
await modal.getByRole("button", { name: NAMES[otherDay], exact: true }).click();
await modal.getByLabel("Until (optional)").fill(plus(-1));
await modal.getByRole("button", { name: "Add event" }).click();
check("a last day before the first day is refused", (await modal.getByRole("alert").innerText()).includes("can't end before") && tables.calendar_events.length === 2);
await modal.getByLabel("Until (optional)").fill(plus(21));
await modal.getByRole("button", { name: "Add event" }).click(); await page.waitForTimeout(800);
const gym = tables.calendar_events.find((e) => e.name === "Gym");
check("saved as weekly on both days until the last day", gym?.recurrence_rule === `FREQ=WEEKLY;BYDAY=${byDay([todayDay, otherDay])};UNTIL=${plus(21).replaceAll("-", "")}`
  && gym.start_date === today, JSON.stringify(gym));
check("and shown on the calendar right away", (await ev("Gym").count()) === 1);

// 2. A series: a new last day, then none; its skipped days stay.
await ev("CSE 232 lecture").click();
await modal.getByRole("button", { name: "Edit every week" }).click();
check("a series has no 'Repeat every week' box (it stays a series)", (await modal.getByLabel("Repeat every week").count()) === 0);
check("its day is picked", (await modal.getByRole("button", { name: NAMES[todayDay], exact: true }).getAttribute("aria-pressed")) === "true");
await modal.getByLabel("Until (optional)").fill(plus(14));
await modal.getByRole("button", { name: "Save" }).click(); await page.waitForTimeout(800);
check("a series gets a last day and keeps its skipped days", row(2).recurrence_rule === `FREQ=WEEKLY;BYDAY=${CODES[todayDay]};UNTIL=${plus(14).replaceAll("-", "")};X-SKIP=20991231`
  && row(2).start_date === today, row(2).recurrence_rule);
await ev("CSE 232 lecture").click();
check("its details say until when", /until/.test(await modal.innerText()));
await modal.getByRole("button", { name: "Edit every week" }).click();
check("the form shows the last day", (await modal.getByLabel("Until (optional)").inputValue()) === plus(14));
await modal.getByLabel("Until (optional)").fill(plus(-7));
await modal.getByRole("button", { name: "Save" }).click(); await page.waitForTimeout(800);
check("a series can't end before its first day (it says to delete it instead)", /delete it instead/.test(await modal.getByRole("alert").innerText())
  && row(2).recurrence_rule.includes(plus(14).replaceAll("-", "")), row(2).recurrence_rule);
await modal.getByLabel("Until (optional)").fill("");
await modal.getByRole("button", { name: "Save" }).click(); await page.waitForTimeout(800);
check("emptying it repeats with no end again", row(2).recurrence_rule === `FREQ=WEEKLY;BYDAY=${CODES[todayDay]};X-SKIP=20991231`, row(2).recurrence_rule);

// 3. A one-off event becomes weekly.
await ev("Study session").click();
await modal.getByRole("button", { name: "Edit", exact: true }).click();
await modal.getByLabel("Repeat every week").check();
await modal.getByRole("button", { name: "Save" }).click(); await page.waitForTimeout(800);
check("a one-off event can start repeating every week", row(1).recurrence_rule === `FREQ=WEEKLY;BYDAY=${CODES[todayDay]}` && row(1).start_date === today, JSON.stringify(row(1)));

// 4. Settings: a fixed commitment with a last day.
await page.goto(`${SITE}#/settings`); await page.waitForTimeout(1500);
const card = page.locator(".with-header", { has: page.getByRole("heading", { name: "Hard constraints" }) });
await card.getByRole("button", { name: "Add" }).click();
await card.getByLabel("Name").fill("Work shift");
await card.getByRole("button", { name: "Mon", exact: true }).click();
await card.getByLabel("Until (optional)").fill("2099-05-01");
await card.getByRole("button", { name: "Add commitment" }).click(); await page.waitForTimeout(800);
const shift = tables.calendar_events.find((e) => e.name === "Work shift");
check("a commitment is saved with its last day", shift?.recurrence_rule === "FREQ=WEEKLY;BYDAY=MO;UNTIL=20990501" && shift.changeable === false, JSON.stringify(shift));
check("and listed with it", /until May 1/.test(await card.innerText()), (await card.innerText()).replace(/\s+/g, " ").slice(0, 200));

// 5. A repeating event that runs past midnight (sleep, imported from a schedule): every night ends the next morning.
tables.calendar_events.push({ event_id: 9, user_id: USER, name: "Sleep", start_date: plus(-1), start_time: "23:30:00", end_date: today,
  end_time: "07:30:00", recurrence_rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU", changeable: true, created_by: "AI" });
await page.goto(SITE); await page.waitForTimeout(1500);
const sleeps = await page.locator(".timeline .ev", { hasText: "Sleep" }).evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
check("today shows last night's sleep ending and tonight's starting", sleeps.length === 2
  && sleeps.includes(`Sleep, 11:30 PM ${NAMES[(todayDay + 6) % 7]} – 7:30 AM`) && sleeps.includes(`Sleep, 11:30 PM – 7:30 AM ${NAMES[(todayDay + 1) % 7]}`), sleeps.join(" | "));
const sleepRows = page.locator(".task-list .task-row", { hasText: "Sleep" });
check("and lists it once in the to-do list, for tonight", (await sleepRows.count()) === 1 && /11:30 PM – 7:30 AM/.test(await sleepRows.first().innerText()),
  (await sleepRows.allInnerTexts()).join(" | ").replace(/\s+/g, " "));
check("no page errors", errors.length === 0, errors.join("; "));

await browser.close();
console.log(results.join("\n"));
process.exit(failures ? 1 : 0);
