// Settings › Your data: download everything, and delete the account, in a real browser (fake database and AI).
import { chromium } from "playwright";
import fs from "node:fs";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555";
let results = [], failures = 0;
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch();
async function setup(tables, aiOk = true) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 }, acceptDownloads: true });
  await ctx.addInitScript((user) => localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user, email: "t@example.com", aud: "authenticated" } })), USER);
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await fakeSupabase(page, tables, { user: USER, profile: { user_id: USER, first_name: "Delger", timezone: "America/Detroit" } });
  const calls = [];
  await page.route("https://fake-ai.test/**", (route) => {
    const req = route.request(); const path = new URL(req.url()).pathname; calls.push(`${req.method()} ${path}`);
    const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (path === "/memories" && req.method() === "GET") return route.fulfill({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify([{ id: "m1", memory: "Prefers studying at night" }]) });
    if (path === "/memories" && req.method() === "DELETE") return aiOk
      ? route.fulfill({ status: 200, contentType: "application/json", headers: cors, body: '{"forgotten": 1}' })
      : route.fulfill({ status: 502, contentType: "application/json", headers: cors, body: '{"detail": "The AI model isn\'t available right now"}' });
    return route.fulfill({ status: 500, contentType: "application/json", headers: cors, body: '{"detail":"x"}' });
  });
  return { page, errors, calls };
}
{
  const tables = {
    calendar_events: [{ event_id: 1, user_id: USER, name: "Gym", start_date: "2026-12-09", start_time: "18:00:00", end_date: "2026-12-09", end_time: "19:00:00", recurrence_rule: null, changeable: true }],
    activity_log: Array.from({ length: 2500 }, (_, i) => ({ log_id: i + 1, user_id: USER, action: "X" })),
    calendar_imports: [{ import_id: 1, user_id: USER, name: "Google", url: "https://calendar.google.com/secret-xyz/basic.ics", last_synced_at: null, last_error: null, created_at: "2026-11-18" }],
    chat_conversations: [{ conversation_id: 1, user_id: USER, title: "Plan my week" }],
    study_groups: [{ group_id: 1, name: "CSE 232 crew", invite_code: "abcdef123456", created_at: "2026-12-01" }],
    group_members: [{ group_id: 1, user_id: USER, display_name: "Delger", role: "owner", share_busy: true },
      { group_id: 1, user_id: "someone-else", display_name: "Hal", role: "member", share_busy: true }],
    group_sessions: [{ session_id: 1, group_id: 1, created_by: USER, name: "Mine" }, { session_id: 2, group_id: 1, created_by: "someone-else", name: "Hal's" }],
  };
  const { page, errors, calls } = await setup(tables);
  await page.goto(SITE + "#/settings"); await page.waitForTimeout(1500);
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("button:has-text('Download my data')")]);
  const file = JSON.parse(fs.readFileSync(await download.path(), "utf8"));
  check("the file is named for today", /^steady-data-\d{4}-\d{2}-\d{2}\.json$/.test(download.suggestedFilename()), download.suggestedFilename());
  check("it has every table, events included", ["users", "calendar_events", "tasks", "journals", "chat_messages", "weekly_goals", "focus_sessions", "ai_feedback"].every((t) => t in file) && file.calendar_events[0].name === "Gym");
  check("large tables come complete (2500 rows, 3 pages)", file.activity_log.length === 2500, `${file.activity_log.length}`);
  check("secret calendar addresses are left out", file.calendar_imports.length === 1 && !("url" in file.calendar_imports[0]) && !JSON.stringify(file).includes("secret-xyz"));
  check("study groups: mine only, with no invite codes", file.study_groups.length === 1 && !("invite_code" in file.study_groups[0])
    && file.group_members.length === 1 && file.group_members[0].user_id === USER && file.group_sessions.map((x) => x.name).join() === "Mine",
    JSON.stringify([file.group_members, file.group_sessions]));
  check("what the AI remembers is included", Array.isArray(file.ai_memories) && file.ai_memories[0].memory === "Prefers studying at night");
  check("Delete stays disabled until DELETE is typed", await page.locator("button:has-text('Delete my account')").isDisabled());
  await page.fill("#confirm-delete", "delete");
  check("…exactly", await page.locator("button:has-text('Delete my account')").isDisabled());
  await page.fill("#confirm-delete", "DELETE");
  await page.click("button:has-text('Delete my account')");
  await page.waitForTimeout(1500);
  check("it forgets the AI's memories first, then deletes the account", calls.includes("DELETE /memories") && (tables.__rpc || []).includes("delete_my_account"), JSON.stringify(tables.__rpc));
  check("and lands on the log-in page", page.url().endsWith("#/login") && await page.getByText(/log in/i).first().isVisible(), page.url());
  check("no page errors", errors.length === 0, errors.join(" | "));
}
{
  const tables = {};
  const { page } = await setup(tables, false);
  await page.goto(SITE + "#/settings"); await page.waitForTimeout(1500);
  await page.fill("#confirm-delete", "DELETE"); await page.click("button:has-text('Delete my account')"); await page.waitForTimeout(800);
  check("if the AI server can't forget, nothing is deleted and it says why", !(tables.__rpc || []).includes("delete_my_account")
    && await page.getByText("couldn't forget what it remembers about you").isVisible());
}
console.log(results.join("\n")); console.log(failures ? `\n${failures} failed` : "\nAll checks passed");
await browser.close(); process.exit(failures ? 1 : 0);
