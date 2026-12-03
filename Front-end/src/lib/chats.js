import { supabase } from "./supabase";

// The AI chat's history (chat_conversations, chat_messages), like Claude's: each app start opens a new chat, and
// past chats are listed, opened and continued from History. Row Level Security keeps them private.
// Messages are kept in the chat's shape: {sender: "USER" | "AI", text, suggestion_ids, run_id, error}.

function check({ data, error }) {
  if (error) throw new Error(error.message);
  return data;
}

// "Plan my week: I need to finish..." -> "Plan my week: I need to finish…" (the first message names the chat)
export function titleFrom(text) {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 60 ? `${one.slice(0, 59).trimEnd()}…` : one || "New chat";
}

export async function listConversations() {
  return check(
    await supabase.from("chat_conversations").select("conversation_id, title, updated_at")
      .order("updated_at", { ascending: false }).limit(100),
  );
}

export async function createConversation(title) {
  return check(await supabase.from("chat_conversations").insert({ title }).select("conversation_id, title, updated_at").single());
}

export async function deleteConversation(conversationId) {
  check(await supabase.from("chat_conversations").delete().eq("conversation_id", conversationId));
}

export async function saveMessage(conversationId, message) {
  const row = {
    conversation_id: conversationId,
    role: message.sender === "USER" ? "user" : "assistant",
    content: message.text.slice(0, 60000),
    suggestion_ids: (message.suggestions ?? []).map((s) => Number(s.suggestion_id)).filter(Number.isFinite),
    run_id: message.run_id ?? null,
    error: Boolean(message.error),
  };
  check(await supabase.from("chat_messages").insert(row));
}

// A conversation's messages, with each answer's suggestion cards as they are NOW (accepted, declined or pending).
export async function loadConversation(conversationId) {
  const rows = check(
    await supabase.from("chat_messages").select("message_id, role, content, suggestion_ids, run_id, error, created_at")
      .eq("conversation_id", conversationId).order("created_at").order("message_id"),
  );
  const ids = [...new Set(rows.flatMap((r) => r.suggestion_ids ?? []))];
  const cards = ids.length ? check(await supabase.from("ai_suggestions").select("*").in("suggestion_id", ids)) : [];
  const byId = new Map(cards.map((s) => [String(s.suggestion_id), {
    ...s, suggestion_id: String(s.suggestion_id), target_id: s.target_id == null ? null : String(s.target_id),
  }]));
  return rows.map((r) => ({
    id: `db-${r.message_id}`,
    sender: r.role === "user" ? "USER" : "AI",
    text: r.content,
    suggestions: (r.suggestion_ids ?? []).map((id) => byId.get(String(id))).filter(Boolean),
    run_id: r.run_id,
    error: r.error,
  }));
}

// 👍 / 👎 on an answer (ai_feedback): one per answer, a second tap changes it.
export async function rateAnswer({ run_id, rating, comment = "", question = "", answer = "" }) {
  check(await supabase.from("ai_feedback").upsert(
    { run_id, rating, comment: comment.slice(0, 1000), question: question.slice(0, 4000), answer: answer.slice(0, 8000) },
    { onConflict: "user_id,run_id" },
  ));
}
