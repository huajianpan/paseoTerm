import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { ArrowDownToLine, ArrowLeftRight, Bot, ChevronsDown, ChevronsUp, FolderTree, Maximize, Minimize, Minus, MoreHorizontal, Plus, Keyboard, Settings2 } from "lucide-react";
import { ActionIcon, Button, ConfigProvider, DropdownMenu, Flexbox, Popover, Select, Text } from "@lobehub/ui";
import { motion } from "motion/react";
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
import type { TerminalKeyShortcut, TerminalModifiers, TerminalShortcut } from "@/lib/terminal-shortcuts";
import { applyTerminalInput, candidateSuffix, resyncTerminalLine, type TerminalLineState } from "@/lib/terminal-line-model";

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
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch { return []; }
}

const sessionHistories = new Map<string, string[]>();
let cachedHintEngine: { catalogs: HintCatalog[]; engine: HintEngine } | null = null;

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
  }
  return history;
}

function pushHistory(peerId: string, sid: string, line: string) {
  const trimmed = line.trim();
  if (!trimmed) return;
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

export function TerminalPane({ session, platform, peer, peerAt, mesh, onInput, onResize, subscribeOutput, onOpenFiles, onOpenTermBot, leftPanel, rightPanel }: {
  session: TermSession;
  platform: "windows" | "unix";
  peer?: Peer;
  peerAt?: string;
  mesh: Mesh;
  onInput: (sid: string, data: string) => void;
  onResize: (sid: string, cols: number, rows: number) => void;
  subscribeOutput: ReturnType<typeof useTerminals>["subscribeOutput"];
  onOpenFiles?: () => void;
  onOpenTermBot?: () => void;
  leftPanel?: React.ReactNode;
  rightPanel?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const active = usePageActive();
  const holder = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const cursorHintsRef = useRef<HTMLDivElement>(null);
  const fitRef = useRef<((syncViewport?: boolean) => void) | undefined>(undefined);
  const [link, setLink] = useState("");
  const [fsMenuOpen, setFsMenuOpen] = useState(false);
  const [copyChip, setCopyChip] = useState<{ x: number; y: number } | null>(null);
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
  const focused = useRef(false);
  const firstFit = useRef(true);
  const lineRef = useRef<TerminalLineState>({ text: "", cursor: 0 });
  const lineUnsafeRef = useRef(false);
  const lineResyncingRef = useRef(false);
  const pendingResyncRef = useRef<{ before: TerminalLineState; beforeRaw: string; timer: ReturnType<typeof setTimeout> | null; deadline: number } | null>(null);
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
  const aliveRef = useRef(true);
  const modifiersRef = useRef<TerminalModifiers>(NO_MODIFIERS);
  const platformRef = useRef(platform);
  platformRef.current = platform;
  const peerInfoRef = useRef<Peer | undefined>(peer);
  peerInfoRef.current = peer;
  const cwdRef = useRef(session.cwd);
  cwdRef.current = session.cwd;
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
    if (line.length > 120 || /[\x00-\x08\x0e-\x1f]/.test(line)) return [];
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
    if (lineUnsafeRef.current || lineResyncingRef.current || hintStyleRef.current === "off" || suggestOff.current || !line || /[\x00-\x08\x0e-\x1f]/.test(line)) return [];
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

  function armPendingResync(pending: { before: TerminalLineState; beforeRaw: string; timer: ReturnType<typeof setTimeout> | null; deadline: number }, delay: number) {
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.timer = setTimeout(runPendingResync, Math.max(0, delay));
  }

  function cancelPendingResync() {
    const pending = pendingResyncRef.current;
    if (pending?.timer !== null && pending?.timer !== undefined) clearTimeout(pending.timer);
    pendingResyncRef.current = null;
    lineResyncingRef.current = false;
  }

  function scheduleLineResync() {
    if (lineUnsafeRef.current) return;
    cancelPendingResync();
    const term = termRef.current;
    const buffer = term?.buffer.active;
    const current = buffer?.getLine(buffer.baseY + buffer.cursorY);
    const pending: { before: TerminalLineState; beforeRaw: string; timer: ReturnType<typeof setTimeout> | null; deadline: number } = {
      before: { ...lineRef.current },
      beforeRaw: current?.translateToString(true) ?? "",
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
    const catalog = hintCatalog();
    hintEngineRef.current = catalog ? hintEngineFor([...hintCatalogsForPlatform(sets), catalog]) : null;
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
      const suffix = candidateSuffix(candidate.text, lineRef.current);
      if (suffix) onInput(sidRef.current, suffix);
      lineRef.current = { text: candidate.text, cursor: candidate.text.length };
    }
    lineUnsafeRef.current = false;
    suggestOff.current = false;
    refreshCandidates();
  }

  // 维护带光标位置的输入行；方向键、Tab 等会重新对齐到 xterm 实际缓冲区。
  function trackData(data: string) {
    cancelPendingResync();
    const update = applyTerminalInput(lineRef.current, data);
    lineRef.current = update.line;
    for (const line of update.submitted) pushHistory(peerRef.current, sidRef.current, line);
    if (update.entered) {
      lineUnsafeRef.current = false;
      suggestOff.current = false;
    }
    if (update.suppressHints) suggestOff.current = true;
    if (lineRef.current.text && !lineUnsafeRef.current) suggestOff.current = false;
    if (update.resync) scheduleLineResync();
    refreshCandidates();
  }

  function sendInputData(data: string) {
    trackData(data);
    onInput(sidRef.current, data);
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
      const options = computeCandidates(lineRef.current.text);
      if (options.length) { acceptCandidate(options[0]); return; }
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

  function keyBarSend(data: string, key?: string) {
    const wasFocused = termWasFocused();
    keepKeyboardClosed(wasFocused);
    const activeModifiers = modifiersRef.current;
    if (hasModifiers(activeModifiers)) {
      const combined = key
        ? encodeSpecialKey(key, activeModifiers)
        : encodeDataKey(data, activeModifiers);
      if (combined !== undefined) {
        clearModifiers();
        sendInputData(combined);
        return;
      }
      clearModifiers();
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
  });

  function toggleFullscreen() {
    const pane = paneRef.current;
    if (!pane) return;
    if (pageFullscreen) { setPageFullscreen(false); return; }
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
      setPageFullscreen(true);
      return;
    }
    const target = pane.closest(".mesh-terminal-screen") ?? pane;
    void target.requestFullscreen?.().catch(() => setPageFullscreen(true));
  }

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
    const unsubscribeOutput = subscribeOutput(session.sid, (data, reset) => {
      // reset() clears the visible buffer, but xterm may still have accepted
      // writes queued. Put RIS in the same ordered write as the replacement
      // replay so stale bytes drain before it and cannot reappear afterwards.
      if (reset) term.reset();
      const payload = reset ? TERMINAL_RESET + data : data;
      if (payload) term.write(payload, () => window.dispatchEvent(new CustomEvent("mesh-term-output", { detail: session.sid })));
    });
    const writeParsedSubscription = term.onWriteParsed(nudgeLineResync);
    term.onData((data) => handleData(data));
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || event.isComposing || event.metaKey) return true;
      const armed = modifiersRef.current;
      const hintIndex = /^Digit([1-8])$/.exec(event.code)?.[1];
      if (hintIndex && event.altKey && !event.ctrlKey && !event.shiftKey && !hasModifiers(armed) && hintStyleRef.current !== "off" && !endedRef.current) {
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
      const special = encodeSpecialKey(event.key, active);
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
    term.onResize(({ cols, rows }) => onResize(session.sid, cols, rows));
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
      cancelPendingResync();
      unsubscribeOutput();
      writeParsedSubscription.dispose();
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
    const observer = new ResizeObserver(() => fit());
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

  useEffect(() => {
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
      term.onResize(schedulePosition), term.onRender(schedulePosition),
    ];
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      for (const subscription of subscriptions) subscription.dispose();
    };
  }, [active, showCursorHints, onInput, onResize, session.sid]);

  function cycleKeyboardMode() {
    const next: KeyboardMode = keyboardMode === "native" ? "custom" : keyboardMode === "custom" ? "off" : "native";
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
    // 粘贴：自定义/禁用键盘时终端无焦点，paste 事件直送终端
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || (target.tagName === "TEXTAREA" && !host.contains(target)) || target.isContentEditable)) return;
      const text = event.clipboardData?.getData("text/plain");
      if (!text || !host.getClientRects().length) return;
      event.preventDefault();
      event.stopPropagation();
      termRef.current?.paste(text);
    };
    document.addEventListener("paste", onPaste, true);
    if (keyboardMode === "native") return () => document.removeEventListener("paste", onPaste, true);
    termRef.current?.blur();
    // 长按选取复制；短按仍失焦防原生键盘
    let timer: ReturnType<typeof setTimeout> | undefined;
    let start: { x: number; y: number; col: number; row: number } | null = null;
    let selecting = false;
    const cellAt = (clientX: number, clientY: number) => {
      const term = termRef.current; if (!term) return null;
      const rect = host.getBoundingClientRect();
      const col = Math.max(0, Math.min(term.cols - 1, Math.floor((clientX - rect.left) / (rect.width / term.cols))));
      const row = Math.max(0, Math.min(term.rows - 1, Math.floor((clientY - rect.top) / (rect.height / term.rows))));
      return { col, row: row + term.buffer.active.viewportY };
    };
    const down = (event: PointerEvent) => {
      setCopyChip(null);
      if (event.pointerType === "mouse") return;
      const cell = cellAt(event.clientX, event.clientY); if (!cell) return;
      start = { x: event.clientX, y: event.clientY, ...cell };
      selecting = false;
      timer = setTimeout(() => {
        selecting = true;
        const term = termRef.current; if (!term || !start) return;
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
      if (!start) return;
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
    const up = () => { clearTimeout(timer); if (!selecting) termRef.current?.blur(); start = null; };
    const guard = (event: Event) => { event.preventDefault(); if (!selecting) termRef.current?.blur(); };
    host.addEventListener("pointerdown", guard, true);
    host.addEventListener("touchstart", guard, { capture: true, passive: false });
    host.addEventListener("contextmenu", guard, true);
    host.addEventListener("pointerdown", down);
    host.addEventListener("pointermove", move, { passive: false });
    host.addEventListener("pointerup", up);
    host.addEventListener("pointercancel", up);
    return () => {
      document.removeEventListener("paste", onPaste, true);
      clearTimeout(timer);
      host.removeEventListener("pointerdown", guard, true);
      host.removeEventListener("touchstart", guard, true);
      host.removeEventListener("contextmenu", guard, true);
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
  const terminalSettings = (
    <Popover
      trigger="click"
      placement="bottomRight"
      open={active && terminalSettingsOpen}
      onOpenChange={setTerminalSettingsOpen}
      popupProps={{
        initialFocus: (interactionType) => interactionType === "keyboard",
        finalFocus: (interactionType) => interactionType === "keyboard",
      }}
      content={(
        <Flexbox gap={12} role="dialog" aria-label={t("终端设置")} style={{ width: "max-content", maxWidth: "calc(100vw - 2rem)", padding: 4 }}>
          <Flexbox gap={5}>
            <Text type="secondary" fontSize={11}>{t("命令提示方式")} · {t("快捷键 Alt + 数字")}</Text>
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
  const fullscreenTools = isFullscreen || pageFullscreen ? (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <ActionIcon icon={MoreHorizontal} size="small" style={ACTION_TARGET} title={t("更多操作")} aria-label={t("更多操作")} onClick={() => setFsMenuOpen(!fsMenuOpen)} />
      {fsMenuOpen && (
        <span className="mesh-file-viewer-menu" style={{ zIndex: 16000 }}>
          <button type="button" onClick={() => { setFsMenuOpen(false); onOpenFiles?.(); }}><FolderTree size={14} />{t("目录文件")}</button>
          <button type="button" onClick={() => { setFsMenuOpen(false); onOpenTermBot?.(); }}><Bot size={14} />{t("AI（termBot）")}</button>
        </span>
      )}
    </span>
  ) : null;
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

  return (
    <div ref={paneRef} className="mesh-terminal-pane" style={pageFullscreen
      ? { position: "fixed", inset: 0, zIndex: 9000, display: "flex", flexDirection: "row", width: "100%", height: "100dvh", background: "var(--lobe-color-bg-container)" }
      : { position: "relative", display: "flex", flexDirection: "row", flex: 1, minHeight: 0, minWidth: 0, width: "100%", background: "var(--lobe-color-bg-container)" }}>
      {leftPanel}
      <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, minWidth: 0 }}>
      <div style={{ display: "flex", flexWrap: "nowrap", alignItems: "center", justifyContent: "space-between", gap: 4, borderBottom: "1px solid var(--lobe-color-border)", padding: "0 8px", height: 45, boxSizing: "border-box", flexShrink: 0 }}>
        <Text type="secondary" fontSize={12} ellipsis style={{ minWidth: 0, flex: 1 }}>@{peerAt || session.peerId}{session.cwd ? ` · ${session.cwd}` : ""}{session.ended ? t(" · 已结束") : session.restored ? t(" · 已恢复") : ""}{restoring ? t(" · 正在恢复输出…") : ""}{session.error && !session.ended ? ` · ${session.error}` : ""}</Text>
        <div className="mesh-terminal-actions" style={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
          <ActionIcon icon={ChevronsUp} size="small" style={ACTION_TARGET} title={t("上翻一页")} aria-label={t("上翻一页")} onPointerDown={(event) => event.preventDefault()} onClick={() => termRef.current?.scrollPages(-1)} />
          <ActionIcon icon={ChevronsDown} size="small" style={ACTION_TARGET} title={t("下翻一页")} aria-label={t("下翻一页")} onPointerDown={(event) => event.preventDefault()} onClick={() => termRef.current?.scrollPages(1)} />
          <ActionIcon icon={ArrowDownToLine} size="small" style={ACTION_TARGET} title={t("滚动到底部")} aria-label={t("滚动到底部")} onPointerDown={(event) => event.preventDefault()} onClick={scrollToBottom} />
          <ActionIcon icon={keyboardIcon} size="small" style={keyboardStyle} title={keyboardTitle} aria-label={keyboardTitle} aria-pressed={keyboardMode !== "native"} onPointerDown={(event) => event.preventDefault()} onClick={cycleKeyboardMode} />
          <ActionIcon icon={isFullscreen || pageFullscreen ? Minimize : Maximize} size="small" style={ACTION_TARGET} title={pageFullscreen ? t("退出全屏") : isFullscreen ? t("网页内全屏") : t("全屏")} aria-label={pageFullscreen ? t("退出全屏") : isFullscreen ? t("网页内全屏") : t("全屏")} onClick={toggleFullscreen} />
          {fullscreenTools}
          {isFullscreen ? (
            <ConfigProvider motion={motion} enableCustomFonts={false} config={{ globalFocusRing: false }}>
              {terminalSettings}
            </ConfigProvider>
          ) : terminalSettings}
        </div>
      </div>
      <div className="mesh-terminal-viewport">
        <div ref={holder} className="mesh-terminal-host" />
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
                <Button {...barKeyProps({ data: "\x1b", key: "Escape" })}>Esc</Button>
                <Button {...barKeyProps({ modifier: "ctrl" })} variant={modifiers.ctrl ? "primary" : "outline"} aria-pressed={modifiers.ctrl}>Ctrl</Button>
                <Button {...barKeyProps({ modifier: "shift" })} variant={modifiers.shift ? "primary" : "outline"} aria-pressed={modifiers.shift}>Shift</Button>
                <Button {...barKeyProps({ modifier: "alt" })} variant={modifiers.alt ? "primary" : "outline"} aria-pressed={modifiers.alt}>Alt</Button>
                <Button {...barKeyProps({ data: "\t", key: "Tab" })}>Tab</Button>
                <Button {...barKeyProps({ data: "\x03" })}>^C</Button>
                <Button {...barKeyProps({ data: "\x04" })}>^D</Button>
                <Button {...barKeyProps({ data: "\x1b[A", key: "ArrowUp", repeat: true })}>↑</Button>
                <Button {...barKeyProps({ data: "\x1b[B", key: "ArrowDown", repeat: true })}>↓</Button>
                <Button {...barKeyProps({ data: "\x1b[D", key: "ArrowLeft", repeat: true })}>←</Button>
                <Button {...barKeyProps({ data: "\x1b[C", key: "ArrowRight", repeat: true })}>→</Button>
                <Button {...barKeyProps({ data: "\r", key: "Enter" })}>Enter</Button>
              </div>
            )}
            <TerminalShortcuts hidden={bottomBarMode !== "shortcuts"} onActivate={activateShortcut} manageOpen={shortcutManagerOpen} onManageOpenChange={setShortcutManagerOpen} />
          </div>
          <ActionIcon
            icon={ArrowLeftRight}
            size="small"
            style={{ ...ACTION_TARGET, marginInlineStart: 4 }}
            title={t("切换按钮栏")}
            aria-label={t("切换按钮栏")}
            onPointerDown={(event) => event.preventDefault()}
            onClick={toggleBottomBar}
          />
        </div>
      )}
      {copyChip && (
        <div style={{ position: "fixed", left: Math.max(8, Math.min(copyChip.x - 90, window.innerWidth - 200)), top: Math.max(8, copyChip.y - 56), zIndex: 10000, display: "flex", gap: 2, padding: 4, borderRadius: 999, background: "rgba(40,40,40,.95)", boxShadow: "0 4px 16px rgba(0,0,0,.35)" }}>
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
