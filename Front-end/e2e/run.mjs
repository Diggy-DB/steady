// The website's browser tests: builds the site against a fake database and a fake AI, serves it on 127.0.0.1, and
// runs every suite in a real Chromium (Playwright). No Supabase, no AI server, no network.
//
//   npm run test:e2e              (once: npx playwright install chromium)
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const site = join(here, ".site");
const SUITES = ["chat-history", "chat-extras", "edit-events", "phase3", "yourdata", "reminders", "sw", "groups", "todo-events", "repeat-events", "reflect-goals", "journal-voice", "habits"];

const build = spawnSync("npx", ["vite", "build", "--outDir", site, "--emptyOutDir"], {
  cwd: join(here, ".."), stdio: "inherit",
  env: { ...process.env, VITE_SUPABASE_URL: "https://fake.supabase.co", VITE_SUPABASE_ANON_KEY: "fake-anon", VITE_AI_API_URL: "https://fake-ai.test",
    // A made-up push key in the right format (reminders): the browser's push is stubbed in the tests.
    VITE_VAPID_PUBLIC_KEY: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U" },
});
if (build.status !== 0) process.exit(build.status ?? 1);

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png",
  ".webmanifest": "application/manifest+json", ".json": "application/json", ".woff2": "font/woff2" };
const server = createServer((req, res) => {
  let path = join(site, decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (!path.startsWith(site) || !existsSync(path) || statSync(path).isDirectory()) path = join(site, "index.html");
  res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" });
  res.end(readFileSync(path));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

let failed = 0;
for (const suite of SUITES) {
  console.log(`\n=== ${suite} ===`);
  const code = await new Promise((resolve) => spawn("node", [join(here, `${suite}.mjs`), url], { stdio: "inherit" }).on("exit", resolve));
  if (code !== 0) failed += 1;
}
server.close();
console.log(failed ? `\n${failed} of ${SUITES.length} browser suites failed` : `\nAll ${SUITES.length} browser suites passed`);
process.exit(failed ? 1 : 0);
