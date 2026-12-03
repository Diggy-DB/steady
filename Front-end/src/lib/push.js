import { supabase } from "./supabase";

// Reminders as push notifications: this device's subscription (push_subscriptions) and the person's choices
// (reminder_settings). Supabase's scheduler sends the reminders (supabase/migrations/20261204120000_reminders.sql);
// the service worker (public/sw.js) shows them. iPhones only allow it once Steady is on the Home Screen.

const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY;
const BASE = import.meta.env.BASE_URL;

export const pushConfigured = Boolean(VAPID_PUBLIC_KEY);
export const pushSupported = () =>
  window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
export const isIphone = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
export const isInstalled = () => window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;

function check({ data, error }) {
  if (error) throw new Error(error.message);
  return data;
}

// The VAPID public key (base64url) as the bytes PushManager wants.
function keyBytes(base64url) {
  const base64 = (base64url + "=".repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

export function registerWorker() {
  return navigator.serviceWorker.register(`${BASE}sw.js`, { scope: BASE });
}

export async function deviceSubscription() {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration(BASE);
  return registration ? registration.pushManager.getSubscription() : null;
}

// Asks permission, subscribes this device, saves it, and shows a first notification so you see it works.
export async function turnOnReminders() {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error(permission === "denied"
      ? "notifications are blocked for this site. Allow them in your browser's or phone's settings, then try again"
      : "notifications weren't allowed");
  }
  const registration = await registerWorker();
  await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(VAPID_PUBLIC_KEY) });
  const { endpoint, keys } = subscription.toJSON();
  check(await supabase.from("push_subscriptions").upsert({ endpoint, p256dh: keys.p256dh, auth: keys.auth }, { onConflict: "endpoint" }));
  await registration.showNotification("Reminders are on", { body: "Steady will remind you before events and about tomorrow's tasks.", tag: "steady-on" });
  return subscription;
}

export async function turnOffReminders() {
  const subscription = await deviceSubscription();
  if (!subscription) return;
  check(await supabase.from("push_subscriptions").delete().eq("endpoint", subscription.endpoint));
  await subscription.unsubscribe();
}

export const REMINDER_DEFAULTS = { enabled: true, event_minutes: 15, task_hour: 20 };

export async function loadReminderSettings() {
  const row = check(await supabase.from("reminder_settings").select("enabled, event_minutes, task_hour").maybeSingle());
  return row ?? REMINDER_DEFAULTS;
}

export async function saveReminderSettings(changes) {
  check(await supabase.from("reminder_settings").upsert({ ...changes, updated_at: new Date().toISOString() }, { onConflict: "user_id" }));
}
