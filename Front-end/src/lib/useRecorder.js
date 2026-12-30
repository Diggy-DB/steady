import { useEffect, useRef, useState } from "react";

// The microphone, for the chat's voice messages and journal dictation. The AI server turns each recording into
// text with Whisper (ai.transcribe); the audio isn't kept anywhere.

// Chrome and Firefox record WebM/Opus, Safari (iPhone and Mac) MP4/AAC; the AI server reads all of them.
const RECORD_TYPES = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"];
// One recording ("take") is at most 2 minutes: the AI server takes up to 2½.
export const TAKE_SECONDS = 120;

// Browsers only offer the microphone on https pages (and localhost).
export const canRecord = () =>
  typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== "undefined";

export const NO_MIC_PAGE = "The microphone only works when Steady is opened from its https address (the one on GitHub).";
export const NO_MIC_ALLOWED = "Steady can't use your microphone. Allow it for this site in your browser's settings, then tap the microphone again.";

// One recording at a time in the whole app: starting another (the next question's Speak) stops this one, and its
// words still go into its own box.
let active = null; // { owner, stop }

// m:ss
export const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

// Records the microphone. onTake(blob, index) gets each recording when it ends; onError(message) says why the
// microphone can't be used. With upTo above TAKE_SECONDS it keeps listening in new takes (long journal entries),
// so each one can be turned into text while the next is recorded, until stop() or upTo seconds in all.
// Returns { seconds, start, stop }: seconds is the time recorded so far, or null when not recording. stop(true)
// drops the take being recorded. Leaving the page (unmounting) does that too and lets the microphone go.
export function useRecorder({ onTake, onError, upTo = TAKE_SECONDS }) {
  const [seconds, setSeconds] = useState(null);
  const session = useRef(null); // { stream, recorder, timer, takeStarted, index, done, cancelled }
  const owner = useRef({});
  const callbacks = useRef({ onTake, onError });
  useEffect(() => {
    callbacks.current = { onTake, onError };
  });

  async function start() {
    if (session.current && !session.current.done) return;
    if (!canRecord()) {
      callbacks.current.onError?.(NO_MIC_PAGE);
      return;
    }
    if (active && active.owner !== owner.current) active.stop();
    const s = { stream: null, recorder: null, timer: null, takeStarted: 0, index: 0, done: false, cancelled: false };
    session.current = s;
    active = { owner: owner.current, stop: () => stop() };
    try {
      s.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      if (session.current === s) session.current = null;
      if (active?.owner === owner.current) active = null;
      if (!s.done) callbacks.current.onError?.(NO_MIC_ALLOWED);
      return;
    }
    if (s.done) { // stopped (or the page closed) while the browser asked for permission
      finish(s);
      return;
    }
    const started = Date.now();
    setSeconds(0);
    s.timer = setInterval(() => {
      const total = Math.floor((Date.now() - started) / 1000);
      setSeconds(total);
      if (total >= upTo) stop();
      else if (Date.now() - s.takeStarted >= TAKE_SECONDS * 1000 && s.recorder.state === "recording") s.recorder.stop(); // full: next take
    }, 250);
    record(s);
  }

  function record(s) {
    const type = RECORD_TYPES.find((t) => MediaRecorder.isTypeSupported?.(t));
    const rec = new MediaRecorder(s.stream, type ? { mimeType: type } : undefined);
    const chunks = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    rec.onstop = () => {
      const index = s.index++;
      if (!s.cancelled) callbacks.current.onTake?.(new Blob(chunks, { type: rec.mimeType || type || "audio/webm" }), index);
      if (s.done) finish(s);
      else record(s); // the take was full: keep listening in a new one
    };
    s.recorder = rec;
    s.takeStarted = Date.now();
    rec.start();
  }

  function finish(s) {
    clearInterval(s.timer);
    s.stream?.getTracks().forEach((t) => t.stop()); // the browser's "recording" light goes off
    if (session.current === s) {
      session.current = null;
      setSeconds(null);
      if (active?.owner === owner.current) active = null;
    }
  }

  function stop(cancel = false) {
    const s = session.current;
    if (!s || s.done) return;
    s.done = true;
    s.cancelled = cancel;
    // Recording: its onstop finishes. Between takes, the stopped take's onstop does. Still asking for permission:
    // start() does, once the browser answers.
    if (s.recorder?.state === "recording") s.recorder.stop();
  }

  useEffect(() => () => stop(true), []);

  return { seconds, start, stop };
}
