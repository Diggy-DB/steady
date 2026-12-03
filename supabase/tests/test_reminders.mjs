// The send-reminders function's logic (supabase/functions/send-reminders/send.js), including a real push: the actual
// web-push library encrypts a reminder for a made-up device and posts it to a local push service, which decrypts it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { Agent, createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import webpush from "web-push";
import ece from "http_ece";
import { payload, sameSecret, sendAll, topicOf } from "../functions/send-reminders/send.js";

const reminder = (endpoint, extra = {}) => ({ endpoint, p256dh: "k", auth: "a", title: "CSE 232 lecture", body: "Starts at 10:00 AM (in 15 min)",
  tag: "event|12|2026-12-07", url: "/", ...extra });

test("each reminder is sent; gone devices are listed, other failures counted", async () => {
  const outcomes = { "https://p/ok": null, "https://p/gone": 410, "https://p/missing": 404, "https://p/down": 500 };
  const seen = [];
  const result = await sendAll(Object.keys(outcomes).map((e) => reminder(e)), async (sub, body, options) => {
    seen.push({ sub, body: JSON.parse(body), options });
    if (outcomes[sub.endpoint]) throw Object.assign(new Error("push service"), { statusCode: outcomes[sub.endpoint] });
  });
  assert.deepEqual(result, { sent: 1, failed: 1, gone: ["https://p/gone", "https://p/missing"] });
  assert.deepEqual(seen[0].sub.keys, { p256dh: "k", auth: "a" });
  assert.equal(seen[0].body.title, "CSE 232 lecture");
  assert.equal(seen[0].options.TTL, 900);
  assert.equal(seen[0].options.topic, "event-12-2026-12-07");
});

test("topics are push-service safe", () => {
  assert.equal(topicOf("tasks|2026-12-08"), "tasks-2026-12-08");
  assert.ok(topicOf("x".repeat(80)).length <= 32);
});

test("the shared secret must match exactly and be long", () => {
  const s = "s".repeat(40);
  assert.ok(sameSecret(s, s));
  assert.ok(!sameSecret(s, `${s.slice(0, -1)}t`));
  assert.ok(!sameSecret("short", "short"));
  assert.ok(!sameSecret("", ""));
});

test("a real push: encrypted with web-push, received and decrypted by the device's key", async () => {
  const device = createECDH("prime256v1");
  device.generateKeys();
  const auth = randomBytes(16);
  let received;
  // web-push always speaks https, so the stand-in push service does too, with a throwaway certificate.
  const dir = mkdtempSync(join(tmpdir(), "push-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  const tls = { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) };
  const server = createServer(tls, (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { received = { headers: req.headers, body: Buffer.concat(chunks) }; res.writeHead(201); res.end(); });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const vapid = webpush.generateVAPIDKeys();
  webpush.setVapidDetails("https://diggy-db.github.io/steady/", vapid.publicKey, vapid.privateKey);
  const r = reminder(`https://127.0.0.1:${server.address().port}/push/abc`, {
    p256dh: device.getPublicKey().toString("base64url"), auth: auth.toString("base64url") });
  const agent = new Agent({ rejectUnauthorized: false });  // only for the throwaway certificate
  const result = await sendAll([r], (sub, body, options) => webpush.sendNotification(sub, body, { ...options, agent }));
  server.close();
  assert.deepEqual(result, { sent: 1, failed: 0, gone: [] });
  assert.equal(received.headers["content-encoding"], "aes128gcm");
  assert.match(received.headers.authorization, /^vapid t=.+, k=.+/);
  assert.equal(received.headers.ttl, "900");
  const plain = ece.decrypt(received.body, { version: "aes128gcm", privateKey: device, authSecret: auth.toString("base64url") });
  assert.deepEqual(JSON.parse(plain.toString()), JSON.parse(payload(r)));
});
