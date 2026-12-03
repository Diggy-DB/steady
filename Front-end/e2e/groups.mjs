// Study groups (#/groups) in a real browser, against a fake database whose group functions are stand-ins (the real ones
// are tested in supabase/tests). The browser runs in Tokyo while the profile says Detroit: the page must show
// Detroit times, like the calendar.
import { chromium, devices } from "playwright";
import { fakeSupabase } from "./fakedb.mjs";
const SITE = process.argv[2];
const USER = "11111111-2222-3333-4444-555555555555", HAL = "22222222-0000-0000-0000-000000000002", IVY = "22222222-0000-0000-0000-000000000003";
const PROFILE = { user_id: USER, first_name: "Delger", timezone: "America/Detroit" };
let results = [], failures = 0;
const check = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failures++; };
const browser = await chromium.launch();

// A day and time in Detroit as a moment (ISO), like the database's (day + time) at time zone 'America/Detroit'.
function detroit(day, hhmm) {
  const guess = new Date(`${day}T${hhmm}:00Z`);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Detroit", hourCycle: "h23", year: "numeric",
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(guess).map((p) => [p.type, p.value]));
  const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute);
  return new Date(guess.getTime() - (shown - guess.getTime())).toISOString();
}
const detroitDay = (offsetDays) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Detroit", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date(Date.now() + offsetDays * 86400000)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};
const T1 = detroitDay(1), T2 = detroitDay(2);
const FREE = [
  { day: T1, start_time: "14:00:00", end_time: "22:00:00", starts_at: detroit(T1, "14:00"), ends_at: detroit(T1, "22:00") },
  { day: T2, start_time: "08:00:00", end_time: "09:30:00", starts_at: detroit(T2, "08:00"), ends_at: detroit(T2, "09:30") },
  { day: T2, start_time: "18:00:00", end_time: "00:00:00", starts_at: detroit(T2, "18:00"), ends_at: detroit(T2, "24:00") },
];

// Stand-ins for the database's group functions, working on the fake tables.
const RPC = {
  create_group: ({ p_name }, t) => {
    const g = { group_id: 50 + t.study_groups.length, name: p_name, invite_code: "abcdef123456", created_at: new Date().toISOString() };
    t.study_groups.push(g);
    t.group_members.push({ group_id: g.group_id, user_id: USER, display_name: "Delger B.", role: "owner", share_busy: true, joined_at: new Date().toISOString() });
    return g;
  },
  group_preview: ({ p_code }) => (p_code === "0123456789ab" ? [{ group_id: 7, name: "MTH 133 crew", members: 4, joined: false }] : []),
  join_group: ({ p_code }, t) => {
    if (p_code !== "0123456789ab") throw new Error("That invite code doesn't match a group. Ask for a new link.");
    t.study_groups.push({ group_id: 7, name: "MTH 133 crew", invite_code: p_code, created_at: new Date().toISOString() });
    t.group_members.push({ group_id: 7, user_id: USER, display_name: "Delger B.", role: "member", share_busy: true, joined_at: new Date().toISOString() });
    return 7;
  },
  reset_invite_code: ({ p_group_id }, t) => { const g = t.study_groups.find((x) => x.group_id === p_group_id); g.invite_code = "fedcba654321"; return g.invite_code; },
  group_going: ({ p_group_id }, t) => [...(t.__going || []),
    ...(t.calendar_events || []).filter((e) => e.group_session_id).map((e) => ({ session_id: e.group_session_id, user_id: USER }))]
    .filter((g) => t.group_sessions.some((s) => s.session_id === g.session_id && s.group_id === p_group_id)),
  group_free_times: () => FREE,
  join_group_session: ({ p_session_id }, t) => {
    const s = t.group_sessions.find((x) => x.session_id === p_session_id);
    const id = 900 + t.calendar_events.length;
    t.calendar_events.push({ event_id: id, user_id: USER, name: s.name, group_session_id: p_session_id, changeable: false });
    return id;
  },
  save_group_session: (a, t) => {
    if (a.p_name === "Old") throw new Error("That time is already over");
    const end = a.p_end <= a.p_start ? detroit(T2, a.p_end) : detroit(a.p_day, a.p_end);
    if (a.p_session_id) {
      const s = t.group_sessions.find((x) => x.session_id === a.p_session_id);
      Object.assign(s, { name: a.p_name, starts_at: detroit(a.p_day, a.p_start), ends_at: end, place: a.p_place });
      return s;
    }
    const s = { session_id: 300 + t.group_sessions.length, group_id: a.p_group_id, created_by: USER, name: a.p_name,
      starts_at: detroit(a.p_day, a.p_start), ends_at: end, place: a.p_place, created_at: new Date().toISOString() };
    t.group_sessions.push(s);
    RPC.join_group_session({ p_session_id: s.session_id }, t);
    return s;
  },
};

async function setup(tables, { signedIn = true, timezoneId = "Asia/Tokyo", device = { viewport: { width: 1280, height: 1000 } } } = {}) {
  for (const k of ["study_groups", "group_members", "group_sessions", "calendar_events"]) tables[k] = tables[k] || [];
  const ctx = await browser.newContext({ ...device, timezoneId });
  await ctx.addInitScript(([user, signedIn]) => {
    window.__copied = null;
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => { window.__copied = text; } } });
    if (signedIn && !sessionStorage.getItem("signed-out-test")) localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer",
      expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user, email: "t@example.com", aud: "authenticated" } }));
  }, [USER, signedIn]);
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  const dialogs = []; page.on("dialog", (d) => { dialogs.push(d.message()); d.accept(); });
  const log = await fakeSupabase(page, tables, { user: USER, profile: PROFILE, rpc: RPC });
  await page.route("https://fake-ai.test/**", (r) => r.fulfill({ status: 500, body: "{}", headers: { "access-control-allow-origin": "*" } }));
  return { page, errors, dialogs, log, ctx };
}
const lastArgs = (tables, name) => (tables.__rpcArgs || []).filter(([n]) => n === name).at(-1)?.[1];
const pause = (page, ms = 500) => page.waitForTimeout(ms);

// 1. No groups yet: make one, copy its link.
{
  const tables = {};
  const { page, errors } = await setup(tables);
  await page.goto(SITE + "#/groups"); await pause(page, 1500);
  check("no groups: says how to start", await page.getByText("No groups yet").isVisible());
  await page.click("button:has-text('Make group')"); await pause(page, 300);
  check("a group needs a name", await page.getByText("Name the group").isVisible() && !(tables.__rpc || []).includes("create_group"));
  await page.fill("input[placeholder='e.g. CSE 232 study group']", "CSE 232 study group");
  await page.click("button:has-text('Make group')"); await pause(page);
  check("making it opens it", await page.locator(".group-card h2", { hasText: "CSE 232 study group" }).isVisible());
  const link = await page.inputValue("#invite-link");
  check("its invite link is this site's #/groups?join=<code>", link.startsWith(SITE) && link.endsWith("#/groups?join=abcdef123456"), link);
  await page.click(".invite-row button:has-text('Copy')"); await pause(page, 200);
  check("Copy puts the link on the clipboard", (await page.evaluate(() => window.__copied)) === link && await page.locator(".invite-row button:has-text('Copied')").isVisible());
  check("I'm its owner", await page.locator(".member-list li", { hasText: "Delger B." }).getByText("Owner").isVisible());
  check("no page errors", errors.length === 0, errors.join(" | "));
}

// 2. A group with three members and sessions: going, finding a time, planning, editing, the owner's tools.
{
  const tables = {
    study_groups: [{ group_id: 1, name: "CSE 232 crew", invite_code: "1234567890ab", created_at: "2026-12-01T00:00:00Z" }],
    group_members: [
      { group_id: 1, user_id: USER, display_name: "Delger B.", role: "owner", share_busy: true, joined_at: "2026-12-01T00:00:00Z" },
      { group_id: 1, user_id: HAL, display_name: "Hal", role: "member", share_busy: true, joined_at: "2026-12-01T01:00:00Z" },
      { group_id: 1, user_id: IVY, display_name: "Ivy", role: "member", share_busy: false, joined_at: "2026-12-01T02:00:00Z" },
    ],
    group_sessions: [
      { session_id: 11, group_id: 1, created_by: HAL, name: "Exam 2 review", starts_at: detroit(T1, "14:00"), ends_at: detroit(T1, "16:00"), place: "Library 3rd floor" },
      { session_id: 12, group_id: 1, created_by: USER, name: "Last week's review", starts_at: "2026-11-20T19:00:00Z", ends_at: "2026-11-20T20:00:00Z", place: "" },
    ],
    __going: [{ session_id: 11, user_id: HAL }],
  };
  const { page, errors, dialogs } = await setup(tables);
  await page.goto(SITE + "#/groups"); await pause(page, 1500);
  const members = await page.locator(".member-list li").allInnerTexts();
  check("the members, the owner and who doesn't share", members.length === 3 && /Delger B\..*\(you\)/s.test(members[0]) && /Owner/i.test(members[0])
    && /Ivy[\s\S]*Not sharing/i.test(members[2]), JSON.stringify(members));
  check("it says whose calendars count", await page.getByText("Counting 2 of 3 calendars: Ivy doesn't share busy times").isVisible());
  const session = page.locator(".session-list li", { hasText: "Exam 2 review" }).first();
  const text = await session.innerText();
  check("a session shows in my profile's time (Detroit), not the browser's (Tokyo)", text.includes("2:00 PM – 4:00 PM"), text);
  check("with where, who planned it and who's going", text.includes("Library 3rd floor") && text.includes("Planned by Hal") && text.includes("Going: Hal"), text);
  check("past sessions are tucked away", await page.getByText("Past sessions (1)").isVisible()
    && !(await page.locator(".session-list li", { hasText: "Last week's review" }).first().isVisible()));

  await session.locator("button:has-text(\"I'm going\")").click(); await pause(page);
  check("I'm going: it goes on my calendar", lastArgs(tables, "join_group_session")?.p_session_id === 11 && tables.calendar_events.length === 1
    && /On your calendar/i.test(await session.innerText()) && (await session.innerText()).includes("Going: Hal and Delger B."),
    `${tables.calendar_events.length} ${JSON.stringify(lastArgs(tables, "join_group_session"))} ${await session.innerText()}`);
  await session.locator("button:has-text('Not going')").click(); await pause(page);
  check("Not going: it comes off my calendar", tables.calendar_events.length === 0 && !/On your calendar/i.test(await session.innerText()));

  await page.selectOption("select >> nth=0", "90");
  await page.click("button:has-text('Find times')"); await pause(page);
  const asked = lastArgs(tables, "group_free_times");
  check("finding a time asks for 1.5 hours, the next 7 days, 8 AM to 10 PM", asked && asked.p_group_id === 1 && asked.p_minutes === 90 && asked.p_days === 7
    && asked.p_day_start === "08:00" && asked.p_day_end === "22:00", JSON.stringify(asked));
  const days = await page.locator(".free-days > li").allInnerTexts();
  check("free times by day, a stretch to midnight ending at 12:00 AM", days.length === 2 && days[0].includes("2:00 PM – 10:00 PM")
    && days[1].includes("8:00 AM – 9:30 AM") && days[1].includes("6:00 PM – 12:00 AM"), JSON.stringify(days));
  await page.locator(".free-slots button").first().click(); await pause(page, 300);
  check("Plan here fills the day and a 1.5-hour time", (await page.inputValue(".modal input[type=date]")) === T1
    && (await page.inputValue(".modal input[type=time] >> nth=0")) === "14:00" && (await page.inputValue(".modal input[type=time] >> nth=1")) === "15:30");
  await page.fill(".modal input[placeholder='e.g. Exam 2 review']", "Old");
  await page.click(".modal button:has-text('Plan it')"); await pause(page);
  check("the database's reason shows in the form", await page.locator(".modal").getByText("That time is already over").isVisible());
  await page.fill(".modal input[placeholder='e.g. Exam 2 review']", "Project 3 work");
  await page.fill(".modal input[placeholder^='e.g. Library']", "Engineering 1st floor");
  await page.click(".modal button:has-text('Plan it')"); await pause(page);
  const saved = lastArgs(tables, "save_group_session");
  check("planning sends my day and times, the place, and no session id", saved && saved.p_day === T1 && saved.p_start === "14:00" && saved.p_end === "15:30"
    && saved.p_place === "Engineering 1st floor" && saved.p_session_id === null && saved.p_name === "Project 3 work", JSON.stringify(saved));
  const planned = page.locator(".session-list li", { hasText: "Project 3 work" }).first();
  check("the form closes; the new session is listed, on my calendar", (await page.locator(".modal").count()) === 0 && /On your calendar/i.test(await planned.innerText())
    && (await planned.innerText()).includes("2:00 PM – 3:30 PM"), `${await page.locator(".modal").count()} ${await planned.innerText().catch(() => "none")}`);

  await session.locator("button:has-text('Edit')").click(); await pause(page, 300);
  check("editing starts from the session's day and times", (await page.inputValue(".modal input[type=date]")) === T1
    && (await page.inputValue(".modal input[type=time] >> nth=1")) === "16:00");
  await page.fill(".modal input[type=time] >> nth=1", "01:00");
  check("an end before the start ends the next day", await page.locator(".modal").getByText("Ends the next day, at 1:00 AM").isVisible());
  await page.fill(".modal input[type=time] >> nth=1", "17:00");
  await page.click(".modal button:has-text('Save changes')"); await pause(page);
  const edit = lastArgs(tables, "save_group_session");
  check("saving a change sends the session's id", edit.p_session_id === 11 && edit.p_end === "17:00" && (await session.innerText()).includes("2:00 PM – 5:00 PM"), JSON.stringify(edit));

  await page.locator(".me-box input[type=checkbox]").uncheck(); await pause(page);
  check("I can stop sharing my busy times", tables.group_members.find((m) => m.user_id === USER).share_busy === false);
  await page.fill(".me-box input:not([type=checkbox])", "Delger");
  await page.click("button:has-text('Save name')"); await pause(page);
  check("and change my name in the group", tables.group_members.find((m) => m.user_id === USER).display_name === "Delger");
  await page.click(".group-card button:has-text('Rename')");
  await page.fill(".group-card .inline-form input", "CSE 232 study crew");
  await page.click(".group-card .inline-form button:has-text('Save')"); await pause(page);
  check("the owner renames the group", tables.study_groups[0].name === "CSE 232 study crew" && await page.locator(".group-pick", { hasText: "CSE 232 study crew" }).isVisible());
  await page.click("button:has-text('New link')"); await pause(page);
  check("the owner makes a new link, after a warning", dialogs.some((d) => d.includes("old one stops working")) && (await page.inputValue("#invite-link")).endsWith("join=fedcba654321"));
  await page.click("button[aria-label='Remove Hal from the group']"); await pause(page);
  check("the owner removes someone", !tables.group_members.some((m) => m.user_id === HAL));
  await session.locator("button:has-text('Cancel session')").click(); await pause(page);
  check("cancelling a session, after a warning", !tables.group_sessions.some((s) => s.session_id === 11) && dialogs.some((d) => d.includes("off everyone's calendar")));
  await page.click("button:has-text('Leave group')"); await pause(page);
  check("leaving deletes my membership, after a warning", !tables.group_members.some((m) => m.user_id === USER) && dialogs.some((d) => d.startsWith('Leave "CSE 232 study crew"')));
  check("no page errors", errors.length === 0, errors.join(" | "));
}

// 3. A member who isn't the owner: no owner tools, and others' sessions can't be changed.
{
  const tables = {
    study_groups: [{ group_id: 2, name: "Physics", invite_code: "aaaaaaaaaaaa", created_at: "2026-12-01T00:00:00Z" }],
    group_members: [
      { group_id: 2, user_id: HAL, display_name: "Hal", role: "owner", share_busy: true, joined_at: "2026-12-01T00:00:00Z" },
      { group_id: 2, user_id: USER, display_name: "Delger B.", role: "member", share_busy: true, joined_at: "2026-12-01T01:00:00Z" },
    ],
    group_sessions: [{ session_id: 21, group_id: 2, created_by: HAL, name: "Lab prep", starts_at: detroit(T1, "10:00"), ends_at: detroit(T1, "11:00"), place: "" }],
  };
  const { page, errors } = await setup(tables);
  await page.goto(SITE + "#/groups"); await pause(page, 1500);
  check("a member sees no Rename, New link, Delete group or Remove", (await page.locator("button:has-text('Rename'), button:has-text('New link'), button:has-text('Delete group'), button[aria-label^='Remove']").count()) === 0);
  const row = page.locator(".session-list li", { hasText: "Lab prep" });
  check("nor Edit or Cancel on someone else's session, but can go", (await row.locator("button:has-text('Edit'), button:has-text('Cancel session')").count()) === 0
    && await row.locator("button:has-text(\"I'm going\")").isVisible());
  check("no page errors", errors.length === 0, errors.join(" | "));
}

// 4. An invite link, signed in: join, or a link that doesn't work.
{
  const tables = {};
  const { page, errors } = await setup(tables);
  await page.goto(SITE + "#/groups?join=0123456789AB"); await pause(page, 1500);
  check("the invite shows the group and its size", await page.getByText("MTH 133 crew").first().isVisible() && await page.getByText("4 people so far").isVisible());
  await page.click("button:has-text('Join group')"); await pause(page, 800);
  check("joining opens the group and tidies the address", lastArgs(tables, "join_group")?.p_code === "0123456789ab"
    && (await page.evaluate(() => location.hash)) === "#/groups" && await page.locator(".group-card h2", { hasText: "MTH 133 crew" }).isVisible());
  await page.goto(SITE + "#/groups?join=ffffffffffff"); await pause(page, 1200);
  check("a link that doesn't work says so", await page.getByText("This invite link doesn't work.").isVisible());
  await page.click(".invite-card button:has-text('OK')"); await pause(page, 300);
  await page.fill("input[placeholder='Paste the link or code']", "not a code");
  await page.click(".side-form button:has-text('Join')"); await pause(page, 300);
  check("pasting something that isn't a link or code says what to paste", await page.getByText("Paste the invite link, or its 12-character code.").isVisible());
  check("no page errors", errors.length === 0, errors.join(" | "));
}

// 5. An invite link, signed out: log in first, then the invite is back.
{
  const tables = {};
  const { page } = await setup(tables, { signedIn: false });
  await page.goto(SITE + "#/groups?join=0123456789ab"); await pause(page, 1500);
  const kept = await page.evaluate(() => localStorage.getItem("steady.invite"));
  check("signed out: to the log-in page, with the invite kept", (await page.evaluate(() => location.hash)) === "#/login" && kept && kept.includes("join=0123456789ab"), kept);
  await page.evaluate((user) => localStorage.setItem("sb-fake-auth-token", JSON.stringify({ access_token: "fake", refresh_token: "fake", token_type: "bearer",
    expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: user, email: "t@example.com", aud: "authenticated" } })), USER);
  await page.reload(); await pause(page, 2000); // signed in now (a hash change alone wouldn't load the session)
  check("after signing in, the invite opens again (once)", (await page.evaluate(() => location.hash)) === "#/groups?join=0123456789ab"
    && await page.getByText("4 people so far").isVisible() && (await page.evaluate(() => localStorage.getItem("steady.invite"))) === null,
    `${await page.evaluate(() => location.hash)} ${await page.evaluate(() => localStorage.getItem("steady.invite"))}`);
}

// 6. Home: a group session on my calendar can't be edited there, only left; the header links to Study groups.
{
  const today = detroitDay(0); // the browser runs in Detroit here, so Home opens on Detroit's today
  const tables = { calendar_events: [{ event_id: 5, user_id: USER, name: "Exam 2 review", start_date: today, start_time: "13:00:00", end_date: today,
    end_time: "15:00:00", recurrence_rule: null, changeable: false, created_by: "USER", group_session_id: 11 }], tasks: [], journals: [], ai_suggestions: [] };
  const { page, errors } = await setup(tables, { timezoneId: "America/Detroit" });
  await page.goto(SITE); await pause(page, 1500);
  check("the header links to Study groups", (await page.getAttribute("a[aria-label='Study groups']", "href")) === "#/groups");
  await page.locator(".timeline .ev", { hasText: "Exam 2 review" }).first().click(); await pause(page, 300);
  check("its dialog says it's a group session, with no Edit", await page.locator(".modal").getByText("A study group session").isVisible()
    && (await page.locator(".modal button", { hasText: "Edit" }).count()) === 0);
  await page.click(".modal button:has-text('Not going')"); await pause(page);
  check("Not going deletes my copy", tables.calendar_events.length === 0);
  check("no page errors", errors.length === 0, errors.join(" | "));
}

// 7. A phone: everything fits the width.
{
  const tables = {
    study_groups: [{ group_id: 1, name: "A study group with quite a long name for a small screen", invite_code: "1234567890ab", created_at: "2026-12-01T00:00:00Z" }],
    group_members: [{ group_id: 1, user_id: USER, display_name: "Delger B.", role: "owner", share_busy: true, joined_at: "2026-12-01T00:00:00Z" }],
    group_sessions: [{ session_id: 11, group_id: 1, created_by: USER, name: "Exam 2 review", starts_at: detroit(T1, "14:00"), ends_at: detroit(T1, "16:00"), place: "Library" }],
  };
  const { page, errors } = await setup(tables, { device: devices["iPhone 13"] });
  await page.goto(SITE + "#/groups"); await pause(page, 1500);
  await page.click("button:has-text('Find times')"); await pause(page);
  const width = await page.evaluate(() => {
    const wide = [...document.querySelectorAll("body *")].filter((el) => el.getBoundingClientRect().right > 391)
      .map((el) => `${el.tagName.toLowerCase()}.${[...el.classList].join(".")} ${Math.round(el.getBoundingClientRect().right)}`);
    return [document.documentElement.scrollWidth, wide.slice(0, 8)];
  });
  check("no sideways scrolling on a phone (390 wide)", width[0] <= 390, JSON.stringify(width));
  await page.goto(SITE + "#/review"); await pause(page, 1200);
  const review = await page.evaluate(() => document.documentElement.scrollWidth);
  check("the weekly review's header fits a phone too", review <= 390, String(review));
  check("no page errors", errors.length === 0, errors.join(" | "));
}

console.log(results.join("\n")); console.log(failures ? `\n${failures} failed` : "\nAll checks passed");
await browser.close(); process.exit(failures ? 1 : 0);
