// Chat history, end to end in a real browser against a fake database and a fake AI.
import { chromium } from "playwright";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555";
const profile = { user_id: USER, first_name: "Delger", last_name: "B", timezone: "America/Detroit", preferred_work_time: "Night", hobbies: [], priorities: [], additional_information: "" };
const tables = { chat_conversations: [], chat_messages: [], ai_suggestions: [] };
const sentHistories = [];
let results = [], failures = 0;
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await context.addInitScript((user) => {
  localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer",
    expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user, email: "t@example.com", aud: "authenticated" } }));
}, USER);
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("dialog", (d) => d.accept());
await fakeSupabase(page, tables, { user: USER, profile });
let replyNo = 0;
await page.route("https://fake-ai.test/**", async (route) => {
  const req = route.request(); const path = new URL(req.url()).pathname;
  const cors = { "access-control-allow-origin": "*" };
  if (path === "/chat/start") {
    const body = JSON.parse(req.postData()); sentHistories.push(body);
    replyNo += 1;
    return route.fulfill({ status: 202, contentType: "application/json", headers: cors, body: JSON.stringify({ chat_id: `c${replyNo}`, status: "thinking" }) });
  }
  if (path.startsWith("/chat/jobs/")) {
    const n = Number(path.split("c").pop());
    const suggestion = n === 1 ? [{ suggestion_id: "5", type: "CREATE_EVENT", status: "PENDING", target_id: null, description: "Toward your goal",
      proposed_change: { name: "Gym", start: "2026-12-05T17:00:00-05:00", end: "2026-12-05T18:00:00-05:00" }, depends_on: [] }] : [];
    if (n === 1) tables.ai_suggestions.push({ ...suggestion[0], suggestion_id: 5, user_id: USER });
    return route.fulfill({ status: 200, contentType: "application/json", headers: cors,
      body: JSON.stringify({ chat_id: `c${n}`, status: "done", reply: `Reply number ${n}.`, suggestions: suggestion, run_id: `run${n}`, memories_used: [], seconds: 1 }) });
  }
  return route.fulfill({ status: 500, contentType: "application/json", headers: cors, body: '{"detail":"not in this test"}' });
});

const open = async () => { if (!(await page.locator(".chat-panel").count())) await page.click("button[aria-label='Open chat with Steady']"); };
const bubbles = () => page.locator(".chat-messages .chat-bubble").allInnerTexts();
const send = async (text, n) => {
  await page.fill("#chat-input", text); await page.click("button[aria-label='Send']");
  await page.getByText(`Reply number ${n}.`).waitFor({ timeout: 15000 });
  await page.waitForTimeout(300);
};

await page.goto(SITE); await page.waitForTimeout(1200);
await open();
check("1. the chat starts with only the greeting", (await bubbles()).length === 1);
await send("Plan my gym sessions this week", 1);
check("2. the reply and its card show", (await page.locator(".chat-messages .sugg").count()) === 1);
check("2. the chat is saved, named after the first message", tables.chat_conversations.length === 1
  && tables.chat_conversations[0].title === "Plan my gym sessions this week", JSON.stringify(tables.chat_conversations.map((c) => c.title)));
check("2. both messages are saved, the answer with its card's id and run id", tables.chat_messages.length === 2
  && tables.chat_messages[1].suggestion_ids?.[0] === 5 && tables.chat_messages[1].run_id === "run1");
await send("Make them in the morning", 2);
check("3. a follow-up sends the earlier turns to the AI", sentHistories[1].history.length === 2
  && sentHistories[1].history[0].content === "Plan my gym sessions this week", JSON.stringify(sentHistories[1].history));

tables.ai_suggestions[0].status = "ACCEPTED";  // accepted on the Home card meanwhile
await page.reload(); await page.waitForTimeout(1200);
await open();
check("4. after a reload the chat is fresh", (await bubbles()).length === 1, JSON.stringify(await bubbles()));

await page.click("button[aria-label='Chat history']");
await page.locator(".history-item").first().waitFor();
const titles = await page.locator(".history-item .t").allInnerTexts();
check("5. History lists the chat", titles.length === 1 && titles[0] === "Plan my gym sessions this week", JSON.stringify(titles));
await page.locator(".history-item").first().click();
await page.waitForTimeout(500);
const restored = await bubbles();
check("5. opening it restores its messages", restored.length === 5 && restored[1] === "Plan my gym sessions this week"
  && restored[4] === "Reply number 2.", JSON.stringify(restored));
const card = (await page.locator(".chat-messages .sugg").first().innerText()).replace(/\s+/g, " ");
check("5. its card shows what happened since (accepted)", /accepted|added/i.test(card) && !/Not now/.test(card), card);

await send("Thanks!", 3);
check("6. continuing sends the old turns to the AI", sentHistories[2].history.length === 4, `${sentHistories[2].history.length} turns`);
check("6. and saves into the same chat", tables.chat_conversations.length === 1 && tables.chat_messages.length === 6);

await page.click("button[aria-label='New chat']");
check("7. New chat clears the window", (await bubbles()).length === 1);
await send("What's due tomorrow?", 4);
check("7. it becomes a second chat", tables.chat_conversations.length === 2 && sentHistories[3].history.length === 0);

await page.click("button[aria-label='Chat history']");
await page.locator(".history-item").nth(1).waitFor();
const order = await page.locator(".history-item .t").allInnerTexts();
check("8. newest chat first", order[0] === "What's due tomorrow?", JSON.stringify(order));
await page.fill("#chat-search", "gym");
check("8. search filters the list", (await page.locator(".history-item").count()) === 1);
await page.fill("#chat-search", "");
await page.click("button[aria-label='Delete the chat: Plan my gym sessions this week']");
await page.waitForTimeout(400);
check("9. delete removes the chat and its messages", (await page.locator(".history-item").count()) === 1
  && tables.chat_conversations.length === 1 && tables.chat_messages.every((m) => m.conversation_id === tables.chat_conversations[0].conversation_id));

// 10. Idle: reopening after 31 minutes starts fresh; within minutes it doesn't.
await page.click("button[aria-label='Back to the chat']");
await page.click("button[aria-label='Close chat']");
await page.evaluate(() => { const real = Date.now; window.__shift = 0; Date.now = () => real() + window.__shift; });
await page.evaluate(() => { window.__shift = 5 * 60 * 1000; });
await open();
check("10. reopened after 5 minutes: same chat", (await bubbles()).length === 3, JSON.stringify(await bubbles()));
await page.click("button[aria-label='Close chat']");
await page.evaluate(() => { window.__shift = 31 * 60 * 1000; });
await open();
check("10. reopened after 31 idle minutes: a fresh chat", (await bubbles()).length === 1, JSON.stringify(await bubbles()));
check("no page errors", errors.length === 0, errors.join(" | "));

console.log(results.join("\n"));
console.log(failures ? `\n${failures} check(s) failed` : "\nAll chat-history checks passed");
await browser.close();
process.exit(failures ? 1 : 0);
