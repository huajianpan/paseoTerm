import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { ArrowDownToLine, ArrowLeftRight, Bot, ChevronsDown, ChevronsUp, FolderTree, Maximize, Minimize, Minus, Plus, Keyboard, RotateCw, Settings2, Upload } from "lucide-react";
import { ActionIcon, Button, ConfigProvider, Flexbox, Popover, Select, Text } from "@lobehub/ui";
import { motion } from "motion/react";
import { HelpTip } from "@/components/form-tools";
import { Modal } from "@/components/page-dialogs";
import { TerminalShortcuts } from "@/components/terminal-shortcuts";
import { TerminalKeyboard, loadKeyboardMode, saveKeyboardMode, type KeyboardMode } from "@/components/terminal-keyboard";
import { usePageActive } from "@/hooks/use-page-active";
import type { Mesh } from "@/hooks/use-mesh";
import type { Peer } from "@/hooks/use-peers";
import type { TermSession, useTerminals } from "@/hooks/use-terminals";
import { hintCatalogsForPlatform, hintCommandsForPlatform, hintDescriptions, loadTerminalHintSets, type TerminalHintSetsStore } from "@/lib/terminal-hint-sets";
import { hintCatalog, preloadHintCatalog, subscribeHintCatalog } from "@/lib/hint-catalog";
import { createHintEngine, type HintCatalog, type HintEngine } from "@/lib/hint-engine";
import { hintPathCandidates, hintPathQuery, type HintPathQuery } from "@/lib/hint-path";
import { fsRequest, separator, type Directory, type FileEntry } from "@/lib/files";
import { termCandidateDesc } from "@/lib/term-desc";
import { uiMessage } from "@/lib/message";
import { errorMessage } from "@/lib/api";
import type { TerminalKeyShortcut, TerminalModifiers, TerminalShortcut } from "@/lib/terminal-shortcuts";
import { applyTerminalInput, candidateSuffix, isTerminalResponseGarbage, resyncTerminalLine, stripTerminalResponses, type TerminalLineState } from "@/lib/terminal-line-model";
import { absoluteRemotePath, bracketedPasteFrame, isImagePath } from "@/lib/terminal-paste";

const TERMINAL_THEME: ITheme = {
  background: "#09090b", foreground: "#fafafa", cursor: "#fafafa", cursorAccent: "#09090b", selectionBackground: "#3f3f46",
  black: "#18181b", red: "#ef4444", green: "#22c55e", yellow: "#eab308",
  blue: "#3b82f6", magenta: "#a855f7", cyan: "#06b6d4", white: "#d4d4d8",
  brightBlack: "#52525b", brightRed: "#f87171", brightGreen: "#4ade80", brightYellow: "#facc15",
  brightBlue: "#60a5fa", brightMagenta: "#c084fc", brightCyan: "#22d3ee", brightWhite: "#fafafa",
};

const THEMES: { light: ITheme; dark: ITheme } = { light: TERMINAL_THEME, dark: TERMINAL_THEME };

function currentTheme() {
  return document.documentElement.classList.contains("dark") ? THEMES.dark : THEMES.light;
}

const HISTORY_PREFIX = "paseoTerm.termHistory.";
const HISTORY_LIMIT = 200;
const PATH_CACHE_TTL_MS = 30_000;
const PATH_DEBOUNCE_MS = 180;
const HINT_STYLE_KEY = "paseoterm.terminal.hintStyle.v1";
const HINT_STYLES = [["bar", "底部条"], ["cursor", "光标处弹窗"], ["off", "关闭提示"]] as const;
type HintStyle = (typeof HINT_STYLES)[number][0];
type TerminalHintCandidate = { text: string; insert?: string; history: boolean; desc?: string; kind?: string; engine?: boolean; path?: boolean; noSpace?: boolean };
const BOTTOM_BAR_MODE_KEY = "paseoTerm.termBottomBar";
type BottomBarMode = "keys" | "shortcuts";
const BAR_DRAG_THRESHOLD = 8;
const ACTION_TARGET = { width: 34, minWidth: 34, height: 34, flexShrink: 0 };
const HINT_KEY_BADGE_STYLE = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  flexShrink: 0,
  minWidth: 15,
  height: 15,
  padding: "0 3px",
  borderRadius: 4,
  background: "var(--lobe-color-fill)",
  color: "var(--lobe-color-text-secondary)",
  fontFamily: "Menlo, Consolas, monospace",
  fontSize: 10,
  fontWeight: 600,
  lineHeight: 1,
} as const;
const FONT_SIZE_KEY = "paseoTerm.termFontSize";
const FONT_SIZE_MIN = 10;
const FONT_SIZE_MAX = 20;
const FONT_SIZE_DEFAULT = 13;
const TERMINAL_RESET = "\x1bc";
const fontSizeListeners = new Set<(size: number) => void>();

function normalizeFontSize(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) return FONT_SIZE_DEFAULT;
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(parsed)));
}

function loadFontSize(): number {
  try { return normalizeFontSize(localStorage.getItem(FONT_SIZE_KEY)); }
  catch { return FONT_SIZE_DEFAULT; }
}

function setTerminalFontSize(size: number) {
  const next = normalizeFontSize(size);
  try { localStorage.setItem(FONT_SIZE_KEY, String(next)); } catch {}
  for (const listener of fontSizeListeners) listener(next);
}

function useTerminalFontSize() {
  const [fontSize, setFontSize] = useState(loadFontSize);
  useEffect(() => {
    const listener = (size: number) => setFontSize(size);
    fontSizeListeners.add(listener);
    function onStorage(event: StorageEvent) {
      if (event.key === FONT_SIZE_KEY) setFontSize(loadFontSize());
    }
    window.addEventListener("storage", onStorage);
    return () => {
      fontSizeListeners.delete(listener);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return [fontSize, setTerminalFontSize] as const;
}

function loadHintStyle(): HintStyle {
  try {
    const value = localStorage.getItem(HINT_STYLE_KEY);
    return value === "cursor" || value === "off" ? value : "bar";
  } catch { return "bar"; }
}

function loadBottomBarMode(): BottomBarMode {
  try { return localStorage.getItem(BOTTOM_BAR_MODE_KEY) === "keys" ? "keys" : "shortcuts"; }
  catch { return "shortcuts"; }
}

function loadHistory(peerId: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(HISTORY_PREFIX + peerId) || "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !isTerminalResponseGarbage(item)) : [];
  } catch { return []; }
}

const sessionHistories = new Map<string, string[]>();
const MAX_SESSION_HISTORIES = 64;
let cachedHintEngine: { catalogs: HintCatalog[]; engine: HintEngine } | null = null;

export function pruneSessionHistory(peerId: string, sid: string) {
  sessionHistories.delete(historyKey(peerId, sid));
}

function hintEngineFor(catalogs: HintCatalog[]) {
  if (!catalogs.length) return null;
  if (cachedHintEngine && cachedHintEngine.catalogs.length === catalogs.length
    && cachedHintEngine.catalogs.every((catalog, index) => catalog === catalogs[index])) {
    return cachedHintEngine.engine;
  }
  const engine = createHintEngine(catalogs);
  cachedHintEngine = { catalogs, engine };
  return engine;
}

function historyKey(peerId: string, sid: string) {
  return `${peerId}\u0000${sid}`;
}

function sessionHistory(peerId: string, sid: string): string[] {
  const key = historyKey(peerId, sid);
  let history = sessionHistories.get(key);
  if (!history) {
    history = loadHistory(peerId).slice(0, HISTORY_LIMIT);
    sessionHistories.set(key, history);
    if (sessionHistories.size > MAX_SESSION_HISTORIES) {
      const oldest = sessionHistories.keys().next().value;
      if (oldest !== undefined) sessionHistories.delete(oldest);
    }
  }
  return history;
}

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "application/pdf": "pdf",
  "text/plain": "txt",
};

function normalizePastedFiles(files: File[]): File[] {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return files.map((file, index) => {
    const generic = !file.name || /^(?:image|blob|clipboard|pasted)(?:\.[a-z0-9]+)?$/i.test(file.name.trim());
    if (!generic) return file;
    const dotExt = file.name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
    const ext = dotExt || MIME_EXT[file.type.toLowerCase()] || "bin";
    const suffix = files.length > 1 ? `-${index + 1}` : "";
    return new File([file], `paste-${stamp}${suffix}.${ext}`, {
      type: file.type,
      lastModified: file.lastModified || Date.now(),
    });
  });
}

function quoteTerminalPath(path: string, platform: "windows" | "unix"): string {
  if (platform === "windows") {
    return /[\s&()^%!;,=]/.test(path) ? `"${path.replace(/"/g, '\\"')}"` : path;
  }
  return /[\s'"\\$`|&;<>()[\]{}*?~!#]/.test(path) ? `'${path.replace(/'/g, `'\\''`)}'` : path;
}

function hasDraggedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files?.length) return true;
  if (dataTransfer.types) {
    for (let i = 0; i < dataTransfer.types.length; i += 1) {
      if (dataTransfer.types[i] === "Files") return true;
    }
  }
  return false;
}

function pushHistory(peerId: string, sid: string, line: string) {
  const trimmed = line.trim();
  if (!trimmed || isTerminalResponseGarbage(trimmed)) return;
  const key = historyKey(peerId, sid);
  const current = sessionHistory(peerId, sid);
  sessionHistories.set(key, [trimmed, ...current.filter((item) => item !== trimmed)].slice(0, HISTORY_LIMIT));
  try {
    const next = [trimmed, ...loadHistory(peerId).filter((item) => item !== trimmed)].slice(0, HISTORY_LIMIT);
    localStorage.setItem(HISTORY_PREFIX + peerId, JSON.stringify(next));
  } catch {}
}

const NO_MODIFIERS: TerminalModifiers = { ctrl: false, shift: false, alt: false };
const SHIFTED_KEYS: Record<string, string> = {
  "`": "~", "1": "!", "2": "@", "3": "#", "4": "$", "5": "%", "6": "^", "7": "&", "8": "*", "9": "(", "0": ")",
  "-": "_", "=": "+", "[": "{", "]": "}", "\\": "|", ";": ":", "'": "\"", ",": "<", ".": ">", "/": "?",
};

function hasModifiers(modifiers: TerminalModifiers) {
  return modifiers.ctrl || modifiers.shift || modifiers.alt;
}

function shiftedCharacter(key: string) {
  if (/^[a-z]$/.test(key)) return key.toUpperCase();
  return SHIFTED_KEYS[key] ?? key;
}

function controlCharacter(key: string): string | undefined {
  const upper = key.toUpperCase();
  if (upper === " " || upper === "@") return "\x00";
  if (upper === "?") return "\x7f";
  if (/^[A-Z]$/.test(upper)) return String.fromCharCode(upper.charCodeAt(0) - 64);
  if (upper >= "3" && upper <= "7") return String.fromCharCode(upper.charCodeAt(0) - 51 + 27);
  if (upper === "8") return "\x7f";
  if (upper === "[") return "\x1b";
  if (upper === "\\") return "\x1c";
  if (upper === "]") return "\x1d";
  if (upper === "^") return "\x1e";
  if (upper === "_") return "\x1f";
  return undefined;
}

function encodePrintableKey(key: string, modifiers: TerminalModifiers) {
  let value = modifiers.shift ? shiftedCharacter(key) : key;
  if (modifiers.ctrl) value = controlCharacter(value) ?? value;
  if (modifiers.alt) value = `\x1b${value}`;
  return value;
}

function encodeSpecialKey(key: string, modifiers: TerminalModifiers, applicationCursorKeys = false): string | undefined {
  const modified = hasModifiers(modifiers);
  const parameter = 1 + (modifiers.shift ? 1 : 0) + (modifiers.alt ? 2 : 0) + (modifiers.ctrl ? 4 : 0);
  const modifiedPrefix = `\x1b[1;${parameter}`;
  const cursorPrefix = modified ? modifiedPrefix : applicationCursorKeys ? "\x1bO" : "\x1b[";
  const functionPrefix = modified ? modifiedPrefix : "\x1bO";
  const tildeSuffix = modified ? `;${parameter}~` : "~";
  switch (key) {
    case "ArrowUp": return `${cursorPrefix}A`;
    case "ArrowDown": return `${cursorPrefix}B`;
    case "ArrowRight": return `${cursorPrefix}C`;
    case "ArrowLeft": return `${cursorPrefix}D`;
    case "Home": return `${cursorPrefix}H`;
    case "End": return `${cursorPrefix}F`;
    case "Insert": return `\x1b[2${tildeSuffix}`;
    case "Delete": return `\x1b[3${tildeSuffix}`;
    case "PageUp": return `\x1b[5${tildeSuffix}`;
    case "PageDown": return `\x1b[6${tildeSuffix}`;
    case "F1": return `${functionPrefix}P`;
    case "F2": return `${functionPrefix}Q`;
    case "F3": return `${functionPrefix}R`;
    case "F4": return `${functionPrefix}S`;
    case "F5": return `\x1b[15${tildeSuffix}`;
    case "F6": return `\x1b[17${tildeSuffix}`;
    case "F7": return `\x1b[18${tildeSuffix}`;
    case "F8": return `\x1b[19${tildeSuffix}`;
    case "F9": return `\x1b[20${tildeSuffix}`;
    case "F10": return `\x1b[21${tildeSuffix}`;
    case "F11": return `\x1b[23${tildeSuffix}`;
    case "F12": return `\x1b[24${tildeSuffix}`;
    case "Tab":
      if (modifiers.shift) return modifiers.alt ? "\x1b\x1b[Z" : "\x1b[Z";
      return modifiers.alt ? "\x1b\t" : "\t";
    case "Enter": {
      const value = modifiers.ctrl ? "\n" : "\r";
      return modifiers.alt ? `\x1b${value}` : value;
    }
    case "Escape": return modifiers.alt ? "\x1b\x1b" : "\x1b";
    case "Backspace": {
      const value = modifiers.ctrl ? "\x08" : "\x7f";
      return modifiers.alt ? `\x1b${value}` : value;
    }
    default: return undefined;
  }
}

function encodeDataKey(data: string, modifiers: TerminalModifiers): string | undefined {
  if (data === "\t") return encodeSpecialKey("Tab", modifiers);
  if (data === "\r" || data === "\n") return encodeSpecialKey("Enter", modifiers);
  if (data === "\x1b") return encodeSpecialKey("Escape", modifiers);
  if (data === "\x7f" || data === "\b") return encodeSpecialKey("Backspace", modifiers);
  if (data.length === 1 && data >= " ") return encodePrintableKey(data, modifiers);
  if (data.length === 1) return modifiers.alt ? `\x1b${data}` : data;
  return undefined;
}

export function TerminalPane({ session, platform, peer, peerAt, mesh, meshStatus, onInput, onResize, onReconnect, onPasteFiles, subscribeOutput, onOpenFiles, onOpenTermBot, filesOpen, botOpen, leftPanel, rightPanel }: {
  session: TermSession;
  platform: "windows" | "unix";
  peer?: Peer;
  peerAt?: string;
  mesh: Mesh;
  meshStatus?: string;
  onInput: (sid: string, data: string) => void;
  onResize: (sid: string, cols: number, rows: number) => void;
  onReconnect?: () => void;
  onPasteFiles?: (files: File[], cwd: string) => Promise<string[]>;
  subscribeOutput: ReturnType<typeof useTerminals>["subscribeOutput"];
  onOpenFiles?: () => void;
  onOpenTermBot?: () => void;
  filesOpen?: boolean;
  botOpen?: boolean;
  leftPanel?: React.ReactNode;
  rightPanel?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const active = usePageActive();
  const holder = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const copyChipRef = useRef<HTMLDivElement>(null);
  const cursorHintsRef = useRef<HTMLDivElement>(null);
  const fitRef = useRef<((syncViewport?: boolean) => void) | undefined>(undefined);
  const [link, setLink] = useState("");
  const [copyChip, setCopyChip] = useState<{ x: number; y: number } | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const dragDepthRef = useRef(0);
  const [liveCwd, setLiveCwd] = useState(session.cwd);
  const [candidates, setCandidates] = useState<TerminalHintCandidate[]>([]);
  const candidatesRef = useRef(candidates);
  const [hintStyle, setHintStyle] = useState<HintStyle>(loadHintStyle);
  const hintStyleRef = useRef(hintStyle);
  const [terminalSettingsOpen, setTerminalSettingsOpen] = useState(false);
  const [fontSize, updateFontSize] = useTerminalFontSize();
  const [modifiers, setModifiers] = useState<TerminalModifiers>(NO_MODIFIERS);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pageFullscreen, setPageFullscreen] = useState(false);
  const [keyboardMode, setKeyboardMode] = useState<KeyboardMode>(loadKeyboardMode);
  const [bottomBarMode, setBottomBarMode] = useState<BottomBarMode>(loadBottomBarMode);
  const [shortcutManagerOpen, setShortcutManagerOpen] = useState(false);
  const termRef = useRef<Terminal | undefined>(undefined);
  // 回放闸门：切页签重挂 xterm 后历史输出回放会让终端重新应答历史查询
  // （CPR/DA/鼠标/焦点报告），这些应答在闸门窗口内不发回 PTY，
  // 否则前台 shell/新 Agent 把它们当输入乱码。窗口自挂载/reset 起，
  // 回放写入后短暂宽限，封顶 3 秒防持续输出把闸门无限续期。
  const replayGateUntilRef = useRef(0);
  const replayGateCapRef = useRef(0);
  const focused = useRef(false);
  const firstFit = useRef(true);
  const lineRef = useRef<TerminalLineState>({ text: "", cursor: 0 });
  const lineUnsafeRef = useRef(false);
  const lineResyncingRef = useRef(false);
  const pendingResyncRef = useRef<{ before: TerminalLineState; beforeRaw: string; kind: "history" | "completion"; timer: ReturnType<typeof setTimeout> | null; deadline: number } | null>(null);
  const suggestOff = useRef(false);
  const hintCommandsRef = useRef<string[]>([]);
  const hintDescRef = useRef<Record<string, string>>({});
  const hintSetsRef = useRef<TerminalHintSetsStore>({ disabledBuiltin: [], custom: [], descriptions: {} });
  const hintEngineRef = useRef<HintEngine | null>(null);
  const pathCacheRef = useRef(new Map<string, { entries: FileEntry[]; at: number }>());
  const pathCandidatesRef = useRef<TerminalHintCandidate[]>([]);
  const pathQueryKeyRef = useRef("");
  const pathTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pathAbortRef = useRef<AbortController | null>(null);
  const meshRef = useRef(mesh);
  meshRef.current = mesh;
  const onPasteFilesRef = useRef(onPasteFiles);
  onPasteFilesRef.current = onPasteFiles;
  const aliveRef = useRef(true);
  const modifiersRef = useRef<TerminalModifiers>(NO_MODIFIERS);
  const platformRef = useRef(platform);
  platformRef.current = platform;
  const peerInfoRef = useRef<Peer | undefined>(peer);
  peerInfoRef.current = peer;
  const cwdRef = useRef(session.cwd);
  useEffect(() => {
    setLiveCwd(session.cwd);
    cwdRef.current = session.cwd;
  }, [session.cwd, session.sid]);
  const homeRef = useRef(peer?.fsHome || "");
  homeRef.current = peer?.fsHome || homeRef.current;
  const sidRef = useRef(session.sid);
  sidRef.current = session.sid;
  const peerRef = useRef(session.peerId);
  peerRef.current = session.peerId;
  const endedRef = useRef(session.ended);
  endedRef.current = session.ended;
  const keyboardModeRef = useRef(keyboardMode);
  keyboardModeRef.current = keyboardMode;

  useEffect(() => {
    if (!copyChip) return;
    const onOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && copyChipRef.current?.contains(event.target)) return;
      setCopyChip(null);
    };
    document.addEventListener("pointerdown", onOutside, true);
    return () => document.removeEventListener("pointerdown", onOutside, true);
  }, [copyChip]);

  function isAlternateBuffer() {
    return termRef.current?.buffer.active.type === "alternate";
  }

  async function uploadAndInsertFiles(files: File[]) {
    if (!files.length || endedRef.current || !onPasteFilesRef.current) return;
    const normalized = normalizePastedFiles(files);
    try {
      const paths = await onPasteFilesRef.current(normalized, cwdRef.current || session.cwd || "");
      if (!aliveRef.current || endedRef.current || !paths.length) return;
      // Claude Code 等 Agent CLI 的图片附件识别只认 bracketed paste 里
      // 「整个 payload 是单个图片路径」（官方 web 终端同理：上传后把设备端
      // 绝对路径粘贴进终端）。多图合并成一段粘贴会让识别失效，所以图片
      // 逐张单独粘贴；非图片文件仍合并成空格分隔的引用路径。
      const sep = platformRef.current === "windows" ? "\\" : "/";
      const absolute = paths.map((item) => absoluteRemotePath(item, homeRef.current, sep));
      const images = absolute.filter(isImagePath);
      const others = absolute.filter((item) => !images.includes(item));
      if (images.length) {
        for (const item of images) {
          if (!aliveRef.current || endedRef.current) return;
          // 显式 bracketed paste 帧直发，不走 term.paste()：会话恢复/
          // 重附着后 xterm 的 bracketedPasteMode 跟踪可能丢失，paste()
          // 会退化为普通打字输入，Agent 识别不到 [Image] 只剩路径文本。
          // payload 必须是单个图片绝对路径、不加引号/尾随空格。
          sendInputData(bracketedPasteFrame(item));
          // 分帧送达，避免多张图被合并成一次粘贴
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        if (others.length) termRef.current?.paste(`${others.map((item) => quoteTerminalPath(item, platformRef.current)).join(" ")} `);
      } else {
        const formatted = `${absolute.map((item) => quoteTerminalPath(item, platformRef.current)).join(" ")} `;
        termRef.current?.paste(formatted);
      }
    } catch {
      // Error surfaced via TerminalPage feedback
    }
  }

  function clearPathRequest() {
    if (pathTimerRef.current !== null) {
      clearTimeout(pathTimerRef.current);
      pathTimerRef.current = null;
    }
    pathAbortRef.current?.abort();
    pathAbortRef.current = null;
  }

  function pathQueryFor(line: string) {
    const peerInfo = peerInfoRef.current;
    const cwd = cwdRef.current;
    const home = homeRef.current;
    const base = cwd || home;
    const pathSeparator = peerInfo ? separator(peerInfo, base) : platformRef.current === "windows" ? "\\" : "/";
    return hintPathQuery(line, lineRef.current.cursor, {
      platform: platformRef.current,
      separator: pathSeparator,
      cwd,
      home,
    });
  }

  function pathItems(query: HintPathQuery, entries: FileEntry[]): TerminalHintCandidate[] {
    return hintPathCandidates(query, entries).map((candidate) => ({
      text: candidate.text,
      insert: candidate.insert,
      desc: candidate.desc,
      kind: candidate.kind,
      history: false,
      path: true,
      noSpace: true,
    }));
  }

  function loadPath(query: HintPathQuery, cacheKey: string) {
    pathTimerRef.current = null;
    if (!aliveRef.current || pathQueryKeyRef.current !== query.key) return;
    pathAbortRef.current?.abort();
    const controller = new AbortController();
    pathAbortRef.current = controller;
    void (async () => {
      let entries: FileEntry[] = [];
      try {
        const response = await fsRequest<Directory>(
          { send: meshRef.current.send, subscribe: meshRef.current.subscribe },
          peerRef.current,
          "list",
          { path: query.listPath },
          { signal: controller.signal, timeout: 10_000 },
        );
        entries = Array.isArray(response.entries)
          ? response.entries
              .filter((entry): entry is FileEntry => !!entry && typeof entry.name === "string" && entry.name.length <= 255 && !/[\x00-\x1f\x7f]/.test(entry.name))
              .slice(0, 4000)
          : [];
      } catch {}
      if (!aliveRef.current || controller.signal.aborted || pathQueryKeyRef.current !== query.key) return;
      pathAbortRef.current = null;
      pathCacheRef.current.set(cacheKey, { entries, at: Date.now() });
      if (pathCacheRef.current.size > 128) pathCacheRef.current.delete(pathCacheRef.current.keys().next().value as string);
      pathCandidatesRef.current = pathItems(query, entries);
      refreshCandidates();
    })();
  }

  function schedulePathLoad(query: HintPathQuery, cacheKey: string) {
    const cached = pathCacheRef.current.get(cacheKey);
    if (cached && Date.now() - cached.at < PATH_CACHE_TTL_MS) {
      if (pathTimerRef.current !== null) {
        clearTimeout(pathTimerRef.current);
        pathTimerRef.current = null;
      }
      pathAbortRef.current?.abort();
      pathAbortRef.current = null;
      return;
    }
    if (pathTimerRef.current !== null) clearTimeout(pathTimerRef.current);
    pathTimerRef.current = setTimeout(() => loadPath(query, cacheKey), PATH_DEBOUNCE_MS);
  }

  function pathCandidatesFor(line: string): TerminalHintCandidate[] {
    const query = pathQueryFor(line);
    if (!query) {
      if (pathQueryKeyRef.current) {
        pathQueryKeyRef.current = "";
        pathCandidatesRef.current = [];
        clearPathRequest();
      }
      return [];
    }
    if (pathQueryKeyRef.current !== query.key) {
      pathQueryKeyRef.current = query.key;
      pathAbortRef.current?.abort();
      pathAbortRef.current = null;
      const cacheKey = JSON.stringify([peerRef.current, query.listPath]);
      const cached = pathCacheRef.current.get(cacheKey);
      pathCandidatesRef.current = cached ? pathItems(query, cached.entries) : [];
      schedulePathLoad(query, cacheKey);
    }
    return pathCandidatesRef.current;
  }

  function legacyCandidates(line: string): TerminalHintCandidate[] {
    if (lineRef.current.cursor < line.length || line.length > 120 || /[\x00-\x08\x0e-\x1f]/.test(line)) return [];
    const windows = platformRef.current === "windows";
    const matches = (entry: string) => windows
      ? entry.toLowerCase().startsWith(line.toLowerCase()) && entry.length > line.length
      : entry.startsWith(line) && entry.length > line.length;
    const commandKey = (entry: string) => windows ? entry.toLowerCase() : entry;
    const fromHistory = sessionHistory(peerRef.current, sidRef.current).filter(matches);
    const seen = new Set(fromHistory.map(commandKey));
    const fromSets: string[] = [];
    for (const entry of hintCommandsRef.current) {
      if (!matches(entry)) continue;
      const key = commandKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      fromSets.push(entry);
      if (fromHistory.length + fromSets.length >= 8) break;
    }
    return [...fromHistory.map((text) => ({ text, history: true })), ...fromSets.map((text) => ({ text, history: false }))].slice(0, 8);
  }

  function computeCandidates(line: string): TerminalHintCandidate[] {
    if (isAlternateBuffer() || lineUnsafeRef.current || lineResyncingRef.current || hintStyleRef.current === "off" || suggestOff.current || !line || /[\x00-\x08\x0e-\x1f]/.test(line)) return [];
    const existing = legacyCandidates(line);
    const paths = pathCandidatesFor(line);
    const engine = hintEngineRef.current;
    const merged: TerminalHintCandidate[] = [];
    const seen = new Set<string>();
    const add = (candidate: TerminalHintCandidate) => {
      const key = candidate.text.trim();
      if (seen.has(key) || merged.length >= 8) return;
      seen.add(key);
      merged.push(candidate);
    };
    for (const candidate of existing.filter((item) => item.history)) add(candidate);
    for (const candidate of paths) add(candidate);
    if (engine && line.length <= 4096 && lineRef.current.cursor === line.length) {
      const result = engine.complete(line);
      if (!result.suppressed) {
        for (const candidate of result.candidates) add({
          text: candidate.text,
          insert: candidate.insert,
          desc: candidate.desc || undefined,
          kind: candidate.kind,
          history: false,
          engine: true,
        });
      }
    }
    for (const candidate of existing.filter((item) => !item.history)) add(candidate);
    return merged;
  }

  function refreshCandidates() {
    const next = computeCandidates(lineRef.current.text);
    candidatesRef.current = next;
    setCandidates(next);
  }

  function clearCandidates() {
    candidatesRef.current = [];
    setCandidates([]);
  }

  function armPendingResync(pending: { before: TerminalLineState; beforeRaw: string; kind: "history" | "completion"; timer: ReturnType<typeof setTimeout> | null; deadline: number }, delay: number) {
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.timer = setTimeout(runPendingResync, Math.max(0, delay));
  }

  function cancelPendingResync() {
    const pending = pendingResyncRef.current;
    if (pending?.timer !== null && pending?.timer !== undefined) clearTimeout(pending.timer);
    pendingResyncRef.current = null;
    lineResyncingRef.current = false;
  }

  function scheduleLineResync(kind: "history" | "completion") {
    if (lineUnsafeRef.current || isAlternateBuffer()) return;
    cancelPendingResync();
    const term = termRef.current;
    const buffer = term?.buffer.active;
    const current = buffer?.getLine(buffer.baseY + buffer.cursorY);
    const pending: { before: TerminalLineState; beforeRaw: string; kind: "history" | "completion"; timer: ReturnType<typeof setTimeout> | null; deadline: number } = {
      before: { ...lineRef.current },
      beforeRaw: current?.translateToString(true) ?? "",
      kind,
      timer: null,
      deadline: performance.now() + 900,
    };
    pendingResyncRef.current = pending;
    lineResyncingRef.current = true;
    armPendingResync(pending, 160);
    clearCandidates();
  }

  function nudgeLineResync() {
    const pending = pendingResyncRef.current;
    if (!pending) return;
    armPendingResync(pending, Math.min(60, Math.max(0, pending.deadline - performance.now())));
  }

  function runPendingResync() {
    const pending = pendingResyncRef.current;
    if (!pending) return;
    if (pending.timer !== null) clearTimeout(pending.timer);

    const term = termRef.current;
    let next: TerminalLineState | null = null;
    let rawLine: string | null = null;
    if (term) {
      const buffer = term.buffer.active;
      const current = buffer.getLine(buffer.baseY + buffer.cursorY);
      rawLine = current?.translateToString(true) ?? "";
      next = resyncTerminalLine(rawLine, pending.before, {
        bufferType: buffer.type === "alternate" ? "alternate" : "normal",
        isWrapped: current?.isWrapped ?? false,
        kind: pending.kind,
      });
    }
    if (rawLine === pending.beforeRaw && performance.now() < pending.deadline) {
      armPendingResync(pending, Math.min(80, Math.max(0, pending.deadline - performance.now())));
      return;
    }

    pendingResyncRef.current = null;
    lineResyncingRef.current = false;
    if (next) {
      lineRef.current = next;
      suggestOff.current = false;
    } else {
      lineRef.current = { text: "", cursor: 0 };
      lineUnsafeRef.current = true;
      suggestOff.current = true;
    }
    refreshCandidates();
  }

  function applyHintSets(sets: TerminalHintSetsStore) {
    hintSetsRef.current = sets;
    hintCommandsRef.current = hintCommandsForPlatform(sets, platformRef.current);
    hintDescRef.current = hintDescriptions(sets);
    const customCatalogs = hintCatalogsForPlatform(sets);
    const catalog = hintCatalog();
    const allCatalogs = catalog ? [...customCatalogs, catalog] : customCatalogs;
    hintEngineRef.current = allCatalogs.length ? hintEngineFor(allCatalogs) : null;
    refreshCandidates();
  }

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      clearPathRequest();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let alive = true;
    void loadTerminalHintSets(true).then((sets) => {
      if (alive) applyHintSets(sets);
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [platform]);

  useEffect(() => {
    const unsubscribe = subscribeHintCatalog(() => applyHintSets(hintSetsRef.current));
    preloadHintCatalog();
    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function selectHintStyle(style: HintStyle) {
    hintStyleRef.current = style;
    setHintStyle(style);
    try { localStorage.setItem(HINT_STYLE_KEY, style); } catch {}
    refreshCandidates();
    setTerminalSettingsOpen(false);
  }

  function toggleModifier(name: keyof TerminalModifiers) {
    keepKeyboardClosed(termWasFocused());
    const next = { ...modifiersRef.current, [name]: !modifiersRef.current[name] };
    modifiersRef.current = next;
    setModifiers(next);
  }

  function clearModifiers() {
    modifiersRef.current = NO_MODIFIERS;
    setModifiers(NO_MODIFIERS);
  }

  function acceptCandidate(candidate: TerminalHintCandidate) {
    keepKeyboardClosed(termWasFocused());
    cancelPendingResync();
    if ((candidate.engine || candidate.path) && candidate.insert !== undefined) {
      const insert = candidate.insert && !candidate.noSpace && !candidate.insert.endsWith(" ") ? candidate.insert + " " : candidate.insert;
      if (insert) onInput(sidRef.current, insert);
      const current = lineRef.current;
      lineRef.current = {
        text: current.text.slice(0, current.cursor) + insert + current.text.slice(current.cursor),
        cursor: current.cursor + insert.length,
      };
    } else {
      if (lineRef.current.cursor < lineRef.current.text.length) return;
      const suffix = candidateSuffix(candidate.text, lineRef.current);
      if (suffix) onInput(sidRef.current, suffix);
      lineRef.current = { text: candidate.text, cursor: candidate.text.length };
    }
    lineUnsafeRef.current = false;
    suggestOff.current = false;
    refreshCandidates();
  }

  function shouldSkipHistory(submittedLine: string): boolean {
    const trimmed = submittedLine.trim();
    if (!trimmed || isTerminalResponseGarbage(trimmed)) return true;
    if (isAlternateBuffer()) return true;
    const buffer = termRef.current?.buffer.active;
    if (!buffer) return false;
    const row = buffer.baseY + buffer.cursorY;
    let logical = "";
    let startRow = row;
    while (startRow > 0 && buffer.getLine(startRow)?.isWrapped) startRow -= 1;
    for (let r = startRow; r <= row; r += 1) {
      logical += buffer.getLine(r)?.translateToString(true) ?? "";
    }
    const prevLine = startRow > 0 ? (buffer.getLine(startRow - 1)?.translateToString(true) ?? "") : "";
    const promptContext = `${prevLine}\n${logical}`;
    if (/\b(?:password|passphrase|token|secret|pin|otp)\b|verification code|密码|口令|密钥/i.test(promptContext)) return true;
    // Detect no-echo prompts (e.g. sudo/ssh/read -s): typed characters did not appear in the terminal buffer
    if (trimmed.length >= 2) {
      const probe = trimmed.slice(0, Math.min(8, trimmed.length));
      if (!logical.includes(probe)) return true;
    }
    return false;
  }

  // 维护带光标位置的输入行；方向键、Tab 等会重新对齐到 xterm 实际缓冲区。
  function trackData(data: string) {
    // 全屏交互程序（alternate screen）里的按键不是 shell 输入行：
    // 不采集、不学历史，退出后输入行保持进入前的状态。
    if (isAlternateBuffer()) {
      cancelPendingResync();
      clearCandidates();
      return;
    }
    cancelPendingResync();
    const update = applyTerminalInput(lineRef.current, data);
    lineRef.current = update.line;
    for (const line of update.submitted) {
      if (!shouldSkipHistory(line)) pushHistory(peerRef.current, sidRef.current, line);
    }
    if (update.entered) {
      lineUnsafeRef.current = false;
      suggestOff.current = false;
    }
    if (update.suppressHints) suggestOff.current = true;
    if (lineRef.current.text && !lineUnsafeRef.current) suggestOff.current = false;
    if (update.resync) scheduleLineResync(update.resync);
    refreshCandidates();
  }

  function sendInputData(data: string) {
    trackData(data);
    onInput(sidRef.current, data);
  }

  function isHintPopupVisible() {
    if (isAlternateBuffer() || endedRef.current || hintStyleRef.current === "off" || !candidatesRef.current.length) return false;
    if (hintStyleRef.current === "cursor") {
      const popup = cursorHintsRef.current;
      if (!popup || popup.style.visibility === "hidden") return false;
    }
    return true;
  }

  function handleData(raw: string) {
    let data = raw;
    let modifierApplied = false;
    const activeModifiers = modifiersRef.current;
    if (hasModifiers(activeModifiers)) {
      const combined = encodeDataKey(data, activeModifiers);
      if (combined !== undefined) {
        data = combined;
        modifierApplied = true;
        clearModifiers();
      }
    }
    if (modifierApplied && (data === "\t" || (data.length > 1 && data.startsWith("\x1b")))) {
      sendInputData(data);
      return;
    }
    if (data === "\t") {
      if (isHintPopupVisible()) {
        acceptCandidate(candidatesRef.current[0]);
        return;
      }
      sendInputData(data);
      return;
    }
    sendInputData(data);
  }

  // 快捷键/命令按钮不得弹起手机键盘：点击前终端未聚焦（键盘未开）时，
  // 点击后若焦点被按钮或终端抢走，立刻失焦，避免可视区变化触发终端重排。
  function keepKeyboardClosed(wasFocused: boolean) {
    if (keyboardModeRef.current !== "native") {
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active instanceof HTMLElement && paneRef.current?.contains(active)) active.blur();
      });
      return;
    }
    if (wasFocused || window.matchMedia("(pointer: fine)").matches) return;
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && paneRef.current?.contains(active)) active.blur();
    });
  }
  function termWasFocused() {
    return document.activeElement === termRef.current?.textarea;
  }

  function keyBarSend(data: string, key?: string, extraModifiers?: TerminalModifiers) {
    const wasFocused = termWasFocused();
    keepKeyboardClosed(wasFocused);
    const barMods = modifiersRef.current;
    const activeModifiers: TerminalModifiers = {
      ctrl: barMods.ctrl || !!extraModifiers?.ctrl,
      shift: barMods.shift || !!extraModifiers?.shift,
      alt: barMods.alt || !!extraModifiers?.alt,
    };
    if (hasModifiers(activeModifiers)) {
      const combined = key
        ? encodeSpecialKey(key, activeModifiers, termRef.current?.modes.applicationCursorKeysMode)
        : encodeDataKey(data, activeModifiers);
      if (combined !== undefined) {
        if (hasModifiers(barMods)) clearModifiers();
        sendInputData(combined);
        return;
      }
      if (hasModifiers(barMods)) clearModifiers();
    }
    if (data === "\t") { handleData("\t"); return; }
    sendInputData(data);
  }

  type BarKeyAction = { data?: string; key?: string; repeat?: boolean; modifier?: keyof TerminalModifiers };
  type BarGesture = {
    pointerId: number;
    startX: number;
    startY: number;
    dragged: boolean;
    repeated: boolean;
    action?: BarKeyAction;
    delay?: ReturnType<typeof setTimeout>;
    interval?: ReturnType<typeof setInterval>;
  };
  const barGesture = useRef<BarGesture | null>(null);
  const suppressBarClickUntil = useRef(0);
  const barActionRef = useRef<(action: BarKeyAction) => void>(() => {});
  barActionRef.current = (action) => {
    if (action.modifier) {
      toggleModifier(action.modifier);
      return;
    }
    if (action.data !== undefined) keyBarSend(action.data, action.key);
  };

  function clearBarGestureTimers(gesture: BarGesture) {
    if (gesture.delay !== undefined) clearTimeout(gesture.delay);
    if (gesture.interval !== undefined) clearInterval(gesture.interval);
    gesture.delay = undefined;
    gesture.interval = undefined;
  }

  function startBottomBarGesture(event: ReactPointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    suppressBarClickUntil.current = 0;
    barGesture.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragged: false,
      repeated: false,
    };
  }

  function startBarKey(event: ReactPointerEvent<HTMLElement>, action: BarKeyAction) {
    if (event.button !== 0) return;
    event.preventDefault();
    const gesture = barGesture.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    gesture.action = action;
    if (action.repeat) {
      gesture.delay = setTimeout(() => {
        if (barGesture.current !== gesture || gesture.dragged || !gesture.action) return;
        gesture.repeated = true;
        barActionRef.current(gesture.action);
        gesture.interval = setInterval(() => {
          if (barGesture.current !== gesture || gesture.dragged || !gesture.action) return;
          barActionRef.current(gesture.action);
        }, 60);
      }, 350);
    }
  }

  function suppressDraggedBarClick(event: ReactMouseEvent) {
    if (performance.now() >= suppressBarClickUntil.current) return;
    event.preventDefault();
    event.stopPropagation();
  }

  useEffect(() => {
    function onMove(event: PointerEvent) {
      const gesture = barGesture.current;
      if (!gesture || gesture.pointerId !== event.pointerId || gesture.dragged) return;
      if (Math.abs(event.clientX - gesture.startX) <= BAR_DRAG_THRESHOLD && Math.abs(event.clientY - gesture.startY) <= BAR_DRAG_THRESHOLD) return;
      gesture.dragged = true;
      clearBarGestureTimers(gesture);
    }
    function onUp(event: PointerEvent) {
      const gesture = barGesture.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      barGesture.current = null;
      clearBarGestureTimers(gesture);
      if (gesture.dragged) {
        suppressBarClickUntil.current = performance.now() + 500;
        return;
      }
      if (gesture.action && !gesture.repeated) barActionRef.current(gesture.action);
    }
    function onCancel(event: PointerEvent) {
      const gesture = barGesture.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      barGesture.current = null;
      clearBarGestureTimers(gesture);
    }
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    return () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      if (barGesture.current) clearBarGestureTimers(barGesture.current);
    };
  }, []);

  function sendShortcutKey({ key, modifiers: combo }: TerminalKeyShortcut) {
    const data = encodeSpecialKey(key, combo, termRef.current?.modes.applicationCursorKeysMode) ?? encodePrintableKey(key, combo);
    sendInputData(data);
  }

  function activateShortcut(shortcut: TerminalShortcut) {
    keepKeyboardClosed(termWasFocused());
    if (shortcut.kind === "key") {
      sendShortcutKey(shortcut);
      return;
    }

    const { command, enter } = shortcut;
    const bracketed = termRef.current?.modes.bracketedPasteMode === true;
    const multiline = /[\r\n]/.test(command);
    const hasTabs = command.includes("\t");
    if (!bracketed && (hasTabs || (multiline && !enter))) {
      return uiMessage("插入这条命令需要当前终端启用括号粘贴。");
    }

    const text = command.replace(/\r?\n/g, "\r");
    const paste = bracketed ? `\x1b[200~${text}\x1b[201~` : text;
    const submit = enter ? "\r" : "";
    if (bracketed && (multiline || hasTabs)) {
      cancelPendingResync();
      lineRef.current = { text: "", cursor: 0 };
      suggestOff.current = true;
      clearCandidates();
      onInput(sidRef.current, paste + submit);
    } else {
      trackData(text + submit);
      onInput(sidRef.current, paste + submit);
    }
  }

  function scrollToBottom() {
    termRef.current?.scrollToBottom();
  }

  // 页签三点菜单里的「滚动到底部」经事件触发（用户 2026-12-06：图标收进菜单）
  useEffect(() => {
    function onScrollBottom(event: Event) {
      if ((event as CustomEvent<string>).detail === session.sid) scrollToBottom();
    }
    window.addEventListener("mesh-term-scroll-bottom", onScrollBottom);
    return () => window.removeEventListener("mesh-term-scroll-bottom", onScrollBottom);
  }, [session.sid]);

  const toggleFullscreen = useCallback(() => {
    const pane = paneRef.current;
    if (!pane) return;
    if (pageFullscreen) { setPageFullscreen(false); return; }
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
      return;
    }
    const target = pane.closest(".mesh-terminal-screen") ?? pane;
    if (typeof target.requestFullscreen === "function") {
      void target.requestFullscreen().catch(() => setPageFullscreen(true));
    } else {
      setPageFullscreen(true);
    }
  }, [pageFullscreen]);

  useEffect(() => {
    function onToggleFs(event: Event) {
      if ((event as CustomEvent<string>).detail === session.sid) toggleFullscreen();
    }
    window.addEventListener("mesh-term-toggle-fullscreen", onToggleFs);
    return () => window.removeEventListener("mesh-term-toggle-fullscreen", onToggleFs);
  }, [session.sid, toggleFullscreen]);

  useLayoutEffect(() => {
    if (!holder.current) return;
    const term = new Terminal({
      fontFamily: "Menlo, Consolas, 'Courier New', monospace",
      fontSize,
      cursorBlink: false,
      theme: currentTheme(),
      scrollback: 5000,
      linkHandler: {
        allowNonHttpProtocols: false,
        activate: (_event, text) => {
          let url: URL;
          try { url = new URL(text); } catch { return; }
          if (url.protocol !== "https:" && url.protocol !== "http:") return;
          setLink(url.href);
        },
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(holder.current);
    termRef.current = term;
    // 挂载即开回放闸门：subscribeOutput 会同步回放本地缓冲，服务端快照
    // 随后以 reset+追加到达；闸门覆盖整个回放突发（见 replayGateUntilRef）。
    replayGateCapRef.current = Date.now() + 3000;
    replayGateUntilRef.current = Date.now() + 1200;
    const unsubscribeOutput = subscribeOutput(session.sid, (data, reset) => {
      if (reset) {
        replayGateCapRef.current = Date.now() + 3000;
        replayGateUntilRef.current = Date.now() + 1200;
      } else if (Date.now() < replayGateUntilRef.current) {
        replayGateUntilRef.current = Math.min(replayGateCapRef.current, Date.now() + 600);
      }
      // reset() clears the visible buffer, but xterm may still have accepted
      // writes queued. Put RIS in the same ordered write as the replacement
      // replay so stale bytes drain before it and cannot reappear afterwards.
      if (reset) term.reset();
      const payload = reset ? TERMINAL_RESET + data : data;
      if (payload) term.write(payload, () => {
        if (Date.now() < replayGateUntilRef.current) {
          replayGateUntilRef.current = Math.min(replayGateCapRef.current, Date.now() + 400);
        }
        window.dispatchEvent(new CustomEvent("mesh-term-output", { detail: session.sid }));
      });
    });
    const writeParsedSubscription = term.onWriteParsed(nudgeLineResync);
    const bufferChangeSubscription = term.buffer.onBufferChange(() => {
      if (term.buffer.active.type === "alternate") clearCandidates();
      else refreshCandidates();
    });
    const osc7Subscription = term.parser.registerOscHandler(7, (data) => {
      try {
        const url = new URL(data);
        if (url.protocol === "file:") {
          let nextCwd = decodeURIComponent(url.pathname);
          if (platformRef.current === "windows" && /^\/[A-Za-z]:/.test(nextCwd)) {
            nextCwd = nextCwd.slice(1).replace(/\//g, "\\");
          }
          if (nextCwd && nextCwd !== cwdRef.current) {
            cwdRef.current = nextCwd;
            setLiveCwd(nextCwd);
          }
        }
      } catch {}
      return false;
    });
    term.onData((data) => {
      // onData 混着终端自身响应（查询应答/鼠标/焦点报告）：回放期整类剥，
      // 实时只剥泄漏类（见 stripTerminalResponses），按键原样进 handleData。
      const filtered = stripTerminalResponses(data, {
        replay: Date.now() < replayGateUntilRef.current,
        mouseTracking: term.modes.mouseTrackingMode !== "none",
        alternate: term.buffer.active.type === "alternate",
        focusReporting: term.modes.sendFocusMode,
      });
      if (filtered) handleData(filtered);
    });
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || event.isComposing || event.metaKey) return true;
      // Ctrl+V/Ctrl+Shift+V 粘贴文件/图片/文本（用户 2026-12-29）：xterm 默认
      // 把 Ctrl+V 当 ^V 发送并取消浏览器 paste 事件。返回 false 且不
      // preventDefault，让 paste 事件正常触发走文件上传/文本粘贴处理。
      if (event.ctrlKey && !event.altKey && event.code === "KeyV") return false;
      const armed = modifiersRef.current;
      const hintIndex = /^Digit([1-8])$/.exec(event.code)?.[1];
      if (hintIndex && event.altKey && !event.ctrlKey && !event.shiftKey && !hasModifiers(armed) && isHintPopupVisible()) {
        const candidate = candidatesRef.current[Number(hintIndex) - 1];
        if (candidate) {
          event.preventDefault();
          event.stopPropagation();
          acceptCandidate(candidate);
          term.focus();
          return false;
        }
      }
      if (!hasModifiers(armed)) return true;
      if (event.key === "Shift" || event.key === "Control" || event.key === "Alt" || event.key === "Meta") return true;
      const active = {
        ctrl: armed.ctrl || event.ctrlKey,
        shift: armed.shift || event.shiftKey,
        alt: armed.alt || event.altKey,
      };
      const special = encodeSpecialKey(event.key, active, term.modes.applicationCursorKeysMode);
      if (special !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        clearModifiers();
        sendInputData(special);
        term.focus();
        return false;
      }
      if (Array.from(event.key).length === 1) {
        event.preventDefault();
        event.stopPropagation();
        clearModifiers();
        handleData(encodePrintableKey(event.key, active));
        term.focus();
        return false;
      }
      return true;
    });
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const resizeSubscription = term.onResize(({ cols, rows }) => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => onResize(session.sid, cols, rows), 80);
    });
    function fitTerm(syncViewport = false) {
      // 尺寸以承载容器为准：term.element 自身高度由行数决定，用它量会算出偏小的行数、
      // 终端撑不满容器（下方留白）。FitAddon 的 proposeDimensions 同样量父容器。
      const host = holder.current;
      if (!host?.clientWidth || !host.clientHeight) return;
      const core = (term as unknown as { _core?: {
        _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } };
        viewport?: { scrollBarWidth: number; syncScrollArea: (immediate: boolean) => void };
      } })._core;
      const cell = core?._renderService?.dimensions?.css?.cell;
      if (!cell || !(cell.width > 0) || !(cell.height > 0)) { try { fit.fit(); } catch {} return; }
      const scrollbar = term.options.scrollback === 0 ? 0 : (core?.viewport?.scrollBarWidth ?? 0);
      const rows = Math.max(1, Math.floor(host.clientHeight / cell.height));
      const cols = Math.max(2, Math.floor(Math.max(0, host.clientWidth - scrollbar) / cell.width));
      if (rows !== term.rows || cols !== term.cols) term.resize(cols, rows);
      if (syncViewport) {
        core?.viewport?.syncScrollArea(true);
        term.element?.querySelector(".xterm-viewport")?.dispatchEvent(new Event("scroll"));
      }
    }
    fitRef.current = fitTerm;
    function onTheme() { term.options.theme = currentTheme(); }
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", onTheme);
    const unwatch = new MutationObserver(onTheme);
    unwatch.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => {
      clearTimeout(resizeTimer);
      cancelPendingResync();
      unsubscribeOutput();
      writeParsedSubscription.dispose();
      bufferChangeSubscription.dispose();
      osc7Subscription.dispose();
      resizeSubscription.dispose();
      media.removeEventListener("change", onTheme);
      unwatch.disconnect();
      fitRef.current = undefined;
      term.dispose();
      termRef.current = undefined;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onInput, onResize, session.sid, subscribeOutput]);

  useEffect(() => {
    const term = termRef.current;
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    const frame = requestAnimationFrame(() => fitRef.current?.(true));
    return () => cancelAnimationFrame(frame);
  }, [fontSize]);

  useEffect(() => {
    function readOutput(event: Event) {
      const request = event as CustomEvent<{ sid: string; output?: string }>;
      if (request.detail.sid !== session.sid) return;
      const buffer = termRef.current?.buffer.active;
      if (!buffer) { request.detail.output = ""; return; }
      const first = Math.max(0, buffer.length - 1200);
      const lines: string[] = [];
      for (let index = first; index < buffer.length; index += 1) {
        lines.push(buffer.getLine(index)?.translateToString(true) ?? "");
      }
      request.detail.output = lines.join("\n").slice(-30000);
    }
    function focusTerminal(event: Event) {
      if ((event as CustomEvent<string>).detail === session.sid) termRef.current?.focus();
    }
    window.addEventListener("mesh-term-read-output", readOutput);
    window.addEventListener("mesh-term-focus", focusTerminal);
    return () => {
      window.removeEventListener("mesh-term-read-output", readOutput);
      window.removeEventListener("mesh-term-focus", focusTerminal);
    };
  }, [session.sid]);

  useLayoutEffect(() => {
    const term = termRef.current;
    const host = holder.current;
    const fit = fitRef.current;
    if (!term || !host || !fit) return;
    term.options.cursorBlink = active;
    if (!active) {
      if (host.contains(document.activeElement)) term.blur();
      return;
    }
    function rememberFocus(event: FocusEvent) {
      if (event.target instanceof Node && host?.closest(".mesh-terminal-page")?.contains(event.target)) {
        focused.current = event.target === term?.textarea;
      }
    }
    document.addEventListener("focusin", rememberFocus);
    fit(!firstFit.current);
    let fitFrame = 0;
    const scheduleFit = () => {
      if (fitFrame) return;
      fitFrame = requestAnimationFrame(() => {
        fitFrame = 0;
        fit();
      });
    };
    const observer = new ResizeObserver(scheduleFit);
    observer.observe(host);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lateFit: ReturnType<typeof setTimeout> | undefined;
    if (firstFit.current) {
      timer = setTimeout(() => {
        firstFit.current = false;
        fit();
        if (keyboardModeRef.current === "native" && (focused.current || window.matchMedia("(pointer: fine)").matches)) term.focus();
      }, 40);
      lateFit = setTimeout(fit, 350);
    } else if (focused.current && keyboardModeRef.current === "native") {
      term.focus();
    }
    return () => {
      cancelAnimationFrame(fitFrame);
      clearTimeout(timer);
      clearTimeout(lateFit);
      observer.disconnect();
      document.removeEventListener("focusin", rememberFocus);
    };
  }, [active, session.sid]);

  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout>;
    function handleFullscreenChange() {
      setIsFullscreen(document.fullscreenElement === paneRef.current || !!document.fullscreenElement?.contains(paneRef.current));
      setTerminalSettingsOpen(false);
      clearTimeout(timer);
      timer = setTimeout(() => {
        fitRef.current?.();
        if (window.matchMedia("(pointer: fine)").matches) termRef.current?.focus();
      }, 80);
    }
    setIsFullscreen(document.fullscreenElement === paneRef.current || !!document.fullscreenElement?.contains(paneRef.current));
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => { clearTimeout(timer); document.removeEventListener("fullscreenchange", handleFullscreenChange); };
  }, [active]);

  const showHints = !session.ended && hintStyle !== "off" && candidates.length > 0;
  const showCursorHints = showHints && hintStyle === "cursor";

  useLayoutEffect(() => {
    const term = termRef.current;
    const popup = cursorHintsRef.current;
    const list = popup?.firstElementChild;
    const viewport = popup?.parentElement;
    const screen = term?.element?.querySelector<HTMLElement>(".xterm-screen");
    if (!active || !showCursorHints || !term || !popup || !list || !viewport || !screen) return;

    const gutter = 4;
    const positionHints = () => {
      const buffer = term.buffer.active;
      const row = buffer.baseY + buffer.cursorY - buffer.viewportY;
      const screenBounds = screen.getBoundingClientRect();
      if (row < 0 || row >= term.rows || !screenBounds.width || !screenBounds.height) {
        popup.style.visibility = "hidden";
        return;
      }

      const viewportBounds = viewport.getBoundingClientRect();
      const cellWidth = screenBounds.width / term.cols;
      const cellHeight = screenBounds.height / term.rows;
      const cursorLeft = screenBounds.left - viewportBounds.left + Math.min(buffer.cursorX, term.cols - 1) * cellWidth;
      const cursorTop = screenBounds.top - viewportBounds.top + row * cellHeight;
      const cursorBottom = cursorTop + cellHeight;
      const above = cursorTop - gutter * 2;
      const below = viewport.clientHeight - cursorBottom - gutter * 2;
      const listHeight = list.clientHeight + popup.offsetHeight - popup.clientHeight;
      const placeAbove = below < listHeight && above > below;
      const availableHeight = placeAbove ? above : below;
      if (availableHeight <= 0) {
        popup.style.visibility = "hidden";
        return;
      }

      popup.style.maxHeight = `${availableHeight}px`;
      popup.style.left = `${Math.max(gutter, Math.min(cursorLeft, viewport.clientWidth - popup.offsetWidth - gutter))}px`;
      popup.style.top = `${placeAbove ? cursorTop - gutter - popup.offsetHeight : cursorBottom + gutter}px`;
      popup.style.visibility = "visible";
    };

    let frame = 0;
    const schedulePosition = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        positionHints();
      });
    };
    positionHints();
    const observer = new ResizeObserver(schedulePosition);
    observer.observe(viewport);
    observer.observe(screen);
    observer.observe(list);
    const subscriptions = [
      term.onCursorMove(schedulePosition), term.onScroll(schedulePosition),
      term.onResize(schedulePosition),
    ];
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      for (const subscription of subscriptions) subscription.dispose();
    };
  }, [active, showCursorHints, candidates, onInput, onResize, session.sid]);

  function cycleKeyboardMode() {
    const next: KeyboardMode = keyboardMode === "native" ? "custom" : keyboardMode === "custom" ? "off" : "native";
    setCopyChip(null);
    keyboardModeRef.current = next;
    setKeyboardMode(next);
    saveKeyboardMode(next);
    if (next === "native") {
      // 切到原生模式不立即聚焦，避免原生键盘马上弹出；用户点终端时再唤起。
      // 桌面细指针无软键盘，保留聚焦方便直接打字。
      if (active && !session.ended && window.matchMedia("(pointer: fine)").matches) {
        requestAnimationFrame(() => termRef.current?.focus());
      }
    } else {
      termRef.current?.blur();
    }
  }
  useEffect(() => {
    if (!active) return;
    const host = holder.current;
    if (!host) return;
    const isBlockedByUi = (node: EventTarget | null) => {
      if (!(node instanceof HTMLElement)) return false;
      if (node.tagName === "INPUT" || node.isContentEditable) return true;
      if (node.tagName === "TEXTAREA" && !host.contains(node)) return true;
      if (node.closest('[role="dialog"], [aria-modal="true"], .mesh-terminal-drawer, .lobe-modal, .ant-modal')) return true;
      return false;
    };
    // 粘贴：支持文本粘贴与图片/文件粘贴上传并插入路径；仅在当前终端活跃且无弹窗/输入框聚焦时接管
    const onPaste = (event: ClipboardEvent) => {
      if (endedRef.current || !host.getClientRects().length) return;
      if (isBlockedByUi(event.target) || isBlockedByUi(document.activeElement)) return;
      if (keyboardModeRef.current === "native") {
        const focusInside = host.contains(document.activeElement) || (event.target instanceof Node && host.contains(event.target));
        const bodyFocused = !document.activeElement || document.activeElement === document.body;
        if (!focusInside && !bodyFocused) return;
      }
      const pastedFiles: File[] = [];
      if (event.clipboardData?.files?.length) {
        pastedFiles.push(...Array.from(event.clipboardData.files));
      } else if (event.clipboardData?.items?.length) {
        for (const item of Array.from(event.clipboardData.items)) {
          if (item.kind === "file") {
            const file = item.getAsFile();
            if (file) pastedFiles.push(file);
          }
        }
      }
      if (pastedFiles.length > 0 && onPasteFilesRef.current) {
        event.preventDefault();
        event.stopPropagation();
        void uploadAndInsertFiles(pastedFiles);
        return;
      }
      const text = event.clipboardData?.getData("text/plain");
      if (!text) return;
      event.preventDefault();
      event.stopPropagation();
      termRef.current?.paste(text);
    };
    document.addEventListener("paste", onPaste, true);
    if (keyboardMode === "native") return () => document.removeEventListener("paste", onPaste, true);
    termRef.current?.blur();
    // 长按选取复制；短按不阻断触摸滚动，仅防原生键盘弹出
    let timer: ReturnType<typeof setTimeout> | undefined;
    let start: { x: number; y: number; col: number; row: number; pointerId: number } | null = null;
    let selecting = false;
    const cellAt = (clientX: number, clientY: number) => {
      const term = termRef.current; if (!term) return null;
      const screen = host.querySelector<HTMLElement>(".xterm-screen") ?? host;
      const rect = screen.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const col = Math.max(0, Math.min(term.cols - 1, Math.floor((clientX - rect.left) / (rect.width / term.cols))));
      const row = Math.max(0, Math.min(term.rows - 1, Math.floor((clientY - rect.top) / (rect.height / term.rows))));
      return { col, row: row + term.buffer.active.viewportY };
    };
    const down = (event: PointerEvent) => {
      setCopyChip(null);
      if (event.pointerType === "mouse") return;
      const cell = cellAt(event.clientX, event.clientY); if (!cell) return;
      start = { x: event.clientX, y: event.clientY, pointerId: event.pointerId, ...cell };
      selecting = false;
      timer = setTimeout(() => {
        selecting = true;
        const term = termRef.current; if (!term || !start) return;
        try { host.setPointerCapture(start.pointerId); } catch {}
        const line = term.buffer.active.getLine(start.row)?.translateToString(true) ?? "";
        let a = start.col, b = start.col;
        while (a > 0 && /\S/.test(line[a - 1] ?? "")) a--;
        while (b < line.length && /\S/.test(line[b] ?? "")) b++;
        term.select(a, start.row, Math.max(1, b - a));
        start = { ...start, col: a };
        setCopyChip({ x: event.clientX, y: event.clientY });
        navigator.vibrate?.(15);
      }, 450);
    };
    const move = (event: PointerEvent) => {
      if (!start || event.pointerId !== start.pointerId) return;
      if (!selecting) {
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) clearTimeout(timer);
        return;
      }
      event.preventDefault();
      const cell = cellAt(event.clientX, event.clientY); const term = termRef.current;
      if (!cell || !term) return;
      const from = Math.min(start.row * term.cols + start.col, cell.row * term.cols + cell.col);
      const to = Math.max(start.row * term.cols + start.col, cell.row * term.cols + cell.col);
      term.select(from % term.cols, Math.floor(from / term.cols), to - from + 1);
      setCopyChip({ x: event.clientX, y: event.clientY });
    };
    const up = (event: PointerEvent) => {
      clearTimeout(timer);
      if (start && host.hasPointerCapture(start.pointerId)) {
        try { host.releasePointerCapture(start.pointerId); } catch {}
      }
      if (!selecting && event.pointerType !== "mouse") termRef.current?.blur();
      selecting = false;
      start = null;
    };
    const guardPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "mouse") return;
      if (!selecting) termRef.current?.blur();
    };
    const guardTouchMove = (event: TouchEvent) => {
      if (selecting) event.preventDefault();
    };
    const guardContextMenu = (event: Event) => {
      event.preventDefault();
      if (!selecting) termRef.current?.blur();
    };
    host.addEventListener("pointerdown", guardPointerDown, true);
    host.addEventListener("touchmove", guardTouchMove, { capture: true, passive: false });
    host.addEventListener("contextmenu", guardContextMenu, true);
    host.addEventListener("pointerdown", down);
    host.addEventListener("pointermove", move, { passive: false });
    host.addEventListener("pointerup", up);
    host.addEventListener("pointercancel", up);
    return () => {
      document.removeEventListener("paste", onPaste, true);
      clearTimeout(timer);
      setCopyChip(null);
      host.removeEventListener("pointerdown", guardPointerDown, true);
      host.removeEventListener("touchmove", guardTouchMove, true);
      host.removeEventListener("contextmenu", guardContextMenu, true);
      host.removeEventListener("pointerdown", down);
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerup", up);
      host.removeEventListener("pointercancel", up);
    };
  }, [keyboardMode, active, session.sid]);
  const restoring = session.restored && !session.opened && !session.ended;
  const stripStyle = { display: "flex", gap: 4, overflowX: "auto", borderTop: "1px solid var(--lobe-color-border)", padding: "4px 8px", scrollbarWidth: "none" } as const;
  const keyProps = {
    htmlType: "button" as const,
    variant: "outline" as const,
    size: "small" as const,
    style: { minWidth: 44, height: 30, flexShrink: 0, fontFamily: "Menlo, Consolas, monospace", fontSize: 11 },
  };
  const barKeyProps = (action: BarKeyAction) => ({
    ...keyProps,
    tabIndex: -1,
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => startBarKey(event, action),
    onContextMenu: (event: ReactMouseEvent) => event.preventDefault(),
  });
  const fullscreenContainer = (isFullscreen || pageFullscreen) ? () => paneRef.current ?? document.body : undefined;
  const terminalSettings = (
    <Popover
      trigger="click"
      placement="bottomRight"
      open={active && terminalSettingsOpen}
      onOpenChange={setTerminalSettingsOpen}
      getPopupContainer={fullscreenContainer}
      popupProps={{
        initialFocus: (interactionType) => interactionType === "keyboard",
        finalFocus: (interactionType) => interactionType === "keyboard",
      }}
      content={(
        <Flexbox gap={12} role="dialog" aria-label={t("终端设置")} style={{ width: "max-content", maxWidth: "calc(100vw - 2rem)", padding: 4 }}>
          <Flexbox gap={5}>
            <Flexbox horizontal align="center" gap={6}>
              <Text type="secondary" fontSize={11}>{t("命令提示方式")}</Text>
              <HelpTip label={t("命令提示方式")} help={t("快捷键 Alt + 数字，按 Tab 接受第一项候选")} />
            </Flexbox>
            <Select
              value={hintStyle}
              options={HINT_STYLES.map(([value, label]) => ({ value, label: t(label) }))}
              onChange={(value) => { if (value === "bar" || value === "cursor" || value === "off") selectHintStyle(value); }}
              style={{ minWidth: 150 }}
            />
          </Flexbox>
          <Flexbox gap={5}>
            <Text type="secondary" fontSize={11}>{t("终端字号")}</Text>
            <Flexbox horizontal align="center" justify="space-between" gap={8}>
              <ActionIcon
                icon={Minus}
                size="small"
                style={ACTION_TARGET}
                title={t("减小字号")}
                aria-label={t("减小字号")}
                disabled={fontSize <= FONT_SIZE_MIN}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => updateFontSize(fontSize - 1)}
              />
              <Text aria-live="polite" strong fontSize={13} style={{ minWidth: 44, textAlign: "center", fontVariantNumeric: "tabular-nums" }}>{fontSize}px</Text>
              <ActionIcon
                icon={Plus}
                size="small"
                style={ACTION_TARGET}
                title={t("增大字号")}
                aria-label={t("增大字号")}
                disabled={fontSize >= FONT_SIZE_MAX}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => updateFontSize(fontSize + 1)}
              />
            </Flexbox>
          </Flexbox>
          <Button
            htmlType="button"
            block
            variant="outline"
            icon={Settings2}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => { setTerminalSettingsOpen(false); setShortcutManagerOpen(true); }}
          >
            {t("管理终端快捷项")}
          </Button>
        </Flexbox>
      )}
    >
      <ActionIcon
        icon={Settings2}
        size="small"
        style={ACTION_TARGET}
        title={t("终端设置")}
        aria-label={t("终端设置")}
        aria-expanded={terminalSettingsOpen}
        onPointerDown={(event) => event.preventDefault()}
      />
    </Popover>
  );
  const hintButtons = showHints ? candidates.map((candidate, index) => {
    const candidateType = candidate.engine ? "engine" : candidate.path ? "path" : "legacy";
    const meta = candidate.history
      ? { desc: undefined, kind: "历史" }
      : candidate.engine || candidate.path
        ? { desc: candidate.desc, kind: candidate.kind ?? (candidate.path ? "文件" : "命令") }
        : { desc: hintDescRef.current[candidate.text] ?? termCandidateDesc(candidate.text).desc, kind: termCandidateDesc(candidate.text).kind };
    const hoverTitle = meta.desc ? `${candidate.text} — ${t(meta.desc)}` : candidate.text;
    if (hintStyle === "bar") {
      return (
        <Button
          key={`${candidateType}:${candidate.kind ?? ""}:${candidate.text}`}
          htmlType="button"
          role="option"
          aria-selected={index === 0}
          aria-keyshortcuts={`Alt+${index + 1}`}
          variant="secondary"
          size="small"
          shape="round"
          title={hoverTitle}
          style={{ flexShrink: 0, gap: 6, minHeight: 32, paddingInline: 10, fontFamily: "Menlo, Consolas, monospace", fontSize: 12 }}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => acceptCandidate(candidate)}
        >
          <span aria-hidden="true" style={HINT_KEY_BADGE_STYLE}>{index + 1}</span>
          <span>{candidate.text}</span>
        </Button>
      );
    }
    const { desc, kind } = meta;
    return (
      <button
        key={`${candidateType}:${candidate.kind ?? ""}:${candidate.text}`}
        type="button"
        role="option"
        aria-selected={index === 0}
        aria-keyshortcuts={`Alt+${index + 1}`}
        className={`mesh-terminal-hint-row${index === 0 ? " sel" : ""}`}
        title={hoverTitle}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => acceptCandidate(candidate)}
      >
        <span aria-hidden="true" style={HINT_KEY_BADGE_STYLE}>{index + 1}</span>
        <span className="mesh-terminal-hint-name">{candidate.text}</span>
        {desc && <span className="mesh-terminal-hint-desc">{t(desc)}</span>}
        <span className="mesh-terminal-hint-kind">{t(kind)}</span>
      </button>
    );
  }) : null;
  const keyboardTitle = keyboardMode === "native" ? t("原生键盘") : keyboardMode === "custom" ? t("自定义键盘") : t("禁用键盘");
  const keyboardIcon = keyboardMode === "off" ? (
    <span style={{ position: "relative", width: 17, height: 17, display: "inline-grid", placeItems: "center" }}>
      <Keyboard size={16} />
      <span aria-hidden="true" style={{ position: "absolute", left: -1, right: -1, top: "50%", height: 2, borderRadius: 1, background: "#2f6bff", transform: "rotate(-45deg)", boxShadow: "0 0 0 1px var(--lobe-color-bg-container)" }} />
    </span>
  ) : <Keyboard size={16} />;
  const keyboardStyle = {
    ...ACTION_TARGET,
    ...(keyboardMode === "custom" ? { background: "#2f6bff", color: "#fff", borderRadius: 8 } : {}),
    ...(keyboardMode === "off" ? { color: "#2f6bff" } : {}),
  };
  const filesButtonStyle = {
    ...ACTION_TARGET,
    ...(filesOpen ? { background: "var(--lobe-color-fill-secondary, rgba(127,127,127,.16))", color: "var(--lobe-color-primary, #1677ff)", borderRadius: 8 } : {}),
  };
  const botButtonStyle = {
    ...ACTION_TARGET,
    ...(botOpen ? { background: "var(--lobe-color-fill-secondary, rgba(127,127,127,.16))", color: "var(--lobe-color-primary, #1677ff)", borderRadius: 8 } : {}),
  };
  // 已停放不占状态条（用户 2026-12-29 撤掉 1bd7373 的停放条）：状态只在
  // 页签颜色点 title 显示，选中页签自动附着；附着失败才走错误条。
  const statusBanner = session.ended
    ? { tone: "error" as const, text: t("终端会话已结束"), actionLabel: t("重新打开") }
    : session.parked && !session.opened && !session.error
      ? null
      : (meshStatus && meshStatus !== "connected") || restoring || session.attachPending || !session.opened
        ? { tone: "warning" as const, text: session.error ? errorMessage(session.error) : t("正在连接终端…"), actionLabel: t("重试") }
        : session.error
          ? { tone: "error" as const, text: errorMessage(session.error), actionLabel: t("重试") }
          : null;
  const bottomBarStyle = {
    display: "flex", alignItems: "center", flexShrink: 0, minWidth: 0,
    borderTop: "1px solid var(--lobe-color-border)", padding: "2px 4px 2px 8px",
  } as const;
  const bottomStripStyle = {
    display: "flex", alignItems: "center", gap: 4, flex: "1 1 auto", minWidth: 0,
    overflowX: "auto", scrollbarWidth: "none", touchAction: "pan-x", overscrollBehaviorX: "contain",
  } as const;

  function toggleBottomBar() {
    const next: BottomBarMode = bottomBarMode === "keys" ? "shortcuts" : "keys";
    setBottomBarMode(next);
    try { localStorage.setItem(BOTTOM_BAR_MODE_KEY, next); } catch {}
  }

  function handleDragEnter(event: ReactDragEvent<HTMLDivElement>) {
    if (endedRef.current || !onPasteFiles || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDropActive(true);
  }

  function handleDragOver(event: ReactDragEvent<HTMLDivElement>) {
    if (endedRef.current || !onPasteFiles || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }

  function handleDragLeave(event: ReactDragEvent<HTMLDivElement>) {
    if (dragDepthRef.current <= 0) return;
    event.preventDefault();
    dragDepthRef.current -= 1;
    if (dragDepthRef.current === 0) setDropActive(false);
  }

  function handleDrop(event: ReactDragEvent<HTMLDivElement>) {
    if (!dropActive && !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setDropActive(false);
    const items = Array.from(event.dataTransfer?.items ?? []);
    const files = Array.from(event.dataTransfer?.files ?? []).filter((_, index) => {
      const entry = items[index]?.webkitGetAsEntry?.();
      return !entry || entry.isFile;
    });
    if (files.length) void uploadAndInsertFiles(files);
  }

  return (
    <div ref={paneRef} className="mesh-terminal-pane" style={pageFullscreen
      ? { position: "fixed", inset: 0, zIndex: 9000, display: "flex", flexDirection: "row", width: "100%", height: "100dvh", background: "var(--lobe-color-bg-container)" }
      : { position: "relative", display: "flex", flexDirection: "row", flex: 1, minHeight: 0, minWidth: 0, width: "100%", background: "var(--lobe-color-bg-container)" }}>
      {leftPanel}
      <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, minWidth: 0 }}>
      <div style={{ display: "flex", flexWrap: "nowrap", alignItems: "center", justifyContent: "space-between", gap: 4, borderBottom: "1px solid var(--lobe-color-border)", padding: "0 8px", height: 45, boxSizing: "border-box", flexShrink: 0 }}>
        <Text type="secondary" fontSize={12} ellipsis style={{ minWidth: 0, flex: 1 }}>@{peerAt || session.peerId}{liveCwd ? ` · ${liveCwd}` : ""}</Text>
        <div className="mesh-terminal-actions" style={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
          {onOpenFiles && <ActionIcon icon={FolderTree} size="small" style={filesButtonStyle} title={t("目录文件")} aria-label={t("目录文件")} aria-pressed={!!filesOpen} onPointerDown={(event) => event.preventDefault()} onClick={onOpenFiles} />}
          {onOpenTermBot && <ActionIcon icon={Bot} size="small" style={botButtonStyle} title={t("AI（termBot）")} aria-label={t("AI（termBot）")} aria-pressed={!!botOpen} onPointerDown={(event) => event.preventDefault()} onClick={onOpenTermBot} />}
          <ActionIcon icon={ChevronsUp} size="small" style={ACTION_TARGET} title={t("上翻一页")} aria-label={t("上翻一页")} onPointerDown={(event) => event.preventDefault()} onClick={() => termRef.current?.scrollPages(-1)} />
          <ActionIcon icon={ChevronsDown} size="small" style={ACTION_TARGET} title={t("下翻一页")} aria-label={t("下翻一页")} onPointerDown={(event) => event.preventDefault()} onClick={() => termRef.current?.scrollPages(1)} />
          <ActionIcon icon={ArrowDownToLine} size="small" style={ACTION_TARGET} title={t("滚动到底部")} aria-label={t("滚动到底部")} onPointerDown={(event) => event.preventDefault()} onClick={scrollToBottom} />
          <ActionIcon icon={keyboardIcon} size="small" style={keyboardStyle} title={keyboardTitle} aria-label={keyboardTitle} aria-pressed={keyboardMode !== "native"} onPointerDown={(event) => event.preventDefault()} onClick={cycleKeyboardMode} />
          <ActionIcon icon={isFullscreen || pageFullscreen ? Minimize : Maximize} size="small" style={ACTION_TARGET} title={isFullscreen || pageFullscreen ? t("退出全屏") : t("全屏")} aria-label={isFullscreen || pageFullscreen ? t("退出全屏") : t("全屏")} onClick={toggleFullscreen} />
          {isFullscreen ? (
            <ConfigProvider motion={motion} enableCustomFonts={false} config={{ globalFocusRing: false }}>
              {terminalSettings}
            </ConfigProvider>
          ) : terminalSettings}
        </div>
      </div>
      {statusBanner && (
        <div
          role="status"
          aria-live="polite"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "6px 10px",
            borderBottom: "1px solid var(--lobe-color-border)",
            background: statusBanner.tone === "error"
              ? "color-mix(in srgb, var(--lobe-color-error, #ff4d4f) 10%, var(--lobe-color-bg-container))"
              : statusBanner.tone === "warning"
                ? "color-mix(in srgb, var(--lobe-color-warning, #faad14) 12%, var(--lobe-color-bg-container))"
                : "var(--lobe-color-fill-tertiary, rgba(127,127,127,.08))",
            flexShrink: 0,
          }}
        >
          <Text fontSize={12} ellipsis style={{ minWidth: 0, flex: 1, color: statusBanner.tone === "error" ? "var(--lobe-color-error, #ff4d4f)" : "var(--lobe-color-text)" }}>
            {statusBanner.text}
          </Text>
          {onReconnect && (
            <Button htmlType="button" size="small" variant="outline" icon={<RotateCw size={13} />} onPointerDown={(event) => event.preventDefault()} onClick={onReconnect}>
              {statusBanner.actionLabel}
            </Button>
          )}
        </div>
      )}
      <div
        className="mesh-terminal-viewport"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div ref={holder} className="mesh-terminal-host" />
        {dropActive && (
          <div
            style={{
              position: "absolute",
              inset: 8,
              zIndex: 12,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              borderRadius: 12,
              border: "2px dashed var(--lobe-color-primary, #1677ff)",
              background: "color-mix(in srgb, var(--lobe-color-bg-container) 88%, transparent)",
              backdropFilter: "blur(4px)",
              pointerEvents: "none",
            }}
          >
            <Upload size={24} style={{ color: "var(--lobe-color-primary, #1677ff)" }} />
            <Text strong fontSize={13}>{t("松开以上传文件并插入路径到终端")}</Text>
          </div>
        )}
        {showCursorHints && (
          <div ref={cursorHintsRef} className="mesh-terminal-cursor-hints" role="listbox" aria-label={t("命令提示")}>
            <div className="mesh-terminal-cursor-hint-list">{hintButtons}</div>
          </div>
        )}
      </div>
      {showHints && hintStyle === "bar" && (
        <div className="no-scrollbar" style={stripStyle} role="listbox" aria-label={t("命令提示")}>
          {hintButtons}
        </div>
      )}
      {!session.ended && (
        <div className="mesh-terminal-bottom-bar" style={bottomBarStyle}>
          <div
            className="mesh-terminal-bottom-strip no-scrollbar"
            style={bottomStripStyle}
            onPointerDownCapture={startBottomBarGesture}
            onClickCapture={suppressDraggedBarClick}
          >
            {bottomBarMode === "keys" && (
              <div className="mesh-terminal-keybar-content" role="group" aria-label={t("终端辅助键")} style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0, paddingBlock: 2 }}>
                <Button {...barKeyProps({ data: "\x1b", key: "Escape" })} title="Escape" aria-label="Escape">Esc</Button>
                <Button {...barKeyProps({ modifier: "ctrl" })} variant={modifiers.ctrl ? "primary" : "outline"} aria-pressed={modifiers.ctrl} title="Ctrl" aria-label="Ctrl">Ctrl</Button>
                <Button {...barKeyProps({ modifier: "shift" })} variant={modifiers.shift ? "primary" : "outline"} aria-pressed={modifiers.shift} title="Shift" aria-label="Shift">Shift</Button>
                <Button {...barKeyProps({ modifier: "alt" })} variant={modifiers.alt ? "primary" : "outline"} aria-pressed={modifiers.alt} title="Alt" aria-label="Alt">Alt</Button>
                <Button {...barKeyProps({ data: "\t", key: "Tab" })} title="Tab" aria-label="Tab">Tab</Button>
                <Button {...barKeyProps({ data: "\x03" })} title={t("中断 (Ctrl+C)")} aria-label={t("中断 (Ctrl+C)")}>^C</Button>
                <Button {...barKeyProps({ data: "\x04" })} title={t("结束输入 (Ctrl+D)")} aria-label={t("结束输入 (Ctrl+D)")}>^D</Button>
                <Button {...barKeyProps({ data: "\x1b[A", key: "ArrowUp", repeat: true })} title={t("上箭头")} aria-label={t("上箭头")}>↑</Button>
                <Button {...barKeyProps({ data: "\x1b[B", key: "ArrowDown", repeat: true })} title={t("下箭头")} aria-label={t("下箭头")}>↓</Button>
                <Button {...barKeyProps({ data: "\x1b[D", key: "ArrowLeft", repeat: true })} title={t("左箭头")} aria-label={t("左箭头")}>←</Button>
                <Button {...barKeyProps({ data: "\x1b[C", key: "ArrowRight", repeat: true })} title={t("右箭头")} aria-label={t("右箭头")}>→</Button>
                <Button {...barKeyProps({ data: "\r", key: "Enter" })} title={t("回车")} aria-label={t("回车")}>Enter</Button>
              </div>
            )}
            <TerminalShortcuts hidden={bottomBarMode !== "shortcuts"} onActivate={activateShortcut} manageOpen={shortcutManagerOpen} onManageOpenChange={setShortcutManagerOpen} getContainer={fullscreenContainer} />
          </div>
          <ActionIcon
            icon={ArrowLeftRight}
            size="small"
            style={{ ...ACTION_TARGET, marginInlineStart: 4 }}
            title={t("切换按钮栏")}
            aria-label={t("切换按钮栏")}
            aria-pressed={bottomBarMode === "keys"}
            onPointerDown={(event) => event.preventDefault()}
            onClick={toggleBottomBar}
          />
        </div>
      )}
      {copyChip && (
        <div ref={copyChipRef} style={{ position: "fixed", left: Math.max(8, Math.min(copyChip.x - 90, window.innerWidth - 200)), top: Math.max(8, copyChip.y - 56), zIndex: 10000, display: "flex", gap: 2, padding: 4, borderRadius: 999, background: "rgba(40,40,40,.95)", boxShadow: "0 4px 16px rgba(0,0,0,.35)" }}>
          {([
            [t("复制"), () => { const text = termRef.current?.getSelection() ?? ""; if (text) void navigator.clipboard?.writeText(text); }],
            [t("粘贴"), () => { void navigator.clipboard?.readText().then((text) => { if (text) termRef.current?.paste(text); }).catch(() => {}); }],
            [t("全选"), () => { termRef.current?.selectAll(); return false; }],
          ] as [string, () => boolean | void][]).map(([label, action]) => (
            <button key={label} type="button"
              style={{ padding: "6px 14px", borderRadius: 999, border: "none", background: "transparent", color: "#fff", fontSize: 13 }}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => { if (action() !== false) { termRef.current?.clearSelection(); setCopyChip(null); } }}>
              {label}
            </button>
          ))}
        </div>
      )}
      {keyboardMode === "custom" && !session.ended && <TerminalKeyboard onData={handleData} onSpecial={keyBarSend} />}
      <Modal
        open={!!link}
        onCancel={() => setLink("")}
        getContainer={isFullscreen || pageFullscreen ? paneRef.current ?? undefined : undefined}
        title={t("打开终端链接")}
        footer={(
          <>
            <Button htmlType="button" variant="outline" onClick={() => setLink("")}>{t("取消")}</Button>
            <Button htmlType="button" variant="primary" onClick={() => { window.open(link, "_blank", "noopener,noreferrer"); setLink(""); }}>{t("打开")}</Button>
          </>
        )}
      >
        <Text fontSize={14} style={{ wordBreak: "break-all" }}>{link}</Text>
      </Modal>
      </div>
      {rightPanel}
    </div>
  );
}
