import { api } from "@/lib/api";

export const TERMBOT_HISTORY_PREFIX = "paseoterm.termbot.session.";

export type TermBotMessage = {
  role: "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
};

export type TermBotCard = {
  id: string;
  name: string;
  command?: string;
  // Tool arguments JSON for non-terminal tools, so a waiting card can
  // still execute after a reload (never replayed automatically).
  args?: string;
  status: "waiting" | "sending" | "done" | "skipped" | "error";
  detail?: string;
};

export type TermBotStoredState = { messages: TermBotMessage[]; cards: TermBotCard[] };

export type TermBotHistorySummary = {
  id: string;
  peerId: string;
  peerAtName: string;
  sessionId: string;
  cwd: string;
  title: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  reconnectedAt: number;
  status: "live" | "parked" | "ended";
};

export type TermBotHistoryRecord = TermBotHistorySummary & TermBotStoredState;

export function termBotStorageKey(peerId: string, sessionId: string) {
  return TERMBOT_HISTORY_PREFIX + encodeURIComponent(`${peerId}:${sessionId}`);
}

export function sliceAlignedMessages(messages: TermBotMessage[], maxCount: number): TermBotMessage[] {
  if (!messages.length || maxCount <= 0) return [];
  const start = Math.max(0, messages.length - maxCount);
  let index = start;
  while (index < messages.length && messages[index].role !== "user") index += 1;
  if (index < messages.length) return messages.slice(index);
  let fallback = start - 1;
  while (fallback >= 0 && messages[fallback].role !== "user") fallback -= 1;
  return fallback >= 0 ? messages.slice(fallback, fallback + maxCount) : [];
}

export function loadTermBotState(key: string): TermBotStoredState {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "null");
    return {
      messages: Array.isArray(value?.messages) ? sliceAlignedMessages(value.messages as TermBotMessage[], 200) : [],
      cards: Array.isArray(value?.cards) ? value.cards.slice(-200) : [],
    };
  } catch { return { messages: [], cards: [] }; }
}

export async function migrateLegacyTermBotHistory() {
  let migrated = 0;
  let failed = 0;
  let keys: string[] = [];
  try {
    keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) || "")
      .filter((key) => key.startsWith(TERMBOT_HISTORY_PREFIX));
  } catch { return { migrated, failed: 1 }; }
  for (const key of keys) {
    const encoded = key.slice(TERMBOT_HISTORY_PREFIX.length);
    let identity: string;
    try { identity = decodeURIComponent(encoded); } catch { failed += 1; continue; }
    const split = identity.lastIndexOf(":");
    if (split <= 0 || split >= identity.length - 1) { failed += 1; continue; }
    const peerId = identity.slice(0, split);
    const sessionId = identity.slice(split + 1);
    const state = loadTermBotState(key);
    if (!state.messages.length && !state.cards.length) {
      try { localStorage.removeItem(key); } catch {}
      continue;
    }
    try {
      await api<{ id: string }>("/api/termbot/sessions", "PUT", {
        id: crypto.randomUUID(), peerId, sessionId, cwd: "", messages: state.messages, cards: state.cards,
      });
      localStorage.removeItem(key);
      migrated += 1;
    } catch { failed += 1; }
  }
  return { migrated, failed };
}
