// Sends due reminders as push notifications. Called every 5 minutes by Supabase's scheduler (pg_cron + pg_net, set up
// by supabase/setup/reminders_cron.sql) with the reminders from collect_reminders() and a shared secret; nothing else
// can use it. It reads no database: a device that's gone is removed with push_failed(secret, endpoints), as the
// public anon role. No admin key anywhere.
//
// Deploy (from the repository root):
//   supabase functions deploy send-reminders --no-verify-jwt --project-ref <ref>
//   supabase secrets set --project-ref <ref> CRON_SECRET=... VAPID_PUBLIC_KEY=... VAPID_PRIVATE_KEY=... VAPID_SUBJECT=https://...
// --no-verify-jwt: the scheduler sends no login token; the shared secret is checked instead.
import webpush from "npm:web-push@3.6.7";
import { sameSecret, sendAll } from "./send.js";

Deno.serve(async (request: Request) => {
  const secret = Deno.env.get("CRON_SECRET") ?? "";
  if (request.method !== "POST" || !sameSecret(request.headers.get("x-cron-secret") ?? "", secret)) {
    return new Response("Not found", { status: 404 });
  }
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = Deno.env.toObject();
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !VAPID_SUBJECT) return new Response("Push keys aren't set.", { status: 500 });
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

  const body = await request.json().catch(() => ({}));
  const reminders = Array.isArray(body?.reminders) ? body.reminders.slice(0, 500) : [];
  const result = await sendAll(reminders, (subscription, payload, options) => webpush.sendNotification(subscription, payload, options));

  if (result.gone.length) {
    await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/rpc/push_failed`, {
      method: "POST",
      headers: { apikey: Deno.env.get("SUPABASE_ANON_KEY") ?? "", Authorization: `Bearer ${Deno.env.get("SUPABASE_ANON_KEY") ?? ""}`,
                 "Content-Type": "application/json" },
      body: JSON.stringify({ secret, endpoints: result.gone }),
    }).catch(() => {});
  }
  return Response.json({ sent: result.sent, failed: result.failed, removed: result.gone.length });
});
