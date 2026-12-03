// Settings › Reminders in a real browser, with the browser's permission and push stubbed (a headless browser has no
// push service): turning on, the two choices, turning off, a blocked permission, and an iPhone not on the Home Screen.
import { chromium, devices } from "playwright";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555";
let results = [], failures = 0;
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch();

async function setup(tables, { permission = "granted", device = {}, noPush = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 }, ...device });
  await ctx.addInitScript(([user, permission, noPush]) => {
    localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user, email: "t@example.com", aud: "authenticated" } }));
    window.__push = { shown: [], unsubscribed: 0, subscription: null };
    if (noPush) { delete window.PushManager; return; }
    const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/device-123",
      toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/device-123", keys: { p256dh: "BPub", auth: "secret16" } }),
      unsubscribe: async () => { window.__push.unsubscribed += 1; sessionStorage.removeItem("push-on"); return true; } };
    const registration = {
      // Like a real browser, the subscription outlives a reload (kept in sessionStorage here).
      pushManager: { subscribe: async (opts) => { window.__push.key = opts.applicationServerKey.length; sessionStorage.setItem("push-on", "1"); return subscription; },
                     getSubscription: async () => (sessionStorage.getItem("push-on") ? subscription : null) },
      showNotification: async (title) => window.__push.shown.push(title),
    };
    window.PushManager = window.PushManager || function () {};
    Object.defineProperty(navigator, "serviceWorker", { value: { register: async () => registration, getRegistration: async () => registration, ready: Promise.resolve(registration) } });
    window.Notification = { requestPermission: async () => permission, permission };
  }, [USER, permission, noPush]);
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await fakeSupabase(page, tables, { user: USER, profile: { user_id: USER, first_name: "Delger", timezone: "America/Detroit" } });
  await page.route("https://fake-ai.test/**", (r) => r.fulfill({ status: 500, body: "{}", headers: { "access-control-allow-origin": "*" } }));
  return { page, errors };
}
{
  const tables = { push_subscriptions: [], reminder_settings: [] };
  const { page, errors } = await setup(tables);
  await page.goto(SITE + "#/settings"); await page.waitForTimeout(1500);
  check("off at first", await page.getByText("Off on this device").isVisible());
  await page.click("button:has-text('Turn on reminders')"); await page.waitForTimeout(600);
  const sub = tables.push_subscriptions[0] || {};
  check("turning on saves this device's subscription", tables.push_subscriptions.length === 1 && sub.endpoint === "https://fcm.googleapis.com/fcm/send/device-123"
    && sub.p256dh === "BPub" && sub.auth === "secret16", JSON.stringify(sub));
  check("with the app's push key (65 bytes)", (await page.evaluate(() => window.__push.key)) === 65);
  check("and shows a first notification", (await page.evaluate(() => window.__push.shown))[0] === "Reminders are on");
  check("the default choices are saved", tables.reminder_settings[0]?.event_minutes === 15 && tables.reminder_settings[0]?.task_hour === 20 && tables.reminder_settings[0]?.enabled === true, JSON.stringify(tables.reminder_settings));
  check("it says it's on", await page.getByText("On for this device").isVisible());
  await page.selectOption("#remind-before", "30"); await page.waitForTimeout(400);
  await page.selectOption("#remind-tasks", ""); await page.waitForTimeout(400);
  check("the choices change (30 minutes, no task reminders)", tables.reminder_settings.length === 1 && tables.reminder_settings[0].event_minutes === 30
    && tables.reminder_settings[0].task_hour === null, JSON.stringify(tables.reminder_settings));
  await page.reload(); await page.waitForTimeout(1500);
  check("after a reload it's still on, with the saved choices", await page.getByText("On for this device").isVisible()
    && (await page.inputValue("#remind-before")) === "30" && (await page.inputValue("#remind-tasks")) === "");
  await page.click("button:has-text('Turn off')"); await page.waitForTimeout(500);
  check("turning off deletes the subscription and unsubscribes", tables.push_subscriptions.length === 0 && (await page.evaluate(() => window.__push.unsubscribed)) === 1);
  check("no page errors", errors.length === 0, errors.join(" | "));
}
{
  const tables = { push_subscriptions: [], reminder_settings: [] };
  const { page } = await setup(tables, { permission: "denied" });
  await page.goto(SITE + "#/settings"); await page.waitForTimeout(1500);
  await page.click("button:has-text('Turn on reminders')"); await page.waitForTimeout(500);
  check("blocked notifications: says how to allow them, saves nothing", tables.push_subscriptions.length === 0
    && await page.getByText("notifications are blocked for this site").isVisible());
}
{
  const { page } = await setup({}, { device: devices["iPhone 13"], noPush: true });
  await page.goto(SITE + "#/settings"); await page.waitForTimeout(1500);
  check("iPhone not on the Home Screen: explains Add to Home Screen", await page.getByText("Add to Home Screen").first().isVisible());
}
console.log(results.join("\n")); console.log(failures ? `\n${failures} failed` : "\nAll checks passed");
await browser.close(); process.exit(failures ? 1 : 0);
