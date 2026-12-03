// Read aloud, 👍 / 👎, and a spoken question answered out loud, in a real browser (fake database, AI and voice).
import { chromium } from "playwright";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555";
const tables = { chat_conversations: [], chat_messages: [], ai_feedback: [] };
let results = [], failures = 0;
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript((user) => {
  localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user, email: "t@example.com", aud: "authenticated" } }));
  window.__spoken = [];
  window.speechSynthesis.cancel = () => {};
  window.speechSynthesis.speak = (u) => { window.__spoken.push(u.text); setTimeout(() => u.onend && u.onend(), 300); };
}, USER);
const page = await ctx.newPage();
const errors = []; page.on("pageerror", (e) => errors.push(e.message));
await fakeSupabase(page, tables, { user: USER, profile: { user_id: USER, first_name: "Delger", timezone: "America/Detroit" } });
let n = 0;
await page.route("https://fake-ai.test/**", async (route) => {
  const path = new URL(route.request().url()).pathname; const cors = { "access-control-allow-origin": "*" };
  const json = (b, status = 200) => route.fulfill({ status, contentType: "application/json", headers: cors, body: JSON.stringify(b) });
  if (path === "/chat/start") { n += 1; return json({ chat_id: `c${n}`, status: "thinking" }, 202); }
  if (path.startsWith("/chat/jobs/")) { const k = path.split("c").pop(); return json({ chat_id: `c${k}`, status: "done", reply: `Answer ${k}: your CSE project is due tomorrow.`, suggestions: [], run_id: `run${k}`, memories_used: [], seconds: 1 }); }
  if (path === "/transcribe") return json({ text: "What is due tomorrow?", language: "en", seconds: 2 });
  return json({ detail: "not in this test" }, 500);
});
await page.goto(SITE); await page.waitForTimeout(1200);
await page.click("button[aria-label='Open chat with Steady']");
check("the greeting has no buttons under it", (await page.locator(".msg-actions").count()) === 0);
await page.fill("#chat-input", "What is due this week?"); await page.click("button[aria-label='Send']");
await page.getByText("Answer 1:").waitFor();
check("a typed question's answer is not read aloud by itself", (await page.evaluate(() => window.__spoken.length)) === 0);
check("an answer has read-aloud, 👍 and 👎", (await page.locator(".msg-actions button").count()) === 3);
await page.click("button[aria-label='Read aloud']");
check("read aloud speaks the answer", (await page.evaluate(() => window.__spoken[0])) === "Answer 1: your CSE project is due tomorrow.");
await page.click("button[aria-label='Bad answer']");
await page.fill("input[placeholder='What went wrong? (optional)']", "It forgot my MTH quiz");
await page.click(".msg-comment button[type=submit]");
await page.waitForTimeout(500);
const f1 = tables.ai_feedback[0] || {};
check("👎 with a comment is saved with the question, answer and run", tables.ai_feedback.length === 1 && f1.rating === -1
  && f1.comment === "It forgot my MTH quiz" && f1.question === "What is due this week?" && f1.run_id === "run1" && f1.answer.startsWith("Answer 1"), JSON.stringify(f1));
await page.click("button[aria-label='Good answer']");
await page.waitForTimeout(400);
check("changing it to 👍 replaces the rating", tables.ai_feedback.length === 1 && tables.ai_feedback[0].rating === 1, JSON.stringify(tables.ai_feedback));
check("the pressed button shows", (await page.getAttribute("button[aria-label='Good answer']", "aria-pressed")) === "true");
// A spoken question: the microphone fills the box, the answer is read aloud by itself.
await page.click("button[aria-label='Record a voice message']");
await page.waitForTimeout(2500);
await page.click("button[aria-label='Stop recording and turn it into text']");
await page.waitForFunction(() => document.querySelector("#chat-input")?.value === "What is due tomorrow?");
await page.click("button[aria-label='Send']");
await page.getByText("Answer 2:").waitFor();
await page.waitForTimeout(300);
check("a spoken question's answer is read aloud", (await page.evaluate(() => window.__spoken.at(-1))) === "Answer 2: your CSE project is due tomorrow.",
  JSON.stringify(await page.evaluate(() => window.__spoken)));
check("no page errors", errors.length === 0, errors.join(" | "));
console.log(results.join("\n")); console.log(failures ? `\n${failures} failed` : "\nAll checks passed");
await browser.close(); process.exit(failures ? 1 : 0);
