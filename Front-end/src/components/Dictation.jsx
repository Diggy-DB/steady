import { useEffect, useRef, useState } from "react";
import { ai } from "../lib/ai";
import { canRecord, clock, useRecorder } from "../lib/useRecorder";
import { Mic, Stop } from "./ui/icons";

const MINUTES = 10; // then it stops by itself, in case it was left on

// Speak instead of typing. What you say is written into the text box by Whisper on the AI server (the recording
// isn't kept). A long entry goes in 2-minute pieces: each is written down while you go on talking, and they
// land in the box in the order you said them.
// onText(words) adds a piece; onActive(true) while listening or writing, so the box isn't saved half done.
// autoStart: start listening as soon as it shows ("Speak entry").
export function Dictation({ onText, onActive, autoStart = false }) {
  const [writing, setWriting] = useState(0); // pieces being turned into text
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [failed, setFailed] = useState([]); // pieces that couldn't be turned into text, kept to try again
  const order = useRef(Promise.resolve());
  const shown = useRef(true);
  const said = useRef(onText);
  const longest = useRef(0);
  useEffect(() => {
    said.current = onText;
  });
  const mic = useRecorder({ upTo: MINUTES * 60, onTake: take, onError: setError });
  const listening = mic.seconds !== null;
  const active = listening || writing > 0;

  function take(blob, index) {
    if (blob.size < 1500) { // a tap, and nothing said
      if (index === 0) setError("That was too short to hear anything. Tap Speak, talk, then tap Stop.");
      return;
    }
    write([blob]);
  }

  function write(blobs) {
    setError("");
    for (const blob of blobs) {
      const result = ai.transcribe(blob).then((r) => ({ words: r.text }), (err) => ({ err })); // starts now
      setWriting((n) => n + 1);
      order.current = order.current.then(async () => {
        const { words, err } = await result;
        if (!shown.current) return;
        setWriting((n) => n - 1);
        if (err) {
          setFailed((f) => [...f, blob]);
          setError(`Couldn't turn that into text: ${err.message}`);
        } else if (words) said.current(words);
        else setError("I couldn't hear any words in that. Try again a little closer to the microphone.");
      });
    }
  }

  function retry() {
    const again = failed;
    setFailed([]);
    write(again);
  }

  function speak() {
    setError("");
    setNote("");
    longest.current = 0;
    mic.start();
  }

  // Stopped by itself at the time limit, not by Stop: say so.
  useEffect(() => {
    if (mic.seconds !== null) longest.current = mic.seconds;
  }, [mic.seconds]);
  useEffect(() => {
    if (!listening && longest.current >= MINUTES * 60 - 1) setNote(`Stopped after ${MINUTES} minutes. Tap Speak to go on.`);
  }, [listening]);

  useEffect(() => {
    onActive?.(active);
  }, [active, onActive]);

  useEffect(() => {
    shown.current = true;
    if (autoStart) speak();
    return () => {
      shown.current = false; // closed: answers still on the way are dropped
    };
  }, []);

  if (!canRecord()) return null;
  return (
    <div className="dictation">
      <div className="dictation-row">
        {listening ? (
          <>
            <button type="button" className="btn small mic-btn recording" onClick={() => mic.stop()}>
              <Stop width={16} height={16} /> Stop
            </button>
            <span className="dictation-status" role="status">
              <span className="rec-dot" aria-hidden="true" /> Listening {clock(mic.seconds)}
            </span>
          </>
        ) : (
          <button type="button" className="btn small surface mic-btn" onClick={speak}>
            <Mic width={16} height={16} /> Speak
          </button>
        )}
        {writing > 0 && <span className="dictation-status writing" role="status">Writing down what you said…</span>}
      </div>
      {error ? (
        <p className="alert" role="alert">
          {error}
          {failed.length > 0 && !listening && writing === 0 && (
            <button type="button" className="btn small surface" onClick={retry}>Try again</button>
          )}
        </p>
      ) : note ? (
        <p className="hint">{note}</p>
      ) : !active && (
        <p className="hint">Talk and it's written down for you. The recording goes to Steady's own AI server and isn't kept.</p>
      )}
    </div>
  );
}
