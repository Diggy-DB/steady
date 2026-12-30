// Speaking a journal entry, in a real browser (fake database, fake AI server, Chromium's fake microphone).
// "Speak entry" opens the box and listens; Stop writes the words in (the AI server's /transcribe). A long entry goes
// in 2-minute pieces that land in the order they were said, even when a later piece is written down first. A piece
// that fails can be tried again; nothing is saved until Save, which waits for the words. Cancel lets the microphone go.
import { chromium } from "playwright";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555";
let failures = 0;
const results = [];
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });

// What /transcribe answers, in order: {text, ms} (ms: how long it takes) or {fail: "message"}.
let replies = [];
let calls = 0;

async function open({ viewport = { width: 1440, height: 1000 }, denyMic = false } = {}) {
  const tables = { calendar_events: [], tasks: [], journals: [], ai_suggestions: [], event_checks: [], focus_sessions: [] };
  const ctx = await browser.newContext({ viewport, timezoneId: "America/Detroit" });
  await ctx.addInitScript(({ user, denyMic }) => {
    localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer", expires_in: 3600, expires_at: 4102444800, user: { id: user, email: "t@example.com", aud: "authenticated" } }));
    // Keep each microphone stream, to see whether it was let go.
    window.__streams = [];
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (denyMic) throw new DOMException("Permission denied", "NotAllowedError");
      const stream = await real(c);
      window.__streams.push(stream);
      return stream;
    };
  }, { user: USER, denyMic });
  const page = await ctx.newPage();
  await page.clock.install({ time: new Date("2026-12-28T20:00:00-05:00") });
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await fakeSupabase(page, tables, { user: USER, profile: { user_id: USER, first_name: "Delger", timezone: "America/Detroit" } });
  await page.route("https://fake-ai.test/**", async (route) => {
    const cors = { "access-control-allow-origin": "*" };
    const json = (b, status = 200) => route.fulfill({ status, contentType: "application/json", headers: cors, body: JSON.stringify(b) });
    if (new URL(route.request().url()).pathname !== "/transcribe") return json({ detail: "not in this test" }, 500);
    calls += 1;
    const reply = replies.shift() ?? { text: "" };
    if (reply.ms) await new Promise((r) => setTimeout(r, reply.ms));
    if (reply.fail) return json({ detail: reply.fail }, 503);
    return json({ text: reply.text, language: "en", seconds: 2 });
  });
  await page.goto(SITE); await page.waitForTimeout(1500);
  return { page, errors, tables, ctx };
}
const live = (page) => page.evaluate(() => window.__streams.filter((s) => s.getAudioTracks().some((t) => t.readyState === "live")).length);

// ---- Desktop ----
const { page, errors, tables } = await open();
const card = page.locator(".journal-card");
const box = card.locator("textarea");
const save = card.getByRole("button", { name: "Save" });
const stop = card.getByRole("button", { name: "Stop" });
check("an empty day offers Write entry and Speak entry", await card.getByRole("button", { name: "Write entry" }).isVisible()
  && await card.getByRole("button", { name: "Speak entry" }).isVisible());

// Speak entry: listens straight away.
replies = [{ text: "Today I finished the CSE project.", ms: 900 }];
await card.getByRole("button", { name: "Speak entry" }).click();
await page.waitForTimeout(2500);
check("Speak entry opens the box and listens", await box.isVisible() && await stop.isVisible()
  && /Listening 0:0\d/.test(await card.locator(".dictation-status").first().textContent()));
check("the microphone is on", (await live(page)) === 1);
check("Save waits while it listens", await save.isDisabled());
await stop.click();
await card.getByText("Writing down what you said…").waitFor({ timeout: 3000 });
check("Stop: it says it's writing the words down, and Save still waits", await save.isDisabled());
await page.waitForFunction(() => document.querySelector(".journal-card textarea")?.value === "Today I finished the CSE project.", null, { timeout: 5000 });
check("the words land in the box", true);
check("the microphone is let go after Stop", (await live(page)) === 0);
check("then Save can be pressed", await save.isEnabled());
check("one recording, sent once", calls === 1, String(calls));

// Typing a new line, then speaking: the words go on that line.
await box.fill("Today I finished the CSE project.\n");
replies = [{ text: "Then I went to the gym." }];
await card.getByRole("button", { name: "Speak" }).click();
await page.waitForTimeout(2300);
await stop.click();
await page.waitForFunction(() => document.querySelector(".journal-card textarea")?.value.includes("gym"), null, { timeout: 5000 });
check("spoken words go after what's typed, on the new line", (await box.inputValue()) === "Today I finished the CSE project.\nThen I went to the gym.",
  JSON.stringify(await box.inputValue()));
check("nothing is saved before Save", tables.journals.length === 0);
await save.click();
await page.waitForTimeout(600);
check("Save keeps the spoken entry", tables.journals.length === 1
  && tables.journals[0].information === "Today I finished the CSE project.\nThen I went to the gym.", JSON.stringify(tables.journals));
check("and shows it", (await card.locator("p.entry").textContent()) === "Today I finished the CSE project.\nThen I went to the gym.");

// A long entry: past 2 minutes, the first piece goes off to be written while it keeps listening. The first piece
// takes longer to write than the second; they still land in order.
await card.getByRole("button", { name: "Edit" }).click();
replies = [{ text: "Part one.", ms: 4500 }, { text: "Part two." }];
calls = 0;
await card.getByRole("button", { name: "Speak" }).click();
await page.waitForTimeout(2200);
await page.clock.fastForward("02:00");
await page.waitForTimeout(400);
check("past 2 minutes it keeps listening", await stop.isVisible() && /Listening 2:0\d/.test(await card.locator(".dictation-status").first().textContent()));
check("and the first 2 minutes are already being written down", calls === 1 && await card.getByText("Writing down what you said…").isVisible(), String(calls));
check("on the same microphone", (await live(page)) === 1 && (await page.evaluate(() => window.__streams.length)) === 3);
await page.waitForTimeout(1800);
await stop.click();
await page.waitForFunction(() => document.querySelector(".journal-card textarea")?.value.endsWith("Part two."), null, { timeout: 8000 });
check("both pieces land, in the order they were said", (await box.inputValue()) === "Today I finished the CSE project.\nThen I went to the gym. Part one. Part two.",
  JSON.stringify(await box.inputValue()));
check("two pieces, each sent once", calls === 2, String(calls));

// The AI server can't write it down: the words aren't lost, Try again sends the recording again.
replies = [{ fail: "Whisper is busy" }, { text: "Bed early tonight." }];
await card.getByRole("button", { name: "Speak" }).click();
await page.waitForTimeout(2300);
await stop.click();
const alert = card.getByRole("alert");
await alert.waitFor({ timeout: 5000 });
check("a failed piece says why", (await alert.textContent()).includes("Couldn't turn that into text: Whisper is busy"), await alert.textContent());
check("the box is unchanged, and Save can be pressed", (await box.inputValue()).endsWith("Part two.") && await save.isEnabled());
await alert.getByRole("button", { name: "Try again" }).click();
await page.waitForFunction(() => document.querySelector(".journal-card textarea")?.value.endsWith("Bed early tonight."), null, { timeout: 5000 });
check("Try again writes the same recording in", (await card.getByRole("alert").count()) === 0);

// Left on: it stops by itself after 10 minutes and says so.
replies = [{ text: "Still talking." }];
await card.getByRole("button", { name: "Speak" }).click();
await page.waitForTimeout(2200);
await page.clock.fastForward("10:00");
await page.waitForFunction(() => document.querySelector(".journal-card textarea")?.value.endsWith("Still talking."), null, { timeout: 5000 });
check("after 10 minutes it stops by itself and says so", await card.getByText("Stopped after 10 minutes. Tap Speak to go on.").isVisible()
  && (await live(page)) === 0);

// Cancel while listening: the microphone goes, nothing is sent or saved.
calls = 0;
const before = tables.journals[0].information;
await card.getByRole("button", { name: "Speak" }).click();
await page.waitForTimeout(1500);
await card.getByRole("button", { name: "Cancel" }).click();
await page.waitForTimeout(1200);
check("Cancel while listening lets the microphone go", (await live(page)) === 0 && !(await box.isVisible()));
check("and sends and saves nothing", calls === 0 && tables.journals.length === 1 && tables.journals[0].information === before);
check("no page errors", errors.length === 0, errors.join(" | "));

// ---- The microphone isn't allowed ----
{
  const { page, errors } = await open({ denyMic: true });
  const card = page.locator(".journal-card");
  await card.getByRole("button", { name: "Speak entry" }).click();
  const alert = card.getByRole("alert");
  await alert.waitFor({ timeout: 3000 });
  check("no microphone: it says how to allow it, and the box is there to type", (await alert.textContent()).includes("Allow it for this site")
    && await card.locator("textarea").isVisible());
  check("no page errors (no microphone)", errors.length === 0, errors.join(" | "));
}

// ---- Phone: the day sheet's Journal tab ----
{
  replies = [{ text: "Quiet day." }];
  const { page, errors } = await open({ viewport: { width: 390, height: 844 } });
  await page.getByRole("button", { name: "Open this day →" }).click();
  await page.getByRole("tab", { name: "Journal" }).click();
  const card = page.locator(".journal-card");
  await card.getByRole("button", { name: "Speak entry" }).click();
  await page.waitForTimeout(2300);
  await card.getByRole("button", { name: "Stop" }).click();
  await page.waitForFunction(() => document.querySelector(".journal-card textarea")?.value === "Quiet day.", null, { timeout: 5000 });
  check("on the phone too", true);
  const fits = await card.locator(".dictation").evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  check("and it fits the phone's width", fits);
  check("no page errors (phone)", errors.length === 0, errors.join(" | "));
}

console.log(results.join("\n")); console.log(failures ? `\n${failures} failed` : "\nAll checks passed");
await browser.close(); process.exit(failures ? 1 : 0);
