import { api } from "@/lib/api";

export type Conversation = {
  id: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  createdAt: number;
  lastUserMsgAt: number;
  lastAt: number;
  runningCount: number;
  approvalCount: number;
  deviceScope: string[] | null;
};

export type ConversationPatch = Partial<Pick<Conversation, "title" | "pinned" | "archived" | "deviceScope">>;
export type ConversationCursor = { archived: number; pinned: number; lastAt: number; createdAt: number; id: string };
export type ConversationState = "active" | "archived" | "all";

export const CONVERSATION_PAGE_SIZE = 50;

const CONVERSATION_STORAGE_KEY = "mesh:chat-conversation";
const CONVERSATION_ID = /^[\w-]{1,128}$/;

export function readStoredConversationId() {
  try {
    const value = localStorage.getItem(CONVERSATION_STORAGE_KEY) || "";
    return CONVERSATION_ID.test(value) ? value : "main";
  } catch {
    return "main";
  }
}

export function storeConversationId(id: string) {
  try { localStorage.setItem(CONVERSATION_STORAGE_KEY, id); } catch {}
}

export async function fetchConversationsPage({ state = "active", cursor, limit = CONVERSATION_PAGE_SIZE, signal }: {
  state?: ConversationState;
  cursor?: ConversationCursor | null;
  limit?: number;
  signal?: AbortSignal;
} = {}) {
  const query = new URLSearchParams({ limit: String(limit) });
  if (state === "archived") query.set("archived", "only");
  else if (state === "all") query.set("archived", "all");
  if (cursor) {
    query.set("before_archived", String(cursor.archived));
    query.set("before_pinned", String(cursor.pinned));
    query.set("before_last_at", String(cursor.lastAt));
    query.set("before_created_at", String(cursor.createdAt));
    query.set("before_id", cursor.id);
  }
  return api<{ conversations: Conversation[]; next: ConversationCursor | null }>(`/api/conversations?${query}`, "GET", undefined, signal);
}

export async function fetchConversation(id: string, signal?: AbortSignal) {
  const data = await api<{ conversation: Conversation }>(`/api/conversations/${encodeURIComponent(id)}`, "GET", undefined, signal);
  return data.conversation;
}

export async function createConversation(title = "") {
  const data = await api<{ conversation: Conversation }>("/api/conversations", "POST", title ? { title } : {});
  return data.conversation;
}

export async function updateConversation(id: string, patch: ConversationPatch) {
  const data = await api<{ conversation: Conversation }>(`/api/conversations/${encodeURIComponent(id)}`, "PATCH", patch);
  return data.conversation;
}

export async function deleteConversation(id: string) {
  await api(`/api/conversations/${encodeURIComponent(id)}`, "DELETE");
}
