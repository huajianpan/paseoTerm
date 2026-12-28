import { compareMessageCursor, type MessageCursor, type MessageReference } from "@/lib/chat";
import i18n from "@/lib/i18n";

export type DraftSnippet = { key: string; title: string; content: string };
export type DraftTerminal = { sessionId: string; device: string; cwd: string; status: string; mark?: number };
export type ChatDraft = { text: string; snippets: DraftSnippet[]; quote?: MessageReference; terminals?: DraftTerminal[] };

export const emptyChatDraft: ChatDraft = { text: "", snippets: [] };

function draftKey(conversationId: string) {
  return `mesh:chat-draft:${conversationId}`;
}

export function readChatDraft(conversationId: string, isQueued: (id: string) => boolean): ChatDraft {
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey(conversationId)) || "null");
    if (!saved || (typeof saved.queuedId === "string" && isQueued(saved.queuedId))) return emptyChatDraft;
    const text = typeof saved.text === "string" ? saved.text.slice(0, 200_000) : "";
    const snippets = Array.isArray(saved.snippets) ? saved.snippets.flatMap((entry: Partial<DraftSnippet> | null) => {
      const content = typeof entry?.content === "string" ? entry.content.slice(0, 4000) : "";
      if (!content) return [];
      return [{
        key: typeof entry?.key === "string" && entry.key ? entry.key.slice(0, 128) : crypto.randomUUID(),
        title: typeof entry?.title === "string" && entry.title.trim() ? entry.title.trim().slice(0, 200) : i18n.t("片段"),
        content,
      }];
    }).slice(0, 50) : [];
    const original = saved.quote as Partial<MessageReference> | undefined;
    const quote = original?.conversationId === conversationId &&
      typeof original.sender === "string" && typeof original.snippet === "string" && isCursor(original)
      ? { id: original.id, ts: original.ts, conversationId, sender: (original as MessageReference).sender.slice(0, 64), snippet: (original as MessageReference).snippet.slice(0, 220) } : undefined;
    const terminals = Array.isArray(saved.terminals) ? saved.terminals.flatMap((entry: Partial<DraftTerminal> | null) =>
      typeof entry?.sessionId === "string" && entry.sessionId.length > 0 && entry.sessionId.length <= 128
        ? [{ sessionId: entry.sessionId, device: typeof entry.device === "string" ? entry.device.slice(0, 160) : "", cwd: typeof entry.cwd === "string" ? entry.cwd.slice(0, 8192) : "", status: typeof entry.status === "string" ? entry.status : "parked", ...(typeof entry.mark === "number" && entry.mark > 0 ? { mark: entry.mark } : {}) }]
        : []).slice(0, 8) : [];
    return { text, snippets, quote, ...(terminals.length ? { terminals } : {}) };
  } catch { return emptyChatDraft; }
}

export function writeChatDraft(conversationId: string, draft: ChatDraft, queuedId?: string) {
  try {
    if (!draft.text && !draft.snippets.length && !draft.quote && !draft.terminals?.length && !queuedId) localStorage.removeItem(draftKey(conversationId));
    else localStorage.setItem(draftKey(conversationId), JSON.stringify({ ...draft, queuedId }));
  } catch {}
}

export function clearSentChatDraft(conversationId: string, clientId: string) {
  try {
    const key = draftKey(conversationId);
    if (JSON.parse(localStorage.getItem(key) || "null")?.queuedId === clientId) localStorage.removeItem(key);
  } catch {}
}

function isCursor(value: unknown): value is MessageCursor {
  if (typeof value !== "object" || !value) return false;
  const cursor = value as Partial<MessageCursor>;
  return typeof cursor.id === "string" && cursor.id.length > 0 && cursor.id.length <= 128
    && typeof cursor.ts === "number" && Number.isSafeInteger(cursor.ts) && cursor.ts >= 0;
}

function readKey(conversationId: string) {
  return `mesh:chat-read:${conversationId}`;
}

export function readChatCursor(conversationId: string): MessageCursor | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(readKey(conversationId)) || "null");
    return isCursor(saved) ? saved : undefined;
  } catch { return undefined; }
}

export function writeChatCursor(conversationId: string, cursor: MessageCursor) {
  try {
    const previous = readChatCursor(conversationId);
    if (!previous || compareMessageCursor(cursor, previous) > 0) {
      localStorage.setItem(readKey(conversationId), JSON.stringify({ id: cursor.id, ts: cursor.ts }));
    }
  } catch {}
}
