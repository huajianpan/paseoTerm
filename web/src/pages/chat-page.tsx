import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, Bookmark, History, Search, ShieldCheck, Square } from "lucide-react";
import { Block, Button, Flexbox, Input, Segmented, Spin, Tabs, Tag, Text } from "@lobehub/ui";
import { Drawer, Modal } from "@/components/page-dialogs";
import { BackupPanel, type BackupAction } from "@/components/backup-panel";
import { ApprovalCard, ApprovalSummary, ChatCard, ChatSkeleton, ToolChip } from "@/components/chat-cards";
import { ChatComposer, type ChatComposerHandle } from "@/components/chat-composer";
import { ChatFavoritesDrawer, useChatFavorites } from "@/components/chat-favorites";
import { ClampedText } from "@/components/clamped-text";
import { ConversationDrawer } from "@/components/conversation-drawer";
import { ConfirmAction, HelpTip } from "@/components/form-tools";
import { Feedback, PageHeading, Pager, timestamp } from "@/components/page-tools";
import { RunDetail } from "@/components/run-detail";
import { RunStatusBadge } from "@/components/run-status-badge";
import { useChat } from "@/hooks/use-chat";
import { outboxMessage, useChatOutbox, type QueueChat, type QueuedMessage } from "@/hooks/use-chat-outbox";
import { useCompactScreen } from "@/hooks/use-compact";
import { usePageActive } from "@/hooks/use-page-active";
import type { Mesh } from "@/hooks/use-mesh";
import type { Peer, Role } from "@/hooks/use-peers";
import { useResource } from "@/hooks/use-resource";
import { api, ApiError, errorMessage } from "@/lib/api";
import { approvalGroups, CHAT_AVATARS_PATH, combineMessages, COMMANDS, compareMessageCursor, fetchMessages, fetchMessageWindow,
  MESSAGE_LIMIT, readRunStripPreferences, saveRunStripPreferences, stripMessagePayloads,
  type ChatAvatars, type Message, type MessageCursor, type MessageEdit, type MessageReference, type MessageRemoval, type RunStripPreferences } from "@/lib/chat";
import { dayKey, dayLabel } from "@/lib/chat-format";
import { readChatCursor, writeChatCursor } from "@/lib/chat-local";
import { CONVERSATION_PAGE_SIZE, createConversation, deleteConversation, fetchConversation, fetchConversationsPage,
  readStoredConversationId, storeConversationId, updateConversation, type Conversation, type ConversationCursor,
  type ConversationPatch } from "@/lib/conversations";
import { elapsed, LIVE_RUNS, liveElapsed, plainTitle, runHeartbeat, runState, runTokenUsage, type Run } from "@/lib/runs";

type FlowItem =
  | { type: "day"; key: string; ts: number }
  | { type: "message"; message: Message; grouped: boolean };
type MessageTarget = MessageCursor & { conversationId: string };
type ReadVisit = { conversationId: string; cursor?: MessageCursor; waitForSync?: number };
type ActiveDrawer = null | "conversations" | "search" | "favorites" | "runs";
type PendingSwitch = { type: "conversation"; id: string } | { type: "locate"; target: MessageTarget };
type CancellingTarget = { id: string; agent: boolean };

function scrollToRow(container: HTMLDivElement, id: string, prefix = "message-") {
  const element = document.getElementById(`${prefix}${id}`);
  if (!element || !container.contains(element)) return false;
  container.scrollTop += element.getBoundingClientRect().top - container.getBoundingClientRect().top - 12;
  return true;
}

function flashMessage(id: string) {
  const element = document.getElementById(`message-${id}`);
  if (!element) return;
  element.classList.remove("mesh-message-flash");
  void element.offsetWidth;
  element.classList.add("mesh-message-flash");
  setTimeout(() => element.classList.remove("mesh-message-flash"), 2400);
}

function mergeConversationList(current: Conversation[], incoming: Conversation[]) {
  const entries = new Map(current.map((conversation) => [conversation.id, conversation]));
  for (const conversation of incoming) entries.set(conversation.id, conversation);
  return Array.from(entries.values());
}

const ChatSearchDrawer = memo(function ChatSearchDrawer({ open, onClose, conversationId, conversationEntries, onLocate }: {
  open: boolean;
  onClose: () => void;
  conversationId: string;
  conversationEntries: Conversation[];
  onLocate: (target: MessageTarget) => void;
}) {
  const { t } = useTranslation();
  const [searchQuery, setSearchQuery] = useState("");
  const [searchScope, setSearchScope] = useState<"current" | "all">("current");
  const [searchResults, setSearchResults] = useState<MessageReference[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchingMore, setSearchingMore] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [searchedQuery, setSearchedQuery] = useState("");
  const [searchedScope, setSearchedScope] = useState<"current" | "all">("current");
  const [searchedConversationId, setSearchedConversationId] = useState(conversationId);
  const [searchNext, setSearchNext] = useState<MessageCursor | null>(null);
  const [searchScanLimit, setSearchScanLimit] = useState(0);
  const searchSeq = useRef(0);
  const searchAbort = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    if (searchedScope !== "current" || searchedConversationId === conversationId) return;
    searchAbort.current?.abort();
    searchSeq.current += 1;
    setSearchResults([]);
    setSearchedQuery("");
    setSearchNext(null);
    setSearchScanLimit(0);
    setSearching(false);
    setSearchingMore(false);
    setSearchError("");
    setSearchedConversationId(conversationId);
  }, [conversationId, searchedConversationId, searchedScope]);

  useEffect(() => () => searchAbort.current?.abort(), []);

  function runSearch(scope: "current" | "all" = searchScope, cursor?: MessageCursor, queryOverride?: string) {
    const query = (queryOverride ?? searchQuery).trim();
    const seq = ++searchSeq.current;
    searchAbort.current?.abort();
    if (!query) {
      setSearchResults([]); setSearchedQuery(""); setSearchNext(null); setSearchScanLimit(0);
      setSearching(false); setSearchingMore(false); setSearchError("");
      return;
    }
    const controller = new AbortController();
    searchAbort.current = controller;
    if (cursor) setSearchingMore(true);
    else {
      setSearchedQuery(query);
      setSearchedScope(scope);
      setSearchedConversationId(conversationId);
      setSearchResults([]);
      setSearchNext(null);
      setSearchScanLimit(0);
      setSearching(true);
    }
    setSearchError("");
    const params = new URLSearchParams({ q: query, limit: "30" });
    if (scope === "current") params.set("conversation", conversationId);
    if (cursor) {
      params.set("before_ts", String(cursor.ts));
      params.set("before_id", cursor.id);
    }
    api<{ results: MessageReference[]; next: MessageCursor | null; scanLimit: number }>(`/api/messages/search?${params}`, "GET", undefined, controller.signal)
      .then((data) => {
        if (searchSeq.current !== seq || controller.signal.aborted) return;
        setSearchResults((current) => cursor
          ? [...current, ...data.results.filter((item) => !current.some((existing) => existing.id === item.id))]
          : data.results);
        setSearchNext(data.next);
        setSearchScanLimit(data.scanLimit || 0);
        setSearchError("");
      })
      .catch((failure) => {
        if (searchSeq.current === seq && !controller.signal.aborted) setSearchError(errorMessage(failure));
      })
      .finally(() => {
        if (searchSeq.current === seq) {
          setSearching(false);
          setSearchingMore(false);
        }
      });
  }

  const title = (
    <Flexbox horizontal align="center" gap={6}>
      <span>{t("搜索消息")}</span>
      {!!searchedQuery && searchScanLimit > 0 && (
        <HelpTip
          label={t("搜索消息")}
          help={t("搜索范围：最近 {{count}} 条消息", { count: searchScanLimit.toLocaleString() })}
        />
      )}
    </Flexbox>
  );

  return (
    <Drawer
      open={open}
      onClose={() => { searchAbort.current?.abort(); onClose(); }}
      title={title}
      placement="right"
      width="min(100vw, 30rem)"
    >
      <Flexbox gap={10}>
        <Input
          autoFocus
          value={searchQuery}
          placeholder={t("输入关键词搜索聊天记录")}
          aria-label={t("搜索消息")}
          maxLength={100}
          suffix={(
            <Button htmlType="button" variant="ghost" size="small" shape="circle" icon={<Search size={16} />}
              title={t("搜索消息")} aria-label={t("搜索消息")} onClick={() => runSearch()} />
          )}
          onChange={(event) => setSearchQuery(event.target.value)}
          onPressEnter={() => runSearch()}
        />
        <Segmented
          block
          value={searchScope}
          options={[{ label: t("当前会话"), value: "current" }, { label: t("全部会话"), value: "all" }]}
          onChange={(value) => {
            const scope = value as "current" | "all";
            setSearchScope(scope);
            if (searchQuery.trim()) runSearch(scope);
          }}
        />
        <Feedback inline error={searchError} />
        {searching && <Flexbox horizontal align="center" gap={8}><Spin size="small" /><Text type="secondary" fontSize={13}>{t("正在搜索…")}</Text></Flexbox>}
        {!searching && !searchingMore && searchedQuery && !searchResults.length && !searchError && (
          <Text type="secondary" fontSize={13}>{t("没有匹配的消息")}</Text>
        )}
        <Flexbox gap={6}>
          {searchResults.map((result) => {
            const at = result.snippet.toLowerCase().indexOf(searchedQuery.toLowerCase());
            const query = searchedQuery;
            const senderLabel = result.sender === "user" ? t("我") : result.sender === "云端" ? t("云端") : result.sender;
            return (
              <Block
                key={result.id}
                role="button"
                tabIndex={0}
                variant="outlined"
                padding={10}
                style={{ cursor: "pointer" }}
                onClick={() => onLocate(result)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onLocate(result);
                  }
                }}
              >
                <Flexbox gap={4}>
                  <Flexbox horizontal align="center" gap={8}>
                    <Text strong fontSize={12}>{senderLabel}</Text>
                    {searchedScope === "all" && result.conversationId !== conversationId && (
                      <Tag>{conversationEntries.find((item) => item.id === result.conversationId)?.title || result.conversationId}</Tag>
                    )}
                    <Text type="secondary" fontSize={11} style={{ marginLeft: "auto" }}>{timestamp(result.ts)}</Text>
                  </Flexbox>
                  <Text fontSize={13} style={{ overflowWrap: "anywhere" }}>
                    {at >= 0 ? <>{result.snippet.slice(0, at)}<mark className="mesh-search-mark">{result.snippet.slice(at, at + query.length)}</mark>{result.snippet.slice(at + query.length)}</> : result.snippet}
                  </Text>
                </Flexbox>
              </Block>
            );
          })}
          {searchNext && !searching && (
            <Button htmlType="button" variant="outline" size="small" loading={searchingMore}
              onClick={() => runSearch(searchedScope, searchNext, searchedQuery)}>
              {t("加载更多搜索结果")}
            </Button>
          )}
        </Flexbox>
      </Flexbox>
    </Drawer>
  );
});

export function ChatPage({ mesh, peers, roles, refreshPeers }: { mesh: Mesh; peers: Peer[]; roles: Role[]; refreshPeers: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const compact = useCompactScreen();
  const active = usePageActive();
  const [conversationId, setConversationId] = useState(readStoredConversationId);
  const [jump, setJump] = useState<MessageTarget>();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationsNext, setConversationsNext] = useState<ConversationCursor | null>(null);
  const [conversationsLoading, setConversationsLoading] = useState(true);
  const [conversationsLoadingMore, setConversationsLoadingMore] = useState(false);
  const [archivedConversations, setArchivedConversations] = useState<Conversation[]>([]);
  const [archivedNext, setArchivedNext] = useState<ConversationCursor | null>(null);
  const [archivedLoading, setArchivedLoading] = useState(false);
  const [archivedLoadingMore, setArchivedLoadingMore] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [currentConversationState, setCurrentConversationState] = useState<Conversation>();
  const [conversationError, setConversationError] = useState("");
  const [activeDrawer, setActiveDrawer] = useState<ActiveDrawer>(null);
  const [drawerTab, setDrawerTab] = useState("runs");
  const [selectedRunId, setSelectedRunId] = useState("");
  const [cancelling, setCancelling] = useState<CancellingTarget>();
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch>();
  const [outboxNotice, setOutboxNotice] = useState("");
  const activePage = useRef<{ items: Conversation[]; next: ConversationCursor | null }>({ items: [], next: null });
  const archivedPage = useRef<{ items: Conversation[]; next: ConversationCursor | null }>({ items: [], next: null });
  const archivedLoaded = useRef(false);
  const conversationsInitialized = useRef(false);
  const activeRequest = useRef(0);
  const archivedRequest = useRef(0);
  const currentRequest = useRef(0);

  const loadActiveConversations = useCallback(async (mode: "initial" | "refresh" | "append", signal?: AbortSignal) => {
    const version = ++activeRequest.current;
    const previous = activePage.current;
    if (mode === "append" && !previous.next) return;
    if (mode === "initial") setConversationsLoading(true);
    if (mode === "append") setConversationsLoadingMore(true);
    else setConversationsLoadingMore(false);
    try {
      let items: Conversation[] = [];
      let next: ConversationCursor | null = null;
      if (mode === "append") {
        const page = await fetchConversationsPage({ state: "active", cursor: previous.next, limit: CONVERSATION_PAGE_SIZE, signal });
        if (signal?.aborted || version !== activeRequest.current) return;
        items = mergeConversationList(previous.items, page.conversations);
        next = page.next;
      } else {
        const target = mode === "refresh" ? Math.max(CONVERSATION_PAGE_SIZE, previous.items.length) : CONVERSATION_PAGE_SIZE;
        let cursor: ConversationCursor | null = null;
        do {
          const page = await fetchConversationsPage({ state: "active", cursor,
            limit: Math.min(100, Math.max(1, target - items.length)), signal });
          if (signal?.aborted || version !== activeRequest.current) return;
          items = mergeConversationList(items, page.conversations);
          next = page.next;
          cursor = page.next;
        } while (cursor && items.length < target);
      }
      activePage.current = { items, next };
      setConversations(items);
      setConversationsNext(next);
      setConversationError("");
    } catch (failure) {
      if (!signal?.aborted && version === activeRequest.current) setConversationError(errorMessage(failure));
    } finally {
      if (version === activeRequest.current) {
        if (mode === "append") setConversationsLoadingMore(false);
        else setConversationsLoading(false);
      }
    }
  }, []);

  const loadArchivedConversations = useCallback(async (mode: "initial" | "refresh" | "append", signal?: AbortSignal) => {
    const version = ++archivedRequest.current;
    const previous = archivedPage.current;
    if (mode === "append" && !previous.next) return;
    if (mode === "initial") setArchivedLoading(true);
    if (mode === "append") setArchivedLoadingMore(true);
    else setArchivedLoadingMore(false);
    try {
      let items: Conversation[] = [];
      let next: ConversationCursor | null = null;
      if (mode === "append") {
        const page = await fetchConversationsPage({ state: "archived", cursor: previous.next, limit: CONVERSATION_PAGE_SIZE, signal });
        if (signal?.aborted || version !== archivedRequest.current) return;
        items = mergeConversationList(previous.items, page.conversations);
        next = page.next;
      } else {
        const target = mode === "refresh" ? Math.max(CONVERSATION_PAGE_SIZE, previous.items.length) : CONVERSATION_PAGE_SIZE;
        let cursor: ConversationCursor | null = null;
        do {
          const page = await fetchConversationsPage({ state: "archived", cursor,
            limit: Math.min(100, Math.max(1, target - items.length)), signal });
          if (signal?.aborted || version !== archivedRequest.current) return;
          items = mergeConversationList(items, page.conversations);
          next = page.next;
          cursor = page.next;
        } while (cursor && items.length < target);
      }
      archivedLoaded.current = true;
      archivedPage.current = { items, next };
      setArchivedConversations(items);
      setArchivedNext(next);
      setConversationError("");
    } catch (failure) {
      if (!signal?.aborted && version === archivedRequest.current) setConversationError(errorMessage(failure));
    } finally {
      if (version === archivedRequest.current) {
        if (mode === "append") setArchivedLoadingMore(false);
        else setArchivedLoading(false);
      }
    }
  }, []);

  const loadCurrentConversation = useCallback(async (signal?: AbortSignal) => {
    const version = ++currentRequest.current;
    try {
      const conversation = await fetchConversation(conversationId, signal);
      if (signal?.aborted || version !== currentRequest.current) return;
      setCurrentConversationState(conversation);
      setConversationError("");
    } catch (failure) {
      if (signal?.aborted || version !== currentRequest.current) return;
      if (failure instanceof ApiError && failure.status === 404 && conversationId !== "main") {
        setCurrentConversationState(undefined);
        setConversationId("main");
        return;
      }
      setConversationError(errorMessage(failure));
    }
  }, [conversationId]);

  const refreshConversations = useCallback(async (signal?: AbortSignal) => {
    const work = [loadActiveConversations("refresh", signal), loadCurrentConversation(signal)];
    if (archivedLoaded.current) work.push(loadArchivedConversations("refresh", signal));
    await Promise.allSettled(work);
  }, [loadActiveConversations, loadArchivedConversations, loadCurrentConversation]);

  const historyOpen = activeDrawer === "conversations";
  const searchOpen = activeDrawer === "search";
  const favoritesOpen = activeDrawer === "favorites";
  const drawer = activeDrawer === "runs";
  const recentApprovalsOpen = drawer && drawerTab === "approvals";
  const chat = useChat(mesh, conversationId, recentApprovalsOpen);
  const [editingMessage, setEditingMessage] = useState<{ mode: MessageEdit; message: Message }>();
  const outbox = useChatOutbox(mesh, chat.addMessage);
  const composer = useRef<ChatComposerHandle>(null);
  const favorites = useChatFavorites(active && favoritesOpen);
  const favoritesChange = favorites.change;
  const setMessageFavorite = chat.setMessageFavorite;
  const changeFavorite = useCallback(async (id: string, saved: boolean) => {
    const changed = await favoritesChange(id, saved);
    if (changed) setMessageFavorite(id, saved);
    return changed;
  }, [favoritesChange, setMessageFavorite]);
  const favoritesView = useMemo(() => ({ ...favorites, change: changeFavorite }), [favorites, changeFavorite]);
  const reloadFavorites = favorites.load;
  useEffect(() => {
    if (!active || !favoritesOpen) return;
    return mesh.subscribe((frame) => { if (frame.type === "messages_removed") void reloadFavorites(); });
  }, [active, favoritesOpen, mesh.subscribe, reloadFavorites]);
  const conversationRole = useResource<{ roles: Role[] }>(`/api/peers?conversation=${encodeURIComponent(conversationId)}`);
  const reloadRole = conversationRole.reload;
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout>;
    const unsubscribe = mesh.subscribe((frame) => {
      if (document.hidden) return;
      if (frame.type === "agent_run") {
        const run = frame.run as Run | undefined;
        if (!run?.id || (run.conversationId || "main") !== conversationId || LIVE_RUNS.includes(run.status)) return;
      } else if (frame.type === "message") {
        const message = frame.message as Message | undefined;
        if (!message?.id || (message.conversationId || "main") !== conversationId) return;
        if (message.sender !== "云端" && !frame.summaryThrough) return;
      } else {
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(reloadRole, 500);
    });
    return () => { unsubscribe(); clearTimeout(timer); };
  }, [active, conversationId, mesh.subscribe, reloadRole]);
  const { data: avatarSettings, reload: reloadAvatars } = useResource<{ avatars: ChatAvatars }>(CHAT_AVATARS_PATH);
  const avatarsChanged = useRef(false);
  useEffect(() => {
    if (active && avatarsChanged.current) {
      avatarsChanged.current = false;
      reloadAvatars();
    }
    return mesh.subscribe((frame) => {
      if (frame.type !== "chat_avatars") return;
      if (active) reloadAvatars();
      else avatarsChanged.current = true;
    });
  }, [active, mesh.subscribe, reloadAvatars]);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    async function loadVisibleConversations() {
      if (document.hidden) return;
      if (!conversationsInitialized.current) {
        conversationsInitialized.current = true;
        await loadActiveConversations("initial", controller.signal);
      } else {
        await refreshConversations(controller.signal);
      }
    }
    void loadVisibleConversations();
    const onVisibilityChange = () => { void loadVisibleConversations(); };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      controller.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [active, loadActiveConversations, mesh.generation, refreshConversations]);
  useEffect(() => {
    const controller = new AbortController();
    setCurrentConversationState(undefined);
    void loadCurrentConversation(controller.signal);
    return () => controller.abort();
  }, [loadCurrentConversation]);
  useEffect(() => {
    if (!showArchived || archivedLoaded.current) return;
    const controller = new AbortController();
    void loadArchivedConversations("initial", controller.signal);
    return () => controller.abort();
  }, [loadArchivedConversations, showArchived]);
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const unsubscribe = mesh.subscribe((frame) => {
      if (document.hidden || !["conversations", "message", "agent_run", "backup_imported", "messages_removed"].includes(frame.type)) return;
      clearTimeout(timer);
      timer = setTimeout(() => void refreshConversations(controller.signal), 500);
    });
    return () => { controller.abort(); unsubscribe(); clearTimeout(timer); };
  }, [active, mesh.subscribe, refreshConversations]);
  useEffect(() => { storeConversationId(conversationId); }, [conversationId]);
  const conversationEntries = useMemo(() => mergeConversationList(
    mergeConversationList(conversations, archivedConversations),
    currentConversationState ? [currentConversationState] : [],
  ), [archivedConversations, conversations, currentConversationState]);
  const currentConversation = currentConversationState?.id === conversationId
    ? currentConversationState : conversationEntries.find((conversation) => conversation.id === conversationId);
  const { workspace } = chat;
  const pendingMessages = useMemo(() => {
    const settled = new Set(chat.liveMessages.map((message) => message.clientId));
    return new Map(outbox.entries.filter((entry) => entry.body.conversationId === conversationId && !settled.has(entry.body.clientId))
      .map((entry) => [entry.body.clientId, entry]));
  }, [chat.liveMessages, conversationId, outbox.entries]);
  const messages = useMemo(() => chat.inHistory || !pendingMessages.size ? chat.messages
    : combineMessages(chat.messages, [...pendingMessages.values()].map(outboxMessage)), [chat.inHistory, chat.messages, pendingMessages]);
  const rememberFavorites = favorites.remember;
  useLayoutEffect(() => {
    rememberFavorites(messages.filter((message) => message.favorited).map((message) => message.id));
  }, [messages, rememberFavorites]);
  const settle = outbox.settle;
  useEffect(() => {
    for (const message of chat.liveMessages) settle(message);
  }, [chat.liveMessages, settle]);
  const groups = useMemo(() => approvalGroups(workspace.pending), [workspace.pending]);
  const approvalByMessageId = useMemo(() => new Map(groups.filter((group) => group.messageId).map((group) => [group.messageId, group])), [groups]);
  const peerIdByAtName = useMemo(() => new Map(peers.map((peer) => [peer.atName, peer.serverId])), [peers]);
  const onlinePeers = useMemo(() => new Set(peers.filter((peer) => peer.online).map((peer) => peer.serverId)), [peers]);
  const runs = useMemo(() => workspace.runs.filter((run) => LIVE_RUNS.includes(run.status))
    .sort((first, second) => second.created - first.created || second.id.localeCompare(first.id)), [workspace.runs]);
  const tasks = workspace.tasks.filter((task) => ["queued", "dispatched", "running"].includes(task.status));
  const [nowTs, setNowTs] = useState(() => Date.now());
  useEffect(() => {
    if (!active || !runs.length) return;
    setNowTs(Date.now());
    const timer = setInterval(() => setNowTs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, runs.length]);
  const [runStrip, setRunStrip] = useState(readRunStripPreferences);
  const visibleRuns = runs.slice(0, runStrip.maxRuns);
  const hiddenRunCount = runs.length - visibleRuns.length;
  const [approvalPage, setApprovalPage] = useState(0);
  const [runPage, setRunPage] = useState(0);
  const [help, setHelp] = useState(false);
  const [backup, setBackup] = useState<BackupAction>();
  const [runError, setRunError] = useState("");
  const [busy, setBusy] = useState("");
  const [farFromBottom, setFarFromBottom] = useState(false);
  const [newCount, setNewCount] = useState(0);
  const [jumpError, setJumpError] = useState("");
  const [readVisit, setReadVisit] = useState<ReadVisit>();
  const [divider, setDivider] = useState<MessageCursor>();
  const list = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const prependAnchor = useRef<{ oldestId: string; scrollHeight: number } | undefined>(undefined);
  const pendingScroll = useRef<{ id: string; unread?: boolean } | undefined>(undefined);
  const newestCursor = useRef<MessageCursor | undefined>(undefined);
  const olderRequest = useRef<object | undefined>(undefined);
  const readTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inHistoryRef = useRef(chat.inHistory);
  inHistoryRef.current = chat.inHistory;
  const syncVersionRef = useRef(chat.syncVersion);
  syncVersionRef.current = chat.syncVersion;
  const activeApprovalPage = Math.min(approvalPage, Math.max(0, Math.ceil(groups.length / 15) - 1));
  const activeRunPage = Math.min(runPage, Math.max(0, Math.ceil((runs.length + tasks.length) / 15) - 1));

  useLayoutEffect(() => {
    pinned.current = true;
    prependAnchor.current = undefined;
    pendingScroll.current = undefined;
    newestCursor.current = undefined;
    olderRequest.current = undefined;
    setDivider(undefined);
    setReadVisit({ conversationId, cursor: readChatCursor(conversationId) });
    setJumpError("");
    setFarFromBottom(false);
    setNewCount(0);
    setApprovalPage(0);
    setRunPage(0);
    setRunError("");
  }, [conversationId]);

  const items = useMemo<FlowItem[]>(() => {
    const ordered = [...messages].reverse();
    const flow: FlowItem[] = [];
    let lastDay = "";
    let previous: Message | undefined;
    for (const message of ordered) {
      const key = dayKey(message.ts);
      if (key !== lastDay) {
        flow.push({ type: "day", key, ts: message.ts });
        lastDay = key;
        previous = undefined;
      }
      const grouped = !!previous
        && divider?.id !== message.id
        && previous.sender === message.sender
        && previous.kind !== "notice" && message.kind !== "notice"
        && previous.sender !== "mesh-router" && message.sender !== "mesh-router"
        && message.ts - previous.ts < 5 * 60000;
      flow.push({ type: "message", message, grouped });
      previous = message;
    }
    return flow;
  }, [divider?.id, messages]);

  useLayoutEffect(() => {
    if (chat.initial) return;
    const newest = chat.liveMessages[0];
    const previous = newestCursor.current;
    if (newest && previous && compareMessageCursor(newest, previous) > 0 && !pinned.current) {
      const added = chat.liveMessages.filter((message) => compareMessageCursor(message, previous) > 0).length;
      setNewCount((count) => count + added);
    }
    newestCursor.current = newest;
  }, [chat.initial, chat.liveMessages]);

  useLayoutEffect(() => {
    const container = list.current;
    if (!active || !container) return;
    const target = pendingScroll.current;
    if (target && scrollToRow(container, target.id, target.unread ? "unread-" : "message-")) {
      pendingScroll.current = undefined;
      prependAnchor.current = undefined;
      if (!target.unread) flashMessage(target.id);
      return;
    }
    if (prependAnchor.current) {
      const oldestId = messages.at(-1)?.id;
      if (oldestId === prependAnchor.current.oldestId) {
        prependAnchor.current.scrollHeight = container.scrollHeight;
      } else {
        if (oldestId) container.scrollTop += container.scrollHeight - prependAnchor.current.scrollHeight;
        prependAnchor.current = undefined;
        return;
      }
    }
    if (pinned.current && !chat.inHistory && !jump && !readVisit) {
      container.scrollTop = container.scrollHeight;
      setFarFromBottom(false);
    }
  }, [active, chat.inHistory, divider, jump, messages, readVisit, runs.length, runStrip]);

  function updateRunStrip(preferences: RunStripPreferences) {
    setRunStrip(preferences);
    saveRunStripPreferences(preferences);
  }

  function openRuns() {
    setDrawerTab("runs");
    setRunPage(0);
    setActiveDrawer("runs");
  }

  const showWindow = chat.showWindow;
  const latest = useCallback(() => {
    setJump(undefined);
    setReadVisit(undefined);
    pendingScroll.current = undefined;
    prependAnchor.current = undefined;
    pinned.current = true;
    setFarFromBottom(false);
    setNewCount(0);
    if (inHistoryRef.current) showWindow();
    else if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [showWindow]);

  const [retrying, setRetrying] = useState(false);
  const refreshMessages = chat.refreshMessages;
  const refreshWorkspace = chat.refreshWorkspace;
  const refresh = useCallback(() => {
    setRetrying(true);
    void Promise.allSettled([refreshMessages(), refreshWorkspace()]).finally(() => setRetrying(false));
    reloadRole();
    refreshPeers();
  }, [refreshMessages, refreshWorkspace, reloadRole, refreshPeers]);

  const afterSend = useCallback(() => {
    latest();
    refresh();
  }, [latest, refresh]);

  const applyConversationSwitch = useCallback((id: string) => {
    setJump(undefined);
    setConversationId(id);
    setActiveDrawer(null);
  }, []);

  const selectConversation = useCallback((id: string) => {
    if (id !== conversationId && composer.current?.hasStagedFiles()) {
      setPendingSwitch({ type: "conversation", id });
      return;
    }
    applyConversationSwitch(id);
  }, [applyConversationSwitch, conversationId]);

  async function openNewConversation(conversation: Conversation) {
    setCurrentConversationState(conversation);
    applyConversationSwitch(conversation.id);
    await refreshConversations();
  }

  async function newConversation() {
    await openNewConversation(await createConversation());
  }

  async function changeConversation(id: string, patch: ConversationPatch) {
    const updated = await updateConversation(id, patch);
    setConversations((items) => items.map((item) => item.id === id ? updated : item));
    setArchivedConversations((items) => items.map((item) => item.id === id ? updated : item));
    setCurrentConversationState((current) => current?.id === id ? updated : current);
    await refreshConversations();
  }

  async function removeConversation(id: string) {
    await deleteConversation(id);
    setConversations((items) => items.filter((item) => item.id !== id));
    setArchivedConversations((items) => items.filter((item) => item.id !== id));
    if (id === conversationId) applyConversationSwitch("main");
    await refreshConversations();
  }

  async function older() {
    if (olderRequest.current || chat.paging || !chat.older || jump || readVisit) return;
    const request = {};
    olderRequest.current = request;
    const oldestId = messages.at(-1)?.id;
    if (list.current && oldestId) {
      prependAnchor.current = { oldestId, scrollHeight: list.current.scrollHeight };
    }
    const loaded = await chat.loadOlder();
    if (olderRequest.current === request) {
      if (!loaded) prependAnchor.current = undefined;
      olderRequest.current = undefined;
    }
  }

  const applyLocate = useCallback((target: MessageTarget) => {
    setActiveDrawer(null);
    setJumpError("");
    setReadVisit(undefined);
    setJump(target);
    if (target.conversationId !== conversationId) {
      setConversationId(target.conversationId);
    }
  }, [conversationId]);

  const locate = useCallback((target: MessageTarget) => {
    if (target.conversationId !== conversationId && composer.current?.hasStagedFiles()) {
      setPendingSwitch({ type: "locate", target });
      return;
    }
    applyLocate(target);
  }, [applyLocate, conversationId]);

  useEffect(() => {
    if (!active || !jump || jump.conversationId !== conversationId || (chat.initial && !chat.error)) return;
    function prepareJump() {
      pinned.current = false;
      prependAnchor.current = undefined;
      setFarFromBottom(true);
    }
    if (list.current && scrollToRow(list.current, jump.id)) {
      prepareJump();
      flashMessage(jump.id);
      setJump(undefined);
      return;
    }
    if (chat.inHistory && chat.liveMessages.some((message) => message.id === jump.id)) {
      prepareJump();
      pendingScroll.current = { id: jump.id };
      showWindow();
      setJump(undefined);
      return;
    }
    const controller = new AbortController();
    void fetchMessageWindow(jump.id, conversationId, controller.signal).then((window) => {
      if (controller.signal.aborted) return;
      prepareJump();
      pendingScroll.current = { id: jump.id };
      showWindow(window);
    }).catch((failure) => {
      if (!controller.signal.aborted) setJumpError(failure instanceof ApiError && failure.status === 404
        ? t("原消息已不可用") : errorMessage(failure));
    }).finally(() => {
      if (!controller.signal.aborted) setJump(undefined);
    });
    return () => controller.abort();
  }, [active, chat.editVersion, chat.error, chat.initial, conversationId, jump, showWindow, t]);

  useEffect(() => {
    if (!active) return;
    function visibilityChanged() {
      clearTimeout(readTimer.current);
      if (!document.hidden && !inHistoryRef.current && pinned.current) {
        setReadVisit({ conversationId, cursor: readChatCursor(conversationId), waitForSync: syncVersionRef.current });
      }
    }
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => document.removeEventListener("visibilitychange", visibilityChanged);
  }, [active, conversationId]);

  useEffect(() => {
    if (chat.error) setReadVisit(undefined);
  }, [chat.error]);

  const readReady = active && readVisit?.conversationId === conversationId && !chat.initial && readVisit.waitForSync !== chat.syncVersion;
  useEffect(() => {
    if (!readReady) return;
    const cursor = readVisit?.cursor;
    const newest = chat.liveMessages[0];
    const oldest = chat.liveMessages.at(-1);
    if (jump || !cursor || !oldest || !newest || compareMessageCursor(newest, cursor) <= 0) {
      setReadVisit(undefined);
      return;
    }
    function reveal(message: Message) {
      pendingScroll.current = { id: message.id, unread: true };
      pinned.current = false;
      setFarFromBottom(true);
      setDivider({ id: message.id, ts: message.ts });
      setReadVisit(undefined);
    }
    if (!chat.liveOlder || compareMessageCursor(oldest, cursor) <= 0) {
      const firstUnread = chat.liveMessages.filter((message) => compareMessageCursor(message, cursor) > 0).at(-1);
      if (chat.inHistory) showWindow();
      if (firstUnread) reveal(firstUnread);
      else setReadVisit(undefined);
      return;
    }
    const controller = new AbortController();
    void fetchMessages(cursor, "after", controller.signal, conversationId).then(({ messages: page, summaryThrough }) => {
      if (controller.signal.aborted) return;
      const firstUnread = page.at(-1);
      if (!firstUnread) { setReadVisit(undefined); return; }
      if (chat.liveMessages.some((message) => message.id === firstUnread.id)) showWindow();
      else showWindow({ messages: page, summaryThrough, hasOlder: true, hasNewer: page.length >= MESSAGE_LIMIT });
      reveal(firstUnread);
    }).catch((failure) => {
      if (!controller.signal.aborted) { setJumpError(errorMessage(failure)); setReadVisit(undefined); }
    });
    return () => controller.abort();
  }, [chat.editVersion, conversationId, jump, readReady, readVisit, showWindow]);

  const canMarkRead = active && !chat.initial && !readVisit && !jump && !activeDrawer && !help && !backup && !selectedRunId;
  const scheduleRead = useCallback((delay = 1800) => {
    clearTimeout(readTimer.current);
    const container = list.current;
    if (!container || !canMarkRead || document.hidden) return;
    readTimer.current = setTimeout(() => {
      if (document.hidden || list.current !== container) return;
      const bounds = container.getBoundingClientRect();
      const seen = chat.messages.find((message) => {
        const element = document.getElementById(`message-${message.id}`);
        if (!element) return false;
        const row = element.getBoundingClientRect();
        return row.bottom > bounds.top && row.top + 8 < bounds.bottom;
      });
      if (!seen) return;
      writeChatCursor(conversationId, seen);
      setDivider((previous) => previous && compareMessageCursor(seen, previous) >= 0 ? undefined : previous);
    }, delay);
  }, [canMarkRead, chat.messages, conversationId]);

  useEffect(() => {
    scheduleRead();
    return () => clearTimeout(readTimer.current);
  }, [divider, scheduleRead]);

  const outboxEnqueue = outbox.enqueue;
  const outboxRetry = outbox.retry;
  const outboxDiscard = outbox.discard;
  const enqueueReply: QueueChat = useCallback((body, quote) => { outboxEnqueue(body, quote); latest(); }, [outboxEnqueue, latest]);
  const retryOutbox = useCallback((clientId: string) => {
    const failure = outboxRetry(clientId);
    if (failure) setOutboxNotice(failure);
  }, [outboxRetry]);
  const takeBackOutbox = useCallback((entry: QueuedMessage) => {
    composer.current?.refill(entry.body.text);
    outboxDiscard(entry.body.clientId);
  }, [outboxDiscard]);
  const handleEdit = useCallback((mode: MessageEdit, target: Message) => setEditingMessage({ mode, message: target }), []);
  const handleQuote = useCallback((item: MessageReference) => composer.current?.quote(item), []);
  const handleFavorite = useCallback((id: string, saved: boolean) => { void changeFavorite(id, saved); }, [changeFavorite]);
  const closeDrawer = useCallback(() => setActiveDrawer(null), []);

  async function cancel(id: string, agent: boolean) {
    setRunError("");
    setBusy(id);
    try { await api(`/api/${agent ? "agent-runs" : "tasks"}/${encodeURIComponent(id)}/cancel`, "POST", {}); }
    catch (failure) { setRunError(errorMessage(failure)); }
    finally { setBusy(""); void chat.refreshWorkspace(); }
  }

  return (
    <Flexbox gap={compact ? 6 : 12} className={`mesh-page-pad mesh-chat-page${compact ? " mesh-page-pad-compact" : ""}`} style={{ flex: 1, minHeight: 0 }}>
      <PageHeading title={t("聊天")} compact={compact}>
        <Flexbox horizontal gap={compact ? 4 : 8} style={{ flexWrap: "wrap", minWidth: 0 }}>
          <Button variant="outline" size={compact ? "small" : undefined} icon={<History size={16} />} className="mesh-chat-toolbar-button"
            title={currentConversation?.title || t("会话历史")} aria-label={t("会话历史")}
            onClick={() => setActiveDrawer("conversations")}>
            <span style={{ display: "block", maxWidth: compact ? 86 : 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {currentConversation?.title || t("会话历史")}
            </span>
          </Button>
          <Button variant="outline" size={compact ? "small" : undefined} icon={<Search size={16} />} className="mesh-chat-toolbar-button"
            title={t("搜索消息")} aria-label={t("搜索消息")}
            onClick={() => setActiveDrawer("search")}>
            {compact ? "" : t("搜索")}
          </Button>
          <Button variant="outline" size={compact ? "small" : undefined} icon={<Bookmark size={16} />} className="mesh-chat-toolbar-button"
            title={t("收藏")} aria-label={t("收藏")}
            onClick={() => setActiveDrawer("favorites")}>
            {compact ? "" : t("收藏")}
          </Button>
          <Button variant="outline" size={compact ? "small" : undefined} icon={<ShieldCheck size={16} />} className="mesh-chat-toolbar-button"
            onClick={() => setActiveDrawer("runs")}>
            {t("运行与审批")}{groups.length > 0 && <Tag color="gold">{groups.length}</Tag>}
          </Button>
        </Flexbox>
      </PageHeading>
      <ConversationDrawer
        open={historyOpen}
        onClose={closeDrawer}
        conversations={conversationEntries}
        currentId={conversationId}
        loading={conversationsLoading}
        loadingMore={conversationsLoadingMore}
        hasMore={!!conversationsNext}
        archivedLoading={archivedLoading}
        archivedLoadingMore={archivedLoadingMore}
        archivedHasMore={!!archivedNext}
        showArchived={showArchived}
        onShowArchivedChange={setShowArchived}
        error={conversationError}
        onSelect={selectConversation}
        onCreate={newConversation}
        onUpdate={changeConversation}
        onDelete={removeConversation}
        onRefresh={() => {
          void refreshConversations();
          if (showArchived && !archivedLoaded.current) void loadArchivedConversations("initial");
        }}
        onLoadMore={() => void loadActiveConversations("append")}
        onLoadArchivedMore={() => void loadArchivedConversations("append")}
      />
      <ChatFavoritesDrawer open={favoritesOpen} favorites={favoritesView} onClose={closeDrawer} onLocate={locate} />
      <ChatSearchDrawer
        open={searchOpen}
        onClose={closeDrawer}
        conversationId={conversationId}
        conversationEntries={conversationEntries}
        onLocate={locate}
      />
      <Drawer
        open={drawer}
        onClose={closeDrawer}
        title={t("运行与审批")}
        placement="right"
        width="min(100vw, 30rem)"
      >
        <Tabs
          activeKey={drawerTab}
          onChange={setDrawerTab}
          items={[
            {
              key: "runs",
              label: t("运行 {{count}}", { count: runs.length + tasks.length }),
              children: (
                <Flexbox gap={12}>
                  <Feedback inline error={runError || chat.workspaceError} />
                  {!runs.length && !tasks.length && <Text type="secondary">{t("暂无运行中的任务")}</Text>}
                  {runs.slice(activeRunPage * 15, (activeRunPage + 1) * 15).map((run) => (
                    <Block key={run.id} variant="outlined" padding={12}>
                      <Flexbox gap={6}>
                        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                          <Text strong>@{run.peerAt}</Text>
                          <span style={{ marginLeft: "auto" }}>{run.stalled ? <Tag color="red">{t("运行停滞")}</Tag> : <RunStatusBadge status={run.status} />}</span>
                        </Flexbox>
                        <ClampedText lines={1} expandedHeight={96} fontSize={13} text={`${t("来源消息")} · ${run.instruction?.trim() || t("（无指令）")}`} />
                        <ClampedText fontSize={14} text={run.pendingApproval?.summary || run.currentStepSummary || plainTitle(run.instruction)} />
                        {run.pendingXcopy && <Text fontSize={14}>{t("跨机复制")} {run.pendingXcopy.done}/{run.pendingXcopy.total} · {run.pendingXcopy.srcAbs}</Text>}
                        <Text type="secondary" fontSize={12}>{t("步骤")} {run.stepNo}/{run.maxSteps || t("不限")} · {elapsed(liveElapsed(run, nowTs))} · {runTokenUsage(run)}</Text>
                        {run.created > 0 && <Text type="secondary" fontSize={12}>{runHeartbeat(run)} · {t("上次进展")} {timestamp(run.lastProgressAt || run.created)}</Text>}
                        <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
                          <Button htmlType="button" variant="outline" size="small" onClick={() => navigate(`/runs?run=${encodeURIComponent(run.id)}`)}>{t("详情")}</Button>
                          <Button htmlType="button" variant="ghost" size="small" disabled={!!busy} onClick={() => setCancelling({ id: run.id, agent: true })}>{t("取消运行")}</Button>
                        </Flexbox>
                      </Flexbox>
                    </Block>
                  ))}
                  {tasks.slice(Math.max(0, activeRunPage * 15 - runs.length), Math.max(0, (activeRunPage + 1) * 15 - runs.length)).map((task) => (
                    <Block key={task.id} variant="outlined" padding={12}>
                      <Flexbox gap={4}>
                        <Text strong fontSize={14}>@{task.peerId === "mesh-cloud-role" ? t("云端") : peers.find((peer) => peer.serverId === task.peerId)?.atName ?? task.peerId} · {runState(task.status).label}</Text>
                        <Text type="secondary" fontSize={14} style={{ display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{task.prompt}</Text>
                        <div><Button htmlType="button" variant="ghost" size="small" disabled={!!busy} onClick={() => setCancelling({ id: task.id, agent: false })}>{t("取消任务")}</Button></div>
                      </Flexbox>
                    </Block>
                  ))}
                  <Pager page={activeRunPage} count={runs.length + tasks.length} size={15} onPage={setRunPage} />
                </Flexbox>
              ),
            },
            {
              key: "approvals",
              label: t("待审批 {{count}}", { count: groups.length }),
              children: (
                <Flexbox gap={12}>
                  <Feedback inline error={runError || chat.workspaceError} />
                  {!groups.length && <Text type="secondary">{t("暂无待审批")}</Text>}
                  {groups.slice(activeApprovalPage * 15, (activeApprovalPage + 1) * 15).map((item) => <ApprovalCard key={`${item.runId}-${item.approvalId}`} item={item} onChange={refresh}
                    onJump={item.messageId ? () => locate({ id: item.messageId, ts: item.messageTs, conversationId }) : undefined} />)}
                  <Pager page={activeApprovalPage} count={groups.length} size={15} onPage={setApprovalPage} />
                  {workspace.recent.length > 0 && <>
                    <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("最近审批")}</Text>
                    {workspace.recent.slice(0, 20).map((item, index) => {
                      const decision = ({ approved: { label: t("已批准"), color: "green", accent: "var(--lobe-color-success)" }, denied: { label: t("已拒绝"), color: "red", accent: "var(--lobe-color-error)" }, timeout: { label: t("已超时"), color: "orange", accent: "var(--lobe-color-warning)" } } as Record<string, { label: string; color: string; accent: string }>)[item.decision] ?? { label: item.decision, color: "default", accent: "var(--lobe-color-border)" };
                      return (
                        <Block key={`${item.runId}-${index}`} variant="outlined" padding={12} style={{ borderInlineStart: `3px solid ${decision.accent}` }}>
                          <Flexbox gap={8}>
                            <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                              <Text strong fontSize={13}>@{item.peerAt}</Text>
                              <ToolChip tool={item.tool} />
                              <span style={{ marginLeft: "auto" }}><Tag color={decision.color}>{decision.label}</Tag></span>
                            </Flexbox>
                            <ApprovalSummary tool={item.tool} summary={item.summary} />
                            <Text type="secondary" fontSize={12}>{timestamp(item.createdAt)}</Text>
                          </Flexbox>
                        </Block>
                      );
                    })}
                  </>}
                </Flexbox>
              ),
            },
          ]}
        />
      </Drawer>
      <Block
        variant="outlined"
        padding={0}
        style={{ position: "relative", display: "flex", flexDirection: "column", flex: 1, minHeight: 0, overflow: "hidden" }}
      >
        <div style={{ position: "relative", display: "flex", minHeight: 0, flex: 1, flexDirection: "column" }}>
          <div
            ref={list}
            style={{ minHeight: 0, flex: 1, overflowY: "auto", overflowX: "hidden", padding: compact ? "4px 6px" : "8px 12px", paddingBottom: farFromBottom || newCount > 0 ? (compact ? 56 : 64) : undefined, background: "var(--lobe-color-bg-layout)" }}
            onScroll={(event) => {
              if (!active) return;
              const container = event.currentTarget;
              const distance = container.scrollHeight - container.clientHeight - container.scrollTop;
              const bottom = distance < 60;
              pinned.current = bottom && !chat.inHistory;
              setFarFromBottom(chat.inHistory || distance > 240);
              if (pinned.current) setNewCount(0);
              scheduleRead(bottom && !divider ? 220 : 1800);
              if (container.scrollTop < 160 && !chat.inHistory) void older();
            }}
          >
            <Feedback inline error={chat.error} />
            <Feedback
              error={jumpError || favorites.mutationError || outboxNotice || (!drawer ? runError : "")}
              onClose={() => { setJumpError(""); favorites.clearMutationError(); setOutboxNotice(""); if (!drawer) setRunError(""); }}
            />
            {chat.error && <Button size="small" variant="outline" loading={retrying} onClick={refresh}>{t("重试")}</Button>}
            {chat.initial && !messages.length && !chat.error && <ChatSkeleton />}
            {!chat.initial && !messages.length && !chat.error && <Text type="secondary" style={{ display: "block", padding: "40px 0", textAlign: "center" }}>{t("暂无消息")}</Text>}
            {messages.length > 0 && (
              <Flexbox align="center" paddingBlock={4}>
                {chat.paging
                  ? <Tag icon={<Spin size="small" />}>{t("正在加载更早消息…")}</Tag>
                  : chat.older && (
                    <Button size="small" variant="secondary" shape="round" icon={<ArrowUp size={14} />} onClick={() => void older()}>{t("加载更早消息")}</Button>
                  )}
              </Flexbox>
            )}
            <div>
              {items.map((item) => {
                if (item.type === "day") return (
                  <Flexbox key={`day-${item.key}`} align="center" paddingBlock={8}>
                    <Tag>{dayLabel(item.ts)}</Tag>
                  </Flexbox>
                );
                const message = item.message;
                const peerId = peerIdByAtName.get(message.sender);
                const task = message.kind === "result" ? workspace.tasks.find((entry) => entry.kind === "exec" && entry.batchId === message.batchId && entry.peerId === peerId) : undefined;
                return (
                  <Fragment key={message.clientId || message.id}>
                    {divider?.id === message.id && (
                      <Flexbox id={`unread-${message.id}`} horizontal align="center" gap={8} className="mesh-unread-divider"
                        role="separator" aria-label={t("以下为新消息")}>
                        <Text fontSize={12} strong>{t("以下为新消息")}</Text>
                      </Flexbox>
                    )}
                    <ChatCard message={message} task={task} approval={approvalByMessageId.get(message.id)} grouped={item.grouped}
                      avatars={avatarSettings?.avatars} mesh={mesh} onlinePeers={onlinePeers} onChange={refresh} onBackup={setBackup}
                      enqueueReply={enqueueReply} isQueued={outbox.isQueued} pending={pendingMessages.get(message.clientId || "")}
                      summarized={!!chat.summaryThrough && compareMessageCursor(message, chat.summaryThrough) <= 0}
                      onEdit={handleEdit}
                      favorite={favorites.known.has(message.id)} onFavorite={handleFavorite}
                      onQuote={handleQuote} onLocate={locate} onRetry={retryOutbox} onDiscard={outboxDiscard} onTakeBack={takeBackOutbox} />
                  </Fragment>
                );
              })}
            </div>
            {chat.inHistory && chat.newer && (
              <Flexbox align="center" paddingBlock={4}>
                <Button htmlType="button" variant="secondary" size="small" loading={chat.paging} onClick={() => void chat.loadNewer()}>
                  {t("加载较新的消息")}
                </Button>
              </Flexbox>
            )}
          </div>
          {(farFromBottom || newCount > 0) && (
            <div style={{ position: "absolute", bottom: 12, right: 12, zIndex: 10 }}>
              <Button htmlType="button" size="small" shape="round" variant="primary" icon={<ArrowDown size={14} />} onClick={latest}>
                {newCount > 0 ? t("{{count}} 条新消息", { count: newCount }) : t("回到最新")}
              </Button>
            </div>
          )}
        </div>
        {visibleRuns.length > 0 && (
          <div className="mesh-run-strip">
            <div className="mesh-run-strip-list" role="list" aria-label={t("进行中的运行")}>
              {visibleRuns.map((run) => {
                const status = run.stalled ? t("运行停滞") : runState(run.status).label;
                const metadata = `@${run.peerAt} · ${t("步骤")} ${run.stepNo} · ${status} · ${elapsed(liveElapsed(run, nowTs))}`;
                const step = run.pendingApproval?.summary || run.currentStepSummary || run.lastProgressSummary;
                return (
                  <Block
                    key={run.id}
                    role="listitem"
                    variant="filled"
                    horizontal
                    align="center"
                    gap={8}
                    padding={6}
                    style={{ borderRadius: 10, cursor: "pointer" }}
                    tabIndex={0}
                    onClick={(event) => {
                      if ((event.target as HTMLElement | null)?.closest("button")) return;
                      setSelectedRunId(run.id);
                    }}
                    onKeyDown={(event) => {
                      if ((event.target as HTMLElement | null)?.closest("button")) return;
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setSelectedRunId(run.id);
                      }
                    }}
                  >
                    <span className="mesh-run-strip-dot" aria-hidden="true" />
                    <Flexbox gap={2} style={{ flex: 1, minWidth: 0 }}>
                      {runStrip.showSource && <ClampedText lines={1} expandedHeight={72}
                        text={`${t("来源消息")} · ${run.instruction?.trim() || t("（无指令）")}`} />}
                      <ClampedText lines={2} expandedHeight={56} text={step ? `${metadata}\n${step}` : metadata} />
                    </Flexbox>
                    <Button htmlType="button" size="small" variant="secondary" shape="circle" icon={<Square size={11} fill="currentColor" />}
                      title={t("终止任务")} aria-label={t("终止任务")} aria-busy={busy === run.id}
                      style={{ flexShrink: 0, width: 28, height: 28, minWidth: 28, padding: 0 }} disabled={!!busy}
                      onClick={(event) => { event.stopPropagation(); setCancelling({ id: run.id, agent: true }); }} />
                  </Block>
                );
              })}
            </div>
            {hiddenRunCount > 0 && <Button htmlType="button" size="small" variant="ghost"
              title={t("查看其余 {{count}} 个运行", { count: hiddenRunCount })} aria-label={t("查看其余 {{count}} 个运行", { count: hiddenRunCount })}
              onClick={openRuns}>+{hiddenRunCount}</Button>}
          </div>
        )}
        <ChatComposer ref={composer} mesh={mesh} peers={peers} conversationId={conversationId}
          deviceScope={currentConversation?.deviceScope} onScopeChange={(scope) => changeConversation(conversationId, { deviceScope: scope })}
          role={conversationRole.data?.roles?.[0] ?? (conversationId === "main" ? roles[0] : undefined)}
          enqueue={outbox.enqueue} isQueued={outbox.isQueued} onQueued={latest} refresh={afterSend} onHelp={() => setHelp(true)}
          runStrip={runStrip} onRunStripChange={updateRunStrip} />
      </Block>
      {selectedRunId && (
        <RunDetail key={selectedRunId} id={selectedRunId} subscribe={mesh.subscribe} onClose={() => setSelectedRunId("")} onChange={refresh} />
      )}
      {cancelling && (
        <ConfirmAction
          title={cancelling.agent ? t("取消运行") : t("取消任务")}
          description={cancelling.agent ? t("终止这次 Agent 运行？") : t("终止这个进行中的任务？")}
          label={cancelling.agent ? t("确认取消运行") : t("取消任务")}
          onClose={() => setCancelling(undefined)}
          action={() => cancel(cancelling.id, cancelling.agent)}
        />
      )}
      {pendingSwitch && (
        <ConfirmAction
          title={t("切换会话")}
          description={t("当前输入框有未发送的附件，切换会话将清空已选附件。确认切换？")}
          label={t("确认切换")}
          onClose={() => setPendingSwitch(undefined)}
          action={async () => {
            if (pendingSwitch.type === "conversation") applyConversationSwitch(pendingSwitch.id);
            else applyLocate(pendingSwitch.target);
          }}
        />
      )}
      {editingMessage?.mode === "fork" ? <ConfirmAction
        title={t("从此条分支")}
        label={t("从此条分支")}
        danger={false}
        description={t("确认后将此条及之前的聊天记录与云端上下文复制成独立的新会话，保留原会话，并切换到分支。")}
        onClose={() => setEditingMessage(undefined)}
        action={async () => {
          const { conversation } = await api<{ conversation: Conversation }>("/api/messages/fork", "POST", {
            messageId: editingMessage.message.id, conversationId: editingMessage.message.conversationId || "main",
          });
          await openNewConversation(conversation);
        }} /> : editingMessage && <ConfirmAction
        title={editingMessage.mode === "rollback" ? t("回滚到此条") : t("删除此条")}
        label={editingMessage.mode === "rollback" ? t("回滚到此条") : t("删除此条")}
        description={editingMessage.mode === "rollback"
          ? t("将删除此条及之后的所有消息，并同步回滚云端 Agent 上下文。已执行的命令和文件改动不会撤销。")
          : t("将删除此条消息。若它属于云端 Agent 的上下文，只移除上下文中的这一半，另一半保留。")}
        onClose={() => setEditingMessage(undefined)}
        action={async () => {
          const result = await api<{ change: MessageRemoval }>(`/api/messages/${editingMessage.mode}`, "POST", {
            messageId: editingMessage.message.id, conversationId: editingMessage.message.conversationId || "main",
          });
          chat.removeMessages(result.change);
          if (editingMessage.mode === "rollback" && editingMessage.message.sender === "user" && editingMessage.message.text) {
            const cleanText = stripMessagePayloads(editingMessage.message.text);
            if (cleanText) composer.current?.refill(cleanText);
          }
          refresh();
        }} />}
      <Modal open={help} onCancel={() => setHelp(false)} title={t("聊天帮助")} footer={null}>
        <Flexbox gap={8}>
          <Text type="secondary" fontSize={14}>{t("未提及设备时，消息交给云端角色。图片会压缩后发送，文本、DOCX、XLSX 会发送提取的内容。压缩包等其他文件需提及在线设备。")}</Text>
          <Text fontSize={14}><Text code>{t("@设备名")}</Text>、<Text code>@all</Text>、<Text code>{t("@group:分组")}</Text> {t("选择目标。")}</Text>
          {COMMANDS.map((command) => <Text key={command.value} fontSize={14}><Text code>{command.usage ? t(command.usage) : ""}</Text> · {t(command.description)}</Text>)}
          <Text fontSize={14}>{t("输入")} <Text code>/</Text> {t("查看技能、MCP 工具和片段，方向键移动，Tab 确认。片段选中后以名称标签暂存，发送时展开全文。")}</Text>
        </Flexbox>
      </Modal>
      <Modal
        open={!!backup}
        onCancel={() => setBackup(undefined)}
        title={(
          <Flexbox horizontal align="center" gap={6}>
            <span>{t("配置备份")}</span>
            <HelpTip label={t("配置备份")} help={t("在此浏览器中输入口令，聊天只接收操作结果。")} />
          </Flexbox>
        )}
        footer={null}
      >
        <Flexbox gap={12}>
          {backup && <BackupPanel platform={backup} onChange={refresh} />}
        </Flexbox>
      </Modal>
    </Flexbox>
  );
}
