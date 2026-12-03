import { useEffect, useRef, useState } from "react";
import { ai } from "../lib/ai";
import { createConversation, deleteConversation, listConversations, loadConversation, rateAnswer, saveMessage, titleFrom } from "../lib/chats";
import SuggestionCard from "./home/SuggestionCard";
import { Chat, History, Mic, Paperclip, Plus, Send, Sparkle, Speaker, Stop, ThumbDown, ThumbUp, Trash, X } from "./ui/icons";

// Message ids, unique for this page. (Not crypto.randomUUID: browsers only offer it on https and localhost, and the
// app also runs from a plain http address on the local network.)
let nextMessageId = 1;

// Chat with the AI service. Its replies can come with suggestions; each one is a card with
// "Yes" / "Not now". Only those buttons change the calendar or the journal, never the chat text.
// The paperclip sends a syllabus (PDF or photo): the AI reads it and suggests every deadline,
// exam and weekly class in it, as cards like any other suggestion.
// The microphone records a voice message; the AI server turns it into text (Whisper), which lands in the message
// box to check and send. Browsers only allow the microphone on https pages (and localhost).
// History (like Claude's): every conversation is saved (lib/chats.js). The app starts with a new chat, and opening the
// chat after 30 idle minutes starts another; past chats are in History, to open, continue or delete.
// `request` ({id, text}) opens the chat and sends that message, e.g. "Ask Steady" on the daily overview.
// (Restyled for the redesign; the logic is the same as before.)

const MAX_UPLOAD_MB = 15;
const FILE_TYPES = "application/pdf,image/jpeg,image/png,image/webp"; // phones turn HEIC photos into JPEG for these
const POLL_MS = 2500;
const GIVE_UP_MS = 6 * 60 * 1000;
const HISTORY_CHARS = 1500; // of each earlier message sent along (one very long reply mustn't break the chat)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_RECORD_SECONDS = 120;
// Chrome and Firefox record WebM/Opus, Safari (iPhone and Mac) MP4/AAC; the server reads all of them.
const RECORD_TYPES = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"];
const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const IDLE_NEW_CHAT_MS = 30 * 60 * 1000; // opening the chat after this long idle starts a new chat
const GREETING = {
  id: 0, // the greeting; new messages count up from 1
  sender: "AI",
  text: "Hi! Ask me anything about your schedule (type, or tap the microphone and speak), or tap the paperclip to send a syllabus (PDF or photo) and I'll suggest its deadlines, exams and classes.",
  suggestions: [],
};

// "3:40 PM" today, "Yesterday", "Tuesday" this week, else "Nov 18".
function when(iso) {
  const d = new Date(iso);
  const now = new Date();
  const days = Math.floor((new Date(now.toDateString()) - new Date(d.toDateString())) / 86400000);
  if (days === 0) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (days === 1) return "Yesterday";
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: "long" });
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// Ask for a background job (a chat answer or a syllabus import) until it's finished. A failed check (a blip
// in the connection, the server restarting) is tried again a few times before giving up: the job goes on.
async function waitFor(job, fetchJob, running, onTick) {
  const started = Date.now();
  let misses = 0;
  while (job.status === running) {
    if (Date.now() - started > GIVE_UP_MS) throw new Error("it's taking too long; try again in a few minutes");
    await sleep(POLL_MS);
    onTick(Math.round((Date.now() - started) / 1000));
    try {
      job = await fetchJob();
      misses = 0;
    } catch (err) {
      if (++misses >= 4) throw err;
    }
  }
  return job;
}

function ChatWidget({ events = [], onCalendarChanged, request, onSuggestionsMade }) {
  const [isOpen, setIsOpen] = useState(false);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(""); // "" = idle, otherwise what the AI is doing
  const [acceptingAll, setAcceptingAll] = useState(null); // id of the message whose cards are being accepted
  const [messages, setMessages] = useState([GREETING]);
  const [view, setView] = useState("chat"); // "chat" | "history"
  const [conversations, setConversations] = useState(null); // History's list; null = loading
  const [historyError, setHistoryError] = useState("");
  const [query, setQuery] = useState("");
  const conversation = useRef(null); // the open chat's id in chat_conversations; null = not saved yet
  const lastActive = useRef(Date.now());
  const [ratings, setRatings] = useState({}); // message id -> 1 | -1
  const [commenting, setCommenting] = useState(null); // the message a 👎 comment is being written for
  const [comment, setComment] = useState("");
  const [speaking, setSpeaking] = useState(null); // the message being read aloud
  const voiceDraft = useRef(""); // the words the microphone put in the box: a reply to them is read aloud
  const fileInput = useRef(null);
  const bottom = useRef(null);
  const inputRef = useRef(null);
  const [recording, setRecording] = useState(null); // null, or seconds recorded so far
  const recorder = useRef(null);
  const recordTimer = useRef(null);
  const cancelled = useRef(false);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, busy]);

  useEffect(() => {
    if (isOpen) inputRef.current?.focus();
  }, [isOpen]);

  // Back after a while: a new chat, so old messages don't greet you every time (they're in History). Decided before
  // the panel opens, so the old chat never flashes up first.
  function openChat() {
    if (messages.length > 1 && Date.now() - lastActive.current > IDLE_NEW_CHAT_MS) newChat();
    setIsOpen(true);
  }

  // `error`: a "Sorry, something went wrong" message, which isn't sent back to the AI as part of the chat.
  // Every message is also saved to the open conversation (started by the first message), unless `save` is false.
  function addMessage(sender, text, suggestions = [], error = false, extra = {}) {
    const message = { id: nextMessageId++, sender, text, suggestions, error, ...extra };
    setMessages((all) => [...all, message]);
    lastActive.current = Date.now();
    return message;
  }

  // Saving never gets in the chat's way: if it fails (offline, or the database isn't set up), the chat goes on.
  const saving = useRef(Promise.resolve());
  function remember(message, title) {
    saving.current = saving.current.then(async () => {
      try {
        if (conversation.current === null) conversation.current = (await createConversation(titleFrom(title ?? message.text))).conversation_id;
        await saveMessage(conversation.current, message);
      } catch (err) {
        console.warn("Couldn't save the chat message:", err.message);
      }
    });
    return saving.current;
  }

  function newChat() {
    if (recording !== null) stopRecording(true);
    conversation.current = null;
    setMessages([GREETING]);
    setInput("");
    setView("chat");
    lastActive.current = Date.now();
  }

  async function showHistory() {
    setView("history");
    setHistoryError("");
    setConversations(null);
    await saving.current; // the open chat's last message is in the list too
    try {
      setConversations(await listConversations());
    } catch (err) {
      setConversations([]);
      setHistoryError(err.message);
    }
  }

  async function openConversation(id) {
    setHistoryError("");
    try {
      const loaded = await loadConversation(id);
      conversation.current = id;
      setMessages([GREETING, ...loaded]);
      setView("chat");
      lastActive.current = Date.now();
    } catch (err) {
      setHistoryError(`Couldn't open that chat: ${err.message}`);
    }
  }

  async function removeConversation(c) {
    if (!window.confirm(`Delete the chat "${c.title}"? Its suggestions stay where they are.`)) return;
    try {
      await deleteConversation(c.conversation_id);
      setConversations((all) => all.filter((x) => x.conversation_id !== c.conversation_id));
      if (conversation.current === c.conversation_id) newChat();
      setView("history");
    } catch (err) {
      setHistoryError(`Couldn't delete it: ${err.message}`);
    }
  }

  // A message from elsewhere in the app (the overview's "Ask Steady"): open the chat and send it.
  const lastRequest = useRef(null);
  useEffect(() => {
    if (!request || request.id === lastRequest.current) return;
    lastRequest.current = request.id;
    openChat();
    setView("chat");
    send(request.text);
  }, [request]); // eslint-disable-line react-hooks/exhaustive-deps

  function handleSend(e) {
    e?.preventDefault();
    send(input.trim());
  }

  async function send(text) {
    if (text === "" || busy) return;
    // Earlier turns go along as history (final answers only), so follow-up questions work.
    const history = messages
      .slice(1)
      .filter((m) => !m.error)
      .slice(-10)
      .map((m) => ({ role: m.sender === "USER" ? "user" : "assistant", content: m.text.slice(0, HISTORY_CHARS) }));
    remember(addMessage("USER", text));
    const byVoice = Boolean(voiceDraft.current) && text.includes(voiceDraft.current.slice(0, 40));
    voiceDraft.current = "";
    setInput("");
    setBusy("Thinking…");
    try {
      const first = await ai.startChat(text, history);
      const job = await waitFor(first, () => ai.chatJob(first.chat_id), "thinking", (s) =>
        setBusy(`Thinking… ${s}s`),
      );
      const answer = addMessage("AI", job.reply, job.suggestions, false, { run_id: job.run_id, question: text });
      remember(answer);
      if (byVoice) speak(answer); // you spoke, so it answers out loud
      if (job.suggestions?.length) onSuggestionsMade?.();
    } catch (err) {
      remember(addMessage("AI", `Sorry, something went wrong: ${err.message}`, [], true));
    } finally {
      setBusy("");
    }
  }

  // ---- Spoken replies (the browser's own voice) and 👍 / 👎 ----

  const canSpeak = typeof window !== "undefined" && "speechSynthesis" in window;
  function speak(message) {
    if (!canSpeak) return;
    window.speechSynthesis.cancel();
    if (speaking === message.id) {
      setSpeaking(null); // a second tap stops it
      return;
    }
    const utterance = new SpeechSynthesisUtterance(message.text);
    utterance.lang = navigator.language || "en-US";
    utterance.onend = utterance.onerror = () => setSpeaking((now) => (now === message.id ? null : now));
    setSpeaking(message.id);
    window.speechSynthesis.speak(utterance);
  }
  useEffect(() => () => canSpeak && window.speechSynthesis.cancel(), [canSpeak]);
  useEffect(() => {
    if (!isOpen && canSpeak) window.speechSynthesis.cancel();
  }, [isOpen, canSpeak]);

  async function rate(message, rating, note = "") {
    setRatings((all) => ({ ...all, [message.id]: rating }));
    setCommenting(rating < 0 && !note ? message.id : null);
    const index = messages.findIndex((m) => m.id === message.id);
    const question = message.question ?? messages.slice(0, index).reverse().find((m) => m.sender === "USER")?.text ?? "";
    try {
      await rateAnswer({ run_id: message.run_id, rating, comment: note, question, answer: message.text });
    } catch (err) {
      console.warn("Couldn't save the rating:", err.message);
    }
  }

  // ---- Voice messages ----

  async function startRecording() {
    if (busy || recording !== null) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      addMessage("AI", "Voice messages need the microphone, which browsers only allow on a secure page. Open Steady from its https address (the one on GitHub).", [], true);
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      addMessage("AI", "Steady can't use your microphone. Allow it for this site in your browser's settings, then tap the microphone again.", [], true);
      return;
    }
    const type = RECORD_TYPES.find((t) => MediaRecorder.isTypeSupported?.(t));
    const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const chunks = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop()); // the browser's "recording" light goes off
      clearInterval(recordTimer.current);
      setRecording(null);
      if (!cancelled.current) sendVoice(new Blob(chunks, { type: rec.mimeType || type || "audio/webm" }));
    };
    recorder.current = rec;
    cancelled.current = false;
    rec.start();
    const started = Date.now();
    setRecording(0);
    recordTimer.current = setInterval(() => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      setRecording(seconds);
      if (seconds >= MAX_RECORD_SECONDS) rec.stop();
    }, 250);
  }

  function stopRecording(cancel = false) {
    cancelled.current = cancel;
    if (recorder.current?.state === "recording") recorder.current.stop();
  }

  async function sendVoice(blob) {
    if (blob.size < 1500) {
      addMessage("AI", "That was too short to hear anything. Tap the microphone, speak, then tap stop.", [], true);
      return;
    }
    setBusy("Turning your voice into text…");
    try {
      const { text } = await ai.transcribe(blob);
      if (text) {
        voiceDraft.current = text;
        setInput((before) => (before.trim() ? `${before.trim()} ${text}` : text));
      }
      else addMessage("AI", "I couldn't hear any words in that. Try again a little closer to the microphone.", [], true);
    } catch (err) {
      addMessage("AI", `Sorry, I couldn't turn that into text: ${err.message}`, [], true);
    } finally {
      setBusy("");
      setTimeout(() => inputRef.current?.focus(), 0); // to check it and send
    }
  }

  // Closing the chat (or leaving the page) stops the microphone and drops the recording.
  useEffect(() => {
    if (!isOpen) stopRecording(true);
  }, [isOpen]);
  useEffect(() => () => {
    stopRecording(true);
    clearInterval(recordTimer.current);
  }, []);

  async function handleFile(event) {
    const file = event.target.files?.[0];
    event.target.value = ""; // so choosing the same file again still works
    if (!file || busy) return;
    remember(addMessage("USER", `Attached: ${file.name}`), `Syllabus: ${file.name}`);
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
      remember(addMessage("AI", `That file is over ${MAX_UPLOAD_MB} MB. Try a smaller photo, or the PDF.`));
      return;
    }
    setBusy("Reading your syllabus…");
    try {
      const first = await ai.uploadSyllabus(file);
      const job = await waitFor(first, () => ai.syllabusImport(first.import_id), "reading", (s) =>
        setBusy(`Reading your syllabus… ${s}s (photos take longer)`),
      );
      remember(addMessage("AI", job.reply, job.suggestions));
      if (job.suggestions?.length) onSuggestionsMade?.();
    } catch (err) {
      remember(addMessage("AI", `Sorry, I couldn't read that file: ${err.message}`, [], true));
    } finally {
      setBusy("");
    }
  }

  function updateSuggestion(id, changes) {
    setMessages((all) =>
      all.map((m) => ({
        ...m,
        suggestions: m.suggestions.map((s) => (s.suggestion_id === id ? { ...s, ...changes } : s)),
      })),
    );
  }

  // Accept or decline one card. Returns true if the calendar changed.
  async function answer(suggestion, choice) {
    updateSuggestion(suggestion.suggestion_id, { answering: choice, error: null });
    try {
      const { status } =
        choice === "accept" ? await ai.accept(suggestion.suggestion_id) : await ai.decline(suggestion.suggestion_id);
      updateSuggestion(suggestion.suggestion_id, { status, error: null, answering: null });
      return status === "ACCEPTED";
    } catch (err) {
      // e.g. the time is no longer free, or another suggestion must be accepted first
      updateSuggestion(suggestion.suggestion_id, { error: err.message, answering: null });
      return false;
    }
  }

  async function handleAnswer(suggestion, choice) {
    if (await answer(suggestion, choice)) onCalendarChanged?.();
    onSuggestionsMade?.(); // the Home suggestions card shows the same suggestion
  }

  async function handleAcceptAll(message) {
    setAcceptingAll(message.id);
    let changed = false;
    for (const s of message.suggestions.filter((s) => s.status === "PENDING" && !s.answering)) {
      changed = (await answer(s, "accept")) || changed; // one at a time, so each is checked against the last
    }
    setAcceptingAll(null);
    if (changed) onCalendarChanged?.();
    onSuggestionsMade?.();
  }

  return (
    <>
      {isOpen && (
        <section className="chat-panel box" aria-labelledby="chat-title">
          <div className="card-header fill-purple">
            <h2 id="chat-title"><Sparkle /> {view === "history" ? "Your chats" : "Steady AI"}</h2>
            <div className="chat-head-actions">
              <button type="button" className="btn icon-btn surface" onClick={view === "history" ? () => setView("chat") : showHistory}
                aria-label={view === "history" ? "Back to the chat" : "Chat history"} title={view === "history" ? "Back to the chat" : "Chat history"}
                aria-pressed={view === "history"} disabled={recording !== null}>
                <History />
              </button>
              <button type="button" className="btn icon-btn surface" onClick={newChat} aria-label="New chat" title="New chat"
                disabled={Boolean(busy)}>
                <Plus />
              </button>
              <button type="button" className="btn icon-btn surface" onClick={() => setIsOpen(false)} aria-label="Close chat"><X /></button>
            </div>
          </div>
          {view === "history" ? (
            <div className="chat-history">
              <label htmlFor="chat-search" className="sr-only">Search your chats</label>
              <input id="chat-search" className="inp" placeholder="Search your chats" value={query}
                onChange={(e) => setQuery(e.target.value)} autoComplete="off" />
              {historyError && <p className="alert" role="alert">{historyError}</p>}
              {conversations === null ? (
                <p className="hint" role="status">Loading your chats…</p>
              ) : (() => {
                const found = conversations.filter((c) => c.title.toLowerCase().includes(query.trim().toLowerCase()));
                if (!found.length) return <p className="empty">{query.trim() ? "No chats match that." : "No chats yet. They'll show up here."}</p>;
                return (
                  <ul className="history-list">
                    {found.map((c) => (
                      <li key={c.conversation_id} className={conversation.current === c.conversation_id ? "current" : ""}>
                        <button type="button" className="history-item" onClick={() => openConversation(c.conversation_id)}>
                          <span className="t">{c.title}</span>
                          <span className="m">{when(c.updated_at)}</span>
                        </button>
                        <button type="button" className="btn icon-btn surface" onClick={() => removeConversation(c)}
                          aria-label={`Delete the chat: ${c.title}`} title="Delete this chat">
                          <Trash />
                        </button>
                      </li>
                    ))}
                  </ul>
                );
              })()}
            </div>
          ) : (
          <>
          <div className="chat-messages" aria-live="polite">
            {messages.map((m) => {
              const pending = m.suggestions.filter((s) => s.status === "PENDING").length;
              return (
                <div key={m.id} className={`chat-msg ${m.sender === "USER" ? "user" : "ai"}`}>
                  <p className="chat-bubble">{m.text}</p>
                  {m.sender === "AI" && m.id !== 0 && !m.error && (
                    <div className="msg-actions">
                      {canSpeak && (
                        <button type="button" className={`msg-act ${speaking === m.id ? "on" : ""}`} onClick={() => speak(m)}
                          aria-label={speaking === m.id ? "Stop reading aloud" : "Read aloud"} aria-pressed={speaking === m.id}>
                          <Speaker />
                        </button>
                      )}
                      {m.run_id && (
                        <>
                          <button type="button" className={`msg-act ${ratings[m.id] === 1 ? "on" : ""}`} onClick={() => rate(m, 1)}
                            aria-label="Good answer" aria-pressed={ratings[m.id] === 1}>
                            <ThumbUp />
                          </button>
                          <button type="button" className={`msg-act ${ratings[m.id] === -1 ? "on" : ""}`} onClick={() => rate(m, -1)}
                            aria-label="Bad answer" aria-pressed={ratings[m.id] === -1}>
                            <ThumbDown />
                          </button>
                        </>
                      )}
                    </div>
                  )}
                  {commenting === m.id && (
                    <form className="msg-comment" onSubmit={(e) => { e.preventDefault(); rate(m, -1, comment.trim() || "(no comment)"); setComment(""); }}>
                      <label htmlFor={`why-${m.id}`} className="sr-only">What went wrong?</label>
                      <input id={`why-${m.id}`} className="inp" value={comment} onChange={(e) => setComment(e.target.value)}
                        placeholder="What went wrong? (optional)" maxLength={1000} autoComplete="off" />
                      <button type="submit" className="btn small">Send</button>
                    </form>
                  )}
                  {ratings[m.id] && commenting !== m.id && <p className="msg-thanks" role="status">Thanks for the feedback.</p>}
                  {pending > 1 && (
                    <button type="button" className="btn small green" onClick={() => handleAcceptAll(m)} disabled={acceptingAll !== null}>
                      {acceptingAll === m.id ? "Accepting…" : `Accept all ${pending}`}
                    </button>
                  )}
                  {m.suggestions.length > 0 && (
                    <ul className="sugg-list">
                      {m.suggestions.map((s) => (
                        <SuggestionCard key={s.suggestion_id} suggestion={s} events={events} onAnswer={handleAnswer} variant="chat" />
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
            {busy && (
              <div className="chat-msg ai">
                <p className="chat-bubble thinking" role="status">{busy}</p>
              </div>
            )}
            <div ref={bottom} />
          </div>
          <form className="chat-composer" onSubmit={handleSend}>
            <input ref={fileInput} type="file" accept={FILE_TYPES} onChange={handleFile} hidden />
            {recording !== null ? (
              <>
                <button type="button" className="btn icon-btn mic-btn recording" onClick={() => stopRecording(false)}
                  title="Stop and turn it into text" aria-label="Stop recording and turn it into text">
                  <Stop />
                </button>
                <span className="recording-note" role="status">
                  <span className="rec-dot" aria-hidden="true" /> Recording {clock(recording)}
                </span>
                <button type="button" className="btn small surface" onClick={() => stopRecording(true)}>Cancel</button>
              </>
            ) : (
            <>
            <button type="button" className="btn icon-btn surface" onClick={() => fileInput.current?.click()} disabled={Boolean(busy)}
              title="Send a syllabus (PDF or photo)" aria-label="Send a syllabus (PDF or photo)">
              <Paperclip />
            </button>
            <button type="button" className="btn icon-btn surface mic-btn" onClick={startRecording} disabled={Boolean(busy)}
              title="Voice message" aria-label="Record a voice message">
              <Mic />
            </button>
            <label htmlFor="chat-input" className="sr-only">Message Steady</label>
            <input id="chat-input" ref={inputRef} className="inp" value={input} onChange={(e) => setInput(e.target.value)}
              placeholder="Ask Steady…" disabled={Boolean(busy)} autoComplete="off" />
            <button type="submit" className="btn icon-btn" disabled={Boolean(busy) || !input.trim()} aria-label="Send">
              <Send />
            </button>
            </>
            )}
          </form>
          </>
          )}
        </section>
      )}
      <button type="button" className="chat-fab" onClick={() => (isOpen ? setIsOpen(false) : openChat())} aria-label={isOpen ? "Close chat" : "Open chat with Steady"}
        aria-expanded={isOpen}>
        <Chat />
      </button>
    </>
  );
}

export default ChatWidget;
