// The service worker (public/sw.js) in Node, with a stand-in for the browser's service-worker globals.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const code = readFileSync(fileURLToPath(new URL("../public/sw.js", import.meta.url)), "utf8");
let results = [], failures = 0;
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };

function worker(windows = []) {
  const handlers = {}, shown = [], opened = [], focused = [];
  const self = {
    addEventListener: (type, fn) => { handlers[type] = fn; },
    skipWaiting: () => {},
    registration: { scope: "https://diggy-db.github.io/steady/", showNotification: (title, options) => { shown.push({ title, options }); return Promise.resolve(); } },
    clients: { claim: () => Promise.resolve(), matchAll: async () => windows.map((url) => ({ url, focus: async () => focused.push(url) })), openWindow: async (url) => opened.push(url) },
  };
  new Function("self", "URL", code)(self, URL);
  return { handlers, shown, opened, focused };
}
const fire = async (handler, event) => { let waited; handler({ ...event, waitUntil: (p) => { waited = p; } }); await waited; };

{
  const w = worker();
  await fire(w.handlers.push, { data: { json: () => ({ title: "CSE 232 lecture", body: "Starts at 10:00 AM (in 15 min)", tag: "event|1|2026-12-07", url: "/" }) } });
  const n = w.shown[0];
  check("a push shows its notification", n?.title === "CSE 232 lecture" && n.options.body === "Starts at 10:00 AM (in 15 min)" && n.options.tag === "event|1|2026-12-07");
  check("its link stays inside the app on GitHub Pages (/steady/)", n?.options.data.url === "https://diggy-db.github.io/steady/", n?.options.data.url);
  check("it uses the app's icon", n?.options.icon === "https://diggy-db.github.io/steady/icons/icon-192.png");
}
{
  const w = worker();
  await fire(w.handlers.push, { data: { json: () => { throw new Error("not json"); }, text: () => "plain text" } });
  check("a push that isn't JSON still shows", w.shown[0]?.title === "Steady" && w.shown[0].options.body === "plain text");
}
{
  const w = worker(["https://diggy-db.github.io/steady/#/settings"]);
  await fire(w.handlers.notificationclick, { notification: { close: () => {}, data: { url: "https://diggy-db.github.io/steady/" } } });
  check("tapping it focuses an open Steady window", w.focused.length === 1 && w.opened.length === 0);
  const empty = worker(["https://other.site/"]);
  await fire(empty.handlers.notificationclick, { notification: { close: () => {}, data: { url: "https://diggy-db.github.io/steady/" } } });
  check("…or opens Steady when none is open", empty.opened[0] === "https://diggy-db.github.io/steady/");
}
console.log(results.join("\n")); console.log(failures ? `\n${failures} failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
