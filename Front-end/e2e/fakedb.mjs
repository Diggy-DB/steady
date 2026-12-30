// A small in-memory stand-in for Supabase's REST API (PostgREST), enough for the website's queries:
// select with eq/in/gte/lte/is filters, order, limit, single(); insert (with or without returning rows); patch; delete.
// `rpc`: optional stand-ins for database functions, { name: (args, tables) => result } (a throw is a 400 with its message).
export function fakeSupabase(page, tables, { user, profile, rpc = {} }) {
  const ids = {};
  const idCol = { chat_conversations: "conversation_id", chat_messages: "message_id", ai_suggestions: "suggestion_id",
    calendar_events: "event_id", tasks: "task_id", journals: "journal_id", weekly_goals: "goal_id", ai_feedback: "feedback_id",
    focus_sessions: "session_id", calendar_imports: "import_id", study_groups: "group_id", group_sessions: "session_id",
    reflections: "reflection_id", goals: "goal_id", habits: "habit_id" };
  // Tables from the newest migration: a test that doesn't list them gets the API's "no such table" (404), like the live
  // site before the migration is applied.
  const NEWER = ["reflections", "goals", "habits", "habit_skips"];
  const log = [];
  const match = (row, col, cond) => {
    const [op, ...rest] = cond.split("."); const val = rest.join(".");
    const v = row[col];
    if (op === "eq") return String(v) === val;
    if (op === "neq") return String(v) !== val;
    if (op === "in") return val.replace(/^\(|\)$/g, "").split(",").includes(String(v));
    if (op === "gte") return String(v) >= val;
    if (op === "lte") return String(v) <= val;
    if (op === "lt") return String(v) < val;
    if (op === "gt") return String(v) > val;
    if (op === "is") return val === "null" ? v == null : String(v) === val;
    if (op === "not") return !match(row, col, rest.join("."));
    return true;
  };
  return page.route("https://fake.supabase.co/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const json = (b, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
    if (url.pathname.includes("/auth/v1/user")) return json({ id: user, email: "t@example.com", app_metadata: { provider: "email", providers: ["email"] }, identities: [] });
    if (url.pathname.includes("/auth/v1/")) return json({});
    const table = url.pathname.split("/").pop();
    if (url.pathname.includes("/rest/v1/rpc/")) {
      log.push(`RPC ${table}`); (tables.__rpc = tables.__rpc || []).push(table);
      if (!rpc[table]) return route.fulfill({ status: 204, body: "" });
      const args = JSON.parse(req.postData() || "{}");
      (tables.__rpcArgs = tables.__rpcArgs || []).push([table, args]);
      try { return json(rpc[table](args, tables) ?? null); } catch (e) { return json({ code: "P0001", message: e.message, details: null, hint: null }, 400); }
    }
    if (NEWER.includes(table) && !(table in tables)) {
      return json({ code: "PGRST205", message: `Could not find the table 'public.${table}' in the schema cache`, details: null, hint: null }, 404);
    }
    if (table === "users") { const one = (req.headers()["accept"] || "").includes("vnd.pgrst.object"); return json(one ? profile : [profile]); }
    tables[table] = tables[table] || [];
    const filters = [...url.searchParams.entries()].filter(([k]) => !["select", "order", "limit", "offset", "on_conflict", "columns"].includes(k));
    let rows = tables[table].filter((r) => filters.every(([k, v]) => match(r, k, v)));
    const one = (req.headers()["accept"] || "").includes("vnd.pgrst.object");
    const method = req.method();
    log.push(`${method} ${table}`);
    if (method === "GET") {
      const order = url.searchParams.get("order");
      if (order) {
        const keys = order.split(",").map((o) => o.split("."));
        rows = [...rows].sort((a, b) => { for (const [k, dir] of keys) { const c = String(a[k]).localeCompare(String(b[k]), undefined, { numeric: true }); if (c) return dir === "desc" ? -c : c; } return 0; });
      }
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = url.searchParams.get("limit"); rows = rows.slice(offset, limit ? offset + Number(limit) : undefined);
      const select = url.searchParams.get("select");
      if (select && select !== "*") {  // only the columns asked for, like the real API
        const cols = select.split(",").map((c) => c.trim());
        rows = rows.map((r) => Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]])));
      }
      return json(one ? rows[0] ?? null : rows);
    }
    if (method === "POST") {
      const body = JSON.parse(req.postData() || "{}");
      const conflict = (url.searchParams.get("on_conflict") || "").split(",").filter(Boolean);
      const made = (Array.isArray(body) ? body : [body]).map((b) => {
        const full = { user_id: user, ...b };
        const same = conflict.length && tables[table].find((r) => conflict.every((k) => String(r[k]) === String(full[k])));
        if (same) { Object.assign(same, b); return same; }  // an upsert
        ids[table] = (ids[table] || 100) + 1;
        const now = new Date(Date.now() + ids[table]).toISOString();  // later rows sort later
        const row = { [idCol[table] || "id"]: ids[table], created_at: now, updated_at: now, user_id: user, ...b };
        tables[table].push(row);
        if (table === "chat_messages") { const c = tables.chat_conversations.find((x) => x.conversation_id === row.conversation_id); if (c) c.updated_at = now; }
        return row;
      });
      const wantsRows = (req.headers()["prefer"] || "").includes("return=representation") || url.searchParams.has("select");
      return wantsRows ? json(one ? made[0] : made, 201) : route.fulfill({ status: 201, body: "" });
    }
    if (method === "PATCH") { const body = JSON.parse(req.postData() || "{}"); rows.forEach((r) => Object.assign(r, body)); return json(one ? rows[0] : rows); }
    if (method === "DELETE") {
      tables[table] = tables[table].filter((r) => !rows.includes(r));
      if (table === "chat_conversations") tables.chat_messages = (tables.chat_messages || []).filter((m) => rows.every((c) => c.conversation_id !== m.conversation_id));
      return json(rows);
    }
    return json([]);
  }).then(() => log);
}
