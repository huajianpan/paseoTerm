import { useCallback, useEffect, useRef, useState } from "react";
import type { Mesh } from "@/hooks/use-mesh";
import { api, ApiError, errorMessage } from "@/lib/api";
import type { ChatPost } from "@/lib/chat-attachments";
import { clearSentChatDraft } from "@/lib/chat-local";
import type { Message, MessageReference } from "@/lib/chat";
import i18n from "@/lib/i18n";

export type QueueChat = (body: ChatPost, quote?: MessageReference) => void;
export type QueuedMessage = {
  body: ChatPost; quote?: MessageReference; ts: number;
  state: "sending" | "failed"; retryOnReconnect: boolean; detail?: string;
};

const OUTBOX_PREFIX = "mesh:chat-outbox:";
const OUTBOX_LIMIT = 32;
const POST_TIMEOUT = 45_000;

function readOutbox(): QueuedMessage[] {
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(OUTBOX_PREFIX)).flatMap((key) => {
      try {
        const entry = JSON.parse(localStorage.getItem(key) || "null") as QueuedMessage | null;
        if (entry?.body?.sender !== "user" || typeof entry.body.text !== "string" || entry.body.mesh_attach ||
            typeof entry.body.conversationId !== "string" || key !== `${OUTBOX_PREFIX}${entry.body.clientId}` || !Number.isFinite(entry.ts)) return [];
        return [{ ...entry, state: "failed" as const }];
      } catch { return []; }
    }).sort((first, second) => first.ts - second.ts);
  } catch { return []; }
}

function saveEntry(entry: QueuedMessage) {
  if (entry.body.mesh_attach) return;
  try { localStorage.setItem(`${OUTBOX_PREFIX}${entry.body.clientId}`, JSON.stringify(entry)); } catch {}
}

function removeEntry(clientId: string) {
  try { localStorage.removeItem(`${OUTBOX_PREFIX}${clientId}`); } catch {}
}

export function outboxMessage({ body, quote, ts }: QueuedMessage): Message {
  return {
    id: body.clientId, clientId: body.clientId, conversationId: body.conversationId, sender: "user", kind: "chat", ts, quote,
    text: body.mesh_attach ? [body.text, JSON.stringify({ mesh_attach: body.mesh_attach })].filter(Boolean).join("\n") : body.text,
  };
}

export function useChatOutbox({ generation, subscribe }: Mesh, onDelivered: (message: Message) => void) {
  const [entries, setEntries] = useState(readOutbox);
  const current = useRef(entries);
  const mounted = useRef(false);
  const connectionVersion = useRef(0);
  const active = useRef<AbortController | null>(null);

  const commit = useCallback((next: QueuedMessage[]) => {
    current.current = next;
    setEntries(next);
  }, []);

  const settle = useCallback((message: Message) => {
    if (message.sender !== "user" || !message.clientId) return;
    const entry = current.current.find((item) => item.body.clientId === message.clientId);
    if (!entry || entry.body.conversationId !== (message.conversationId || "main")) return;
    clearSentChatDraft(entry.body.conversationId, entry.body.clientId);
    removeEntry(entry.body.clientId);
    commit(current.current.filter((item) => item !== entry));
  }, [commit]);

  const drain = useCallback(async () => {
    while (mounted.current && !active.current && navigator.onLine) {
      const entry = current.current.find((item) => item.state === "sending");
      if (!entry) return;
      const version = connectionVersion.current;
      const controller = new AbortController();
      active.current = controller;
      const timeout = setTimeout(() => controller.abort("timeout"), POST_TIMEOUT);
      try {
        const { message } = await api<{ message: Message }>("/api/messages", "POST", entry.body, controller.signal);
        if (mounted.current && active.current === controller) {
          if (message?.sender !== "user" || !message.id || (message.conversationId || "main") !== entry.body.conversationId) {
            throw new Error(i18n.t("服务器未确认消息送达"));
          }
          const delivered = { ...message, clientId: entry.body.clientId };
          onDelivered(delivered);
          settle(delivered);
        }
      } catch (failure) {
        const retryOnReconnect = !(failure instanceof ApiError) || [401, 408, 429].includes(failure.status) || failure.status >= 500;
        if (mounted.current && active.current === controller && current.current.includes(entry) &&
            !(retryOnReconnect && navigator.onLine && version !== connectionVersion.current)) {
          const detail = controller.signal.reason === "timeout" ? i18n.t("发送超时")
            : failure instanceof ApiError && failure.code === "quote_not_found" ? i18n.t("被引用的消息已不可用")
              : errorMessage(failure);
          const failed: QueuedMessage = { ...entry, state: "failed", retryOnReconnect, detail };
          saveEntry(failed);
          commit(current.current.map((item) => item === entry ? failed : item));
        }
      } finally {
        clearTimeout(timeout);
        if (active.current === controller) active.current = null;
      }
    }
  }, [commit, onDelivered, settle]);

  const wake = useCallback(() => {
    if (!navigator.onLine) return;
    connectionVersion.current += 1;
    const next = current.current.map((entry) => {
      if (entry.state !== "failed" || !entry.retryOnReconnect) return entry;
      const ready: QueuedMessage = { ...entry, state: "sending", detail: undefined };
      saveEntry(ready);
      return ready;
    });
    if (next.some((entry, index) => entry !== current.current[index])) commit(next);
    void drain();
  }, [commit, drain]);

  useEffect(() => {
    mounted.current = true;
    function offline() {
      active.current?.abort("offline");
      const next = current.current.map((entry) => {
        if (entry.state !== "sending") return entry;
        const failed: QueuedMessage = { ...entry, state: "failed", retryOnReconnect: true, detail: i18n.t("网络离线") };
        saveEntry(failed);
        return failed;
      });
      commit(next);
    }
    const unsubscribe = subscribe((frame) => {
      if (frame.type === "message" && frame.message) settle(frame.message as Message);
    });
    window.addEventListener("online", wake);
    window.addEventListener("offline", offline);
    return () => {
      mounted.current = false;
      active.current?.abort();
      active.current = null;
      unsubscribe();
      window.removeEventListener("online", wake);
      window.removeEventListener("offline", offline);
    };
  }, [commit, settle, subscribe, wake]);

  useEffect(() => { wake(); }, [generation, wake]);

  const enqueue: QueueChat = useCallback((body, quote) => {
    if (body.text.length > 4000) throw new Error(i18n.t("消息内容最多 4000 字符，请缩短后再发送"));
    if (current.current.length >= OUTBOX_LIMIT) throw new Error(i18n.t("发送队列已满，请重发或移除失败的消息"));
    const online = navigator.onLine;
    const entry: QueuedMessage = {
      body: { ...body }, quote, ts: Date.now(), state: online ? "sending" : "failed",
      retryOnReconnect: true, detail: online ? undefined : i18n.t("网络离线"),
    };
    saveEntry(entry);
    commit([...current.current, entry]);
    void drain();
  }, [commit, drain]);

  const retry = useCallback((clientId: string) => {
    const entry = current.current.find((item) => item.body.clientId === clientId && item.state === "failed");
    if (!entry) return "";
    if (!navigator.onLine) {
      const detail = i18n.t("网络离线");
      const offlineEntry: QueuedMessage = { ...entry, retryOnReconnect: true, detail };
      saveEntry(offlineEntry);
      commit(current.current.map((item) => item === entry ? offlineEntry : item));
      return detail;
    }
    const ready: QueuedMessage = { ...entry, state: "sending", retryOnReconnect: true, detail: undefined };
    saveEntry(ready);
    commit(current.current.map((item) => item === entry ? ready : item));
    void drain();
    return "";
  }, [commit, drain]);

  const discard = useCallback((clientId: string) => {
    const entry = current.current.find((item) => item.body.clientId === clientId && item.state === "failed");
    if (!entry) return;
    clearSentChatDraft(entry.body.conversationId, clientId);
    removeEntry(clientId);
    commit(current.current.filter((item) => item !== entry));
  }, [commit]);

  const isQueued = useCallback((clientId: string) => current.current.some((entry) => entry.body.clientId === clientId), []);
  return { entries, enqueue, isQueued, settle, retry, discard };
}
