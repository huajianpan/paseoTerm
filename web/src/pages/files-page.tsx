import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft, ArrowRight, ChevronDown, Clipboard, Code2, Copy, Download, Eye, File, FilePlus2, FileText, Film, Folder, FolderPlus,
  ArrowRightLeft, Image as ImageIcon, List, ListPlus, Maximize, Minimize, MoreHorizontal, Music, Package, PanelLeft, PanelLeftClose, PanelLeftOpen, PanelRight, PenLine, RefreshCw, Search, Terminal, Trash2, Upload, X,
} from "lucide-react";
import { ActionIcon, Block, Button, Checkbox, DropdownMenu, Flexbox, Input, Switch, Tag, Text, showContextMenu, type ContextMenuItem } from "@lobehub/ui";
import { Drawer, Modal } from "@/components/page-dialogs";
import { ConfirmAction, HelpTip } from "@/components/form-tools";
import { PeerOnlineDot } from "@/components/peer-online-dot";
import { Feedback, PageHeading, byteSize, timestamp } from "@/components/page-tools";
import type { Mesh } from "@/hooks/use-mesh";
import { usePageActive } from "@/hooks/use-page-active";
import type { Peer } from "@/hooks/use-peers";
import { useDirectories } from "@/hooks/use-directory";
import { useResource } from "@/hooks/use-resource";
import { errorMessage } from "@/lib/api";
import { saveBlob, uploadFile } from "@/lib/file-transfer";
import { uiMessage, type UiMessage } from "@/lib/message";
import { maybeAskTransferNotify, notifyTransfer, requestTransferNotify, setTransferNotifyEnabled, transferNotifyEnabled, transferNotifyPermission } from "@/lib/transfer-notify";
import {
  baseName, directoryKey, fileKindOf, fileLimits, fsRequest, joinPath, legacyCopy, normalizePath, parentPath,
  readStream, relativePath, rootPath, separator, type FileEntry, type FileLimits, type FileRead, type FileRef,
} from "@/lib/files";
import { CrossPeerDestinationDialog, isAbsolutePath, NameDialog, SamePeerDestinationDialog, type CrossTarget, type DestinationMode } from "@/pages/files/file-dialogs";
import { FileTree } from "@/pages/files/file-tree";
import { FileViewer, type FileTab } from "@/pages/files/file-viewer";

const ENTRY_WINDOW = 500;

function LazyRowMenu({ getItems, title }: { getItems: () => ContextMenuItem[]; title: string }) {
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu placement="bottomRight" open={open} onOpenChange={setOpen} items={open ? getItems() : []}>
      <ActionIcon icon={MoreHorizontal} size="small" title={title} aria-label={title} />
    </DropdownMenu>
  );
}

type TransferRow = {
  id: string; label: string; title?: string; kind: "upload" | "download" | "copy" | "delete"; done: number; total: number;
  status: "active" | "done" | "error" | "cancelled"; detail?: string;
  retry?: { file: File; opId: string; peerId: string; directory: string };
};
type Pending = { mode: DestinationMode; items: FileRef[]; sourcePeer: string; target?: CrossTarget; cross?: boolean };
type NameAction = { kind: "new-file" | "new-dir" | "rename"; peer: Peer; directory: string; target?: FileRef };
type DeleteAction = { peer: Peer; items: FileRef[] };
type HistoryState = { stack: string[]; index: number };

export const fileKind = fileKindOf;
function peerById(peers: Peer[], id: string) { return peers.find((peer) => peer.serverId === id); }
function isDirectory(entry: FileEntry) { return entry.kind === "directory"; }
function within(path: string, parent: string, sep: string) {
  if (!path || !parent) return false;
  const child = sep === "\\" ? path.toLowerCase() : path;
  const base = sep === "\\" ? parent.toLowerCase() : parent;
  return child === base || child.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}
function samePath(first: string, second: string, sep: string) {
  return sep === "\\" ? first.toLowerCase() === second.toLowerCase() : first === second;
}
function sameLocation(target: string, file: FileRef, sep: string) {
  return samePath(target, parentPath(file.path, sep), sep) || samePath(target, file.path, sep);
}
/* classic fmTreeRootFor 原样移植：每台机器目录树只有一个根——cwd 在 home
   内时根是 home；POSIX cwd 在 home 外时根是 cwd 本身（不是文件系统根）；
   Windows 异盘根是盘根、UNC 根是共享根；当前根粘性保留。 */
function treeRootFor(peer: Peer, cwd: string, home: string, currentRoot = "") {
  const sep = separator(peer, cwd || home);
  const normCwd = cwd ? normalizePath(cwd, sep) : "";
  const normHome = home ? normalizePath(home, sep) : "";
  const normCur = currentRoot ? normalizePath(currentRoot, sep) : "";
  if (!normCwd) return normHome;
  if (normHome && within(normCwd, normHome, sep)) return normHome;
  if (normCur) {
    if (within(normCwd, normCur, sep)) return normCur;
    if (within(normCur, normCwd, sep)) return normCwd;
  }
  if (sep === "\\") {
    if (/^[a-zA-Z]:/.test(normCwd)) return `${normCwd.slice(0, 2)}\\`;
    if (normCwd.startsWith("\\\\")) {
      const rest = normCwd.slice(2).split("\\").filter(Boolean);
      if (rest.length >= 2) return `\\\\${rest[0]}\\${rest[1]}\\`;
    }
    return normCwd;
  }
  return normCwd;
}
function crumbParts(path: string, sep: string) {
  const root = rootPath(path, sep);
  const rest = path.slice(root.length).split(sep).filter(Boolean);
  const parts: { label: string; path: string }[] = [];
  if (!rest.length && root) return [{ label: sep === "/" ? "/" : root, path: root }];
  if (root && sep === "\\") parts.push({ label: root, path: root });
  let current = root;
  for (const part of rest) {
    current = joinPath(current, part, sep);
    parts.push({ label: part, path: current });
  }
  return parts;
}
function fileIcon(entry: FileEntry) {
  const kind = fileKindOf(entry);
  const style = { display: "block", color: kind === "dir" ? "var(--lobe-color-text)" : "var(--lobe-color-text-secondary)" } as const;
  const icon = kind === "dir" ? <Folder size={16} aria-hidden="true" style={style} />
    : kind === "img" ? <ImageIcon size={16} aria-hidden="true" style={style} />
    : kind === "arc" ? <Package size={16} aria-hidden="true" style={style} />
    : kind === "code" ? <Code2 size={16} aria-hidden="true" style={style} />
    : kind === "doc" ? <FileText size={16} aria-hidden="true" style={style} />
    : kind === "aud" ? <Music size={16} aria-hidden="true" style={style} />
    : kind === "vid" ? <Film size={16} aria-hidden="true" style={style} />
    : <File size={16} aria-hidden="true" style={style} />;
  return icon;
}
function uploadKey(opId: string, peerId: string, file: File, parent: string) {
  const source = `${file.name}:${file.size}:${file.lastModified}`;
  const hash = Array.from(source).reduce((value, character) => ((value * 31) + character.charCodeAt(0)) | 0, 0) >>> 0;
  return `file-upload:${opId}:${peerId}:${parent}:${hash.toString(36)}:${source.length}`.slice(0, 200);
}

export default function FilesPage({ mesh, peers }: { mesh: Mesh; peers: Peer[] }) {
  const { t } = useTranslation();
  const active = usePageActive();
  const navigate = useNavigate();
  const [queryParams, setQueryParams] = useSearchParams();
  const { cache, load, home: loadHome, isLoading, evictEntries } = useDirectories(mesh);
  const settings = useResource<{ settings: Record<string, number> }>("/api/llm/settings");
  const limits: FileLimits = fileLimits(settings.data?.settings);
  const [activePeer, setActivePeer] = useState("");
  const [cwd, setCwd] = useState("");
  const [homes, setHomes] = useState<Record<string, string>>({});
  /* classic fmTreePeers：打开的目录树列表（内存态，不持久化）；切换/初始
     peer 自动加入，每棵都可关闭。treeRoots 是每台机器粘性的当前根。 */
  const [openTrees, setOpenTrees] = useState<string[]>([]);
  const [treeRoots, setTreeRoots] = useState<Record<string, string>>({});
  function keepTree(peerId: string) {
    if (!peerId) return;
    setOpenTrees((current) => current.includes(peerId) ? current : [...current, peerId]);
  }
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState("");
  const [tabs, setTabs] = useState<FileTab[]>([]);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const [activeTab, setActiveTab] = useState("");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [showAllEntries, setShowAllEntries] = useState(false);
  const [history, setHistory] = useState<Record<string, HistoryState>>({});
  const [clipboard, setClipboard] = useState<{ mode: DestinationMode; peerId: string; items: FileRef[]; dir?: string } | null>(null);
  function clipSet(mode: DestinationMode, peerId: string, items: FileRef[], dir?: string) {
    // classic fmClipRecord: drop items already contained in a
    // selected directory — copying the folder covers them.
    const owner = peerById(peers, peerId);
    const unique = [...new Map(items.filter((item) => item.path).map((item) => [item.path, item])).values()];
    const roots = unique.filter((item) => item.kind === "directory");
    const kept = unique.filter((item) => !roots.some((root) => root !== item && owner && within(item.path, root.path, separator(owner, item.path))));
    setClipboard({ mode, peerId, items: kept, dir });
  }
  const uploads = useRef(new Map<string, AbortController>());
  const [pending, setPending] = useState<Pending | null>(null);
  const [nameAction, setNameAction] = useState<NameAction | null>(null);
  const [deleting, setDeleting] = useState<DeleteAction | null>(null);
  const [transfers, setTransfers] = useState<TransferRow[]>([]);
  const [transfersOpen, setTransfersOpen] = useState(false);
  const [notifyOn, setNotifyOn] = useState(() => transferNotifyEnabled());
  const [notifyPermission, setNotifyPermission] = useState(() => transferNotifyPermission());
  const transferMeta = useRef(new Map<string, { label: string; status: TransferRow["status"] }>());
  const activeRef = useRef(active);
  const pendingTransfers = useRef(new Map<string, Partial<TransferRow>>());
  useLayoutEffect(() => {
    activeRef.current = active;
    if (!active || !pendingTransfers.current.size) return;
    const pending = pendingTransfers.current;
    pendingTransfers.current = new Map();
    setTransfers((current) => current.map((row) => pending.has(row.id) ? { ...row, ...pending.get(row.id) } : row));
  }, [active]);
  const [activeUploads, setActiveUploads] = useState(0);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  // 目录加载失败是常驻状态（inline），操作结果走 Toast，两者分开记
  const [loadError, setLoadError] = useState("");
  const [message, setMessage] = useState<UiMessage>("");
  const [dragOver, setDragOver] = useState(false);
  const [pane, setPane] = useState<"browse" | "preview">("browse");
  // classic 还原：列排序、路径输入补全、目录树栏（宽/隐藏/全屏）、快捷键、批量失败重试与取消
  const [sort, setSort] = useState<{ key: "name" | "size" | "modifiedAt"; dir: 1 | -1 }>({ key: "name", dir: 1 });
  const [pathText, setPathText] = useState("");
  const [pathFocus, setPathFocus] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestIndex, setSuggestIndex] = useState(-1);
  const [treeHidden, setTreeHidden] = useState(() => { try { return JSON.parse(localStorage.getItem("paseoterm.fm.eyes") || "{}").tree === false; } catch { return false; } });
  const [centerHidden, setCenterHidden] = useState(() => { try { return JSON.parse(localStorage.getItem("paseoterm.fm.eyes") || "{}").center === false; } catch { return false; } });
  const [viewerHidden, setViewerHidden] = useState(() => { try { return JSON.parse(localStorage.getItem("paseoterm.fm.eyes") || "{}").viewer === false; } catch { return false; } });
  useEffect(() => { try { localStorage.setItem("paseoterm.fm.eyes", JSON.stringify({ tree: !treeHidden, center: !centerHidden, viewer: !viewerHidden })); } catch {} }, [treeHidden, centerHidden, viewerHidden]);
  const [treeFull, setTreeFull] = useState(false);
  const [treeWidth, setTreeWidth] = useState(() => { const value = Number(localStorage.getItem("paseoterm.fm.treeWidth")); return value >= 180 && value <= 560 ? value : 256; });
  const [keysHelp, setKeysHelp] = useState(false);
  const [askCloseQueue, setAskCloseQueue] = useState<FileTab[]>([]);
  const askClose = askCloseQueue[0] ?? null;
  const [savingClose, setSavingClose] = useState(false);
  const [refreshingDir, setRefreshingDir] = useState(false);
  const retryActions = useRef(new Map<string, () => void>());
  const cancelActions = useRef(new Map<string, () => void>());
  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => {});
  /* Ctrl+C/V/X 只在点中文件/目录（列表行或目录树节点）后触发；
     点空白/输入框/预览/弹窗即解除，不劫持系统复制粘贴。 */
  const clipFocus = useRef(false);
  const gPending = useRef(0);
  const suppressClick = useRef(false);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pressMoved = useRef(false);
  const pressOrigin = useRef<{ x: number; y: number } | null>(null);
  const treePaneRef = useRef<HTMLDivElement>(null);
  const listPaneRef = useRef<HTMLDivElement>(null);
  const previewPaneRef = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const dragItem = useRef<FileRef | undefined>(undefined);
  const tabDragId = useRef("");
  const peer = peerById(peers, activePeer);

  useEffect(() => {
    if (!peers.length) return;
    if (peers.some((item) => item.serverId === activePeer)) return;
    const preferred = peers.find((item) => item.online) ?? peers[0];
    setActivePeer(preferred.serverId);
    keepTree(preferred.serverId);
    setCwd(preferred.fsHome || "");
  }, [activePeer, peers]);

  useEffect(() => {
    if (!active || !peer || homes[peer.serverId] || mesh.status !== "connected") return;
    let cancelled = false;
    loadHome(peer).then((home) => {
      if (cancelled) return;
      setHomes((current) => ({ ...current, [peer.serverId]: home }));
      setCwd((current) => current || home);
    }).catch((failure) => { if (!cancelled) setLoadError(errorMessage(failure)); });
    return () => { cancelled = true; };
  }, [active, homes, loadHome, mesh.status, peer]);

  useEffect(() => {
    if (!active || !peer || !cwd || mesh.status !== "connected") return;
    let cancelled = false;
    load(peer.serverId, cwd).then(() => { if (!cancelled) setLoadError(""); })
      .catch((failure) => { if (!cancelled) setLoadError(errorMessage(failure)); });
    setHistory((current) => {
      const existing = current[peer.serverId];
      if (!existing) return { ...current, [peer.serverId]: { stack: [cwd], index: 0 } };
      if (existing.stack[existing.index] === cwd) return current;
      const stack = [...existing.stack.slice(0, existing.index + 1), cwd];
      return { ...current, [peer.serverId]: { stack, index: stack.length - 1 } };
    });
    return () => { cancelled = true; };
  }, [active, cwd, load, mesh.status, peer]);

  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => { setQuery(search.trim().toLowerCase()); }, 100);
    return () => clearTimeout(timer);
  }, [active, search]);

  useEffect(() => {
    if (!active) return;
    const listener = (event: KeyboardEvent) => keyHandler.current(event);
    const pointer = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-fm-keep-clip]")) {
        clipFocus.current = true;
        return;
      }
      clipFocus.current = !!target?.closest("[data-fmpath], [data-fmnode]");
    };
    window.addEventListener("keydown", listener);
    window.addEventListener("pointerdown", pointer, true);
    window.addEventListener("focusin", pointer, true);
    return () => {
      clearTimeout(pressTimer.current);
      clipFocus.current = false;
      window.removeEventListener("keydown", listener);
      window.removeEventListener("pointerdown", pointer, true);
      window.removeEventListener("focusin", pointer, true);
    };
  }, [active]);

  useEffect(() => {
    if (!active && !transfersOpen) return;
    setNotifyOn(transferNotifyEnabled());
    setNotifyPermission(transferNotifyPermission());
  }, [active, transfersOpen]);

  const hasUnsaved = tabs.some((item) => item.draft !== undefined);
  useEffect(() => {
    if (!hasUnsaved) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [hasUnsaved]);

  useEffect(() => { setShowAllEntries(false); }, [activePeer, cwd, query]);

  // 路径输入框与当前目录同步（编辑中不打扰）；输入时按需加载所输父目录供补全
  useEffect(() => { if (!pathFocus) setPathText(cwd); }, [cwd, pathFocus]);
  useEffect(() => {
    if (!active || !pathFocus || !peer) return;
    const idx = Math.max(pathText.lastIndexOf("/"), pathText.lastIndexOf("\\"));
    if (idx < 0) return;
    const parent = normalizePath(pathText.slice(0, idx + 1), separator(peer, pathText));
    if (parent && !cache[directoryKey(peer.serverId, parent)]) void load(peer.serverId, parent).catch(() => undefined);
  }, [active, cache, load, pathFocus, pathText, peer]);

  const home = peer ? homes[peer.serverId] || peer.fsHome || "" : "";
  const sep = separator(peer, cwd || home);
  const currentKey = peer ? directoryKey(peer.serverId, cwd) : "";
  const entries = cache[currentKey]?.entries ?? [];
  const filtered = useMemo(() => entries.filter((entry) => !query || entry.name.toLowerCase().includes(query)).slice().sort((a, b) => {
    const da = isDirectory(a) ? 0 : 1;
    const db = isDirectory(b) ? 0 : 1;
    if (da !== db) return da - db;
    let cmp = 0;
    if (sort.key === "name") cmp = a.name.localeCompare(b.name);
    else if (sort.key === "size") cmp = (a.size ?? 0) - (b.size ?? 0);
    else cmp = (a.modifiedAt ?? 0) - (b.modifiedAt ?? 0);
    return cmp * sort.dir;
  }), [entries, query, sort.dir, sort.key]);
  const truncatedEntries = !showAllEntries && filtered.length > ENTRY_WINDOW;
  const visible = truncatedEntries ? filtered.slice(0, ENTRY_WINDOW) : filtered;
  const checkedItems = filtered.filter((entry) => selected.has(joinPath(cwd, entry.name, sep)));
  const selectedFileItems = checkedItems.filter((entry) => !isDirectory(entry));
  const currentLoading = !!(peer && cwd && isLoading(peer.serverId, cwd));
  const treeRoot = peer ? treeRootFor(peer, cwd, home, treeRoots[peer.serverId] ?? "") : "";
  /* classic fmSyncTreeRoot：cwd 落定后同步粘性根 */
  useEffect(() => {
    if (!peer || !treeRoot) return;
    setTreeRoots((current) => current[peer.serverId] === treeRoot ? current : { ...current, [peer.serverId]: treeRoot });
  }, [peer, treeRoot]);
  const crumbs = crumbParts(cwd, sep);
  const currentHistory = peer ? history[peer.serverId] : undefined;
  const peerTabs = peer ? tabs.filter((item) => item.file.peerId === peer.serverId) : [];
  const tab = peerTabs.find((item) => item.id === activeTab) ?? peerTabs.at(-1);

  useEffect(() => {
    if (treeHidden && centerHidden && !peerTabs.length) setCenterHidden(false);
  }, [treeHidden, centerHidden, peerTabs.length]);

  const visiblePanesCount = Number(!treeHidden) + Number(!centerHidden) + Number(!viewerHidden && peerTabs.length > 0);
  function toggleTreePane() {
    if (!treeHidden && visiblePanesCount <= 1) return;
    setTreeHidden((value) => !value);
  }
  function toggleCenterPane() {
    if (!centerHidden && visiblePanesCount <= 1) return;
    setCenterHidden((value) => !value);
  }
  function toggleViewerPane() {
    if (!viewerHidden && peerTabs.length > 0 && visiblePanesCount <= 1) return;
    if (!viewerHidden) setPane("browse");
    setViewerHidden((value) => !value);
  }

  const refresh = useCallback(async (paths: string[] = [], targetPeer = activePeer) => {
    const unique = [...new Set(paths.filter(Boolean))];
    await Promise.all(unique.map((path) => load(targetPeer, path, true).catch(() => undefined)));
  }, [activePeer, load]);

  function browse(path: string, targetPeer = activePeer) {
    setError(""); setMessage(""); setSelected(new Set()); setAnchor(""); setSearch("");
    setActivePeer(targetPeer);
    keepTree(targetPeer);
    setCwd(path);
    setPane("browse");
  }

  function historyMove(delta: number) {
    if (!peer || !currentHistory) return;
    const index = currentHistory.index + delta;
    if (index < 0 || index >= currentHistory.stack.length) return;
    setHistory((current) => ({ ...current, [peer.serverId]: { ...currentHistory, index } }));
    setSelected(new Set()); setAnchor(""); setError(""); setMessage("");
    setCwd(currentHistory.stack[index]);
  }

  function switchPeer(id: string) {
    if (id === activePeer) return;
    const next = peerById(peers, id);
    if (!next) return;
    const previous = history[id];
    browse(previous?.stack[previous.index] || homes[id] || next.fsHome || "", id);
  }

  function openEntry(entry: FileEntry) {
    if (!peer) return;
    const path = joinPath(cwd, entry.name, sep);
    if (isDirectory(entry)) { browse(path); return; }
    void openFile({ ...entry, peerId: peer.serverId, path });
  }

  /* 目录树点文件：browse 会清选中/anchor，必须回填 anchor 到实际点击文件，
     否则 Ctrl+C 无选中时曾兜底取列表首项，复制源错位。 */
  function openTreeFile(peerId: string, path: string, mode?: string) {
    const owner = peerById(peers, peerId);
    if (!owner) return;
    const parent = parentPath(path, separator(owner, path));
    browse(parent, peerId);
    setAnchor(path);
    void openFile({ name: baseName(path, separator(owner, path)), kind: "file", peerId, path }, mode);
  }

  async function openFile(file: FileRef, mode?: string) {
    setError(""); setMessage(""); setPane("preview"); setViewerHidden(false);
    const existing = tabs.find((item) => item.file.peerId === file.peerId && item.file.path === file.path);
    if (existing) { setActiveTab(existing.id); if (mode) patchTab(existing.id, { mode }); return; }
    const id = `file-tab-${crypto.randomUUID()}`;
    const next: FileTab = { id, file, mode };
    setTabs((current) => [...current, next]);
    setActiveTab(id);
  }

  /* 路由状态（用户 2026-12-06）：peer/path/tabs/tab 同步进 URL，刷新不丢。
     恢复完成前不回写，避免默认 peer 覆盖 URL。 */
  const [appliedQuery, setAppliedQuery] = useState<URLSearchParams>();
  const appliedQueryRef = useRef<URLSearchParams | undefined>(undefined);
  const writtenQuery = useRef("");
  useEffect(() => {
    if (!active || appliedQueryRef.current === queryParams) return;
    const peerId = queryParams.get("peer");
    const requested = queryParams.get("path");
    const tabsParam = queryParams.get("tabs");
    const ownQuery = queryParams.toString() === writtenQuery.current;
    if (!ownQuery && (peerId || tabsParam) && (mesh.status !== "connected" || !peers.length)) return;
    appliedQueryRef.current = queryParams;
    setAppliedQuery(queryParams);
    writtenQuery.current = "";
    if (ownQuery) return;
    if (tabsParam) {
      try {
        const parsed = JSON.parse(tabsParam) as [string, string][];
        const restored = parsed.filter(([id, path]) => peerById(peers, id) && path).map(([id, path]) => {
          const owner = peerById(peers, id)!;
          return tabs.find((tab) => tab.file.peerId === id && tab.file.path === path)
            ?? { id: `file-tab-${crypto.randomUUID()}`, file: { peerId: id, path, name: baseName(path, separator(owner, path)), kind: "file" as const } };
        });
        if (restored.length) {
          setTabs(restored);
          const index = Number.parseInt(queryParams.get("tab") || "0", 10) || 0;
          setActiveTab(restored[Math.min(Math.max(index, 0), restored.length - 1)].id);
          setPane("preview");
          setViewerHidden(false);
        }
      } catch { /* URL 里的 tabs 损坏则忽略 */ }
    }
    if (!peerId) return;
    const target = peerById(peers, peerId);
    if (!target) { setError(t("找不到附件所在的设备")); return; }
    if (!requested) {
      // 设备列表文件图标只带 peer（无 path）：切到该设备并落到其历史目录/家目录，
      // 不能忽略参数停留在上一台设备（用户 2026-12-25）。
      if (activePeer !== peerId) {
        const previous = history[peerId];
        browse(previous?.stack[previous.index] || homes[peerId] || target.fsHome || "", peerId);
      }
      return;
    }
    const pathSep = separator(target, requested);
    const absolute = isAbsolutePath(requested, target);
    const root = target.fsRoot || target.fsHome || homes[peerId];
    if (!absolute && (!root || requested.split(/[\\/]/).some((part) => !part || part === "." || part === ".."))) {
      setError(t("设备未报告可用的附件目录")); return;
    }
    const path = absolute ? normalizePath(requested, pathSep) : joinPath(root, requested, pathSep);
    const preview = queryParams.get("preview") === "1";
    const directory = preview ? parentPath(path, pathSep) : path;
    if (activePeer !== peerId || cwd !== directory) browse(directory, peerId);
    if (preview) { setAnchor(path); void openFile({ peerId, path, name: baseName(path, pathSep), kind: "file" }); }
    else if (tabsParam) setPane("preview");
  }, [active, activePeer, cwd, history, homes, mesh.status, peers, queryParams, tabs]);

  useEffect(() => {
    if (!active || appliedQuery !== queryParams || !activePeer || !cwd) return;
    const next = new URLSearchParams();
    next.set("peer", activePeer);
    next.set("path", cwd);
    if (tabs.length) {
      next.set("tabs", JSON.stringify(tabs.map((tab) => [tab.file.peerId, tab.file.path])));
      next.set("tab", String(Math.max(0, tabs.findIndex((tab) => tab.id === activeTab))));
    }
    if (next.toString() !== queryParams.toString()) {
      writtenQuery.current = next.toString();
      setQueryParams(next, { replace: true });
    }
  }, [active, activePeer, appliedQuery, cwd, tabs, activeTab, queryParams, setQueryParams]);

  const patchTab = useCallback((id: string, changes: Partial<FileTab>) => {
    setTabs((current) => current.map((item) => item.id === id ? { ...item, ...changes } : item));
  }, []);

  const saveTab = useCallback(async (target: FileTab, overrideText?: string): Promise<string | null> => {
    const latest = tabsRef.current.find((item) => item.id === target.id) ?? target;
    const data = latest.data;
    const text = overrideText ?? latest.draft ?? latest.text;
    if (!data || text == null || data.truncated) return t("文件无法保存");
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > limits.edit) return t("内容超过编辑上限 {{size}}", { size: byteSize(limits.edit) });
    try {
      const answer = await fsRequest<Partial<FileRead>>(mesh, latest.file.peerId, "write", {
        path: latest.file.path, content: text, expectedModifiedAt: data.modifiedAt, expectedRevision: data.revision,
      });
      setTabs((current) => current.map((item) => item.id === latest.id
        ? { ...item, text, draft: undefined, data: { ...data, ...answer, size: answer.size ?? bytes } }
        : item));
      const owner = peerById(peers, latest.file.peerId);
      const parent = parentPath(latest.file.path, separator(owner, latest.file.path));
      void refresh([parent], latest.file.peerId);
      return null;
    } catch (failure) {
      return errorMessage(failure);
    }
  }, [limits.edit, mesh, peers, refresh, t]);

  function closeTabs(ids: string[], force = false) {
    if (!ids.length) return;
    const idSet = new Set(ids);
    const snapshot = tabsRef.current;
    const toClose = snapshot.filter((item) => idSet.has(item.id));
    if (!toClose.length) return;
    const dirty = force ? [] : toClose.filter((item) => item.draft !== undefined);
    const cleanIds = new Set(toClose.filter((item) => force || item.draft === undefined).map((item) => item.id));
    if (cleanIds.size) {
      setTabs((current) => current.filter((item) => !cleanIds.has(item.id)));
      const currentActiveId = tab?.id ?? activeTab;
      if (cleanIds.has(currentActiveId)) {
        const closedActive = toClose.find((item) => item.id === currentActiveId);
        const ownerId = closedActive?.file.peerId ?? activePeer;
        const remainingForPeer = snapshot.filter((item) => !cleanIds.has(item.id) && item.file.peerId === ownerId);
        const next = remainingForPeer.at(-1);
        setActiveTab(next?.id ?? "");
        if (!next) setPane("browse");
      }
    }
    if (dirty.length) {
      setAskCloseQueue((queue) => {
        const existing = new Set(queue.map((item) => item.id));
        const added = dirty.filter((item) => !existing.has(item.id));
        return added.length ? [...queue, ...added] : queue;
      });
    }
  }

  function closeTab(id: string, force = false) {
    closeTabs([id], force);
  }

  function tabMenu(item: FileTab): ContextMenuItem[] {
    const sibs = tabs.filter((entry) => entry.file.peerId === item.file.peerId);
    const idx = sibs.indexOf(item);
    return [
      { key: "close", label: t("关闭"), onClick: () => closeTabs([item.id]) },
      { key: "close-others", label: t("关闭其他标签"), onClick: () => closeTabs(sibs.filter((entry) => entry.id !== item.id).map((entry) => entry.id)) },
      { key: "close-left", label: t("关闭左侧标签"), disabled: idx <= 0, onClick: () => closeTabs(sibs.slice(0, idx).map((entry) => entry.id)) },
      { key: "close-right", label: t("关闭右侧标签"), disabled: idx >= sibs.length - 1, onClick: () => closeTabs(sibs.slice(idx + 1).map((entry) => entry.id)) },
    ];
  }

  function selectEntry(entry: FileEntry, checked: boolean) {
    if (!peer) return;
    const path = joinPath(cwd, entry.name, sep);
    setAnchor(path);
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(path); else next.delete(path);
      return next;
    });
  }

  function toggleAll() {
    if (!filtered.length) return;
    clipFocus.current = true;
    setSelected((current) =>
      filtered.every((entry) => current.has(joinPath(cwd, entry.name, sep)))
        ? new Set()
        : new Set(filtered.map((entry) => joinPath(cwd, entry.name, sep))),
    );
  }

  function selectedFiles(): FileRef[] {
    if (!peer) return [];
    return filtered.filter((entry) => selected.has(joinPath(cwd, entry.name, sep))).map((entry) => ({ ...entry, peerId: peer.serverId, path: joinPath(cwd, entry.name, sep) }));
  }

  function isCutPath(peerId: string, path: string) {
    const owner = peerById(peers, peerId);
    return !!owner && clipboard?.mode === "cut" && clipboard.peerId === peerId
      && clipboard.items.some((item) => samePath(item.path, path, separator(owner, path)));
  }

  function addTransfer(row: TransferRow) {
    transferMeta.current.set(row.id, { label: row.label, status: row.status });
    void maybeAskTransferNotify().then(setNotifyPermission);
    setTransfers((current) => {
      const next = [row, ...current];
      let inactiveCount = 0;
      const kept: TransferRow[] = [];
      for (const item of next) {
        if (item.status === "active") kept.push(item);
        else if (inactiveCount < 12) { inactiveCount += 1; kept.push(item); }
        else {
          transferMeta.current.delete(item.id);
          pendingTransfers.current.delete(item.id);
          retryActions.current.delete(item.id);
          cancelActions.current.delete(item.id);
          uploads.current.delete(item.id);
        }
      }
      return kept;
    });
  }
  function clearFinishedTransfers() {
    setTransfers((current) => {
      const kept: TransferRow[] = [];
      for (const row of current) {
        if (row.status === "active") kept.push(row);
        else {
          transferMeta.current.delete(row.id);
          pendingTransfers.current.delete(row.id);
          retryActions.current.delete(row.id);
          cancelActions.current.delete(row.id);
          uploads.current.delete(row.id);
        }
      }
      return kept;
    });
  }
  // 传输记录显示「源 → 操作 → 目标」：源带设备与完整路径，多项显示首项+等 N 项，title 列全部
  function peerAtLabel(peerId: string) { const owner = peerById(peers, peerId); return owner ? `@${owner.atName}` : peerId; }
  function itemsLabel(peerId: string, items: FileRef[]) {
    const first = items[0];
    if (!first) return peerAtLabel(peerId);
    const head = `${peerAtLabel(peerId)} ${first.path}`;
    return items.length > 1 ? t("{{name}} 等 {{count}} 项", { name: head, count: items.length }) : head;
  }
  function itemsTitle(peerId: string, items: FileRef[]) {
    return items.map((item) => `${peerAtLabel(peerId)} ${item.path}`).join("\n");
  }
  function updateTransfer(id: string, changes: Partial<TransferRow>) {
    const meta = transferMeta.current.get(id);
    if (meta && changes.status && changes.status !== meta.status) {
      if (document.hidden || !activeRef.current) {
        if (changes.status === "done") notifyTransfer(t("传输完成"), meta.label);
        else if (changes.status === "error") notifyTransfer(t("传输失败"), changes.detail ? `${meta.label}\n${changes.detail}` : meta.label);
      }
      meta.status = changes.status;
    }
    if (!activeRef.current) {
      pendingTransfers.current.set(id, { ...pendingTransfers.current.get(id), ...changes });
      return;
    }
    setTransfers((current) => current.map((row) => row.id === id ? { ...row, ...changes } : row));
  }

  async function download(file: FileRef): Promise<"done" | "cancelled" | "error"> {
    if (file.size !== undefined && file.size > limits.stream) {
      setError(t("文件超过 {{size}} 的流式下载上限", { size: byteSize(limits.stream) }));
      return "error";
    }
    const id = `dl-${crypto.randomUUID()}`;
    const controller = new AbortController();
    cancelActions.current.set(id, () => controller.abort());
    addTransfer({ id, label: `${peerAtLabel(file.peerId)} ${file.path} → ${t("下载")} → ${t("本机")}`, kind: "download", done: 0, total: file.size ?? 0, status: "active" });
    try {
      const output = await readStream(mesh, file, limits.stream, {
        signal: controller.signal,
        progress: (bytes, size) => updateTransfer(id, { done: bytes, total: size }),
      });
      saveBlob(output.blob, output.name, output.dispose);
      updateTransfer(id, { status: "done", done: output.blob.size, total: output.blob.size });
      return "done";
    } catch (failure) {
      if (controller.signal.aborted) {
        updateTransfer(id, { status: "cancelled", detail: t("已取消") });
        return "cancelled";
      }
      updateTransfer(id, { status: "error", detail: errorMessage(failure) });
      setError(errorMessage(failure));
      return "error";
    } finally {
      cancelActions.current.delete(id);
    }
  }

  async function downloadMany(files: FileRef[]) {
    for (const file of files) {
      const outcome = await download(file);
      if (outcome === "cancelled") break;
    }
  }

  async function upload(files: FileList | File[], targetPeer = peer, targetDir = cwd) {
    if (!targetPeer || !targetDir) return;
    const list = Array.from(files);
    if (!list.length) return;
    setError(""); setMessage(""); setActiveUploads((n) => n + 1);
    const opId = `u-${crypto.randomUUID()}`;
    try {
      for (const file of list) {
        if (file.size > limits.upload) { setError(t("{{name}} 超过上传上限 {{size}}", { name: file.name, size: byteSize(limits.upload) })); continue; }
        const id = `up-${crypto.randomUUID()}`;
        addTransfer({ id, label: `${file.name} → ${t("上传")} → ${peerAtLabel(targetPeer.serverId)} ${targetDir}`, kind: "upload", done: 0, total: file.size, status: "active", retry: { file, opId, peerId: targetPeer.serverId, directory: targetDir } });
        const controller = new AbortController();
        uploads.current.set(id, controller);
        try {
          const answer = await uploadFile(mesh, file, [targetPeer.serverId], {
            destination: { destDirs: { [targetPeer.serverId]: targetDir } },
            idemKeys: { [targetPeer.serverId]: uploadKey(opId, targetPeer.serverId, file, targetDir) },
            progress: (sent) => updateTransfer(id, { done: sent }),
            signal: controller.signal,
          });
          const result = answer[targetPeer.serverId];
          if (result.status === "done") updateTransfer(id, { status: "done", done: file.size });
          else throw new Error(result.error || t("上传未完成"));
        } catch (failure) {
          if (controller.signal.aborted) updateTransfer(id, { status: "cancelled", detail: t("已取消") });
          else { updateTransfer(id, { status: "error", detail: errorMessage(failure) }); setError(errorMessage(failure)); }
        } finally { uploads.current.delete(id); }
      }
      await refresh([targetDir], targetPeer.serverId);
    } finally {
      setActiveUploads((n) => Math.max(0, n - 1));
    }
  }

  async function retryUpload(row: TransferRow) {
    if (!row.retry) return;
    const { file, opId, peerId, directory } = row.retry;
    updateTransfer(row.id, { status: "active", done: 0, detail: t("重新上传中…") });
    const controller = new AbortController();
    uploads.current.set(row.id, controller);
    try {
      const answer = await uploadFile(mesh, file, [peerId], {
        destination: { destDirs: { [peerId]: directory } },
        idemKeys: { [peerId]: uploadKey(opId, peerId, file, directory) },
        progress: (sent) => updateTransfer(row.id, { done: sent }),
        signal: controller.signal,
      });
      const result = answer[peerId];
      if (result.status === "done") updateTransfer(row.id, { status: "done", done: file.size, detail: "" });
      else throw new Error(result.error || t("上传未完成"));
    } catch (failure) {
      if (controller.signal.aborted) updateTransfer(row.id, { status: "cancelled", detail: t("已取消") });
      else { updateTransfer(row.id, { status: "error", detail: errorMessage(failure) }); setError(errorMessage(failure)); }
    } finally { uploads.current.delete(row.id); void refresh([directory], peerId); }
  }

  function cancelUpload(row: TransferRow) {
    const controller = uploads.current.get(row.id);
    if (!controller) return;
    controller.abort();
    updateTransfer(row.id, { status: "cancelled", detail: t("已取消") });
  }

  async function createEntry(name: string) {
    if (!nameAction) return;
    if (nameAction.kind === "rename" && nameAction.target) {
      const target = nameAction.target;
      const result = await fsRequest<{ path: string }>(mesh, nameAction.peer.serverId, "rename", { path: target.path, name });
      const targetSep = separator(nameAction.peer, target.path);
      const newPath = result.path || joinPath(nameAction.directory, name, targetSep);
      setTabs((current) => current.map((item) => {
        const itemSep = separator(nameAction.peer, item.file.path);
        if (item.file.peerId !== nameAction.peer.serverId || !within(item.file.path, target.path, itemSep)) return item;
        const updatedPath = newPath + item.file.path.slice(target.path.length);
        return { ...item, file: { ...item.file, path: updatedPath, name: baseName(updatedPath, itemSep) } };
      }));
      await refresh([nameAction.directory], nameAction.peer.serverId);
    } else {
      await fsRequest<{ path: string }>(mesh, nameAction.peer.serverId, "create", {
        parentPath: nameAction.directory, name, kind: nameAction.kind === "new-dir" ? "directory" : "file",
      });
      await refresh([nameAction.directory], nameAction.peer.serverId);
      setMessage(nameAction.kind === "new-dir" ? uiMessage("文件夹已创建") : uiMessage("文件已创建"));
    }
  }

  async function remove(action: DeleteAction) {
    const id = `del-${crypto.randomUUID()}`;
    const controller = new AbortController();
    cancelActions.current.set(id, () => controller.abort());
    addTransfer({ id, label: `${itemsLabel(action.peer.serverId, action.items)} → ${t("删除")}`, title: itemsTitle(action.peer.serverId, action.items), kind: "delete", done: 0, total: action.items.length, status: "active" });
    // 非阻塞删除（用户 2026-12-29）：确认后弹窗立即关，后台删除；
    // 列表乐观移除，进度/完成走悬浮 Toast 与传输抽屉，失败 refresh 恢复。
    evictEntries(action.peer.serverId, action.items.map((item) => item.path));
    if (action.peer.serverId === activePeer) setSelected(new Set());
    setMessage(uiMessage("正在后台删除 {{count}} 项…", { count: action.items.length }));
    let done = 0;
    const failed: FileRef[] = [];
    let lastFailure = "";
    const directoriesToRefresh = new Set<string>(action.peer.serverId === activePeer && cwd ? [cwd] : []);
    for (const file of action.items) {
      if (controller.signal.aborted) break;
      try {
        await fsRequest(mesh, action.peer.serverId, "delete", { path: file.path, idemKey: `file-delete:${crypto.randomUUID()}` }, { timeout: 120000, signal: controller.signal });
        done += 1;
        const parent = parentPath(file.path, separator(action.peer, file.path));
        directoriesToRefresh.add(parent);
        setTabs((current) => current.filter((item) => !(item.file.peerId === action.peer.serverId && within(item.file.path, file.path, separator(action.peer, item.file.path)))));
      } catch (failure) {
        if (!controller.signal.aborted) { failed.push(file); lastFailure = errorMessage(failure); }
      }
      updateTransfer(id, { done });
    }
    cancelActions.current.delete(id);
    if (controller.signal.aborted) updateTransfer(id, { status: "cancelled", detail: t("已取消，未删除项保留") });
    else if (failed.length) {
      retryActions.current.set(id, () => { retryActions.current.delete(id); void remove({ peer: action.peer, items: failed }); });
      const summary = t("{{count}} 项删除失败", { count: failed.length });
      updateTransfer(id, { status: "error", detail: lastFailure ? `${summary}（${lastFailure}）` : summary });
      setError(t("{{count}} 项删除失败，可在右上角「传输与操作」中重试", { count: failed.length }));
    } else if (done === action.items.length) { updateTransfer(id, { status: "done" }); setMessage(uiMessage("已删除 {{count}} 项", { count: done })); }
    if (action.peer.serverId === activePeer) setSelected(new Set());
    await refresh([...directoriesToRefresh], action.peer.serverId);
    if (action.peer.serverId === activePeer) {
      const parent = parentPath(action.items[0]?.path ?? cwd, separator(action.peer, action.items[0]?.path ?? cwd));
      if (action.items.some((file) => within(cwd, file.path, separator(action.peer, file.path)))) setCwd(parent);
    }
  }

  async function duplicate(file: FileRef) {
    setBusy(`duplicate-${file.path}`);
    try { await fsRequest(mesh, file.peerId, "duplicate", { path: file.path }, { timeout: 4200000 }); await refresh([parentPath(file.path, separator(peerById(peers, file.peerId), file.path))], file.peerId); setMessage(uiMessage("副本已创建")); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(""); }
  }

  function beginDestination(mode: DestinationMode, items: FileRef[], cross = false, sourcePeerId?: string) {
    const sourceId = sourcePeerId ?? peer?.serverId;
    if (!sourceId || !items.length) return;
    setPending({ mode, items, sourcePeer: sourceId, cross });
  }

  async function samePeerMove(target: string, mode: DestinationMode, items: FileRef[], owner?: Peer) {
    const targetPeer = owner ?? peer;
    if (!targetPeer) return false;
    setError(""); setMessage("");
    const work = mode === "cut"
      ? items.filter((file) => !sameLocation(target, file, separator(targetPeer, file.path)))
      : items;
    if (!work.length) return true;
    setBusy("transfer");
    const id = `same-${crypto.randomUUID()}`;
    const controller = new AbortController();
    cancelActions.current.set(id, () => controller.abort());
    addTransfer({ id, label: `${itemsLabel(targetPeer.serverId, work)} → ${mode === "cut" ? t("移动") : t("复制")} → ${peerAtLabel(targetPeer.serverId)} ${target}`, title: itemsTitle(targetPeer.serverId, work), kind: "copy", done: 0, total: work.length, status: "active" });
    let done = 0;
    const failed: FileRef[] = [];
    let lastFailure = "";
    for (const file of work) {
      if (controller.signal.aborted) break;
      try {
        const fileSep = separator(targetPeer, file.path);
        if (within(target, file.path, fileSep) && !samePath(target, file.path, fileSep)) throw new Error(t("不能复制或移动到自身或其子目录"));
        const res = await fsRequest<{ path?: string }>(mesh, targetPeer.serverId, mode === "cut" ? "moveto" : "copyto", { path: file.path, destDir: target }, { timeout: 4200000, signal: controller.signal });
        if (mode === "cut") {
          const movedPath = res?.path || joinPath(target, baseName(file.path, fileSep), fileSep);
          setTabs((current) => current.map((item) => {
            const itemSep = separator(targetPeer, item.file.path);
            if (item.file.peerId !== targetPeer.serverId || !within(item.file.path, file.path, itemSep)) return item;
            const updatedPath = movedPath + item.file.path.slice(file.path.length);
            return { ...item, file: { ...item.file, path: updatedPath, name: baseName(updatedPath, itemSep) } };
          }));
        }
        done += 1; updateTransfer(id, { done });
      } catch (failure) {
        if (!controller.signal.aborted) { failed.push(file); lastFailure = errorMessage(failure); }
      }
    }
    cancelActions.current.delete(id);
    if (controller.signal.aborted) updateTransfer(id, { status: "cancelled", detail: t("已取消") });
    else if (failed.length) {
      retryActions.current.set(id, () => { retryActions.current.delete(id); void samePeerMove(target, mode, failed, targetPeer); });
      updateTransfer(id, { status: "error", detail: lastFailure || t("{{count}} 项失败", { count: failed.length }) });
      setError(t("{{count}} 项{{action}}失败，可在右上角「传输与操作」中重试", { count: failed.length, action: mode === "cut" ? t("移动") : t("复制") }));
    } else if (done === work.length) { updateTransfer(id, { status: "done" }); setMessage(mode === "cut" ? uiMessage("移动完成") : uiMessage("复制完成")); }
    setBusy("");
    const parents = work.map((file) => parentPath(file.path, separator(targetPeer, file.path)));
    await refresh([...new Set([...(targetPeer.serverId === activePeer ? [cwd] : []), target, ...parents])], targetPeer.serverId);
    return !controller.signal.aborted && !failed.length && done === work.length;
  }

  async function crossCopy(targets: CrossTarget[], mode: DestinationMode, sourcePeerId: string, items: FileRef[], pairs?: { target: CrossTarget; item: FileRef }[]) {
    const source = peerById(peers, sourcePeerId);
    if (!source) return;
    const workPairs = pairs ?? targets.flatMap((target) => items.map((item) => ({ target, item })));
    if (!workPairs.length) return;
    setBusy("transfer"); setError(""); setMessage("");
    const id = `x-${crypto.randomUUID()}`;
    const total = workPairs.length;
    const uniqueTargets = [...new Map(workPairs.map((pair) => [`${pair.target.peerId}:${pair.target.path}`, pair.target])).values()];
    const uniqueItems = [...new Map(workPairs.map((pair) => [pair.item.path, pair.item])).values()];
    addTransfer({
      id,
      label: `${itemsLabel(sourcePeerId, uniqueItems)} → ${mode === "cut" ? t("移动") : t("复制")} → ${uniqueTargets.map((target) => `${peerAtLabel(target.peerId)} ${target.path}`).join(", ")}`,
      title: itemsTitle(sourcePeerId, uniqueItems),
      kind: "copy",
      done: 0,
      total,
      status: "active",
    });
    let done = 0;
    const failedPairs: { target: CrossTarget; item: FileRef }[] = [];
    let lastFailure = "";
    const expectedByItem = new Map<string, number>();
    for (const pair of workPairs) expectedByItem.set(pair.item.path, (expectedByItem.get(pair.item.path) ?? 0) + 1);
    const itemSuccess = new Map<string, number>();
    const itemNoop = new Set<string>();
    const controller = new AbortController();
    cancelActions.current.set(id, () => controller.abort());
    for (const { target, item } of workPairs) {
      if (controller.signal.aborted) break;
      const targetPeer = peerById(peers, target.peerId);
      if (!targetPeer) {
        failedPairs.push({ target, item });
        lastFailure = t("找不到目标设备");
        done += 1; updateTransfer(id, { done });
        continue;
      }
      try {
        const itemSep = separator(targetPeer, item.path);
        if (source.serverId === targetPeer.serverId && sameLocation(target.path, item, itemSep)) {
          itemNoop.add(item.path);
          itemSuccess.set(item.path, (itemSuccess.get(item.path) ?? 0) + 1);
          done += 1; updateTransfer(id, { done });
          continue;
        }
        const direct = !!(source.cloud?.enabled && targetPeer.cloud?.enabled);
        if (direct) {
          await fsRequest(mesh, target.peerId, "xcopy", {
            srcPeerId: source.serverId, path: item.path, destDir: target.path,
            verifySha: mode === "cut",
            idemKey: `file-xcopy:${id}:${target.peerId}:${item.path}`,
          }, { timeout: 4200000, cancellable: true, signal: controller.signal, progress: (text) => updateTransfer(id, { detail: text }) });
        } else {
          if (mode === "cut" || item.kind === "directory") throw new Error(t("跨设备剪切与目录复制要求两端启用云端直连"));
          const root = source.fsRoot;
          if (!root) throw new Error(t("源设备未上报传输根目录，无法使用旧通道"));
          const relative = relativePath(item.path, root, separator(source, item.path));
          if (!relative) throw new Error(t("旧通道仅支持源设备传输根目录下的文件"));
          await legacyCopy(mesh, item, relative, target.peerId, {
            signal: controller.signal,
            progress: (bytes) => {
              const num = Number(bytes);
              updateTransfer(id, { detail: Number.isFinite(num) && num > 0 ? byteSize(num) : bytes });
            },
          });
        }
        itemSuccess.set(item.path, (itemSuccess.get(item.path) ?? 0) + 1);
      } catch (failure) {
        if (!controller.signal.aborted) {
          failedPairs.push({ target, item });
          lastFailure = errorMessage(failure);
        }
      }
      done += 1; updateTransfer(id, { done });
    }
    const cutFailures: string[] = [];
    let deleted = 0;
    if (mode === "cut" && !controller.signal.aborted) {
      for (const item of uniqueItems) {
        if ((itemSuccess.get(item.path) ?? 0) !== (expectedByItem.get(item.path) ?? 0)) continue;
        if (itemNoop.has(item.path)) continue;
        try {
          await fsRequest(mesh, source.serverId, "delete", { path: item.path, idemKey: `file-cut:${id}:${item.path}` }, { timeout: 120000 });
          deleted += 1;
          setTabs((current) => current.filter((tabItem) => !(tabItem.file.peerId === source.serverId && within(tabItem.file.path, item.path, separator(source, tabItem.file.path)))));
        } catch (failure) {
          cutFailures.push(item.path);
          setError(t("目标写入完成，但删除源文件失败：{{path}}（{{error}}）", { path: item.path, error: errorMessage(failure) }));
        }
      }
      if (!cutFailures.length && !failedPairs.length) setClipboard(null);
      else if (cutFailures.length && !failedPairs.length) {
        updateTransfer(id, { status: "error", detail: t("已写入 {{count}} 项；{{kept}} 项源文件保留", { count: uniqueItems.length, kept: uniqueItems.length - deleted }) });
      }
    }
    if (done === total && !failedPairs.length && !cutFailures.length && !controller.signal.aborted) {
      updateTransfer(id, { status: "done" });
      setMessage(mode === "cut" ? uiMessage("跨设备剪切完成") : uiMessage("跨设备复制完成"));
    }
    cancelActions.current.delete(id);
    if (controller.signal.aborted) {
      updateTransfer(id, { status: "cancelled", detail: t("已取消，已完成项保留") });
    } else if (failedPairs.length) {
      const retryTargets = [...new Map(failedPairs.map((pair) => [`${pair.target.peerId}:${pair.target.path}`, pair.target])).values()];
      const retryItems = [...new Map(failedPairs.map((pair) => [pair.item.path, pair.item])).values()];
      retryActions.current.set(id, () => {
        retryActions.current.delete(id);
        void crossCopy(retryTargets, mode, sourcePeerId, retryItems, failedPairs);
      });
      const summary = cutFailures.length
        ? t("{{count}} 项复制失败，{{kept}} 项源文件保留，可重试", { count: failedPairs.length, kept: cutFailures.length })
        : t("{{count}} 项复制失败，可重试", { count: failedPairs.length });
      updateTransfer(id, { status: "error", detail: lastFailure ? `${summary}（${lastFailure}）` : summary });
      setError(t("{{count}} 项跨设备复制失败，可在右上角「传输与操作」中重试", { count: failedPairs.length }));
    }
    setBusy("");
    await Promise.all(uniqueTargets.map((target) => refresh([target.path], target.peerId)));
    if (mode === "cut") await refresh(uniqueItems.map((item) => parentPath(item.path, separator(source, item.path))), sourcePeerId);
  }

  function paste(targetDir?: string, cross = false) {
    if (!clipboard || !peer) return;
    if (!cross && clipboard.peerId === peer.serverId) {
      // 与 classic 一致：同设备粘贴立即执行，不弹目标确认框；剪切粘贴成功后清剪贴板
      const clip = clipboard;
      void samePeerMove(targetDir || cwd, clip.mode, clip.items).then((ok) => { if (ok && clip.mode === "cut") setClipboard((current) => current === clip ? null : current); });
      return;
    }
    const target = clipboard.peerId === peer.serverId && cross ? undefined : { peerId: peer.serverId, path: targetDir || cwd };
    setPending({ mode: clipboard.mode, items: clipboard.items, sourcePeer: clipboard.peerId, target, cross: cross || clipboard.peerId !== peer.serverId });
  }

  function pasteInto(owner: Peer, targetDir: string) {
    if (!clipboard) return;
    if (clipboard.peerId === owner.serverId) {
      const clip = clipboard;
      void samePeerMove(targetDir, clip.mode, clip.items, owner).then((ok) => { if (ok && clip.mode === "cut") setClipboard((current) => current === clip ? null : current); });
      return;
    }
    setPending({ mode: clipboard.mode, items: clipboard.items, sourcePeer: clipboard.peerId, target: { peerId: owner.serverId, path: targetDir }, cross: true });
  }

  function dropTarget(event: DragEvent, targetPeer: Peer, targetDir: string) {
    event.preventDefault(); event.stopPropagation(); setDragOver(false);
    if (event.dataTransfer.files.length) {
      if (!targetPeer.online) { setError(t("@{{name}} 当前离线", { name: targetPeer.atName })); return; }
      void upload(event.dataTransfer.files, targetPeer, targetDir);
      return;
    }
    const item = dragItem.current;
    dragItem.current = undefined;
    if (!item) return;
    if (!targetPeer.online) { setError(t("@{{name}} 当前离线", { name: targetPeer.atName })); return; }
    if (item.peerId === targetPeer.serverId) { void samePeerMove(targetDir, "cut", [item], targetPeer); return; }
    setPending({ mode: "copy", items: [item], sourcePeer: item.peerId, target: { peerId: targetPeer.serverId, path: targetDir }, cross: true });
  }

  // —— classic 还原：路径补全 / 上下文菜单 / 排序 / 目录树拖宽 / 快捷键 ——
  const pathSplitAt = Math.max(pathText.lastIndexOf("/"), pathText.lastIndexOf("\\"));
  const pathParent = pathSplitAt >= 0 ? normalizePath(pathText.slice(0, pathSplitAt + 1), sep) : "";
  const pathPrefix = pathSplitAt >= 0 ? pathText.slice(pathSplitAt + 1) : pathText;
  const suggestions = pathFocus && suggestOpen && pathParent && peer
    ? (cache[directoryKey(peer.serverId, pathParent)]?.entries ?? []).filter((entry) => entry.name.toLowerCase().startsWith(pathPrefix.toLowerCase())).slice(0, 8)
    : [];

  function pickSuggestion(entry: FileEntry) {
    if (!peer) return;
    const path = joinPath(pathParent, entry.name, sep);
    setSuggestIndex(-1);
    if (isDirectory(entry)) { setPathText(path + sep); void load(peer.serverId, path).catch(() => undefined); }
    else setPathText(path);
  }

  function commitPath() {
    if (!peer) return;
    const raw = pathText.trim();
    setSuggestOpen(false);
    if (!raw) return;
    if (!isAbsolutePath(raw, peer)) { setError(t("请输入目标设备上的绝对目录")); return; }
    const pathSep = separator(peer, raw);
    const typed = normalizePath(raw, pathSep);
    const parent = parentPath(typed, pathSep);
    const name = baseName(typed, pathSep);
    const hit = (cache[directoryKey(peer.serverId, parent)]?.entries ?? []).find((entry) => entry.name === name);
    if (hit && !isDirectory(hit)) { browse(parent); setAnchor(typed); void openFile({ ...hit, peerId: peer.serverId, path: typed }); return; }
    browse(typed);
  }

  function rowMenuItems(entry: FileEntry): ContextMenuItem[] {
    if (!peer) return [];
    const path = joinPath(cwd, entry.name, sep);
    const ref: FileRef = { ...entry, peerId: peer.serverId, path };
    const dir = isDirectory(entry);
    const targetDir = dir ? path : cwd;
    const inSelection = selected.has(path) && checkedItems.length > 1;
    const targets = inSelection ? selectedFiles() : [ref];
    return [
      { key: "open", label: dir ? t("打开") : t("预览"), onClick: () => openEntry(entry) },
      ...(!dir ? [
        { key: "edit", label: t("编辑"), disabled: (entry.size ?? 0) > limits.edit, onClick: () => void openFile(ref, "edit") },
        { key: "download", label: t("下载"), onClick: () => void download(ref) },
      ] as ContextMenuItem[] : []),
      { key: "new-file", label: t("新建文件"), onClick: () => setNameAction({ kind: "new-file", peer, directory: targetDir }) },
      { key: "new-dir", label: t("新建文件夹"), onClick: () => setNameAction({ kind: "new-dir", peer, directory: targetDir }) },
      { key: "rename", label: t("重命名"), onClick: () => setNameAction({ kind: "rename", peer, directory: parentPath(path, sep), target: ref }) },
      { key: "duplicate", label: t("创建副本"), onClick: () => void duplicate(ref) },
      { key: "copy", label: inSelection ? t("复制 {{count}} 项", { count: targets.length }) : t("复制"), onClick: () => { clipSet("copy", peer.serverId, targets, cwd); setMessage(uiMessage("已复制 {{count}} 项到剪贴板", { count: targets.length })); } },
      { key: "cut", label: inSelection ? t("剪切 {{count}} 项", { count: targets.length }) : t("剪切"), onClick: () => { clipSet("cut", peer.serverId, targets, cwd); setMessage(uiMessage("已剪切 {{count}} 项到剪贴板", { count: targets.length })); } },
      { key: "paste", label: t("粘贴到此处"), disabled: !clipboard, onClick: () => paste(targetDir) },
      ...(dir ? [{ key: "terminal", label: t("在此目录打开终端"), onClick: () => navigate(`/terminal?peer=${encodeURIComponent(peer.serverId)}&cwd=${encodeURIComponent(path)}`) }] as ContextMenuItem[] : []),
      { key: "cross", label: t("复制到其他设备…"), disabled: peers.length < 2, onClick: () => beginDestination("copy", targets, true) },
      { key: "delete", label: inSelection ? t("删除 {{count}} 项", { count: targets.length }) : t("删除"), danger: true, onClick: () => setDeleting({ peer, items: targets }) },
    ];
  }

  function rowMenu(entry: FileEntry) {
    showContextMenu(rowMenuItems(entry));
  }

  function toggleSort(key: "name" | "size" | "modifiedAt") {
    setSort((current) => current.key === key ? { key, dir: current.dir === 1 ? -1 : 1 } : { key, dir: 1 });
  }

  function startTreeResize(event: ReactPointerEvent) {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = treeWidth;
    const move = (moveEvent: PointerEvent) => setTreeWidth(Math.min(560, Math.max(180, startWidth + moveEvent.clientX - startX)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setTreeWidth((width) => { try { localStorage.setItem("paseoterm.fm.treeWidth", String(width)); } catch {} return width; });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  keyHandler.current = (event: KeyboardEvent) => {
    if (!peer || nameAction || deleting || pending || keysHelp || askClose || transfersOpen) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input:not([type='checkbox']), textarea, select, [contenteditable]")) return;
    const mod = event.ctrlKey || event.metaKey;
    // 无实际选中/anchor 时不兜底首项：Ctrl+C/X、Enter、Delete 都不能凭空作用于第一项
    const anchorPath = anchor;
    const anchorEntry = entries.find((entry) => joinPath(cwd, entry.name, sep) === anchorPath);
    if (mod && ["x", "c", "v"].includes(event.key.toLowerCase())) {
      const key = event.key.toLowerCase();
      const inFileArea = clipFocus.current || !!target?.closest(".files-main-pane, .files-tree-pane");
      if (key === "v") {
        if (!inFileArea || !clipboard) return;
        event.preventDefault(); paste(cwd); return;
      }
      if (!clipFocus.current && !selected.size) return;
      if (key === "c" && window.getSelection()?.toString()) return;
      const items = selected.size ? selectedFiles() : anchorEntry ? [{ ...anchorEntry, peerId: peer.serverId, path: anchorPath }] : [];
      if (!items.length) return;
      event.preventDefault();
      const cut = key === "x";
      clipSet(cut ? "cut" : "copy", peer.serverId, items, cwd);
      setMessage(cut ? uiMessage("已剪切 {{count}} 项到剪贴板", { count: items.length }) : uiMessage("已复制 {{count}} 项到剪贴板", { count: items.length }));
      return;
    }
    if (!mod && !event.altKey && (event.key === "g" || event.key === "G")) { gPending.current = Date.now(); return; }
    if (!mod && !event.altKey && Date.now() - gPending.current < 1500 && ["t", "l", "p", "f"].includes(event.key.toLowerCase())) {
      const chord = event.key.toLowerCase();
      gPending.current = 0;
      event.preventDefault();
      if (chord === "t") { toggleTreePane(); return; }
      if (chord === "l") { toggleCenterPane(); return; }
      if (chord === "p") { toggleViewerPane(); return; }
      const panes = [
        ...(!treeHidden ? [treePaneRef] : []),
        ...(!centerHidden ? [listPaneRef] : []),
        ...(!viewerHidden && peerTabs.length ? [previewPaneRef] : []),
      ];
      if (panes.length) {
        const current = panes.findIndex((ref) => ref.current?.contains(document.activeElement));
        panes[(current + 1) % panes.length].current?.focus();
      }
      return;
    }
    if (!mod && !event.altKey && event.key === "?") { setKeysHelp(true); return; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const idx = filtered.findIndex((entry) => joinPath(cwd, entry.name, sep) === anchorPath);
      const next = idx < 0
        ? filtered[event.key === "ArrowDown" ? 0 : filtered.length - 1]
        : filtered[Math.min(filtered.length - 1, Math.max(0, idx + (event.key === "ArrowDown" ? 1 : -1)))];
      if (next) {
        const path = joinPath(cwd, next.name, sep);
        clipFocus.current = true;
        setAnchor(path);
        requestAnimationFrame(() => document.querySelector(`[data-fmpath="${CSS.escape(path)}"]`)?.scrollIntoView({ block: "nearest" }));
      }
      return;
    }
    if (event.key === "Delete") {
      const items = selected.size ? selectedFiles() : anchorEntry ? [{ ...anchorEntry, peerId: peer.serverId, path: anchorPath }] : [];
      if (items.length) setDeleting({ peer, items });
      return;
    }
    if (!anchorEntry) return;
    if (event.key === "Enter") { openEntry(anchorEntry); return; }
    if (event.key === "F2") { event.preventDefault(); setNameAction({ kind: "rename", peer, directory: parentPath(anchorPath, sep), target: { ...anchorEntry, peerId: peer.serverId, path: anchorPath } }); return; }
  };

  function treeMenu(nodePeer: Peer, path: string, meta: { isRoot: boolean; target: boolean; kind?: string }): ContextMenuItem[] {
    const sep = separator(nodePeer, path);
    if (meta.kind && meta.kind !== "directory") {
      const fileRef: FileRef = { name: baseName(path, sep), kind: "file", peerId: nodePeer.serverId, path };
      const parent = parentPath(path, sep);
      return [
        { key: "open", label: t("预览"), onClick: () => openTreeFile(nodePeer.serverId, path) },
        { key: "edit", label: t("编辑"), onClick: () => openTreeFile(nodePeer.serverId, path, "edit") },
        { key: "download", label: t("下载"), onClick: () => void download(fileRef) },
        { key: "rename", label: t("重命名"), onClick: () => setNameAction({ kind: "rename", peer: nodePeer, directory: parent, target: fileRef }) },
        { key: "duplicate", label: t("创建副本"), onClick: () => void duplicate(fileRef) },
        { key: "copy", label: t("复制"), onClick: () => { clipSet("copy", nodePeer.serverId, [fileRef], parent); setMessage(uiMessage("已复制 {{count}} 项到剪贴板", { count: 1 })); } },
        { key: "cut", label: t("剪切"), onClick: () => { clipSet("cut", nodePeer.serverId, [fileRef], parent); setMessage(uiMessage("已剪切 {{count}} 项到剪贴板", { count: 1 })); } },
        { key: "paste", label: t("粘贴到此处"), disabled: !clipboard, onClick: () => pasteInto(nodePeer, parent) },
        { key: "cross", label: t("复制到其他设备…"), disabled: peers.length < 2, onClick: () => beginDestination("copy", [fileRef], true, nodePeer.serverId) },
        { key: "delete", label: t("删除"), danger: true, onClick: () => setDeleting({ peer: nodePeer, items: [fileRef] }) },
      ];
    }
    const ref: FileRef = { name: baseName(path, sep), kind: "directory", peerId: nodePeer.serverId, path };
    return [
      { key: "open", label: t("打开"), onClick: () => browse(path, nodePeer.serverId) },
      { key: "new-file", label: t("在此新建文件"), onClick: () => setNameAction({ kind: "new-file", peer: nodePeer, directory: path }) },
      { key: "new-dir", label: t("在此新建文件夹"), onClick: () => setNameAction({ kind: "new-dir", peer: nodePeer, directory: path }) },
      { key: "duplicate", label: t("创建副本"), onClick: () => void duplicate(ref) },
      { key: "copy", label: t("复制"), onClick: () => { clipSet("copy", nodePeer.serverId, [ref], path); setMessage(uiMessage("已复制 {{count}} 项到剪贴板", { count: 1 })); } },
      { key: "cut", label: t("剪切"), onClick: () => { clipSet("cut", nodePeer.serverId, [ref], path); setMessage(uiMessage("已剪切 {{count}} 项到剪贴板", { count: 1 })); } },
      { key: "paste", label: t("粘贴到此处"), disabled: !clipboard, onClick: () => pasteInto(nodePeer, path) },
      { key: "copy-to", label: t("复制到…"), onClick: () => setPending({ mode: "copy", items: [ref], sourcePeer: nodePeer.serverId }) },
      { key: "cross", label: t("复制到其他设备…"), disabled: peers.length < 2, onClick: () => beginDestination("copy", [ref], true, nodePeer.serverId) },
      { key: "terminal", label: t("在此目录打开终端"), onClick: () => navigate(`/terminal?peer=${encodeURIComponent(nodePeer.serverId)}&cwd=${encodeURIComponent(path)}`) },
      ...(meta.isRoot ? [] : [{ key: "rename", label: t("重命名"), onClick: () => setNameAction({ kind: "rename", peer: nodePeer, directory: parentPath(path, sep), target: ref }) } as ContextMenuItem]),
      ...(meta.isRoot ? [] : [{ key: "delete", label: t("删除"), danger: true, onClick: () => setDeleting({ peer: nodePeer, items: [ref] }) } as ContextMenuItem]),
    ];
  }

  /* classic 显示逻辑：每台打开的机器一棵树、一个根（粘性根或 home） */
  const pageRoots = openTrees.flatMap((id) => {
    const item = peerById(peers, id);
    if (!item) return [];
    const root = id === activePeer && treeRoot ? treeRoot : treeRoots[id] || homes[id] || item.fsHome || "";
    return [{ peer: item, paths: root ? [root] : [] }];
  });
  if (!peers.length) return (
    <Flexbox gap={12} className="mesh-page-pad mesh-files-page">
      <PageHeading title={t("文件")} />
      <Text type="secondary" fontSize={14}>{t("暂无设备。在设置中添加设备后即可浏览文件。")}</Text>
    </Flexbox>
  );
  if (!peer) return (
    <Flexbox gap={12} className="mesh-page-pad mesh-files-page">
      <PageHeading title={t("文件")} />
      <Text type="secondary" fontSize={14} role="status">{t("正在准备文件工作台…")}</Text>
    </Flexbox>
  );

  const activeTransfers = transfers.filter((row) => row.status === "active").length;
  const closedPeers = peers.filter((item) => !openTrees.includes(item.serverId));
  const askCloseTab = askClose ? tabs.find((item) => item.id === askClose.id) ?? askClose : null;
  const samePeerSource = pending && !pending.cross ? (peerById(peers, pending.sourcePeer) ?? peer) : null;
  const samePeerHome = samePeerSource ? (homes[samePeerSource.serverId] || samePeerSource.fsHome || "") : "";
  const samePeerDir = samePeerSource
    ? (pending?.target?.path ?? (samePeerSource.serverId === activePeer ? cwd : (history[samePeerSource.serverId]?.stack[history[samePeerSource.serverId].index] || samePeerHome)))
    : "";
  const peerLabel = (item: Peer) => (
    <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "space-between", gap: 16, minWidth: "9rem" }}>
      <span>@{item.atName}</span>
      <PeerOnlineDot peer={item} />
    </span>
  );
  const notifyHelp = notifyPermission === "unsupported"
    ? t("当前浏览器不支持桌面通知")
    : notifyOn && notifyPermission === "denied"
      ? t("浏览器已拒绝通知，请在站点设置中允许")
      : "";
  return (
    <Flexbox gap={12} className="mesh-page-pad mesh-files-page">
      <PageHeading title={t("文件")}>
        <Flexbox horizontal align="center" gap={2}>
          <span style={{ position: "relative", display: "inline-flex" }}>
            <ActionIcon icon={ArrowRightLeft} size="small" className={activeTransfers ? "mesh-transfer-pulse" : undefined}
              title={activeTransfers ? t("传输与操作（{{count}} 项进行中）", { count: activeTransfers }) : t("传输与操作")}
              aria-label={t("传输与操作")} onClick={() => setTransfersOpen(true)} />
            {activeTransfers > 0 && (
              <span aria-hidden="true" style={{ position: "absolute", top: -4, insetInlineEnd: -4, minWidth: 16, height: 16, padding: "0 4px", borderRadius: 8, background: "var(--lobe-color-primary, #1677ff)", color: "#fff", fontSize: 10, lineHeight: "16px", textAlign: "center", pointerEvents: "none" }}>{activeTransfers}</span>
            )}
          </span>
          <ActionIcon icon={PanelLeft} size="small" title={treeHidden ? t("显示目录树") : t("隐藏目录树")} aria-label={t("目录树显隐")} aria-pressed={!treeHidden} style={{ opacity: treeHidden ? 0.45 : 1 }} onClick={toggleTreePane} />
          <ActionIcon icon={List} size="small" title={centerHidden ? t("显示文件列表") : t("隐藏文件列表")} aria-label={t("文件列表显隐")} aria-pressed={!centerHidden} style={{ opacity: centerHidden ? 0.45 : 1 }} onClick={toggleCenterPane} />
          <ActionIcon icon={PanelRight} size="small" title={viewerHidden ? t("显示预览") : t("隐藏预览")} aria-label={t("预览显隐")} aria-pressed={!viewerHidden} style={{ opacity: viewerHidden ? 0.45 : 1 }} onClick={toggleViewerPane} />
        </Flexbox>
      </PageHeading>
      <div className="files-layout" data-pane={pane} data-tree={treeHidden ? "hidden" : undefined} data-center={centerHidden ? "hidden" : undefined} data-viewer={viewerHidden ? "hidden" : undefined} data-haspreview={peerTabs.length ? "true" : undefined} style={{ "--fm-tree-w": `${treeWidth}px` } as CSSProperties}>
        {!treeHidden && (
        <div className={`files-tree-pane${treeFull ? " files-tree-full" : ""}`} ref={treePaneRef} tabIndex={-1} style={{ minWidth: 0, outline: "none" }}>
          <FileTree roots={pageRoots} cache={cache} selected={{ peerId: peer.serverId, path: cwd }} onOpen={(peerId, path) => browse(path, peerId)} load={load}
            headerActions={(
              <>
                {closedPeers.length > 0 ? (
                  <DropdownMenu placement="bottomRight" items={closedPeers.map((item) => ({
                    key: item.serverId, label: peerLabel(item),
                    onClick: () => keepTree(item.serverId),
                  }))}>
                    <ActionIcon icon={ListPlus} size="small" title={t("添加客户机目录树")} aria-label={t("添加客户机目录树")} />
                  </DropdownMenu>
                ) : (
                  <ActionIcon icon={ListPlus} size="small" disabled title={t("添加客户机目录树")} aria-label={t("添加客户机目录树")} />
                )}
                <ActionIcon icon={treeFull ? Minimize : Maximize} size="small" title={treeFull ? t("退出全屏目录树") : t("全屏目录树")} aria-label={treeFull ? t("退出全屏目录树") : t("全屏目录树")} onClick={() => setTreeFull((value) => !value)} />
                <ActionIcon icon={PanelLeftClose} size="small" title={t("隐藏目录树")} aria-label={t("隐藏目录树")} disabled={visiblePanesCount <= 1} onClick={toggleTreePane} />
              </>
            )}
            onOpenEntry={(peerId, path) => openTreeFile(peerId, path)}
            onRemoveTree={(peerId) => setOpenTrees((current) => current.filter((id) => id !== peerId))}
            menuFor={(nodePeer, path, meta) => treeMenu(nodePeer, path, meta)}
            isCut={isCutPath}
            onDragNode={(event, nodePeer, path, kind) => {
              const ref: FileRef = { name: baseName(path, separator(nodePeer, path)), kind: kind === "directory" ? "directory" : "file", peerId: nodePeer.serverId, path };
              dragItem.current = ref;
              event.dataTransfer.effectAllowed = "copyMove";
              event.dataTransfer.setData("application/x-mesh-file", JSON.stringify(ref));
            }}
            onDrop={(event, peerId, path) => { const target = peerById(peers, peerId); if (target) dropTarget(event, target, path); }} />
          <Flexbox horizontal gap={4} style={{ flexWrap: "wrap", marginTop: 8 }}>
            <Button htmlType="button" size="small" variant="outline" disabled={!home} onClick={() => browse(home)}>{t("主目录")}</Button>
          </Flexbox>
        </div>
        )}
        {!treeHidden && (
          <div className="fm-splitter" role="separator" tabIndex={0} aria-orientation="vertical" aria-label={t("目录树宽度")} aria-valuenow={treeWidth} aria-valuemin={180} aria-valuemax={560}
            title={t("拖动调整目录树宽度，双击恢复默认")}
            onPointerDown={startTreeResize}
            onKeyDown={(event) => {
              let next: number | null = null;
              if (event.key === "ArrowLeft") next = Math.max(180, treeWidth - 16);
              else if (event.key === "ArrowRight") next = Math.min(560, treeWidth + 16);
              else if (event.key === "Home") next = 180;
              else if (event.key === "End") next = 560;
              if (next === null) return;
              event.preventDefault();
              setTreeWidth(next);
              try { localStorage.setItem("paseoterm.fm.treeWidth", String(next)); } catch {}
            }}
            onDoubleClick={() => { setTreeWidth(256); try { localStorage.setItem("paseoterm.fm.treeWidth", "256"); } catch {} }} />
        )}
        <div className="files-main-pane" ref={listPaneRef} tabIndex={-1} style={{ minWidth: 0, outline: "none" }}>
          <Block className="files-browser" variant="outlined" padding={12}>
            <Flexbox className="files-browser-content" gap={12}>
              <Flexbox horizontal align="center" gap={4} style={{ flexWrap: "wrap" }}>
                <ActionIcon icon={ArrowLeft} title={t("后退")} aria-label={t("后退")} disabled={!currentHistory || currentHistory.index <= 0} onClick={() => historyMove(-1)} />
                <ActionIcon icon={ArrowRight} title={t("前进")} aria-label={t("前进")} disabled={!currentHistory || currentHistory.index >= currentHistory.stack.length - 1} onClick={() => historyMove(1)} />
                <Flexbox horizontal align="center" gap={2} style={{ minWidth: 0, flex: 1, flexWrap: "wrap" }}>
                  <DropdownMenu placement="bottomLeft" items={peers.map((item) => ({
                    key: item.serverId, label: peerLabel(item),
                    onClick: () => switchPeer(item.serverId),
                  }))}>
                    <Button htmlType="button" size="small" variant="ghost" style={{ paddingInline: 6, minHeight: 36, fontSize: 15 }} title={t("切换设备")} aria-label={t("切换设备")}>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>@{peer.atName}<PeerOnlineDot peer={peer} /><ChevronDown size={14} aria-hidden="true" /></span>
                    </Button>
                  </DropdownMenu>
                  {sep === "/" && cwd && cwd !== rootPath(cwd, sep) && (
                    <Button htmlType="button" size="small" variant="ghost" style={{ paddingInline: 8, minHeight: 36, fontSize: 15 }} title={rootPath(cwd, sep)} aria-label={t("根目录")} onClick={() => browse(rootPath(cwd, sep))}>/</Button>
                  )}
                  {crumbs.map((part, index) => (
                    <span key={`${part.path}-${index}`} style={{ display: "inline-flex", alignItems: "center", gap: 0 }}>
                      {index > 0 && !crumbs[index - 1].label.endsWith(sep) && (
                        <Button htmlType="button" size="small" variant="ghost" style={{ paddingInline: 8, minHeight: 36, fontSize: 15 }} title={crumbs[index - 1].path} aria-label={crumbs[index - 1].path} onClick={() => browse(crumbs[index - 1].path)}>{sep}</Button>
                      )}
                      <Button htmlType="button" size="small" variant="ghost" style={{ maxWidth: "12rem", paddingInline: 6, minHeight: 36, fontSize: 15 }} title={part.path} onClick={() => browse(part.path)}>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{part.label}</span>
                      </Button>
                    </span>
                  ))}
                </Flexbox>
                <div style={{ position: "relative", flex: "0 1 20rem", minWidth: "9rem" }}>
                  <Input role="combobox" aria-autocomplete="list" aria-expanded={suggestions.length > 0} aria-controls={suggestions.length > 0 ? "fm-path-suggestions" : undefined}
                    aria-label={t("路径输入")} placeholder={t("绝对路径，回车跳转")} value={pathText}
                    onFocus={() => { setPathFocus(true); setSuggestOpen(true); }}
                    onBlur={() => { setPathFocus(false); setTimeout(() => setSuggestOpen(false), 150); }}
                    onChange={(event) => { setPathText(event.target.value); setSuggestOpen(true); setSuggestIndex(-1); }}
                    onKeyDown={(event) => {
                      if (event.key === "ArrowDown" && suggestions.length) { event.preventDefault(); setSuggestOpen(true); setSuggestIndex((index) => Math.min(index + 1, suggestions.length - 1)); }
                      else if (event.key === "ArrowUp" && suggestions.length) { event.preventDefault(); setSuggestIndex((index) => Math.max(index - 1, -1)); }
                      else if (event.key === "Enter") { event.preventDefault(); if (suggestOpen && suggestIndex >= 0 && suggestions[suggestIndex]) pickSuggestion(suggestions[suggestIndex]); else commitPath(); }
                      else if (event.key === "Escape") { setSuggestOpen(false); setSuggestIndex(-1); }
                    }} />
                  {suggestions.length > 0 && (
                    <Block id="fm-path-suggestions" role="listbox" variant="outlined" shadow padding={4} style={{ position: "absolute", top: "100%", insetInline: 0, zIndex: 30, marginTop: 4, background: "var(--lobe-color-bg-container)" }}>
                      <Flexbox gap={2}>
                        {suggestions.map((entry, index) => {
                          const path = joinPath(pathParent, entry.name, sep);
                          return (
                            <Button key={path} role="option" aria-selected={index === suggestIndex} htmlType="button" size="small" variant={index === suggestIndex ? "secondary" : "ghost"} style={{ justifyContent: "flex-start", width: "100%", minHeight: 34, height: "auto", paddingBlock: 5 }}
                              onMouseDown={(event) => event.preventDefault()}
                              onMouseEnter={() => setSuggestIndex(index)}
                              onClick={() => pickSuggestion(entry)}>
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                                {fileIcon(entry)}
                                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: 1.5 }}>{entry.name}{isDirectory(entry) ? sep : ""}</span>
                              </span>
                            </Button>
                          );
                        })}
                      </Flexbox>
                    </Block>
                  )}
                </div>
                {treeHidden && <Button htmlType="button" size="small" variant="ghost" icon={<PanelLeftOpen size={14} />} onClick={() => setTreeHidden(false)}>{t("目录树")}</Button>}
                <ActionIcon icon={RefreshCw} title={t("刷新")} aria-label={t("刷新")} loading={refreshingDir} onClick={() => { setRefreshingDir(true); void refresh([cwd]).finally(() => setRefreshingDir(false)); }} />
                <ActionIcon icon={Terminal} title={t("在终端打开")} aria-label={t("在终端打开")} onClick={() => navigate(`/terminal?peer=${encodeURIComponent(peer.serverId)}&cwd=${encodeURIComponent(cwd)}`)} />
                <span className="mobile-only"><ActionIcon icon={Eye} title={t("打开预览")} aria-label={t("打开预览")} disabled={!peerTabs.length} onClick={() => { setViewerHidden(false); setPane("preview"); }} /></span>
              </Flexbox>
              {!peer.online && <Text type="secondary" fontSize={12} role="status">{t("@{{name}} 当前离线", { name: peer.atName })}</Text>}
              {clipboard && (
                <Flexbox horizontal align="center" gap={6} style={{ flexWrap: "wrap", border: "1px solid var(--lobe-color-border)", borderRadius: 8, padding: "6px 10px" }}>
                  <Text fontSize={13} style={{ minWidth: 0, flex: 1, wordBreak: "break-all" }}>{t("剪贴板：{{mode}} {{count}} 项（来自 @{{name}} {{dir}}）", { mode: clipboard.mode === "cut" ? t("剪切") : t("复制"), count: clipboard.items.length, name: peerById(peers, clipboard.peerId)?.atName ?? "?", dir: clipboard.dir ?? "" })}</Text>
                  <Button htmlType="button" size="small" variant="ghost" onClick={() => paste()}>{t("粘贴到当前目录")}</Button>
                  <Button htmlType="button" size="small" variant="ghost" onClick={() => { if (clipboard.peerId === peer.serverId) setPending({ mode: clipboard.mode, items: clipboard.items, sourcePeer: clipboard.peerId }); else paste(undefined, true); }}>{t("粘贴到…")}</Button>
                  <Button htmlType="button" size="small" variant="ghost" onClick={() => setClipboard(null)}>{t("清除")}</Button>
                </Flexbox>
              )}
              <Flexbox horizontal align="center" gap={4} style={{ flexWrap: "wrap" }}>
                <Button htmlType="button" size="small" variant="outline" icon={<Upload size={14} />} loading={activeUploads > 0} onClick={() => picker.current?.click()} disabled={!peer.online || !cwd}>{t("上传")}</Button>
                {!peer.cloud?.enabled && peer.fsRoot && cwd !== peer.fsRoot && (
                  <HelpTip label={t("上传")} help={t("上传文件由该设备的现有传输通道落到其配置的传输目录；跨设备复制请使用“复制到其他设备”。")} />
                )}
                <Button htmlType="button" size="small" variant="ghost" icon={<FilePlus2 size={14} />} onClick={() => setNameAction({ kind: "new-file", peer, directory: cwd })}>{t("新建文件")}</Button>
                <Button htmlType="button" size="small" variant="ghost" icon={<FolderPlus size={14} />} onClick={() => setNameAction({ kind: "new-dir", peer, directory: cwd })}>{t("新建文件夹")}</Button>
                {clipboard && <Button htmlType="button" size="small" variant="ghost" icon={<Clipboard size={14} />} onClick={() => paste()}>{t("粘贴 {{count}} 项", { count: clipboard.items.length })}</Button>}
                {clipboard && <Button htmlType="button" size="small" variant="ghost" onClick={() => paste(undefined, true)} disabled={peers.length < 2}>{t("粘贴到其他设备…")}</Button>}
                {checkedItems.length > 0 && (
                  <>
                    <Tag color="blue">{t("已选 {{count}} 项", { count: checkedItems.length })}</Tag>
                    <Button htmlType="button" size="small" variant="ghost" icon={<Copy size={14} />} onClick={() => { const items = selectedFiles(); clipSet("copy", peer.serverId, items, cwd); setMessage(uiMessage("已复制 {{count}} 项到剪贴板", { count: items.length })); }}>{t("复制")}</Button>
                    <Button htmlType="button" size="small" variant="ghost" onClick={() => { const items = selectedFiles(); clipSet("cut", peer.serverId, items, cwd); setMessage(uiMessage("已剪切 {{count}} 项到剪贴板", { count: items.length })); }}>{t("剪切")}</Button>
                    <Button htmlType="button" size="small" variant="ghost" onClick={() => beginDestination("copy", selectedFiles())}>{t("复制到…")}</Button>
                    <Button htmlType="button" size="small" variant="ghost" onClick={() => beginDestination("cut", selectedFiles())}>{t("移动到…")}</Button>
                    <Button htmlType="button" size="small" variant="ghost" onClick={() => beginDestination("copy", selectedFiles(), true)} disabled={peers.length < 2}>{t("复制到其他设备")}</Button>
                    <Button htmlType="button" size="small" variant="ghost" icon={<Download size={14} />} disabled={!selectedFileItems.length} onClick={() => void downloadMany(selectedFileItems.map((entry) => ({ ...entry, peerId: peer.serverId, path: joinPath(cwd, entry.name, sep) })))}>{t("批量下载")}</Button>
                    <Button htmlType="button" size="small" variant="ghost" danger icon={<Trash2 size={14} />} onClick={() => setDeleting({ peer, items: selectedFiles() })}>{t("删除")}</Button>
                    <Button htmlType="button" size="small" variant="ghost" onClick={() => setSelected(new Set())}>{t("清除选择")}</Button>
                  </>
                )}
                <input ref={picker} hidden type="file" multiple onChange={(event) => { if (event.target.files) void upload(event.target.files); event.target.value = ""; }} />
              </Flexbox>
              <Flexbox horizontal align="center" gap={8}>
                <Flexbox horizontal align="center" gap={6} style={{ minWidth: "12rem", flex: 1 }}>
                  <Search size={16} style={{ flexShrink: 0, color: "var(--lobe-color-text-secondary)" }} />
                  <Input aria-label={t("搜索当前目录")} style={{ flex: 1 }} value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t("搜索当前目录文件名")} />
                </Flexbox>
              </Flexbox>
              <Feedback inline error={loadError} />
              <Feedback error={error} message={message} />
              <div style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "4px 8px", borderBottom: "1px solid var(--lobe-color-border)" }}>
                <span data-fm-keep-clip="true" onClick={(event) => event.stopPropagation()} style={{ display: "inline-flex", paddingTop: 2 }}>
                  <Checkbox aria-label={t("全选")} checked={filtered.length > 0 && filtered.every((entry) => selected.has(joinPath(cwd, entry.name, sep)))} onChange={() => toggleAll()} />
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <button type="button" onClick={() => toggleSort("name")} style={{ background: "none", border: "none", padding: 0, font: "inherit", color: "inherit", cursor: "pointer", textAlign: "left" }}>{t("名称")}{sort.key === "name" ? (sort.dir === 1 ? " ↑" : " ↓") : ""}</button>
                  <div style={{ display: "flex", gap: 8, color: "var(--lobe-color-text-secondary)", fontSize: 11, marginTop: 2 }}>
                    <button type="button" onClick={() => toggleSort("modifiedAt")} style={{ background: "none", border: "none", padding: 0, font: "inherit", color: "inherit", cursor: "pointer" }}>{t("修改时间")}{sort.key === "modifiedAt" ? (sort.dir === 1 ? " ↑" : " ↓") : ""}</button>
                    <button type="button" onClick={() => toggleSort("size")} style={{ background: "none", border: "none", padding: 0, font: "inherit", color: "inherit", cursor: "pointer" }}>{t("大小")}{sort.key === "size" ? (sort.dir === 1 ? " ↑" : " ↓") : ""}</button>
                  </div>
                </div>
                <Text type="secondary" fontSize={12} style={{ paddingTop: 2 }}>{t("操作")}</Text>
              </div>
              <div className="files-items" style={{ borderRadius: 8, outline: dragOver ? "2px solid var(--lobe-color-primary)" : "none" }}
                onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragOver(true); } }}
                onDragLeave={() => setDragOver(false)} onDrop={(event) => dropTarget(event, peer, cwd)}>
                <div className="files-item-scroll">
                <Flexbox gap={0}>
                  {!cache[currentKey] && currentLoading && <Text type="secondary" fontSize={14} role="status" style={{ padding: 12 }}>{t("正在读取…")}</Text>}
                  {!visible.length && cache[currentKey] && <Text type="secondary" fontSize={14} style={{ padding: 12 }}>{query ? t("没有匹配的文件") : t("空目录")}</Text>}
                  {visible.map((entry) => {
                    const path = joinPath(cwd, entry.name, sep);
                    const checked = selected.has(path);
                    const activeRow = anchor === path;
                    const dir = isDirectory(entry);
                    const ref = { ...entry, peerId: peer.serverId, path };
                    const dupBusy = busy === `duplicate-${path}`;
                    return (
                      <div key={path} tabIndex={0} draggable data-fmpath={path} className={isCutPath(peer.serverId, path) ? "mesh-fm-cut mesh-hover-row" : "mesh-hover-row"}
                        onDragStart={(event) => { dragItem.current = ref; event.dataTransfer.effectAllowed = "copyMove"; event.dataTransfer.setData("application/x-mesh-file", JSON.stringify(dragItem.current)); }}
                        onDragEnd={() => { dragItem.current = undefined; }}
                        onDragOver={(event) => { if (!dragItem.current) return; event.preventDefault(); }}
                        onDrop={(event) => dropTarget(event, peer, dir ? path : cwd)}
                        onContextMenu={(event) => { event.preventDefault(); rowMenu(entry); }}
                        onPointerDown={(event) => {
                          if (event.pointerType !== "touch") return;
                          pressOrigin.current = { x: event.clientX, y: event.clientY };
                          pressMoved.current = false;
                          clearTimeout(pressTimer.current);
                          pressTimer.current = setTimeout(() => { if (!pressMoved.current) { suppressClick.current = true; rowMenu(entry); } }, 550);
                        }}
                        onPointerMove={(event) => {
                          if (!pressOrigin.current) return;
                          if (Math.hypot(event.clientX - pressOrigin.current.x, event.clientY - pressOrigin.current.y) > 8) {
                            pressMoved.current = true;
                            clearTimeout(pressTimer.current);
                          }
                        }}
                        onPointerUp={() => { clearTimeout(pressTimer.current); pressOrigin.current = null; }}
                        onPointerCancel={() => { clearTimeout(pressTimer.current); pressOrigin.current = null; }}
                        onKeyDown={(event) => {
                          if ((event.target as HTMLElement).closest("[data-fmact]")) return;
                          if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); setAnchor(path); openEntry(entry); }
                          else if (event.key === " ") { event.preventDefault(); event.stopPropagation(); selectEntry(entry, !checked); }
                        }}
                        style={{
                          display: "flex", minWidth: 0, alignItems: "flex-start", gap: 8, padding: "6px 8px", fontSize: 14, cursor: "pointer",
                          borderBottom: "1px solid var(--lobe-color-border-secondary, transparent)",
                          background: checked ? "var(--lobe-color-fill-secondary, rgba(127,127,127,0.10))" : activeRow ? "var(--lobe-color-fill, rgba(127,127,127,0.16))" : undefined,
                        }}
                        onClick={(event) => {
                          if (suppressClick.current) { suppressClick.current = false; return; }
                          if ((event.target as HTMLElement).closest("[data-fmact]")) return;
                          if (event.ctrlKey || event.metaKey) { selectEntry(entry, !checked); return; }
                          setAnchor(path);
                          if (!dir) { void openFile(ref); return; }
                          if (window.matchMedia("(max-width: 1023.5px)").matches) browse(path);
                        }}
                        onDoubleClick={() => { if (dir) browse(path); }}>
                        <span data-fmact onClick={(event) => event.stopPropagation()} style={{ display: "inline-flex", paddingTop: 2 }}>
                          <Checkbox aria-label={t("选择 {{name}}", { name: entry.name })} checked={checked} onChange={(value) => selectEntry(entry, value)} />
                        </span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", minWidth: 0, whiteSpace: "nowrap", overflow: "hidden" }}>
                            <span aria-hidden="true" style={{ display: "inline-flex", width: 20, justifyContent: "center", marginRight: 4, flexShrink: 0 }}>{fileIcon(entry)}</span>
                            <span title={path} className={dir ? "fm-dir-name" : undefined} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{entry.name}</span>
                          </div>
                          <div style={{ display: "flex", marginLeft: 24, color: "var(--lobe-color-text-secondary)", fontSize: 12.5, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden" }}>
                            <span>{entry.modifiedAt ? timestamp(entry.modifiedAt) : ""}</span>
                            {!dir && <span> · {byteSize(entry.size ?? 0)}</span>}
                          </div>
                        </div>
                        <span data-fmact className="fm-row-acts" onClick={(event) => event.stopPropagation()} style={{ display: "inline-flex", alignItems: "center", flexShrink: 0 }}>
                          {!dir && <ActionIcon icon={Download} size="small" title={t("下载")} aria-label={t("下载")} onClick={() => void download(ref)} />}
                          <ActionIcon icon={PenLine} size="small" title={t("重命名")} aria-label={t("重命名")} onClick={() => setNameAction({ kind: "rename", peer, directory: parentPath(path, sep), target: ref })} />
                          <ActionIcon icon={Copy} size="small" title={t("创建副本")} aria-label={t("创建副本")} loading={dupBusy} disabled={dupBusy} onClick={() => void duplicate(ref)} />
                          <ActionIcon icon={Trash2} size="small" title={t("删除")} aria-label={t("删除")} onClick={() => setDeleting({ peer, items: [ref] })} />
                          <span className="fm-more-btn">
                            <LazyRowMenu title={t("更多操作")} getItems={() => rowMenuItems(entry)} />
                          </span>
                        </span>
                      </div>
                    );
                  })}
                  {filtered.length > ENTRY_WINDOW && (
                    <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ padding: "8px 12px", borderTop: "1px solid var(--lobe-color-border)" }}>
                      <Text type="secondary" fontSize={12}>
                        {truncatedEntries
                          ? t("已显示前 {{shown}} 项（共 {{total}} 项）", { shown: ENTRY_WINDOW, total: filtered.length })
                          : t("已显示全部 {{total}} 项", { total: filtered.length })}
                      </Text>
                      <Button htmlType="button" size="small" variant="ghost" onClick={() => setShowAllEntries((value) => !value)}>
                        {truncatedEntries ? t("显示全部") : t("仅显示前 {{count}} 项", { count: ENTRY_WINDOW })}
                      </Button>
                    </Flexbox>
                  )}
                </Flexbox>
                </div>
              </div>
            </Flexbox>
          </Block>
        </div>
        <div className="files-preview-pane" ref={previewPaneRef} tabIndex={-1} style={{ minWidth: 0, outline: "none" }}>
          <Flexbox gap={8}>
            <div className="mobile-only">
              <Button htmlType="button" size="small" variant="outline" icon={<ArrowLeft size={14} />} onClick={() => setPane("browse")}>{t("返回文件列表")}</Button>
            </div>
            {peerTabs.length > 0 && (
              <Block variant="outlined" padding={8}>
                <Flexbox gap={8}>
                  <Flexbox horizontal gap={4} style={{ minWidth: 0, flexWrap: "wrap" }}>
                    {peerTabs.map((item) => (
                      <div key={item.id} draggable
                        onDragStart={(event) => { event.dataTransfer.setData("text/plain", item.id); tabDragId.current = item.id; }}
                        onDragOver={(event) => event.preventDefault()}
                        onDrop={(event) => {
                          event.preventDefault();
                          const from = tabs.find((entry) => entry.id === tabDragId.current);
                          tabDragId.current = "";
                          if (!from || from.id === item.id || from.file.peerId !== item.file.peerId) return;
                          setTabs((current) => {
                            const next = current.filter((entry) => entry.id !== from.id);
                            next.splice(next.indexOf(item), 0, from);
                            return next;
                          });
                        }}
                        onContextMenu={(event) => { event.preventDefault(); showContextMenu(tabMenu(item)); }}
                        style={{ display: "flex", flexShrink: 0, alignItems: "center", borderRadius: 8, border: "1px solid var(--lobe-color-border)", background: tab && item.id === tab.id ? "var(--lobe-color-fill-secondary, rgba(127,127,127,0.10))" : undefined }}>
                        <Button htmlType="button" size="small" variant="ghost" style={{ maxWidth: "16rem", borderRadius: "8px 0 0 8px" }} title={item.file.path} onClick={() => { setActiveTab(item.id); setPane("preview"); }}>
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.file.name}{item.draft !== undefined ? " ●" : ""}</span>
                        </Button>
                        <ActionIcon icon={X} size="small" title={t("关闭 {{name}}", { name: item.file.name })} aria-label={t("关闭 {{name}}", { name: item.file.name })} onClick={() => closeTab(item.id)} />
                      </div>
                    ))}
                  </Flexbox>
                  {tab ? <FileViewer key={tab.id} mesh={mesh} tab={tab} limits={limits} onPatch={patchTab} onSaveTab={saveTab} onDownload={(file) => void download(file)} onSaved={() => void refresh([cwd])}
                    peerName={(() => { const owner = peerById(peers, tab.file.peerId); return owner ? `@${owner.atName}` : tab.file.peerId; })()}
                    onCloseTab={() => closeTab(tab.id)}
                    onLocate={() => { const owner = peerById(peers, tab.file.peerId); if (owner) browse(parentPath(tab.file.path, separator(owner, tab.file.path)), tab.file.peerId); }} />
                    : <Text type="secondary" fontSize={14} style={{ padding: 12 }}>{t("选择一个已打开的标签。")}</Text>}
                </Flexbox>
              </Block>
            )}
          </Flexbox>
        </div>
      </div>
      <Drawer open={transfersOpen} onClose={() => setTransfersOpen(false)} title={t("传输与操作")} placement="right" width="min(100vw, 30rem)">
        <Flexbox gap={8}>
          <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ flexWrap: "wrap" }}>
            <Flexbox horizontal align="center" gap={6}>
              <Text fontSize={13}>{t("桌面通知")}</Text>
              {notifyHelp && <HelpTip label={t("桌面通知")} help={notifyHelp} />}
              <Switch size="small" checked={notifyOn} disabled={notifyPermission === "unsupported"} aria-label={t("桌面通知")} onChange={(value) => { setNotifyOn(value); setTransferNotifyEnabled(value); if (value) void requestTransferNotify().then(setNotifyPermission); }} />
              {notifyOn && notifyPermission === "default" && (
                <Button htmlType="button" size="small" variant="ghost" onClick={() => void requestTransferNotify().then(setNotifyPermission)}>{t("授权通知")}</Button>
              )}
            </Flexbox>
            <Button htmlType="button" size="small" variant="ghost" disabled={!transfers.some((row) => row.status !== "active")} onClick={clearFinishedTransfers}>{t("清除记录")}</Button>
          </Flexbox>
          {!transfers.length && <Text type="secondary" fontSize={13}>{t("暂无传输记录")}</Text>}
          {transfers.map((row) => {
            const isByteKind = row.kind === "upload" || row.kind === "download";
            const pct = row.total > 0 ? Math.min(100, Math.round((row.done / row.total) * 100)) : 0;
            const progressText = isByteKind
              ? `${byteSize(row.done)} / ${row.total > 0 ? byteSize(row.total) : "—"}${row.total > 0 ? ` (${pct}%)` : ""}`
              : `${row.done}/${row.total}`;
            return (
              <Flexbox key={row.id} gap={4} style={{ borderTop: "1px solid var(--lobe-color-border)", paddingTop: 6, fontSize: 12 }}>
                <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                  <span title={row.title || row.label} style={{ minWidth: 0, flex: 1, wordBreak: "break-word" }}>{row.label}</span>
                  <Tag color={row.status === "error" ? "red" : row.status === "done" ? "green" : row.status === "active" ? "blue" : "default"}>{row.status === "active" ? t("进行中") : row.status === "done" ? t("完成") : row.status === "error" ? t("失败") : t("已取消")}</Tag>
                  <Text type="secondary" fontSize={12} style={{ fontVariantNumeric: "tabular-nums" }}>{progressText}</Text>
                  {row.kind === "upload" && row.status === "active" && uploads.current.has(row.id) && <Button htmlType="button" size="small" variant="ghost" onClick={() => cancelUpload(row)}>{t("取消")}</Button>}
                  {row.kind === "upload" && row.status === "error" && row.retry && <Button htmlType="button" size="small" variant="ghost" onClick={() => void retryUpload(row)}>{t("重试")}</Button>}
                  {row.kind !== "upload" && row.status === "active" && cancelActions.current.has(row.id) && <Button htmlType="button" size="small" variant="ghost" onClick={() => cancelActions.current.get(row.id)?.()}>{t("取消")}</Button>}
                  {row.kind !== "upload" && row.status === "error" && retryActions.current.has(row.id) && <Button htmlType="button" size="small" variant="ghost" onClick={() => retryActions.current.get(row.id)?.()}>{t("重试失败项")}</Button>}
                </Flexbox>
                {row.total > 0 && (isByteKind || (row.status === "active" && row.total > 1)) && (
                  <div role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}
                    style={{ width: "100%", height: 4, borderRadius: 2, overflow: "hidden", background: "var(--lobe-color-fill-secondary, rgba(127,127,127,0.16))" }}>
                    <div style={{
                      width: `${row.status === "done" ? 100 : pct}%`,
                      height: "100%",
                      borderRadius: 2,
                      transition: "width 120ms linear",
                      background: row.status === "error" ? "var(--lobe-color-error, #ff4d4f)" : row.status === "done" ? "var(--lobe-color-success, #52c41a)" : "var(--lobe-color-primary, #1677ff)",
                    }} />
                  </div>
                )}
                {row.detail && <span style={{ width: "100%", color: "var(--lobe-color-text-secondary)" }}>{row.detail}</span>}
              </Flexbox>
            );
          })}
        </Flexbox>
      </Drawer>
      <Modal open={!!askCloseTab} onCancel={() => { if (!savingClose) setAskCloseQueue((queue) => queue.slice(1)); }} title={t("未保存的修改")}
        footer={(
          <>
            <Button htmlType="button" variant="outline" disabled={savingClose} onClick={() => setAskCloseQueue((queue) => queue.slice(1))}>{t("取消")}</Button>
            <Button htmlType="button" variant="outline" danger disabled={savingClose} onClick={() => {
              const target = askCloseTab;
              setAskCloseQueue((queue) => queue.slice(1));
              if (target) closeTab(target.id, true);
            }}>{t("不保存")}</Button>
            <Button htmlType="button" variant="primary" loading={savingClose} disabled={savingClose} onClick={() => {
              const target = askCloseTab;
              if (!target) return;
              setSavingClose(true);
              void saveTab(target).then((failure) => {
                if (failure) { setError(failure); return; }
                setMessage(uiMessage("文件已保存"));
                setAskCloseQueue((queue) => queue.slice(1));
                closeTab(target.id, true);
              }).finally(() => setSavingClose(false));
            }}>{savingClose ? t("保存中…") : t("保存并关闭")}</Button>
          </>
        )}>
        <Text fontSize={14}>{t("「{{name}}」有未保存的修改，关闭前要保存吗？", { name: askCloseTab?.file.name ?? "" })}</Text>
      </Modal>
      <Modal open={keysHelp} onCancel={() => setKeysHelp(false)}
        title={(
          <Flexbox horizontal align="center" gap={6}>
            <span>{t("文件快捷键")}</span>
            <HelpTip label={t("文件快捷键")} help={t("输入框与弹窗打开时保留原生编辑键，快捷键不生效。")} />
          </Flexbox>
        )}
        footer={null}>
        <Flexbox gap={6}>
          {[[t("打开"), "Enter"], [t("重命名"), "F2"], [t("删除"), "Delete"], [t("剪切 / 复制 / 粘贴"), "Ctrl/⌘ + X / C / V"], [t("上一项 / 下一项"), "↑ / ↓"], [t("切换目录树 / 列表 / 预览显隐"), "G then T / L / P"], [t("循环聚焦各栏"), "G then F"], [t("快捷键帮助"), "?"]].map(([label, keys]) => (
            <Flexbox key={label} horizontal justify="space-between" gap={12}>
              <Text fontSize={13}>{label}</Text>
              <Text fontSize={13} type="secondary">{keys}</Text>
            </Flexbox>
          ))}
        </Flexbox>
      </Modal>
      {nameAction && <NameDialog title={nameAction.kind === "rename" ? t("重命名") : nameAction.kind === "new-dir" ? t("新建文件夹") : t("新建文件")}
        initial={nameAction.kind === "rename" ? nameAction.target?.name ?? "" : ""} confirm={nameAction.kind === "rename" ? t("重命名") : t("创建")}
        onSubmit={createEntry} onClose={() => setNameAction(null)} />}
      {deleting && <ConfirmAction title={deleting.items.length > 1 ? t("删除 {{count}} 项", { count: deleting.items.length }) : t("删除文件")}
        description={deleting.items.length > 1
          ? t("删除选中的 {{count}} 项（{{names}}{{more}}）？此操作不可撤销。", { count: deleting.items.length, names: deleting.items.map((item) => baseName(item.path, separator(deleting.peer, item.path))).slice(0, 8).join("、"), more: deleting.items.length > 8 ? t(" 等") : "" })
          : t("删除 {{path}} ？此操作不可撤销。", { path: deleting.items[0]?.path ?? "" })}
        action={async () => { const value = deleting; setDeleting(null); void remove(value); }} onClose={() => setDeleting(null)} />}
      {pending && !pending.cross && samePeerSource && <SamePeerDestinationDialog peer={samePeerSource} mode={pending.mode} count={pending.items.length}
        initialPath={samePeerDir} root={treeRootFor(samePeerSource, samePeerDir, samePeerHome, treeRoots[samePeerSource.serverId] ?? "")} cache={cache} load={load}
        onSubmit={(path) => { const value = pending; setPending(null); void samePeerMove(path, value.mode, value.items, peerById(peers, value.sourcePeer)); }} onClose={() => setPending(null)} />}
      {pending && pending.cross && <CrossPeerDestinationDialog source={peerById(peers, pending.sourcePeer) ?? peer} mode={pending.mode} items={pending.items} preferred={pending.target}
        rows={peers.filter((item) => item.serverId !== pending.sourcePeer)}
        rowPath={(item) => {
          const previous = history[item.serverId];
          return previous?.stack[previous.index] || homes[item.serverId] || item.fsHome || "";
        }} rowRoot={(item) => {
          const targetHome = homes[item.serverId] || item.fsHome || "";
          return treeRootFor(item, pending.target?.peerId === item.serverId ? pending.target.path : targetHome, targetHome);
        }}
        resolveHome={async (item) => { const resolved = await loadHome(item); if (resolved) setHomes((current) => ({ ...current, [item.serverId]: resolved })); return resolved; }}
        cache={cache} load={load}
        onSubmit={(targets) => { const value = pending; setPending(null); void crossCopy(targets, value.mode, value.sourcePeer, value.items); }} onClose={() => setPending(null)} />}
    </Flexbox>
  );
}
