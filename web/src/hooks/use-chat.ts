import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Mesh } from "@/hooks/use-mesh";
import { usePageActive } from "@/hooks/use-page-active";
import { api, errorMessage } from "@/lib/api";
import { combineMessages, compareMessageCursor, fetchMessages, MESSAGE_LIMIT, messageWasRemoved,
  type Message, type MessageCursor, type MessageRemoval, type MessageWindow, type Workspace } from "@/lib/chat";
import { LIVE_RUNS, type Run } from "@/lib/runs";

const emptyWorkspace: Workspace = { pending: [], recent: [], runs: [], tasks: [] };
const MAX_CATCHUP_PAGES = 5;

export function useChat({ generation, healthy, subscribe }: Mesh, conversationId = "main", recentApprovals = false) {
  const active = usePageActive();
  const [messages, setMessages] = useState<Message[]>([]);
  const [workspace, setWorkspace] = useState(emptyWorkspace);
  const [initial, setInitial] = useState(true);
  const [older, setOlder] = useState(true);
  const [paging, setPaging] = useState(false);
  const [historyWindow, setHistoryWindow] = useState<MessageWindow>();
  const [summaryThrough, setSummaryThrough] = useState<MessageCursor | null>(null);
  const [editVersion, setEditVersion] = useState(0);
  const [syncVersion, setSyncVersion] = useState(0);
  const [error, setError] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");
  const loadedCursor = useRef<Message | undefined>(undefined);
  const oldestCursor = useRef<Message | undefined>(undefined);
  const requests = useRef({ messages: 0, workspace: 0 });
  const activeConversation = useRef(conversationId);
  const lastGeneration = useRef(generation);
  const seenEdits = useRef(new Set<string>());
  const historyEpoch = useRef(0);
  const windowRef = useRef<MessageWindow | undefined>(undefined);
  const pagingRequest = useRef<AbortController | undefined>(undefined);
  const deferredHistory = useRef<{ reset: boolean; removals: MessageRemoval[] }>({ reset: false, removals: [] });
  const recentApprovalsRef = useRef(recentApprovals);
  recentApprovalsRef.current = recentApprovals;

  const showWindow = useCallback((next?: MessageWindow, updateBoundary = true) => {
    pagingRequest.current?.abort();
    pagingRequest.current = undefined;
    setPaging(false);
    windowRef.current = next;
    setHistoryWindow(next);
    if (next && updateBoundary) setSummaryThrough(next.summaryThrough);
  }, []);

  const resetHistory = useCallback(() => {
    requests.current.messages++;
    historyEpoch.current++;
    loadedCursor.current = undefined;
    oldestCursor.current = undefined;
    setMessages([]);
    setSummaryThrough(null);
    setInitial(true);
    setOlder(true);
    showWindow();
  }, [showWindow]);

  const addMessage = useCallback((message: Message) => {
    if ((message.conversationId || "main") !== activeConversation.current) return;
    setMessages((current) => combineMessages(current, [message]));
  }, []);

  const setMessageFavorite = useCallback((id: string, saved: boolean) => {
    const update = (message: Message) => message.id === id ? { ...message, favorited: saved } : message;
    setMessages((current) => current.map(update));
    setHistoryWindow((current) => {
      if (!current) return current;
      const next = { ...current, messages: current.messages.map(update) };
      windowRef.current = next;
      return next;
    });
  }, []);

  const refreshMessages = useCallback(async (signal?: AbortSignal) => {
    const version = ++requests.current.messages;
    let settled = false;
    try {
      const cursor = loadedCursor.current;
      const fresh = await fetchMessages(cursor, "since", signal, conversationId);
      let updates = fresh.messages;
      let batch = updates;
      let pages = 0;
      let capped = false;
      while (cursor && batch.length === MESSAGE_LIMIT && batch.at(-1)!.ts >= cursor.ts) {
        if (pages >= MAX_CATCHUP_PAGES) {
          capped = true;
          break;
        }
        pages += 1;
        const page = await fetchMessages(batch.at(-1), "before", signal, conversationId);
        batch = page.messages.filter((item) => compareMessageCursor(item, cursor) > 0);
        updates = updates.concat(batch);
      }
      if (signal?.aborted || version !== requests.current.messages || activeConversation.current !== conversationId) return;
      if (capped) {
        const latest = combineMessages([], updates);
        oldestCursor.current = latest.at(-1);
        loadedCursor.current = latest[0];
        setOlder(true);
        setSummaryThrough(fresh.summaryThrough);
        setMessages(latest);
        setInitial(false);
        setError("");
        settled = true;
        return;
      }
      if (!cursor && !oldestCursor.current) {
        oldestCursor.current = updates.at(-1);
        setOlder(updates.length >= MESSAGE_LIMIT);
      }
      if (updates.length) loadedCursor.current = updates[0];
      setSummaryThrough(fresh.summaryThrough);
      setMessages((current) => combineMessages(current, updates));
      setInitial(false);
      setError("");
      settled = true;
    } catch (failure) {
      if (!signal?.aborted && version === requests.current.messages && activeConversation.current === conversationId) {
        setError(errorMessage(failure));
        settled = true;
      }
    } finally {
      if (settled) setSyncVersion((previous) => previous + 1);
    }
  }, [conversationId]);

  const removeMessages = useCallback((change: MessageRemoval) => {
    if (change.conversationId !== activeConversation.current || seenEdits.current.has(change.editId)) return;
    seenEdits.current.add(change.editId);
    if (seenEdits.current.size > 128) seenEdits.current.delete(seenEdits.current.values().next().value!);
    requests.current.messages++;
    historyEpoch.current++;
    setEditVersion((previous) => previous + 1);
    const retain = (message: Message) => !messageWasRemoved(message, change);
    setMessages((current) => current.filter(retain));
    if (change.from && loadedCursor.current && compareMessageCursor(loadedCursor.current, change.from) >= 0) {
      loadedCursor.current = undefined;
    }
    if (oldestCursor.current && messageWasRemoved(oldestCursor.current, change) && change.from) oldestCursor.current = undefined;
    const view = windowRef.current;
    if (view) {
      const remaining = view.messages.filter(retain);
      showWindow(remaining.length ? { ...view, messages: remaining,
        hasNewer: view.hasNewer && (!change.from || compareMessageCursor(change.from, view.messages[0]) > 0) } : undefined, false);
    } else {
      pagingRequest.current?.abort();
      pagingRequest.current = undefined;
      setPaging(false);
    }
  }, [showWindow]);

  const refreshWorkspace = useCallback(async (signal?: AbortSignal) => {
    const version = ++requests.current.workspace;
    try {
      const [approvals, runs, tasks] = await Promise.all([
        api<Pick<Workspace, "pending"> & Partial<Pick<Workspace, "recent">>>(`/api/agent-approvals?recent=${recentApprovalsRef.current ? "1" : "0"}&conversation=${encodeURIComponent(conversationId)}`, "GET", undefined, signal),
        api<Pick<Workspace, "runs">>(`/api/agent-runs?active=1&brief=1&conversation=${encodeURIComponent(conversationId)}`, "GET", undefined, signal),
        api<Pick<Workspace, "tasks">>(`/api/tasks?limit=50&conversation=${encodeURIComponent(conversationId)}`, "GET", undefined, signal),
      ]);
      if (signal?.aborted || version !== requests.current.workspace || activeConversation.current !== conversationId) return;
      setWorkspace((current) => ({
        ...current,
        pending: approvals.pending,
        runs: runs.runs,
        tasks: tasks.tasks,
        ...(approvals.recent !== undefined ? { recent: approvals.recent } : {}),
      }));
      setWorkspaceError("");
    } catch (failure) {
      if (!signal?.aborted && version === requests.current.workspace && activeConversation.current === conversationId) setWorkspaceError(errorMessage(failure));
    }
  }, [conversationId]);

  useEffect(() => {
    if (!active || !recentApprovals) return;
    const controller = new AbortController();
    void refreshWorkspace(controller.signal);
    return () => controller.abort();
  }, [active, recentApprovals, refreshWorkspace]);

  useLayoutEffect(() => {
    if (activeConversation.current !== conversationId) {
      activeConversation.current = conversationId;
      resetHistory();
      setWorkspace(emptyWorkspace);
      setError("");
      setWorkspaceError("");
    }
  }, [conversationId, resetHistory]);

  useEffect(() => {
    if (!active) {
      return subscribe((frame) => {
        const pending = deferredHistory.current;
        if (frame.type === "backup_imported" || frame.type === "history_cleaned") {
          deferredHistory.current = { reset: true, removals: [] };
        } else if (!pending.reset && frame.type === "messages_removed" && frame.conversationId === conversationId && typeof frame.editId === "string") {
          if (pending.removals.length < 128) pending.removals.push(frame as MessageRemoval);
          else deferredHistory.current = { reset: true, removals: [] };
        }
      });
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let messageTimer: ReturnType<typeof setTimeout>;
    function sync() { if (!document.hidden) void refreshWorkspace(controller.signal); }
    function catchUp() { if (!document.hidden) void refreshMessages(controller.signal); }
    function refreshVisible() { catchUp(); sync(); }
    const pending = deferredHistory.current;
    deferredHistory.current = { reset: false, removals: [] };
    if (pending.reset || (generation !== lastGeneration.current && lastGeneration.current > 0)) resetHistory();
    else for (const change of pending.removals) removeMessages(change);
    lastGeneration.current = generation;
    document.addEventListener("visibilitychange", refreshVisible);
    refreshVisible();
    const unsubscribe = subscribe((frame) => {
      if (frame.type === "backup_imported" || frame.type === "history_cleaned") {
        resetHistory();
        refreshVisible();
        return;
      }
      if (frame.type === "messages_removed") {
        if (frame.conversationId !== conversationId || typeof frame.editId !== "string") return;
        removeMessages(frame as MessageRemoval);
        refreshVisible();
        return;
      }
      if (document.hidden) return;
      if (frame.type === "message") {
        const message = frame.message as Message | undefined;
        if (!message?.id || (message.conversationId || "main") !== conversationId) return;
        if (frame.summaryThrough) {
          requests.current.messages++;
          setSummaryThrough(frame.summaryThrough as MessageCursor);
        }
        addMessage(message);
        clearTimeout(messageTimer);
        messageTimer = setTimeout(catchUp, 250);
      } else if (frame.type === "agent_run") {
        const run = frame.run as Run | undefined;
        if (!run?.id || (run.conversationId || "main") !== conversationId) return;
        setWorkspace((current) => {
          const runs = current.runs.filter((item) => item.id !== run.id);
          if (LIVE_RUNS.includes(run.status)) runs.unshift(run);
          return { ...current, runs };
        });
      } else if (frame.type === "task" || frame.type === "tasks_changed" || frame.type === "approvals_changed") {
        if (typeof frame.conversationId === "string" && frame.conversationId !== conversationId) return;
      } else if (frame.type !== "peer") return;
      clearTimeout(timer);
      timer = setTimeout(sync, 400);
    });
    return () => {
      controller.abort();
      unsubscribe();
      document.removeEventListener("visibilitychange", refreshVisible);
      clearTimeout(timer);
      clearTimeout(messageTimer);
    };
  }, [active, addMessage, conversationId, generation, refreshMessages, refreshWorkspace, removeMessages, resetHistory, subscribe]);

  useEffect(() => () => { pagingRequest.current?.abort(); }, []);

  useEffect(() => {
    if (!active || (healthy && !error && !workspaceError)) return;
    const controller = new AbortController();
    const interval = setInterval(() => {
      if (document.hidden) return;
      void refreshMessages(controller.signal);
      void refreshWorkspace(controller.signal);
    }, 15000);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, [active, error, healthy, refreshMessages, refreshWorkspace, workspaceError]);

  async function loadPage(direction: "before" | "after") {
    const view = windowRef.current;
    const cursor = view ? (direction === "before" ? view.messages.at(-1) : view.messages[0]) : oldestCursor.current;
    if (!cursor || pagingRequest.current || (direction === "after" && !view)) return false;
    const epoch = historyEpoch.current;
    const controller = new AbortController();
    pagingRequest.current = controller;
    setPaging(true);
    try {
      const { messages: page, summaryThrough: boundary } = await fetchMessages(cursor, direction, controller.signal, conversationId);
      if (controller.signal.aborted || epoch !== historyEpoch.current) return false;
      setSummaryThrough(boundary);
      const hasMore = page.length >= MESSAGE_LIMIT;
      if (view) {
        const next = {
          messages: page.length ? combineMessages(view.messages, page) : view.messages,
          summaryThrough: boundary,
          hasOlder: direction === "before" ? hasMore : view.hasOlder,
          hasNewer: direction === "after" ? hasMore : view.hasNewer,
        };
        windowRef.current = next;
        setHistoryWindow(next);
      } else {
        if (page.length) {
          oldestCursor.current = page.at(-1);
          setMessages((current) => combineMessages(current, page));
        }
        setOlder(hasMore);
      }
      setError("");
      return page.length > 0;
    } catch (failure) {
      if (!controller.signal.aborted && epoch === historyEpoch.current) setError(errorMessage(failure));
      return false;
    } finally {
      if (pagingRequest.current === controller) {
        pagingRequest.current = undefined;
        setPaging(false);
      }
    }
  }

  const current = activeConversation.current === conversationId;
  return {
    messages: current ? historyWindow?.messages ?? messages : [], liveMessages: current ? messages : [],
    workspace: current ? workspace : emptyWorkspace, initial: !current || initial, liveOlder: older,
    older: historyWindow?.hasOlder ?? older, newer: historyWindow?.hasNewer ?? false, inHistory: !!historyWindow,
    paging, error, workspaceError, syncVersion, summaryThrough: current ? summaryThrough : null, editVersion,
    refreshMessages, refreshWorkspace, addMessage, removeMessages, setMessageFavorite, showWindow,
    loadOlder: () => loadPage("before"), loadNewer: () => loadPage("after"),
  };
}
