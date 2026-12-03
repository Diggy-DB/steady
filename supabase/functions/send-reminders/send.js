// Sending a batch of reminders (the logic of the send-reminders Edge Function, kept free of Deno so Node can test
// it with the real web-push library: supabase/tests/test_reminders.mjs).

// The notification a device shows (public/sw.js reads these fields).
export function payload(reminder) {
  return JSON.stringify({ title: reminder.title, body: reminder.body, tag: reminder.tag, url: reminder.url || "/" });
}

// Sends each reminder with `push(subscription, payload, options)`, which resolves or rejects like web-push's
// sendNotification (a rejection carries statusCode). A device the push service says is gone (404, 410) is listed in
// `gone`, to be removed. Returns {sent, failed, gone}.
export async function sendAll(reminders, push) {
  const result = { sent: 0, failed: 0, gone: [] };
  for (const r of reminders) {
    const subscription = { endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } };
    try {
      await push(subscription, payload(r), { TTL: 15 * 60, urgency: "high", topic: topicOf(r.tag) });
      result.sent += 1;
    } catch (error) {
      if (error?.statusCode === 404 || error?.statusCode === 410) result.gone.push(r.endpoint);
      else result.failed += 1;
    }
  }
  return result;
}

// A push "topic" replaces an earlier, undelivered message with the same topic (max 32 URL-safe characters).
export function topicOf(tag = "") {
  return tag.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 32) || undefined;
}

// Comparing secrets without leaking how much of them matched.
export function sameSecret(a = "", b = "") {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || a.length < 32) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
