// Editing events in a real browser against a fake database.
import { chromium } from "playwright";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555";
const pad = (n) => String(n).padStart(2, "0");
const d = new Date(); const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const t2 = new Date(d); t2.setDate(t2.getDate() + 1); const tomorrow = `${t2.getFullYear()}-${pad(t2.getMonth() + 1)}-${pad(t2.getDate())}`;
const monday = new Date(d); monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7)); const mon = `${monday.getFullYear()}-${pad(monday.getMonth() + 1)}-${pad(monday.getDate())}`;
const day3 = ["SU","MO","TU","WE","TH","FR","SA"][d.getDay()];
const tables = { calendar_events: [
  { event_id: 1, user_id: USER, name: "Study session", start_date: today, start_time: "13:00:00", end_date: today, end_time: "15:00:00", recurrence_rule: null, changeable: true, created_by: "USER" },
  { event_id: 2, user_id: USER, name: "CSE 232 lecture", start_date: mon, start_time: "10:00:00", end_date: mon, end_time: "11:20:00", recurrence_rule: `FREQ=WEEKLY;BYDAY=${day3}`, changeable: false, created_by: "USER" },
  { event_id: 3, user_id: USER, name: "Dentist", start_date: today, start_time: "16:00:00", end_date: today, end_time: "17:00:00", recurrence_rule: null, changeable: false, created_by: "USER", import_id: 7, external_id: "x" },
], tasks: [], journals: [], ai_suggestions: [] };
let results = [], failures = 0;
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
await ctx.addInitScript((user) => localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user, email: "t@example.com", aud: "authenticated" } })), USER);
const page = await ctx.newPage();
const errors = []; page.on("pageerror", (e) => errors.push(e.message)); page.on("dialog", (dg) => dg.accept());
await fakeSupabase(page, tables, { user: USER, profile: { user_id: USER, first_name: "Delger", timezone: "America/Detroit" } });
await page.route("https://fake-ai.test/**", (r) => r.fulfill({ status: 500, body: "{}", headers: { "access-control-allow-origin": "*" } }));
await page.goto(SITE); await page.waitForTimeout(1500);
const ev = (name) => page.locator(".timeline .ev", { hasText: name }).first();

await ev("Study session").click();
await page.click("text=Edit");
await page.fill("input[type=time] >> nth=0", "18:30");
await page.fill("input[type=time] >> nth=1", "20:00");
await page.click("button:has-text('Save')");
await page.waitForTimeout(800);
const e1 = tables.calendar_events.find((e) => e.event_id === 1);
check("a one-off event's new times are saved", e1.start_time === "18:30" && e1.end_time === "20:00" && e1.end_date === today, JSON.stringify(e1));
check("the dialog closes and the schedule shows the new time", (await page.locator(".modal").count()) === 0
  && /6:30 PM – 8:00 PM/.test(await ev("Study session").getAttribute("aria-label")), await ev("Study session").getAttribute("aria-label"));

await ev("Study session").click(); await page.click("text=Edit");
await page.fill("input[type=time] >> nth=0", "23:00"); await page.fill("input[type=time] >> nth=1", "01:00");
check("an end before the start says it ends the next day", await page.getByText("Ends the next day, at 1:00 AM").isVisible());
await page.fill("input[type=date]", tomorrow);
await page.click("button:has-text('Save')"); await page.waitForTimeout(800);
check("moved to tomorrow, overnight: ends the day after", e1.start_date === tomorrow && e1.end_date !== tomorrow && e1.end_time === "01:00", JSON.stringify(e1));

await ev("CSE 232 lecture").click();
check("a repeating class offers 'Edit every week'", await page.getByText("Edit every week").isVisible());
await page.click("text=Edit every week");
check("its form has no day field (it's a series)", (await page.getByLabel("Day", { exact: true }).count()) === 0);
await page.fill("input[type=time] >> nth=0", "10:20"); await page.fill("input[type=time] >> nth=1", "11:40");
await page.fill(".modal input:not([type])", "CSE 232 lecture (Wells Hall)");
await page.click("button:has-text('Save')"); await page.waitForTimeout(800);
const e2 = tables.calendar_events.find((e) => e.event_id === 2);
check("the series keeps its first day and rule, with the new name and times", e2.start_date === mon && e2.recurrence_rule.startsWith("FREQ=WEEKLY")
  && e2.start_time === "10:20" && e2.name === "CSE 232 lecture (Wells Hall)" && e2.changeable === false, JSON.stringify(e2));

await ev("Dentist").click();
check("an imported event has no Edit or Delete", (await page.locator(".modal button", { hasText: /Edit|Delete/ }).count()) === 0);
await page.keyboard.press("Escape");

await ev("CSE 232").click(); await page.click("text=Edit every week");
await page.fill(".modal input:not([type])", "  ");
await page.click("button:has-text('Save')");
check("an empty name is refused with a message", await page.getByText("Give the event a name.").isVisible());
check("no page errors", errors.length === 0, errors.join(" | "));
console.log(results.join("\n")); console.log(failures ? `\n${failures} failed` : "\nAll checks passed");
await browser.close(); process.exit(failures ? 1 : 0);
