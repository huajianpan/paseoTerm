import type { BackupAction } from "@/components/backup-panel";
import type { Peer } from "@/hooks/use-peers";
import type { Run } from "@/lib/runs";
import { api } from "@/lib/api";
import i18n from "@/lib/i18n";

export type MessageCursor = { id: string; ts: number };
export type MessageReference = MessageCursor & { sender: string; conversationId: string; snippet: string };
type QuoteSnapshot = Omit<MessageReference, "id" | "conversationId">;
export type Message = MessageCursor & {
  sender: string; text: string; kind: string; batchId?: string; mentions?: string[]; conversationId?: string;
  clientId?: string; quote?: MessageReference | QuoteSnapshot; favorited?: boolean; contextLocked?: boolean; rollbackLocked?: boolean; forkLocked?: boolean;
};
export type MessagePage = { messages: Message[]; summaryThrough: MessageCursor | null };
export type MessageWindow = MessagePage & { hasOlder: boolean; hasNewer: boolean };
export type MessageEdit = "delete" | "rollback" | "fork";
export type MessageRemoval = { type: "messages_removed"; editId: string; conversationId: string } & (
  { messageId: string; from?: never; through?: never } | { messageId?: never; from: MessageCursor; through: MessageCursor }
);
export type FavoriteMessage = MessageReference & { savedAt: number };
export type Task = { id: string; peerId: string; prompt: string; kind: string; batchId: string; status: string; created: number };
export type Approval = {
  runId: string; approvalId: string; peerAt: string; tool: string; batchId: string; actionKey: string;
  summary: string; needsText: boolean; confirmWord: string; createdAt: number; expiresAt: number;
  messageId: string; messageTs: number; groupSize: number;
};
export type RecentApproval = { runId: string; peerAt: string; tool: string; summary: string; decision: string; createdAt: number };
export type Workspace = { runs: Run[]; tasks: Task[]; pending: Approval[]; recent: RecentApproval[] };
export type Attachment = { name: string; size: number; to: { peer: string; name: string; path: string }[]; failed: string[] };
export type Completion = { value: string; label?: string; description: string; category: string; usage?: string; snippetId?: string; online?: boolean; peer?: Peer };
export type ChatAvatars = Partial<Record<"user" | "cloud", string>>;
export const CHAT_AVATARS_PATH = "/api/chat-avatars";
export type RunStripPreferences = { showSource: boolean; maxRuns: number };
export const RUN_STRIP_MAX_RUNS = 8;
const RUN_STRIP_DEFAULTS: RunStripPreferences = { showSource: true, maxRuns: 3 };
const RUN_STRIP_STORAGE_ID = "mesh-v2.run-strip";

export function readRunStripPreferences(): RunStripPreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(RUN_STRIP_STORAGE_ID) || "null") as Partial<RunStripPreferences> | null;
    const maxRuns = saved?.maxRuns;
    return {
      showSource: typeof saved?.showSource === "boolean" ? saved.showSource : RUN_STRIP_DEFAULTS.showSource,
      maxRuns: typeof maxRuns === "number" && Number.isInteger(maxRuns) && maxRuns >= 1 && maxRuns <= RUN_STRIP_MAX_RUNS
        ? maxRuns : RUN_STRIP_DEFAULTS.maxRuns,
    };
  } catch { return RUN_STRIP_DEFAULTS; }
}

export function saveRunStripPreferences(preferences: RunStripPreferences) {
  try { localStorage.setItem(RUN_STRIP_STORAGE_ID, JSON.stringify(preferences)); } catch {}
}

export const COMMANDS: Completion[] = [
  { value: "/exec", category: "命令", description: "在目标机器上执行命令并汇总输出", usage: "/exec <命令>" },
  { value: "/help", category: "命令", description: "查看本页帮助", usage: "/help" },
  { value: "/clear", category: "命令", description: "清空上下文与聊天记录", usage: "/clear" },
  { value: "/reset", category: "命令", description: "只重置 Agent 上下文，保留聊天记录", usage: "/reset" },
];
export const MESSAGE_LIMIT = 25;

export function compareMessageCursor(first: MessageCursor, second: MessageCursor) {
  return first.ts - second.ts || (first.id < second.id ? -1 : Number(first.id > second.id));
}

export function messageWasRemoved(message: MessageCursor, change: MessageRemoval) {
  if (change.from) return compareMessageCursor(message, change.from) >= 0 && compareMessageCursor(message, change.through) <= 0;
  return message.id === change.messageId;
}

export function combineMessages(current: Message[], incoming: Message[]) {
  const entries = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) entries.set(message.id, message);
  return Array.from(entries.values()).sort((first, second) => compareMessageCursor(second, first));
}

export function fetchMessages(cursor?: MessageCursor, direction: "before" | "since" | "after" = "before", signal?: AbortSignal, conversationId = "main") {
  const query = new URLSearchParams({ limit: String(MESSAGE_LIMIT), conversation: conversationId });
  if (cursor) {
    query.set(`${direction}_ts`, String(cursor.ts));
    query.set(`${direction}_id`, cursor.id);
  }
  return api<MessagePage>(`/api/messages?${query}`, "GET", undefined, signal);
}

export function fetchMessageWindow(id: string, conversationId: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ around_id: id, conversation: conversationId });
  return api<MessageWindow>(`/api/messages?${query}`, "GET", undefined, signal);
}

export function approvalGroups(items: Approval[]) {
  const groups = new Map<string, { owner: Approval; members: Approval[] }>();
  for (const item of items) {
    const key = item.batchId && item.actionKey ? `${item.batchId}|${item.actionKey}` : `run|${item.runId}|${item.approvalId}`;
    const group = groups.get(key);
    if (!group) groups.set(key, { owner: item, members: [item] });
    else {
      group.members.push(item);
      if (item.messageId && !group.owner.messageId) group.owner = item;
    }
  }
  return Array.from(groups.values()).map(({ owner, members }) => ({
    ...owner,
    groupSize: Math.max(members.length, ...members.map((member) => member.groupSize || 1)),
    peers: [...new Set(members.map((member) => member.peerAt).filter(Boolean))],
  }));
}

export function mentionScope(text: string, peers: Peer[], deviceScope: string[] | null = null) {
  const mentions = Array.from(text.matchAll(/@([\p{L}\p{N}_-]+(?::[\p{L}\p{N}_-]+)?)/gu), (match) => match[1]);
  const allow = deviceScope === null ? null : new Set(deviceScope);
  const visible = peers.filter((peer) => allow === null || allow.has(peer.serverId));
  const selected = new Set<string>();
  let cloud = text.includes("@云端");
  let blocked = false;
  for (const mention of mentions) {
    const lower = mention.toLowerCase();
    if (mention === "云端" || lower === "cloud") {
      cloud = true;
    } else if (lower === "all" || lower.startsWith("group:")) {
      const group = mention.slice(6);
      const groupLower = group.toLowerCase();
      for (const peer of visible) {
        if (lower === "all" || peer.groups?.some((entry) => entry === group || entry.toLowerCase() === groupLower)) {
          selected.add(peer.serverId);
        }
      }
    } else {
      const peer = peers.find((item) => item.serverId === mention)
        ?? peers.find((item) => item.atName === mention)
        ?? peers.find((item) => item.name === mention)
        ?? peers.find((item) => item.serverId.toLowerCase() === lower)
        ?? peers.find((item) => item.atName.toLowerCase() === lower)
        ?? peers.find((item) => item.name.toLowerCase() === lower);
      if (peer && allow !== null && !allow.has(peer.serverId)) blocked = true;
      else if (peer) selected.add(peer.serverId);
    }
  }
  const targets = visible.filter((peer) => selected.has(peer.serverId));
  return { targets, cloud, blocked, mentioned: cloud || mentions.length > 0 };
}

export async function slashCompletions() {
  const lang = i18n.language;
  const [skills, servers, snippets] = await Promise.all([
    api<{ skills: { name: string; description: string; builtin: boolean; enabled: number }[] }>("/api/cloud-skills").catch(() => null),
    api<{ servers: { name: string; enabled: number; tools?: string[] }[] }>("/api/mcp-servers").catch(() => null),
    api<{ snippets: { id: string; title: string; lang: string }[] }>("/api/snippets").catch(() => null),
  ]);
  const complete = skills !== null && servers !== null && snippets !== null;
  const anyOk = skills !== null || servers !== null || snippets !== null;
  const tools = new Set((servers?.servers ?? []).filter((server) => server.enabled === 1).flatMap((server) =>
    (server.tools ?? []).filter(Boolean).map((tool) => `/mcp__${server.name}__${tool.replace(/[^A-Za-z0-9_-]/g, "_")}`)));
  const items: Completion[] = [
    ...(skills?.skills ?? []).filter((skill) => skill.builtin || skill.enabled === 1).map((skill) => ({
      value: `/${skill.name}`, category: i18n.t("技能"), description: skill.builtin ? i18n.t("内置技能 · 只读") : skill.description,
    })),
    ...Array.from(tools, (value) => ({ value, category: "MCP", description: i18n.t("MCP 工具") })),
    ...(snippets?.snippets ?? []).filter((snippet) => snippet.title).map((snippet) => ({
      value: `/${snippet.title}`, category: i18n.t("片段"), description: snippet.lang ? `${i18n.t("插入片段内容")} · ${snippet.lang}` : i18n.t("插入片段内容"), snippetId: snippet.id,
    })),
  ];
  return { items, complete, anyOk, lang };
}

export function messagePayload<Data>(text: string, key: string): { payload: Data; prose: string } | null {
  const start = text.search(new RegExp(`\\{\\s*"${key}"\\s*:`));
  if (start === -1) return null;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) {
      try {
        const payload = JSON.parse(text.slice(start, index + 1))[key] as Data;
        return { payload, prose: (text.slice(0, start) + text.slice(index + 1)).trim() };
      } catch { return null; }
    }
  }
  return null;
}

export function lastMessagePayload<Data>(text: string, key: string): { payload: Data; prose: string } | null {
  const trimmed = text.trimEnd();
  const pattern = new RegExp(`\\{\\s*"${key}"\\s*:`, "g");
  let match: RegExpExecArray | null;
  let start = -1;
  while ((match = pattern.exec(trimmed)) !== null) start = match.index;
  if (start === -1) return null;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < trimmed.length; index += 1) {
    const character = trimmed[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) {
      if (trimmed.slice(index + 1).trim()) return null;
      try {
        const payload = JSON.parse(trimmed.slice(start, index + 1))[key] as Data;
        return { payload, prose: trimmed.slice(0, start).trim() };
      } catch { return null; }
    }
  }
  return null;
}

export function trailingMessagePayload<Data>(text: string, ...prefixes: string[]): { payload: Data; prose: string } | null {
  const trimmed = text.trimEnd();
  const start = trimmed.lastIndexOf("\n") + 1;
  if (!prefixes.some((prefix) => trimmed.startsWith(prefix, start))) return null;
  try {
    return { payload: JSON.parse(trimmed.slice(start)) as Data, prose: trimmed.slice(0, start).trim() };
  } catch { return null; }
}

export function stripMessagePayloads(text: string): string {
  let current = text;
  while (true) {
    const trimmed = current.trimEnd();
    const stripped =
      trailingMessagePayload(trimmed, '{"mesh_attach":{"v":2,"files":', '{"mesh_attach":', '{"mesh_files":', '{"mesh_options":', '{"mesh_approval":')
      ?? lastMessagePayload(trimmed, "mesh_approval")
      ?? lastMessagePayload(trimmed, "mesh_attach")
      ?? messagePayload(trimmed, "mesh_attach");
    if (!stripped || stripped.prose === current) break;
    current = stripped.prose;
  }
  return current.trim();
}

export function platformBackup(message: Message) {
  if (message.kind !== "platform_action") return null;
  const parsed = messagePayload<BackupAction>(message.text, "mesh_platform_action");
  if (!parsed?.payload || !["export", "import"].includes(parsed.payload.action) || typeof parsed.payload.requestId !== "string") return null;
  const requestId = parsed.payload.requestId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  return requestId ? { ...parsed, payload: { ...parsed.payload, requestId } } : null;
}
