import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, Bot, ChevronDown, CornerLeftUp, Settings, Folder, FolderTree, Paperclip, X, Code } from "lucide-react";
import { Block, Button, Flexbox, Input, Modal, Text, type ContextMenuItem } from "@lobehub/ui";
import { Feedback } from "@/components/page-tools";
import { MeshMarkdown } from "@/components/markdown";
import type { Mesh } from "@/hooks/use-mesh";
import { useDirectories } from "@/hooks/use-directory";
import type { Peer } from "@/hooks/use-peers";
import type { TermSession } from "@/hooks/use-terminals";
import { useResource } from "@/hooks/use-resource";
import { api, errorMessage } from "@/lib/api";
import { saveBlob, uploadFile } from "@/lib/file-transfer";
import { ConfirmAction, HelpTip } from "@/components/form-tools";
import { fsRequest, readStream, fileLimits, baseName, directoryKey, joinPath, parentPath, separator, type Directory, type FileLimits, type FileRead, type FileRef } from "@/lib/files";
import { decodeBytes } from "@/lib/file-transfer";
import { loadTerminalShortcuts, parseTerminalShortcuts } from "@/lib/terminal-shortcuts";
import { directUrl, serviceUrl } from "@/pages/services-page";
import { focusTerminalSession, readTerminalOutput, waitForTerminalOutput } from "@/lib/termbot";
import { loadTermBotState, termBotStorageKey, type TermBotCard, type TermBotHistoryRecord, type TermBotMessage } from "@/lib/termbot-history";
import { FileTree } from "@/pages/files/file-tree";
import { FileViewer, type FileTab } from "@/pages/files/file-viewer";

const DRAWER_WIDTH_KEY = "paseoterm.terminal.drawerWidth";
const TERMBOT_MODE_KEY = "paseoterm.termbot.mode";
const TERMINAL_OUTPUT_LIMIT = 12000;
const MAX_ATTACH_CHARS = 100000;
const MAX_TOTAL_MESSAGES = 200;
function historyLimit() { const v = loadTermBotConfig().historyLimit; return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 48; }
export type TermBotConfig = { rounds: number; outputChars: number; historyLimit: number; attachChars: number };
const TERMBOT_CONFIG_KEY = "paseoterm.termbot.config";
export function loadTermBotConfig(): TermBotConfig {
  const fallback = { rounds: 30, outputChars: 12000, historyLimit: 48, attachChars: MAX_ATTACH_CHARS };
  try {
    const merged = { ...fallback, ...JSON.parse(localStorage.getItem(TERMBOT_CONFIG_KEY) || "{}") };
    return {
      rounds: Math.max(1, Math.floor(Number(merged.rounds) || fallback.rounds)),
      outputChars: Math.max(1000, Math.floor(Number(merged.outputChars) || fallback.outputChars)),
      historyLimit: Math.max(1, Math.min(MAX_TOTAL_MESSAGES, Math.floor(Number(merged.historyLimit) || fallback.historyLimit))),
      attachChars: Math.max(1000, Math.min(MAX_ATTACH_CHARS, Math.floor(Number(merged.attachChars) || fallback.attachChars))),
    };
  } catch { return fallback; }
}
const CHAT_HISTORY_CHAR_LIMIT = 145000;

const SAFE_AUTO_READ_VERBS = new Set([
  "ls", "cat", "pwd", "echo", "whoami", "hostname", "date", "ps", "df", "du",
  "free", "uptime", "head", "tail", "grep", "wc", "which", "id", "uname", "stat", "file", "find",
]);
const UNSAFE_FIND_FLAGS = new Set([
  "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fls", "-fprint", "-fprintf", "-fprint0",
]);

export function isSafeAutoReadCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/[;|&`><\n\r\0$(){}\\]/.test(trimmed)) return false;
  if (trimmed.includes("$(") || trimmed.includes("${") || trimmed.includes(">>") || trimmed.includes("<<") || trimmed.includes("||") || trimmed.includes("&&")) return false;
  if (((trimmed.match(/'/g)?.length ?? 0) % 2 !== 0) || ((trimmed.match(/"/g)?.length ?? 0) % 2 !== 0)) return false;
  const tokens = trimmed.match(/'[^']*'|"[^"]*"|\S+/g);
  if (!tokens?.length) return false;
  const verb = tokens[0];
  if (!SAFE_AUTO_READ_VERBS.has(verb)) return false;
  if (verb === "find") {
    for (let i = 1; i < tokens.length; i += 1) {
      const token = tokens[i].replace(/^['"]|['"]$/g, "");
      const flag = token.split("=")[0];
      if (UNSAFE_FIND_FLAGS.has(flag)) return false;
    }
  }
  return true;
}

const REF_BADGE_ENTRIES: [string, "dir" | "file" | "attachment" | "snippet"][] = [
  ["pièce jointe", "attachment"],
  ["directory", "dir"],
  ["attachment", "attachment"],
  ["フォルダー", "dir"],
  ["スニペット", "snippet"],
  ["фрагмент", "snippet"],
  ["вложение", "attachment"],
  ["fichiers", "file"],
  ["fichier", "file"],
  ["dateien", "file"],
  ["extrait", "snippet"],
  ["dossier", "dir"],
  ["snippet", "snippet"],
  ["файлы", "file"],
  ["файл", "file"],
  ["папка", "dir"],
  ["ordner", "dir"],
  ["anhang", "attachment"],
  ["folder", "dir"],
  ["datei", "file"],
  ["files", "file"],
  ["file", "file"],
  ["dir", "dir"],
  ["ファイル", "file"],
  ["스니펫", "snippet"],
  ["폴더", "dir"],
  ["파일", "file"],
  ["첨부", "attachment"],
  ["添付", "attachment"],
  ["目录", "dir"],
  ["目錄", "dir"],
  ["文件", "file"],
  ["檔案", "file"],
  ["附件", "attachment"],
  ["片段", "snippet"],
];

function parseRefBadge(line: string, t: (key: string) => string): { kind: "dir" | "file" | "attachment" | "snippet"; label: string } | null {
  if (!line.startsWith("[") || !line.endsWith("]")) return null;
  const inner = line.slice(1, -1);
  const lower = inner.toLowerCase();
  const dynamicEntries: [string, "dir" | "file" | "attachment" | "snippet"][] = [
    [t("目录").toLowerCase(), "dir"],
    [t("文件").toLowerCase(), "file"],
    [t("附件").toLowerCase(), "attachment"],
    [t("片段").toLowerCase(), "snippet"],
    ...REF_BADGE_ENTRIES,
  ];
  for (const [prefix, kind] of dynamicEntries) {
    if (prefix && lower.startsWith(`${prefix} `)) {
      const label = inner.slice(prefix.length + 1).trim();
      if (label) return { kind, label };
    }
  }
  return null;
}

type DrawerSide = "left" | "right";
type TermBotMode = "plan" | "ask" | "auto" | "bypass";
type ToolCall = { id: string; name: string; arguments: string };
type ChatMessage = TermBotMessage;
type ToolCard = TermBotCard;
type TermBotResponse = { message: { content: string; toolCalls: ToolCall[] }; model: string };

function clampDrawerWidth(value: number) {
  return Math.max(350, Math.min(window.innerWidth, Math.round(value)));
}

function savedDrawerWidth() {
  try {
    const stored = Number(localStorage.getItem(DRAWER_WIDTH_KEY));
    return Number.isFinite(stored) && stored > 0 ? clampDrawerWidth(stored) : 460;
  } catch { return 460; }
}

function chatMessageSize(message: ChatMessage) {
  return (message.content?.length || 0) + (message.tool_calls || []).reduce((size, call) => size + call.function.arguments.length + call.id.length + call.function.name.length, 0);
}

function boundedChatHistory(messages: ChatMessage[]) {
  const groups: ChatMessage[][] = [];
  for (const message of messages) {
    if (message.role === "user" || !groups.length) groups.push([]);
    groups[groups.length - 1].push(message);
  }
  while (groups.length && groups[0][0]?.role !== "user") groups.shift();
  if (!groups.length) return [];

  const maxTurns = historyLimit();
  const kept: ChatMessage[][] = [];
  let size = 0;
  let count = 0;
  for (let index = groups.length - 1; index >= 0 && kept.length < maxTurns; index -= 1) {
    const group = groups[index];
    const groupSize = group.reduce((total, message) => total + chatMessageSize(message), 0);
    if (kept.length > 0 && (size + groupSize > CHAT_HISTORY_CHAR_LIMIT || count + group.length > MAX_TOTAL_MESSAGES)) break;
    kept.unshift(group);
    size += groupSize;
    count += group.length;
  }
  let flat = kept.flat();
  if (flat.length > MAX_TOTAL_MESSAGES) {
    const firstUser = flat[0];
    let tail = flat.slice(-(MAX_TOTAL_MESSAGES - 1));
    while (tail.length && tail[0].role === "tool") tail = tail.slice(1);
    flat = [firstUser, ...tail];
  }
  const totalSize = flat.reduce((total, message) => total + chatMessageSize(message), 0);
  if (totalSize > CHAT_HISTORY_CHAR_LIMIT) {
    const budgetPerMsg = Math.max(2000, Math.floor(CHAT_HISTORY_CHAR_LIMIT / Math.max(1, flat.length)));
    flat = flat.map((message) => {
      if (!message.content || message.content.length <= budgetPerMsg) return message;
      return { ...message, content: `${message.content.slice(0, budgetPerMsg)}\n…` };
    });
  }
  return flat;
}

export function TermBotTranscriptContent({ messages, cards, busy = false, readOnly = false, emptyText, onSettle, onChooseOption }: {
  messages: ChatMessage[]; cards: ToolCard[]; busy?: boolean; readOnly?: boolean; sessionEnded?: boolean;
  emptyText?: string; onSettle?: (card: ToolCard, accepted: boolean) => void; onChooseOption?: (label: string) => void;
}) {
  const { t } = useTranslation();
  return <>
    {!messages.length && <div className="mesh-termbot-empty"><Bot size={28} style={{ opacity: 0.5 }} /><div>{emptyText || t("输入问题以分析当前终端")}</div></div>}
    {messages.map((message, index) => {
      if (message.role === "tool") return null;
      if (message.role === "assistant" && message.tool_calls?.length) {
        const hasLaterUser = messages.slice(index + 1).some((item) => item.role === "user");
        return <div className="mesh-termbot-tool-list" key={`tools-${index}`}>
          {message.content && <div className="mesh-termbot-message mesh-termbot-message-assistant"><MeshMarkdown text={message.content} fontSize={13} /></div>}
          {message.tool_calls.map((call) => {
            const card = cards.find((item) => item.id === call.id) || { id: call.id, name: call.function.name, command: "", status: "waiting" as const };
            const isRead = card.name === "read_terminal";
            const toolLabel = {
              read_terminal: "读取终端", type_into_terminal: "输入命令", list_files: "列目录", read_file: "读取文件",
              write_file: "写入文件", list_services: "查服务", service_link: "服务链接", list_shortcuts: "快捷项",
              run_shortcut: "调用快捷项", list_cron_jobs: "定时任务", create_cron_job: "创建定时任务",
            }[card.name] || "输入命令";
            if (card.name === "present_options") {
              let parsed: { question?: string; options?: { label: string; description?: string }[] } = {};
              try { parsed = JSON.parse(card.detail || "{}"); } catch {}
              return (
                <div key={card.id} className="mesh-termbot-tool">
                  <Flexbox gap={6}>
                    {parsed.question && <Text strong fontSize={12.5}>{parsed.question}</Text>}
                    {(parsed.options || []).map((option) => (
                      <button key={option.label} type="button" className="mesh-termbot-option" disabled={readOnly || busy || hasLaterUser || !onChooseOption}
                        onClick={() => onChooseOption?.(option.label)}>
                        <span>{option.label}</span>
                        {option.description && <small>{option.description}</small>}
                      </button>
                    ))}
                  </Flexbox>
                </div>
              );
            }
            return (
              <div key={card.id} className="mesh-termbot-tool">
                <Flexbox gap={6}>
                  <Flexbox horizontal align="center" justify="space-between" gap={8}>
                    <Flexbox horizontal align="center" gap={6}>
                      {isRead ? <FolderTree size={14} /> : <Bot size={14} />}
                      <Text strong fontSize={12}>{t(toolLabel)}</Text>
                    </Flexbox>
                    <Text type="secondary" fontSize={11}>{card.status === "waiting" ? t("等待确认") : card.status === "sending" ? t("正在输入…") : card.status === "done" ? t("已完成") : card.status === "skipped" ? t("已跳过") : t("未执行")}</Text>
                  </Flexbox>
                  {card.command && <pre className="mesh-termbot-command">{card.command}</pre>}
                  {card.detail && <Text type="secondary" fontSize={11}>{card.detail}</Text>}
                  {!readOnly && card.status === "waiting" && onSettle && (
                    <Flexbox horizontal gap={6}>
                      <Button htmlType="button" size="small" variant="outline" onClick={() => onSettle(card, false)}>{t("跳过")}</Button>
                      <Button htmlType="button" size="small" variant="primary" disabled={cards.some((item) => item.status === "sending")} onClick={() => onSettle(card, true)}>{card.name === "type_into_terminal" || card.name === "run_shortcut" ? t("输入到当前终端") : t("确认执行")}</Button>
                    </Flexbox>
                  )}
                </Flexbox>
              </div>
            );
          })}
        </div>;
      }
      if (!message.content) return null;
      return (
        <div key={`message-${index}`} className={`mesh-termbot-message mesh-termbot-message-${message.role}`}>
          {message.role === "assistant" ? <MeshMarkdown text={message.content} fontSize={13} /> : (() => {
            const lines = message.content.split("\n");
            const refs: { kind: "dir" | "file" | "attachment" | "snippet"; label: string }[] = [];
            const restLines: string[] = [];
            for (const line of lines) {
              const badge = parseRefBadge(line, t);
              if (badge) refs.push(badge);
              else restLines.push(line);
            }
            const rest = restLines.join("\n").trim();
            return <div>
              {refs.length > 0 && <div className="mesh-termbot-refs">{refs.map((item, i) => (
                <span key={i} className="mesh-termbot-ref" title={item.label}>
                  {item.kind === "dir" ? <Folder size={12} /> : item.kind === "snippet" ? <Code size={12} /> : <Paperclip size={12} />}
                  {item.label}
                </span>
              ))}</div>}
              {rest && <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{rest}</div>}
            </div>;
          })()}
        </div>
      );
    })}
    {busy && <Text type="secondary" fontSize={12}>{t("AI 正在思考…")}</Text>}
  </>;
}

function TerminalDrawerFrame({ side, title, titleExtra, subtitle, sessionId, onClose, onEscape, children, inline, open = true, otherDrawerOpen = false }: {
  side: DrawerSide; title: string; titleExtra?: ReactNode; subtitle?: ReactNode; sessionId: string; onClose: () => void; onEscape?: () => void; children: ReactNode; inline?: boolean; open?: boolean; otherDrawerOpen?: boolean;
}) {
  const { t } = useTranslation();
  const [width, setWidth] = useState(savedDrawerWidth);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const panel = useRef<HTMLElement>(null);
  const escape = useRef(onEscape || onClose);
  escape.current = onEscape || onClose;
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const updateSize = () => {
      const paneWidth = panel.current?.closest(".mesh-terminal-pane")?.clientWidth;
      setViewportWidth(paneWidth && paneWidth > 0 ? paneWidth : window.innerWidth);
    };
    updateSize();
    const pane = panel.current?.closest(".mesh-terminal-pane");
    const observer = pane ? new ResizeObserver(updateSize) : null;
    if (pane && observer) observer.observe(pane);
    window.addEventListener("resize", updateSize);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateSize);
    };
  }, [inline, open]);

  useEffect(() => () => {
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
  }, []);

  useEffect(() => {
    if (inline || !open) return;
    requestAnimationFrame(() => panel.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = (event.target instanceof Element ? event.target : document.activeElement instanceof Element ? document.activeElement : null);
      if (target) {
        if (target.closest(".mesh-terminal-host")) return;
        const dialog = target.closest('[role="dialog"], [aria-modal="true"], .lobe-modal, .ant-modal');
        if (dialog && dialog !== panel.current) return;
      }
      event.preventDefault();
      event.stopPropagation();
      escape.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [inline, open]);

  const inlineDesktop = !!inline && window.innerWidth >= 1024;
  const maxInlineWidth = inlineDesktop
    ? Math.max(260, Math.floor((viewportWidth - 360) / (otherDrawerOpen ? 2 : 1)))
    : window.innerWidth;
  const effectiveWidth = inlineDesktop ? Math.min(width, maxInlineWidth) : clampDrawerWidth(width);

  function startResize(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    resizeCleanupRef.current?.();
    const startX = event.clientX;
    const startWidth = effectiveWidth;
    const move = (moveEvent: PointerEvent) => {
      const delta = moveEvent.clientX - startX;
      const raw = startWidth + (side === "left" ? delta : -delta);
      const next = inlineDesktop ? Math.max(260, Math.min(maxInlineWidth, Math.round(raw))) : clampDrawerWidth(raw);
      setWidth(next);
    };
    const finish = () => {
      cleanup();
      setWidth((current) => {
        try { localStorage.setItem(DRAWER_WIDTH_KEY, String(current)); } catch {}
        return current;
      });
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  function close() {
    onClose();
    setTimeout(() => focusTerminalSession(sessionId), 0);
  }

  return (
    <div className={`mesh-terminal-drawer-backdrop${inline ? " mesh-terminal-drawer-inline" : ""}`} onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <aside ref={panel} className={`mesh-terminal-drawer mesh-terminal-drawer-${side}`} role="dialog" aria-modal={!inline} aria-label={title} tabIndex={-1} style={{ width: effectiveWidth, minWidth: inlineDesktop ? Math.min(350, maxInlineWidth) : undefined }}>
        <div className="mesh-terminal-drawer-header">
          <Flexbox gap={3} style={{ minWidth: 0, flex: 1 }}>
            <Flexbox horizontal align="center" gap={6} style={{ minWidth: 0 }}>
              <Text as="h2" fontSize={15} strong style={{ margin: 0 }}>{title}</Text>
              {titleExtra}
            </Flexbox>
            {subtitle && <div style={{ minWidth: 0 }}>{subtitle}</div>}
          </Flexbox>
          <Button htmlType="button" variant="ghost" size="small" aria-label={t("关闭")} title={t("关闭")} onClick={close} icon={<X size={17} />} />
        </div>
        <div className="mesh-terminal-drawer-content">{children}</div>
        <div className={`mesh-terminal-drawer-resize mesh-terminal-drawer-resize-${side}`} role="separator" aria-orientation="vertical" aria-label={t("拖动调整宽度")} onPointerDown={startResize} />
      </aside>
    </div>
  );
}

export function TerminalFileDrawer({ mesh, peer, session, onClose, inline, open = true, otherDrawerOpen = false, onInput, onOpenTerminalHere, onAskBot }: { mesh: Mesh; peer?: Peer; session: TermSession; onClose: () => void; inline?: boolean; open?: boolean; otherDrawerOpen?: boolean; onInput?: (sid: string, data: string) => void; onOpenTerminalHere?: (peerId: string, cwd: string) => void; onAskBot?: (path: string, kind: string) => void }) {
  const { t } = useTranslation();
  const directories = useDirectories(mesh);
  const [root, setRoot] = useState("");
  const [cwd, setCwd] = useState("");
  const [fallback, setFallback] = useState(false);
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<FileTab>();
  const [error, setError] = useState("");
  const [uploadStatus, setUploadStatus] = useState("");
  const [prompt, setPrompt] = useState<{ kind: "new-file" | "new-dir" | "rename"; dir: string; path?: string; value: string }>();
  const [deleting, setDeleting] = useState<string>();
  const uploadPicker = useRef<HTMLInputElement>(null);
  const uploadDir = useRef("");
  const peerRef = useRef(peer);
  peerRef.current = peer;
  const settings = useResource<{ settings: Record<string, number> }>("/api/llm/settings");
  const limits: FileLimits = fileLimits(settings.data?.settings);

  useEffect(() => {
    let cancelled = false;
    setError("");
    const currentPeerObj = peerRef.current;
    if (session.cwd) {
      setRoot(session.cwd);
      setCwd(session.cwd);
      setFallback(false);
      setLoading(true);
      void directories.load(session.peerId, session.cwd).catch((failure) => {
        if (!cancelled) setError(errorMessage(failure));
      }).finally(() => { if (!cancelled) setLoading(false); });
    } else if (currentPeerObj) {
      setFallback(true);
      setLoading(true);
      void directories.home(currentPeerObj).then((home) => {
        if (cancelled) return;
        setRoot(home);
        setCwd(home);
        return directories.load(session.peerId, home).catch((failure) => { if (!cancelled) setError(errorMessage(failure)); });
      }).catch((failure) => { if (!cancelled) setError(errorMessage(failure)); })
        .finally(() => { if (!cancelled) setLoading(false); });
    }
    return () => { cancelled = true; };
  }, [directories.home, directories.load, peer?.fsHome, session.cwd, session.peerId]);

  const currentPeer = peer;
  const currentSeparator = separator(currentPeer, cwd);
  const isWindows = currentSeparator === "\\" || /powershell|cmd\.exe/i.test(currentPeer?.termCfg?.shellCmd || "");
  const upPath = root ? parentPath(root, currentSeparator) : "";
  const canGoUp = !!upPath && upPath !== root;
  const subtitle = (
    <Text type="secondary" fontSize={12} style={{ wordBreak: "break-all" }}>
      {peer ? `@${peer.atName}` : session.peerId}{" · "}
      {fallback ? t("目录未知，已回退到主目录：{{path}}", { path: cwd || t("不可用") }) : cwd || t("未知")}
      {loading ? ` · ${t("加载中…")}` : ""}
    </Text>
  );

  const quote = (path: string) => isWindows ? `"${path.replace(/"/g, '\\"')}"` : `'${path.replace(/'/g, `'\\''`)}'`;
  const refreshDir = (dir: string) => { void directories.load(session.peerId, dir, true).catch((failure) => setError(errorMessage(failure))); };
  function treeMenu(path: string, kind: string): ContextMenuItem[] {
    const isDir = kind === "directory";
    const dir = isDir ? path : parentPath(path, currentSeparator);
    const items: ContextMenuItem[] = [];
    if (isDir) items.push({ key: "cd", label: t("cd 到此目录"), onClick: () => { onInput?.(session.sid, `${isWindows ? "cd /d" : "cd"} ${quote(path)}\r`); setRoot(path); setCwd(path); refreshDir(path); } });
    items.push({ key: "paste-path", label: t("粘贴路径到终端"), onClick: () => onInput?.(session.sid, quote(path)) });
    if (isDir) items.push({ key: "ls", label: isWindows ? t("dir 查看") : t("ls 查看"), onClick: () => onInput?.(session.sid, `${isWindows ? "dir" : "ls -la"} ${quote(path)}\r`) });
    if (isDir) items.push({ key: "term-here", label: t("在此打开新终端"), onClick: () => onOpenTerminalHere?.(session.peerId, path) });
    items.push({ type: "divider" });
    if (!isDir) items.push({ key: "preview", label: t("预览/编辑"), onClick: () => setTab({ id: `termbot-file-${crypto.randomUUID()}`, file: { peerId: session.peerId, path, name: baseName(path, currentSeparator), kind } as FileRef }) });
    if (!isDir) items.push({ key: "download", label: t("下载"), onClick: () => void download({ peerId: session.peerId, path, name: baseName(path, currentSeparator), kind } as FileRef) });
    items.push({ key: "copy-path", label: t("复制路径"), onClick: () => void navigator.clipboard?.writeText(path) });
    items.push({ type: "divider" });
    items.push({ key: "new-file", label: t("新建文件"), onClick: () => setPrompt({ kind: "new-file", dir, value: "" }) });
    items.push({ key: "new-dir", label: t("新建文件夹"), onClick: () => setPrompt({ kind: "new-dir", dir, value: "" }) });
    items.push({ key: "upload", label: t("上传到此目录"), onClick: () => { uploadDir.current = dir; uploadPicker.current?.click(); } });
    items.push({ key: "rename", label: t("重命名"), onClick: () => setPrompt({ kind: "rename", dir: parentPath(path, currentSeparator), path, value: baseName(path, currentSeparator) }) });
    items.push({ key: "delete", label: t("删除"), danger: true, onClick: () => setDeleting(path) });
    items.push({ type: "divider" });
    items.push({ key: "ask-bot", label: t("让 termBot 分析"), onClick: () => onAskBot?.(path, kind) });
    return items;
  }
  async function submitPrompt() {
    if (!prompt || !prompt.value.trim()) return;
    try {
      const nextName = prompt.value.trim();
      if (prompt.kind === "rename" && prompt.path) {
        await fsRequest(mesh, session.peerId, "rename", { path: prompt.path, name: nextName });
        const renamedPath = joinPath(prompt.dir, nextName, currentSeparator);
        if (cwd === prompt.path) setCwd(renamedPath);
        if (root === prompt.path) setRoot(renamedPath);
      } else {
        await fsRequest(mesh, session.peerId, "create", { parentPath: prompt.dir, name: nextName, kind: prompt.kind === "new-dir" ? "directory" : "file" });
      }
      refreshDir(prompt.dir);
      setPrompt(undefined);
    } catch (failure) { setError(errorMessage(failure)); }
  }

  async function download(file: FileRef) {
    try {
      const result = await readStream(mesh, file, limits.stream);
      saveBlob(result.blob, result.name, result.dispose);
    } catch (failure) { setError(errorMessage(failure)); }
  }

  return (
    <TerminalDrawerFrame side="left" title={t("目录文件")} subtitle={subtitle} sessionId={session.sid} onClose={onClose} inline={inline} open={open} otherDrawerOpen={otherDrawerOpen}>
      <Feedback inline error={error} message={uploadStatus || undefined} />
      {currentPeer && root ? (
        <>
          {canGoUp && (
            <Flexbox horizontal align="center" gap={6}>
              <Button
                htmlType="button"
                size="small"
                variant="outline"
                icon={<CornerLeftUp size={14} />}
                title={upPath}
                onClick={() => {
                  setRoot(upPath);
                  setCwd(upPath);
                  setFallback(false);
                  refreshDir(upPath);
                }}
              >
                {t("上级目录")} (..)
              </Button>
            </Flexbox>
          )}
          <div className="mesh-terminal-file-tree">
            <FileTree hideRoot
              roots={[{ peer: currentPeer, paths: [root] }]}
              cache={directories.cache}
              selected={{ peerId: session.peerId, path: cwd }}
              load={directories.load}
              onOpen={(_peerId, path) => { setCwd(path); void directories.load(session.peerId, path).catch((failure) => setError(errorMessage(failure))); }}
              menuFor={(_peer, path, meta) => treeMenu(path, meta.kind)}
              onOpenEntry={(peerId, path, kind) => {
                const parent = parentPath(path, currentSeparator);
                const entry = directories.cache[directoryKey(peerId, parent)]?.entries.find((item) => joinPath(parent, item.name, currentSeparator) === path);
                setTab({ id: `termbot-file-${crypto.randomUUID()}`, file: { ...(entry || {}), peerId, path, name: entry?.name || baseName(path, currentSeparator), kind } as FileRef });
              }}
            />
          </div>
        </>
      ) : !loading && <Text type="secondary" fontSize={13}>{t("当前设备没有可用的主目录。")}</Text>}
      <input ref={uploadPicker} hidden type="file" multiple onChange={(event) => {
        const files = [...(event.target.files ?? [])]; event.target.value = "";
        if (!files.length) return;
        const targetDir = uploadDir.current;
        void (async () => {
          setError("");
          for (const file of files) {
            setUploadStatus(t("正在上传 {{name}}…", { name: file.name }));
            const res = await uploadFile(mesh, file, [session.peerId], {
              destination: { destDirs: { [session.peerId]: targetDir } },
              progress: (sent) => {
                const percent = file.size ? Math.floor((sent / file.size) * 100) : 100;
                setUploadStatus(t("正在上传 {{name}}（{{percent}}%）…", { name: file.name, percent }));
              },
            });
            const result = res[session.peerId];
            if (result?.status !== "done") throw new Error(result?.error || t("上传未完成"));
          }
          setUploadStatus("");
          refreshDir(targetDir);
        })().catch((failure) => {
          setUploadStatus("");
          setError(errorMessage(failure));
        });
      }} />
      {prompt && (
        <Modal open onCancel={() => setPrompt(undefined)} title={prompt.kind === "rename" ? t("重命名") : prompt.kind === "new-dir" ? t("新建文件夹") : t("新建文件")}
          footer={<Flexbox horizontal justify="flex-end" gap={8}>
            <Button htmlType="button" onClick={() => setPrompt(undefined)}>{t("取消")}</Button>
            <Button htmlType="button" variant="primary" disabled={!prompt.value.trim()} onClick={() => void submitPrompt()}>{t("确定")}</Button>
          </Flexbox>}>
          <Input autoFocus value={prompt.value} onChange={(event) => setPrompt({ ...prompt, value: event.target.value })}
            onKeyDown={(event) => { if (event.key === "Enter") void submitPrompt(); }} />
        </Modal>
      )}
      {deleting && <ConfirmAction title={t("删除")} label={t("删除")} description={deleting} onClose={() => setDeleting(undefined)}
        action={async () => { await fsRequest(mesh, session.peerId, "delete", { path: deleting }); refreshDir(parentPath(deleting, currentSeparator)); }} />}
      {tab && (
        <div className="mesh-terminal-file-preview-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setTab(undefined); }}>
          <div className="mesh-terminal-file-preview" role="dialog" aria-modal="true" onMouseDown={(event) => event.stopPropagation()}>
            <FileViewer
              key={tab.id}
              mesh={mesh}
              tab={tab}
              limits={limits}
              onPatch={(id, changes) => setTab((current) => current?.id === id ? { ...current, ...changes } : current)}
              onDownload={(file) => void download(file)}
              onSaved={() => { if (cwd) void directories.load(session.peerId, cwd, true).catch(() => {}); }}
              peerName={peer ? `@${peer.atName}` : session.peerId}
              onCloseTab={() => setTab(undefined)}
            />
          </div>
        </div>
      )}
    </TerminalDrawerFrame>
  );
}

type BotMenu = "none" | "mode" | "provider" | "config" | "attach" | "snippet";

const TERMBOT_MODES: { value: TermBotMode; label: string; desc: string; danger?: boolean }[] = [
  { value: "plan", label: "规划", desc: "仅分析与回答，不执行命令或写入" },
  { value: "ask", label: "询问", desc: "所有命令与写入操作均需确认" },
  { value: "auto", label: "自动", desc: "安全只读命令自动执行，写入操作需确认" },
  { value: "bypass", label: "全权", desc: "直接执行所有命令与工具，无需确认", danger: true },
];

export function TerminalBotDrawer({ mesh, peer, session, onInput, onClose, inline, open = true, otherDrawerOpen = false }: {
  mesh?: Mesh; peer?: Peer; session: TermSession; onInput: (sid: string, data: string) => void; onClose: () => void; inline?: boolean; open?: boolean; otherDrawerOpen?: boolean;
}) {
  const directories = useDirectories(mesh as Mesh);
  const [treeOpen, setTreeOpen] = useState(false);
  const [treeRoot, setTreeRoot] = useState("");
  const [activeMenu, setActiveMenu] = useState<BotMenu>("none");
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [bypassConfirmOpen, setBypassConfirmOpen] = useState(false);
  const [botConfig, setBotConfig] = useState<TermBotConfig>(() => loadTermBotConfig());
  const [providerQuery, setProviderQuery] = useState("");
  const { t } = useTranslation();
  const key = termBotStorageKey(session.peerId, session.sid);
  const [stored] = useState(() => loadTermBotState(key));
  const [messages, setMessages] = useState<ChatMessage[]>(() => boundedChatHistory(stored.messages));
  const [cards, setCards] = useState<ToolCard[]>(stored.cards);
  const messagesRef = useRef(messages);
  const cardsRef = useRef(cards);
  const recordId = useRef("");
  const loadedRef = useRef(false);
  const dirty = useRef(false);
  const saveVersion = useRef(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveChain = useRef<Promise<unknown>>(Promise.resolve());
  const runAbortRef = useRef<AbortController | null>(null);
  const runEpochRef = useRef(0);
  const composerRef = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState(false);
  const pendingCalls = useRef(new Set(stored.cards.filter((card) => card.status === "waiting").map((card) => card.id)));
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<TermBotMode>(() => {
    try {
      const saved = localStorage.getItem(TERMBOT_MODE_KEY);
      return saved === "ask" || saved === "auto" || saved === "bypass" || saved === "plan" ? saved : saved === "agent" ? "ask" : "plan";
    } catch { return "plan"; }
  });
  const endpoints = useResource<{ endpoints: { id: string; name: string; defaultModel?: string; models?: { name: string }[]; isDefault?: boolean }[] }>("/api/llm/endpoints");
  const [provider, setProvider] = useState(() => { try { return localStorage.getItem("paseoterm.termbot.provider") || ""; } catch { return ""; } });
  const [snippets, setSnippets] = useState<{ id: string; title: string }[]>([]);
  const [attachments, setAttachments] = useState<{ kind: "file" | "dir" | "upload"; label: string; path?: string; content?: string }[]>([]);
  const uploadRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  useEffect(() => {
    const onAsk = (event: Event) => {
      const detail = (event as CustomEvent<{ path: string; kind?: string }>).detail;
      if (detail?.path) setAttachments((current) => [...current.filter((item) => item.path !== detail.path),
        { kind: detail.kind === "dir" || detail.kind === "directory" ? "dir" : "file", label: detail.kind === "dir" || detail.kind === "directory" ? detail.path : detail.path.split(/[\\/]/).pop() || detail.path, path: detail.path }]);
    };
    window.addEventListener("mesh-termbot-ask", onAsk);
    return () => window.removeEventListener("mesh-termbot-ask", onAsk);
  }, []);
  const [error, setError] = useState("");
  const [lastFailed, setLastFailed] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  messagesRef.current = messages;
  cardsRef.current = cards;

  useEffect(() => {
    if (activeMenu === "none") return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && composerRef.current?.contains(event.target)) return;
      setActiveMenu("none");
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setActiveMenu("none");
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [activeMenu]);

  useEffect(() => {
    if (!open) setActiveMenu("none");
  }, [open]);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ peerId: session.peerId, sessionId: session.sid });
    void api<{ session: TermBotHistoryRecord | null }>(`/api/termbot/sessions?${query}`, "GET", undefined, controller.signal)
      .then(({ session: record }) => {
        if (controller.signal.aborted) return;
        if (record) {
          recordId.current = record.id;
          const restoredMessages = boundedChatHistory(Array.isArray(record.messages) ? record.messages : []);
          const restoredCards = Array.isArray(record.cards) ? record.cards.slice(-MAX_TOTAL_MESSAGES) : [];
          messagesRef.current = restoredMessages;
          cardsRef.current = restoredCards;
          setMessages(restoredMessages);
          setCards(restoredCards);
          pendingCalls.current = new Set(restoredCards.filter((card) => card.status === "waiting").map((card) => card.id));
          try { localStorage.removeItem(key); } catch {}
        } else if (stored.messages.length || stored.cards.length) {
          dirty.current = true;
          saveVersion.current += 1;
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted) {
          setError(errorMessage(failure));
          if (stored.messages.length || stored.cards.length) {
            dirty.current = true;
            saveVersion.current += 1;
          }
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          loadedRef.current = true;
          setLoaded(true);
        }
      });
    return () => controller.abort();
  }, [key, session.peerId, session.sid]);

  function queueSave() {
    const nextMessages = messagesRef.current;
    const nextCards = cardsRef.current;
    const version = saveVersion.current;
    if (!dirty.current || (!nextMessages.length && !nextCards.length)) return;
    saveChain.current = saveChain.current.catch(() => {}).then(async () => {
      const result = await api<{ id: string }>("/api/termbot/sessions", "PUT", {
        id: recordId.current || crypto.randomUUID(), peerId: session.peerId, sessionId: session.sid,
        cwd: session.cwd || "", messages: nextMessages, cards: nextCards,
      });
      recordId.current = result.id;
      if (version === saveVersion.current) dirty.current = false;
      try { localStorage.removeItem(key); } catch {}
    }).catch((failure) => {
      try { localStorage.setItem(key, JSON.stringify({ messages: nextMessages, cards: nextCards })); } catch {}
      setError(errorMessage(failure));
    });
  }

  useEffect(() => {
    if (!loaded || !dirty.current || (!messages.length && !cards.length)) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      queueSave();
    }, 700);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = null;
    };
  }, [cards, loaded, messages, session.cwd]);

  useEffect(() => () => {
    runEpochRef.current += 1;
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    if (loadedRef.current) queueSave();
  }, []);

  function persistMessages(next: ChatMessage[]) {
    const bounded = boundedChatHistory(next);
    messagesRef.current = bounded;
    setMessages(bounded);
    dirty.current = true;
    saveVersion.current += 1;
    return bounded;
  }

  function persistCards(next: ToolCard[]) {
    const bounded = next.slice(-MAX_TOTAL_MESSAGES);
    cardsRef.current = bounded;
    setCards(bounded);
    dirty.current = true;
    saveVersion.current += 1;
  }

  useEffect(() => {
    const el = scroll.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, cards, busy]);

  function applyMode(next: TermBotMode) {
    setMode(next);
    setActiveMenu("none");
    try { localStorage.setItem(TERMBOT_MODE_KEY, next); } catch {}
  }

  async function resetSession() {
    runEpochRef.current += 1;
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    busyRef.current = false;
    setBusy(false);
    pendingCalls.current.clear();
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    persistCards([]);
    persistMessages([]);
    dirty.current = false;
    setAttachments([]);
    setDraft("");
    setError("");
    setLastFailed(false);
    try { localStorage.removeItem(key); } catch {}
    await saveChain.current.catch(() => {});
    const existingId = recordId.current;
    recordId.current = "";
    if (existingId) {
      await api(`/api/termbot/sessions/${encodeURIComponent(existingId)}`, "DELETE");
    }
  }

  function assistantMessage(content: string, calls?: ToolCall[]): ChatMessage {
    return {
      role: "assistant",
      content: content || null,
      ...(calls?.length ? { tool_calls: calls.map((call) => ({ id: call.id, type: "function" as const, function: { name: call.name, arguments: call.arguments } })) } : {}),
    };
  }

  function toolResult(call: ToolCall, content: string): ChatMessage {
    return { role: "tool", tool_call_id: call.id, name: call.name, content };
  }

  function commitCard(card: ToolCard) {
    persistCards([...cardsRef.current.filter((item) => item.id !== card.id), card]);
  }

  function commandFrom(call: ToolCall) {
    try {
      const args = JSON.parse(call.arguments || "{}");
      const command = typeof args.command === "string" ? args.command.trim() : "";
      return command && command.length <= 2000 && !/[\r\n\0]/.test(command) ? command : "";
    } catch { return ""; }
  }

  function recordToolResult(call: ToolCall, result: string) {
    persistMessages([...messagesRef.current, toolResult(call, result)]);
  }

  function executeInput(call: ToolCall, command: string, accepted: boolean) {
    const epoch = runEpochRef.current;
    if (!accepted) {
      commitCard({ id: call.id, name: call.name, command, status: "skipped", detail: t("已跳过，未输入终端") });
      recordToolResult(call, "用户跳过了这条命令，没有向终端发送输入。");
    } else if (session.ended) {
      commitCard({ id: call.id, name: call.name, command, status: "error", detail: t("会话已结束") });
      recordToolResult(call, "当前终端会话已结束，命令未发送。");
    } else {
      commitCard({ id: call.id, name: call.name, command, status: "sending", detail: t("正在输入…") });
      const outputReady = waitForTerminalOutput(session.sid);
      onInput(session.sid, `${command}\r`);
      void outputReady.then(() => {
        if (runEpochRef.current !== epoch) return;
        commitCard({ id: call.id, name: call.name, command, status: "done", detail: t("已输入当前终端") });
        recordToolResult(call, "命令已通过当前终端输入通道发送。");
        pendingCalls.current.delete(call.id);
        if (pendingCalls.current.size === 0) void runConversation(messagesRef.current);
      });
      return;
    }
    pendingCalls.current.delete(call.id);
    if (pendingCalls.current.size === 0) void runConversation(messagesRef.current);
  }

  // ---- termBot device tools (current device only) ----
  // Executed in the browser over the same channels/APIs the files,
  // services, snippets and cron pages use; the Worker only validates
  // the tool call. Mutating tools go through the waiting-card approval
  // flow per mode (ask: all, auto: write/cron/execute, bypass: none).
  function toolSummary(call: ToolCall): string {
    try {
      const args = JSON.parse(call.arguments || "{}");
      if (call.name === "write_file") return `${args.path || ""}\n${String(args.content || "").slice(0, 500)}`;
      if (call.name === "create_cron_job") return `${args.name || ""} · ${args.schedule?.expression || args.schedule?.local || ""} · ${args.command || args.prompt || ""}`;
      if (call.name === "service_link") return `:${args.port} ${args.entry}${args.path || "/"}`;
      if (call.name === "run_shortcut") return `${args.name || args.id || ""} · ${args.action || ""}`;
      return String(args.path || "");
    } catch { return ""; }
  }
  function toolNeedsApproval(call: ToolCall): boolean {
    if (mode === "bypass" || mode === "plan") return false;
    const mutating = ["write_file", "service_link", "run_shortcut", "create_cron_job"];
    if (!mutating.includes(call.name)) return false;
    if (mode === "ask") return true;
    // auto: link generation and insert-only are low risk
    if (call.name === "service_link") return false;
    if (call.name === "run_shortcut") {
      try { return JSON.parse(call.arguments || "{}").action === "execute"; } catch { return true; }
    }
    return true;
  }
  async function executeDeviceTool(call: ToolCall): Promise<string> {
    const args = JSON.parse(call.arguments || "{}");
    const peerId = session.peerId;
    if (call.name === "list_files" || call.name === "read_file" || call.name === "write_file") {
      if (!mesh) throw new Error(t("文件通道未连接"));
      if (call.name === "list_files") {
        const dir = await fsRequest<Directory>(mesh, peerId, "list", { path: args.path });
        const lines = (dir.entries || []).slice(0, 200).map((e) => `${e.kind === "directory" ? "d" : "-"} ${e.name}${e.size != null ? ` (${e.size} B)` : ""}`);
        return `${dir.path || args.path} 共 ${dir.entries?.length ?? 0} 项：\n${lines.join("\n") || "（空目录）"}`;
      }
      if (call.name === "read_file") {
        const read = await fsRequest<FileRead>(mesh, peerId, "read", { path: args.path, maxBytes: 65536 });
        const text = new TextDecoder().decode(decodeBytes(read.contentB64 || ""));
        return `${args.path}（${read.size} B${read.truncated ? "，已截断" : ""}）：\n${text.slice(0, 30000)}`;
      }
      await fsRequest(mesh, peerId, "write", { path: args.path, content: args.content });
      return `已写入 ${args.path}（${new TextEncoder().encode(args.content).length} B）。`;
    }
    if (call.name === "list_services" || call.name === "service_link") {
      if (!peer) throw new Error(t("当前设备信息不可用"));
      const base = `/api/peers/${encodeURIComponent(peer.serverId)}/services`;
      if (call.name === "list_services" && args.probe) {
        await api(`${base}/probe`, "POST").catch(() => null);
      }
      const data = await api<{ services: { name: string; port: number; path: string; isPublic: boolean | number; subdomainLinks?: string[]; previewLinks?: string[] }[]; candidates?: { port: number; process: string; kind?: string; subdomainLinks?: string[]; previewLinks?: string[] }[] }>(base);
      if (call.name === "list_services") {
        const svc = (data.services || []).map((item) => `- ${item.name} :${item.port}${item.path}（${item.isPublic ? "公开" : "私密"}）`);
        const cand = (data.candidates || []).map((c) => `- :${c.port} ${c.process || ""} ${c.kind || ""}`.trim());
        return `已配置服务：\n${svc.join("\n") || "（无）"}\n探测端口：\n${cand.join("\n") || "（无）"}`;
      }
      const port = Number(args.port);
      const entryPath = typeof args.path === "string" && args.path.startsWith("/") ? args.path : "/";
      const svc = (data.services || []).find((item) => item.port === port);
      const cand = (data.candidates || []).find((item) => item.port === port);
      if (args.entry === "path") return new URL(serviceUrl(peer, { port, path: entryPath }), location.origin).href;
      if (args.entry === "direct") {
        const url = directUrl(peer, port, entryPath, cand?.kind);
        if (!url) throw new Error(t("此设备没有 SSH 直连入口"));
        return url;
      }
      if (args.entry === "subdomain") {
        const url = svc?.subdomainLinks?.[0] || cand?.subdomainLinks?.[0];
        if (!url) throw new Error(t("未配置服务子域域名"));
        return url;
      }
      if (args.entry === "hash") {
        const url = svc?.previewLinks?.[0] || cand?.previewLinks?.[0];
        if (!url) throw new Error(t("该端口还没有预览 hash 入口，可用 auto 自动分配"));
        return url;
      }
      const allocated = await api<{ url: string; hash: string }>("/api/preview-hash/auto-allocate", "POST", {
        peerId: peer.serverId, port, name: svc?.name ?? "", serviceId: "",
      });
      return allocated.url;
    }
    if (call.name === "list_shortcuts" || call.name === "run_shortcut") {
      const saved = await api<{ shortcuts: unknown }>("/api/terminal-shortcuts").catch(() => null);
      const shortcuts = (saved && parseTerminalShortcuts(saved.shortcuts)) || loadTerminalShortcuts();
      const commands = shortcuts.filter((item) => item.kind === "command");
      const snippetData = await api<{ snippets: { id: string; title: string; preview?: string }[] }>("/api/snippets").catch(() => ({ snippets: [] }));
      if (call.name === "list_shortcuts") {
        const lines = [
          ...commands.map((item) => `- [快捷命令 id=${item.id}] ${item.name || item.command.slice(0, 60)}`),
          ...(snippetData.snippets || []).map((item) => `- [代码片段 id=${item.id}] ${item.title}`),
        ];
        return lines.length ? lines.join("\n") : "（没有保存的快捷命令或代码片段）";
      }
      const wanted = String(args.id || args.name || "");
      const command = commands.find((item) => item.id === wanted || item.name === wanted);
      let text = command?.command || "";
      if (!text) {
        const snippet = (snippetData.snippets || []).find((item) => item.id === wanted || item.title === wanted);
        if (!snippet) throw new Error(t("找不到该快捷项"));
        const full = await api<{ snippet: { content: string } }>(`/api/snippets/${encodeURIComponent(snippet.id)}`);
        text = full.snippet.content;
      }
      if (session.ended) throw new Error(t("会话已结束"));
      onInput(session.sid, args.action === "execute" ? `${text.replace(/\r?\n$/, "")}\r` : text);
      return args.action === "execute" ? "已输入当前终端并执行。" : "已插入当前终端（未执行）。";
    }
    if (call.name === "list_cron_jobs" || call.name === "create_cron_job") {
      if (call.name === "list_cron_jobs") {
        const data = await api<{ jobs: { id: string; name: string; kind: string; enabled: boolean; peerIds?: string[]; peerId?: string; schedule?: { type: string; timezone: string; expression?: string; local?: string }; nextAt?: number }[] }>("/api/cron");
        const mine = (data.jobs || []).filter((job) => (job.peerIds?.length ? job.peerIds : [job.peerId]).includes(peerId));
        if (!mine.length) return "当前设备没有定时任务。";
        return mine.map((job) => `- ${job.name}（${job.kind === "agent" ? "主 Agent" : "固定命令"}，${job.enabled ? "启用" : "停用"}，${job.schedule?.expression || job.schedule?.local || ""} ${job.schedule?.timezone || ""}${job.nextAt ? `，下次 ${new Date(job.nextAt).toLocaleString()}` : ""}）`).join("\n");
      }
      // Target is forced to the current device — the model cannot
      // pick another machine from termBot.
      const created = await api<{ job?: { id: string; name: string }; id?: string }>("/api/cron/jobs", "POST", {
        name: args.name, kind: args.kind, peerIds: [peerId], peerId,
        command: args.command || "", prompt: args.prompt || "", cwd: args.cwd || "",
        mode: "inherit", schedule: args.schedule,
        timeoutSeconds: args.timeoutSeconds || 600, retryCount: 0, retryDelaySeconds: 60,
        notification: null,
      });
      return `已创建定时任务「${args.name}」→ 当前设备 @${peer?.atName || peerId}${created.job?.id || created.id ? `（id=${created.job?.id || created.id}）` : ""}。执行时若某通道不通会自动改走其他通的通道（P/K/S）。`;
    }
    throw new Error(t("不支持的工具"));
  }
  async function settleDeviceTool(call: ToolCall, accepted: boolean) {
    const epoch = runEpochRef.current;
    if (!accepted) {
      commitCard({ id: call.id, name: call.name, command: toolSummary(call), args: call.arguments, status: "skipped", detail: t("已跳过，未执行") });
      recordToolResult(call, "用户跳过了这项操作，没有执行。");
    } else {
      commitCard({ id: call.id, name: call.name, command: toolSummary(call), args: call.arguments, status: "sending", detail: t("正在执行…") });
      try {
        const result = await executeDeviceTool(call);
        if (runEpochRef.current !== epoch) return;
        commitCard({ id: call.id, name: call.name, command: toolSummary(call), args: call.arguments, status: "done", detail: t("已完成") });
        recordToolResult(call, result);
      } catch (failure) {
        if (runEpochRef.current !== epoch) return;
        const message = errorMessage(failure);
        commitCard({ id: call.id, name: call.name, command: toolSummary(call), args: call.arguments, status: "error", detail: message });
        recordToolResult(call, `操作失败：${message}`);
      }
    }
    pendingCalls.current.delete(call.id);
    if (pendingCalls.current.size === 0) void runConversation(messagesRef.current);
  }

  async function runConversation(initialMessages: ChatMessage[]) {
    if (busyRef.current || pendingCalls.current.size) return;
    const epoch = ++runEpochRef.current;
    runAbortRef.current?.abort();
    const controller = new AbortController();
    runAbortRef.current = controller;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setLastFailed(false);
    let currentMessages = initialMessages;
    try {
      // Auto-compaction aligned with cloud agent: summarize oldest half
      // at a role === "user" boundary before hard truncation drops it.
      const totalChars = currentMessages.reduce((sum, m) => sum + chatMessageSize(m), 0);
      if (currentMessages.length > historyLimit() || totalChars > 120000) {
        const mid = Math.floor(currentMessages.length / 2);
        let cut = -1;
        for (let i = mid; i < currentMessages.length; i += 1) {
          if (currentMessages[i].role === "user") { cut = i; break; }
        }
        if (cut <= 0) {
          for (let i = mid - 1; i > 0; i -= 1) {
            if (currentMessages[i].role === "user") { cut = i; break; }
          }
        }
        if (cut > 0) {
          const old = currentMessages.slice(0, cut);
          const [endpointId, model] = provider.split("\u0000");
          const summaryRes = await api<TermBotResponse>("/api/termbot/chat", "POST", {
            mode: "plan",
            messages: [{ role: "user", content: "请把以下终端助手对话压缩成交接摘要，保留关键命令、结论、路径和未完成事项，不要调用工具：\n" + old.map((m) => `${m.role}: ${m.content || ""}`).join("\n").slice(0, 60000) }],
            ...(endpointId ? { endpointId, model: model || undefined } : {}),
          }, controller.signal).catch(() => null);
          if (runEpochRef.current !== epoch || controller.signal.aborted) return;
          const summary = summaryRes?.message?.content?.trim();
          if (summary) {
            currentMessages = persistMessages([
              { role: "user", content: t("[上下文已压缩] 以下是此前对话的交接摘要：") },
              { role: "assistant", content: summary },
              ...currentMessages.slice(cut),
            ]);
          }
        }
      }
      for (let round = 0; round < Math.max(1, loadTermBotConfig().rounds || 30); round += 1) {
        if (runEpochRef.current !== epoch || controller.signal.aborted) return;
        const [endpointId, model] = provider.split("\u0000");
        const response = await api<TermBotResponse>("/api/termbot/chat", "POST", {
          mode,
          messages: currentMessages,
          ...(endpointId ? { endpointId, model: model || undefined } : {}),
        }, controller.signal);
        if (runEpochRef.current !== epoch || controller.signal.aborted) return;
        const assistant = assistantMessage(response.message?.content || "", response.message?.toolCalls || []);
        currentMessages = persistMessages([...currentMessages, assistant]);
        const calls = response.message?.toolCalls || [];
        if (!calls.length) return;

        const results: ChatMessage[] = [];
        const waiting = new Set<string>();
        let pauseForUser = false;
        let terminalOutputProvided = false;
        for (const call of calls) {
          if (runEpochRef.current !== epoch || controller.signal.aborted) return;
          if (call.name === "read_terminal") {
            commitCard({ id: call.id, name: call.name, status: "done", detail: t("已读取当前终端输出") });
            if (terminalOutputProvided) results.push(toolResult(call, "当前轮次已提供终端输出。"));
            else {
              const output = readTerminalOutput(session.sid).slice(-Math.max(1000, loadTermBotConfig().outputChars || TERMINAL_OUTPUT_LIMIT));
              results.push(toolResult(call, output || t("当前终端暂无可见输出。")));
              terminalOutputProvided = true;
            }
            continue;
          }
          if (call.name === "present_options") {
            commitCard({ id: call.id, name: call.name, status: "done", detail: call.arguments });
            results.push(toolResult(call, "选项卡已展示给用户，等待用户选择。"));
            pauseForUser = true;
            continue;
          }
          if (call.name === "type_into_terminal" && mode !== "plan") {
            const command = commandFrom(call);
            if (!command) {
              commitCard({ id: call.id, name: call.name, status: "error", detail: t("命令格式无效") });
              results.push(toolResult(call, "命令无效：仅接受一条不含换行的命令，最多 2000 字符。"));
            } else if (session.ended) {
              commitCard({ id: call.id, name: call.name, command, status: "error", detail: t("会话已结束") });
              results.push(toolResult(call, "当前终端会话已结束，命令未发送。"));
            } else if (mode === "ask" || (mode === "auto" && !isSafeAutoReadCommand(command))) {
              waiting.add(call.id);
              commitCard({ id: call.id, name: call.name, command, status: "waiting" });
            } else {
              commitCard({ id: call.id, name: call.name, command, status: "sending", detail: t("正在输入…") });
              await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
              if (runEpochRef.current !== epoch || controller.signal.aborted) return;
              const outputReady = waitForTerminalOutput(session.sid);
              onInput(session.sid, `${command}\r`);
              await outputReady;
              if (runEpochRef.current !== epoch || controller.signal.aborted) return;
              commitCard({ id: call.id, name: call.name, command, status: "done", detail: t("已输入当前终端") });
              results.push(toolResult(call, "命令已通过当前终端输入通道发送。"));
            }
            continue;
          }
          if (["list_files", "read_file", "write_file", "list_services", "service_link", "list_shortcuts", "run_shortcut", "list_cron_jobs", "create_cron_job"].includes(call.name)) {
            if (toolNeedsApproval(call)) {
              waiting.add(call.id);
              commitCard({ id: call.id, name: call.name, command: toolSummary(call), args: call.arguments, status: "waiting" });
            } else {
              try {
                const result = await executeDeviceTool(call);
                if (runEpochRef.current !== epoch || controller.signal.aborted) return;
                commitCard({ id: call.id, name: call.name, command: toolSummary(call), args: call.arguments, status: "done", detail: t("已完成") });
                results.push(toolResult(call, result));
              } catch (failure) {
                if (runEpochRef.current !== epoch || controller.signal.aborted) return;
                const message = errorMessage(failure);
                commitCard({ id: call.id, name: call.name, command: toolSummary(call), args: call.arguments, status: "error", detail: message });
                results.push(toolResult(call, `操作失败：${message}`));
              }
            }
            continue;
          }
          commitCard({ id: call.id, name: call.name, status: "error", detail: t("不支持的工具") });
          results.push(toolResult(call, "此终端助手不支持该工具调用。"));
        }

        if (runEpochRef.current !== epoch || controller.signal.aborted) return;
        currentMessages = persistMessages([...currentMessages, ...results]);
        if (waiting.size) {
          pendingCalls.current = waiting;
          return;
        }
        if (pauseForUser) return;
      }
      if (runEpochRef.current !== epoch || controller.signal.aborted) return;
      persistMessages([...messagesRef.current, assistantMessage(t("本轮工具调用已达到上限，请继续提问。"))]);
    } catch (failure) {
      if (runEpochRef.current !== epoch || controller.signal.aborted) return;
      const message = errorMessage(failure);
      setError(message);
      setLastFailed(true);
      persistMessages([...messagesRef.current, assistantMessage(t("请求失败：{{reason}}", { reason: message }))]);
    } finally {
      if (runEpochRef.current === epoch) {
        if (runAbortRef.current === controller) runAbortRef.current = null;
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  function rerunFailed() {
    if (busy || pendingCalls.current.size) return;
    const current = messagesRef.current;
    const last = current[current.length - 1];
    const base = last && last.role === "assistant" && !last.tool_calls?.length ? current.slice(0, -1) : current;
    if (!base.some((message) => message.role === "user")) return;
    void runConversation(persistMessages(base));
  }

  function submit(override?: string) {
    const text = (override ?? draft).trim();
    if ((!text && !attachments.length) || !loaded || busy || pendingCalls.current.size) return;
    const context = attachments.map((item) => item.kind === "dir"
      ? `[${t("目录")} ${item.path}]`
      : item.kind === "upload"
        ? `[${t("附件")} ${item.label}]\n${item.content || ""}`
        : `[${t("文件")} ${item.path}]`).join("\n\n");
    const content = [context, text || t("请分析附件")].filter(Boolean).join("\n\n");
    setDraft("");
    setAttachments([]);
    setActiveMenu("none");
    const next = persistMessages([...messagesRef.current, { role: "user" as const, content }]);
    void runConversation(next);
  }

  function settleTool(card: ToolCard, accepted: boolean) {
    let call: ToolCall | undefined;
    for (const message of messagesRef.current) {
      const found = message.tool_calls?.find((candidate) => candidate.id === card.id);
      if (found) { call = { id: found.id, name: found.function.name, arguments: found.function.arguments }; break; }
    }
    if (!call) return;
    if (call.name === "type_into_terminal") executeInput(call, card.command || "", accepted);
    else void settleDeviceTool(call, accepted);
  }

  const subtitle = (
    <Text type="secondary" fontSize={12} ellipsis>
      {peer ? `@${peer.atName}` : session.peerId}{session.ended ? ` · ${t("已结束")}` : ""}
    </Text>
  );
  const currentModeInfo = TERMBOT_MODES.find((item) => item.value === mode) ?? TERMBOT_MODES[0];

  return (
    <TerminalDrawerFrame
      side="right"
      title="termBot"
      titleExtra={<HelpTip label="termBot" help={t("可以询问当前终端的可见输出；切换至询问、自动或全权模式后，AI 才能提议或执行命令。")} />}
      subtitle={subtitle}
      sessionId={session.sid}
      onClose={onClose}
      inline={inline}
      open={open}
      otherDrawerOpen={otherDrawerOpen}
    >
      <Flexbox gap={8} className="mesh-termbot-panel">
        {session.ended && <Block variant="outlined" padding={8}><Text type="secondary" fontSize={12}>{t("此终端会话已结束，可继续查看已有输出。")}</Text></Block>}
        <div ref={scroll} className="mesh-termbot-messages" aria-live="polite">
          <TermBotTranscriptContent messages={messages} cards={cards} busy={busy} sessionEnded={session.ended} onSettle={settleTool} onChooseOption={(label) => submit(label)} />
        </div>
        <Feedback placement="top" error={error} />
        {lastFailed && !busy && (
          <div><Button htmlType="button" size="small" variant="outline" onClick={rerunFailed}>{t("重新运行")}</Button></div>
        )}
        <div ref={composerRef} className="mesh-termbot-composer" style={{ position: "relative" }}>
          {attachments.length > 0 && (
            <div className="mesh-termbot-chips">
              {attachments.map((item, index) => (
                <span key={`${item.label}-${index}`} className="mesh-termbot-chip" title={item.path || item.label}>
                  {item.kind === "dir" ? <Folder size={13} /> : <Paperclip size={13} />} {item.label}
                  <button type="button" aria-label={t("移除")} onClick={() => setAttachments(attachments.filter((_, i) => i !== index))}><X size={12} /></button>
                </span>
              ))}
            </div>
          )}
          <textarea value={draft} rows={2} maxLength={8000} placeholder={t("输入关于当前终端的问题")} disabled={!loaded || busy || pendingCalls.current.size > 0}
            onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
            }} />
          <div className="mesh-termbot-composer-bar">
          <span style={{ position: "relative", display: "inline-flex" }}>
            <button
              type="button"
              className="mesh-termbot-mode-tag"
              aria-haspopup="menu"
              aria-expanded={activeMenu === "mode"}
              title={t(currentModeInfo.desc)}
              style={mode === "bypass" ? {
                borderColor: "var(--lobe-color-error, #ff4d4f)",
                color: "var(--lobe-color-error, #ff4d4f)",
                background: "color-mix(in srgb, var(--lobe-color-error, #ff4d4f) 10%, var(--lobe-color-bg-container))",
              } : undefined}
              onClick={() => setActiveMenu((current) => current === "mode" ? "none" : "mode")}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                {t(currentModeInfo.label)}
                <ChevronDown size={12} />
              </span>
            </button>
            {activeMenu === "mode" && (
              <span className="mesh-termbot-provider-menu" role="menu" style={{ minWidth: 240 }}>
                {TERMBOT_MODES.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={mode === item.value}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "flex-start",
                      gap: 2,
                      whiteSpace: "normal",
                      minHeight: "auto",
                      padding: "8px 10px",
                      background: mode === item.value ? "var(--lobe-color-fill-secondary, rgba(127,127,127,.12))" : undefined,
                      color: item.danger ? "var(--lobe-color-error, #ff4d4f)" : undefined,
                    }}
                    onClick={() => {
                      if (item.value === "bypass" && mode !== "bypass") {
                        setActiveMenu("none");
                        setBypassConfirmOpen(true);
                      } else {
                        applyMode(item.value);
                      }
                    }}
                  >
                    <span style={{ fontWeight: 600, fontSize: 13 }}>{t(item.label)}</span>
                    <span style={{ fontSize: 11.5, color: item.danger ? "var(--lobe-color-error, #ff4d4f)" : "var(--lobe-color-text-secondary)", opacity: item.danger ? 0.85 : 1 }}>{t(item.desc)}</span>
                  </button>
                ))}
              </span>
            )}
          </span>
          <span className="mesh-termbot-provider" style={{ position: "relative" }}><Bot size={14} />
            <button type="button" className="mesh-termbot-provider-btn" aria-expanded={activeMenu === "provider"} onClick={() => setActiveMenu((current) => current === "provider" ? "none" : "provider")}>
              {provider ? provider.split("\u0000")[1] : t("平台默认")} <ChevronDown size={13} />
            </button>
            {activeMenu === "provider" && (
              <span className="mesh-termbot-provider-menu">
                <input autoFocus value={providerQuery} placeholder={t("搜索")} onChange={(event) => setProviderQuery(event.target.value)} />
                {[{ value: "", label: t("平台默认") },
                  ...(endpoints.data?.endpoints || []).flatMap((endpoint) => {
                    const models = endpoint.models?.length ? endpoint.models : endpoint.defaultModel ? [{ name: endpoint.defaultModel }] : [];
                    return models.map((item) => ({ value: `${endpoint.id}\u0000${item.name}`, label: `${endpoint.name} · ${item.name}` }));
                  })].filter((item) => item.label.toLowerCase().includes(providerQuery.toLowerCase())).map((item) => (
                  <button key={item.value || "default"} type="button" onClick={() => {
                    setProvider(item.value); setActiveMenu("none");
                    try { localStorage.setItem("paseoterm.termbot.provider", item.value); } catch {}
                  }}>{item.label}</button>
                ))}
              </span>
            )}
          </span>
        </div>
        <div className="mesh-termbot-composer-actions">
            <span style={{ position: "relative", display: "inline-flex" }}>
              <button type="button" className="mesh-termbot-icon-btn" title={t("termBot 设置")} aria-label={t("termBot 设置")} aria-expanded={activeMenu === "config"} onClick={() => setActiveMenu((current) => current === "config" ? "none" : "config")}><Settings size={16} /></button>
              {activeMenu === "config" && (
                <span className="mesh-termbot-attach-menu" style={{ minWidth: 250, padding: 12, gap: 8 }}>
                  {([
                    ["rounds", t("工具轮次上限"), 1, 100],
                    ["outputChars", t("终端输出字符上限"), 1000, 100000],
                    ["historyLimit", t("历史消息上限"), 1, MAX_TOTAL_MESSAGES],
                    ["attachChars", t("附件字符上限"), 1000, MAX_ATTACH_CHARS],
                  ] as [keyof TermBotConfig, string, number, number][]).map(([fieldKey, label, min, max]) => (
                    <label key={fieldKey} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, fontSize: 13 }}>
                      {label}
                      <input type="number" min={min} max={max} value={botConfig[fieldKey]} style={{ width: 90, padding: "4px 8px", borderRadius: 8, border: "1px solid var(--lobe-color-border)", background: "transparent", color: "inherit" }}
                        onChange={(event) => {
                          const raw = Number(event.target.value) || min;
                          const next = { ...botConfig, [fieldKey]: Math.max(min, Math.min(max, Math.floor(raw))) };
                          setBotConfig(next);
                          try { localStorage.setItem(TERMBOT_CONFIG_KEY, JSON.stringify(next)); } catch {}
                        }} />
                    </label>
                  ))}
                </span>
              )}
            </span>
            <span style={{ position: "relative", display: "inline-flex" }}>
              <button type="button" className="mesh-termbot-icon-btn" title={t("添加附件")} aria-label={t("添加附件")} aria-expanded={activeMenu === "attach"} onClick={() => setActiveMenu((current) => current === "attach" ? "none" : "attach")}><Paperclip size={16} /></button>
              {activeMenu === "attach" && (
                <span className="mesh-termbot-attach-menu">
                  <button type="button" onClick={() => {
                    setActiveMenu("none");
                    const root = session.cwd || peer?.fsHome || "";
                    setTreeRoot(root);
                    setTreeOpen(true);
                    if (root) void directories.load(session.peerId, root).catch(() => {});
                  }}>{t("从终端选择")}</button>
                  <button type="button" onClick={() => { setActiveMenu("none"); uploadRef.current?.click(); }}>{t("从本地上传")}</button>
                  <button type="button" onClick={() => { setActiveMenu("snippet"); void api<{ snippets: { id: string; title: string }[] }>("/api/snippets").then((r) => setSnippets(r.snippets || [])).catch(() => setSnippets([])); }}>{t("代码片段")}</button>
                  <button type="button" onClick={() => { setActiveMenu("none"); setResetConfirmOpen(true); }}>{t("重置会话")}</button>
                </span>
              )}
            </span>
            {activeMenu === "snippet" && (
              <span className="mesh-termbot-attach-menu" style={{ position: "absolute", bottom: "calc(100% + 8px)", right: 8, zIndex: 20, minWidth: 200, maxHeight: "50dvh", overflowY: "auto" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "4px 6px 6px", borderBottom: "1px solid var(--lobe-color-border)", marginBottom: 4 }}>
                  <Text strong fontSize={12}>{t("代码片段")}</Text>
                  <button type="button" aria-label={t("关闭")} title={t("关闭")} style={{ padding: 4, display: "inline-flex", alignItems: "center" }} onClick={() => setActiveMenu("none")}><X size={14} /></button>
                </div>
                {snippets.length ? snippets.map((sn) => (
                  <button key={sn.id} type="button" onClick={() => { setActiveMenu("none"); void api<{ snippet: { title: string; content: string } }>(`/api/snippets/${sn.id}`).then((r) => setDraft((d) => `${d}${d ? "\n" : ""}[${t("片段")} ${r.snippet.title}]\n\`\`\`\n${r.snippet.content}\n\`\`\``)).catch(() => {}); }}>{sn.title}</button>
                )) : <span style={{ padding: 8, fontSize: 13, color: "var(--lobe-color-text-secondary)" }}>{t("暂无代码片段")}</span>}
              </span>
            )}
            <button type="button" className="mesh-termbot-send" title={t("发送")} aria-label={t("发送")}
              disabled={!loaded || (!draft.trim() && !attachments.length) || busy || pendingCalls.current.size > 0} onClick={() => submit()}><ArrowUp size={16} /></button>
          </div>
          <input ref={uploadRef} type="file" multiple hidden onChange={(event) => {
            const files = [...(event.target.files || [])];
            event.target.value = "";
            void Promise.all(files.map(async (file) => ({
              kind: "upload" as const, label: file.name,
              content: (await file.text().catch(() => "")).slice(0, Math.min(MAX_ATTACH_CHARS, Math.max(1000, loadTermBotConfig().attachChars || MAX_ATTACH_CHARS))),
            }))).then((items) => setAttachments((current) => [...current, ...items]));
          }} />
        </div>
      </Flexbox>
      {resetConfirmOpen && (
        <ConfirmAction
          title={t("重置会话")}
          description={t("确定要重置会话吗？当前对话上下文将被清空。")}
          label={t("确认重置")}
          onClose={() => setResetConfirmOpen(false)}
          action={resetSession}
        />
      )}
      {bypassConfirmOpen && (
        <ConfirmAction
          title={t("切换到全权模式")}
          description={t("全权模式下，AI 将直接执行所有终端命令与文件写入工具，无需逐项确认。请仅在受信任的环境中启用。")}
          label={t("确认启用全权模式")}
          onClose={() => setBypassConfirmOpen(false)}
          action={async () => { applyMode("bypass"); }}
        />
      )}
      {treeOpen && peer && mesh && (
        <Modal open zIndex={16000} className="mesh-termbot-tree-modal" onCancel={() => setTreeOpen(false)} title={t("从终端选择")} footer={(
          <Flexbox horizontal justify="flex-end" gap={8}>
            <Button htmlType="button" onClick={() => setTreeOpen(false)}>{t("取消")}</Button>
            <Button htmlType="button" variant="primary" disabled={!treeRoot} onClick={() => {
              setAttachments((current) => [...current.filter((item) => item.path !== treeRoot), { kind: "dir", label: treeRoot, path: treeRoot }]);
              setTreeOpen(false);
            }}>{t("选择当前目录")}</Button>
          </Flexbox>
        )} width="min(100vw - 2rem, 34rem)">
          <div style={{ height: "min(60dvh, 30rem)", display: "flex", flexDirection: "column" }}>
            <Text type="secondary" fontSize={12} ellipsis>{treeRoot}</Text>
            <div className="mesh-terminal-file-tree">
              <FileTree hideRoot roots={[{ peer, paths: [treeRoot || peer.fsHome || "/"] }]} cache={directories.cache}
                selected={{ peerId: session.peerId, path: treeRoot }} load={directories.load}
                onOpen={(_peerId, path) => { setTreeRoot(path); void directories.load(session.peerId, path).catch(() => {}); }}
                onOpenEntry={(_peerId, path) => {
                  setAttachments((current) => [...current.filter((item) => item.path !== path),
                    { kind: "file", label: path.split(/[\\/]/).pop() || path, path }]);
                  setTreeOpen(false);
                }} />
            </div>
          </div>
        </Modal>
      )}
    </TerminalDrawerFrame>
  );
}
