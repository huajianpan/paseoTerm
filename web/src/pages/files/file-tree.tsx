import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, MoreHorizontal, X } from "lucide-react";
import { ActionIcon, Block, Button, Flexbox, Text, type ContextMenuItem } from "@lobehub/ui";
import { PeerOnlineDot } from "@/components/peer-online-dot";
import { Feedback } from "@/components/page-tools";
import type { Peer } from "@/hooks/use-peers";
import { errorMessage } from "@/lib/api";
import { directoryKey, fileKindOf, joinPath, separator, type Directory, type FileEntry } from "@/lib/files";

type Root = { peer: Peer; paths: string[]; target?: boolean };
const TREE_KEY = "mesh.fm.tree.expanded.v1";

function readStore(): Record<string, Record<string, string[]>> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(TREE_KEY) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, Record<string, string[]>> : {};
  } catch { return {}; }
}

function writeStore(store: Record<string, Record<string, string[]>>) {
  try { localStorage.setItem(TREE_KEY, JSON.stringify(store)); } catch {}
}

export function FileTree({ roots, cache, selected, onOpen, onOpenEntry, onRemoveTree, load, onDrop, menuFor, onDragNode, isCut, headerActions, hideRoot }: {
  roots: Root[]; cache: Record<string, Directory>; selected: { peerId: string; path: string };
  headerActions?: ReactNode;
  hideRoot?: boolean;
  onOpen: (peerId: string, path: string) => void;
  onOpenEntry?: (peerId: string, path: string, kind: string) => void;
  onRemoveTree?: (peerId: string) => void;
  load: (peerId: string, path: string) => Promise<Directory>;
  onDrop?: (event: DragEvent, peerId: string, path: string) => void;
  menuFor?: (peer: Peer, path: string, meta: { isRoot: boolean; target: boolean; kind: string }) => ContextMenuItem[];
  onDragNode?: (event: DragEvent, peer: Peer, path: string, kind: string) => void;
  isCut?: (peerId: string, path: string) => boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [menuState, setMenuState] = useState<{ items: ContextMenuItem[]; x: number; y: number }>();
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (!menuState) { setMenuPos(null); return; }
    const rect = menuRef.current?.getBoundingClientRect();
    const width = rect?.width || 240;
    const height = rect?.height || 280;
    setMenuPos({
      left: Math.max(8, Math.min(menuState.x, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(menuState.y, window.innerHeight - height - 8)),
    });
  }, [menuState]);
  useEffect(() => {
    if (!menuState) return;
    const close = () => setMenuState(undefined);
    const onScroll = (event: Event) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuState]);
  const boxRef = useRef<HTMLDivElement>(null);
  const rootKey = roots.map((root) => `${root.peer.serverId}:${root.paths.join("|")}`).join(";");

  /* classic fmTreeRestoreExpanded：按 peer+根恢复展开集；无记录时默认展开根 */
  useEffect(() => {
    const store = readStore();
    const restored = new Set<string>();
    for (const root of roots) {
      const base = root.paths[0] ?? "";
      const saved = store[root.peer.serverId]?.[base];
      if (Array.isArray(saved)) saved.forEach((path) => { if (typeof path === "string") restored.add(directoryKey(root.peer.serverId, path)); });
      else if (base) restored.add(directoryKey(root.peer.serverId, base));
    }
    setExpanded(restored);
    setCollapsed(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootKey]);

  /* classic fmTreeFollow：导航只高亮/滚动到当前目录，不自动展开祖先链；
     展开只由展开箭头与双击控制。 */

  useEffect(() => {
    const timer = setTimeout(() => {
      boxRef.current?.querySelector("[data-tree-active='true']")?.scrollIntoView({ block: "nearest" });
    }, 60);
    return () => clearTimeout(timer);
  }, [selected.peerId, selected.path]);

  type Row = { peer: Peer; path: string; label: string; level: number; open: boolean; target: boolean; kind: string };
  const sections: { peer: Peer; target: boolean; rows: Row[] }[] = [];
  for (const { peer, paths, target } of roots) {
    const rows: Row[] = [];
    function visit(path: string, level: number, label: string, kind: string) {
      const key = directoryKey(peer.serverId, path);
      const isDir = kind === "directory";
      const open = isDir && !collapsed.has(key) && expanded.has(key);
      rows.push({ peer, path, label, level, open, target: !!target, kind });
      if (!open || level >= 64) return;
      const entries = (cache[key]?.entries ?? []).slice().sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name));
      const sep = separator(peer, path);
      for (const entry of entries) {
        if (entry.name === "." || entry.name === "..") continue;
        visit(joinPath(path, entry.name, sep), level + 1, entry.name, entry.kind);
      }
    }
    /* classic 根行标签是根路径全文 */
    for (const path of paths) {
      if (hideRoot) {
        const key = directoryKey(peer.serverId, path);
        const entries = (cache[key]?.entries ?? []).slice().sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name));
        const sep = separator(peer, path);
        for (const entry of entries) {
          if (entry.name === "." || entry.name === "..") continue;
          visit(joinPath(path, entry.name, sep), 0, entry.name, entry.kind);
        }
      } else visit(path, 0, path, "directory");
    }
    sections.push({ peer, target: !!target, rows });
  }

  const missing = JSON.stringify(sections.flatMap(({ rows }) => rows.filter(({ open, peer, path }) => open && !cache[directoryKey(peer.serverId, path)]).map(({ peer, path }) => [peer.serverId, path])));
  useEffect(() => {
    for (const [peerId, path] of JSON.parse(missing) as [string, string][]) void load(peerId, path).catch(() => {});
  }, [load, missing]);

  function toggle(peer: Peer, path: string, open: boolean) {
    const key = directoryKey(peer.serverId, path);
    setExpanded((current) => {
      const next = new Set(current);
      if (open) next.delete(key); else next.add(key);
      return next;
    });
    setCollapsed((current) => {
      const next = new Set(current);
      if (open) next.add(key); else next.delete(key);
      return next;
    });
    const root = roots.find((item) => item.peer.serverId === peer.serverId)?.paths[0];
    if (root) {
      /* classic fmTreePersistExpanded：写该 peer 当前根下的完整展开集 */
      const store = readStore();
      const peerStore = store[peer.serverId] ?? (store[peer.serverId] = {});
      const saved = new Set<string>();
      for (const entry of expanded) {
        try { const [owner, savedPath] = JSON.parse(entry) as [string, string]; if (owner === peer.serverId) saved.add(savedPath); } catch {}
      }
      if (open) saved.delete(path); else saved.add(path);
      peerStore[root] = [...saved];
      writeStore(store);
    }
    if (!open) {
      setError("");
      void load(peer.serverId, path).catch((failure) => setError(errorMessage(failure)));
    }
  }

  return (
    <Block variant={hideRoot ? "borderless" : "outlined"} padding={hideRoot ? 0 : 8} style={{ minWidth: 0 }}>
      <Flexbox gap={4}>
        {!hideRoot && <Flexbox horizontal align="center" justify="space-between" gap={2} style={{ minHeight: 28 }}>
          <Text as="h2" fontSize={14} strong style={{ margin: 0, paddingInline: 4 }}>{t("目录树")}</Text>
          {headerActions && <Flexbox horizontal align="center" gap={2}>{headerActions}</Flexbox>}
        </Flexbox>}
        <Feedback inline error={error} />
        <div ref={boxRef} className="fm-tree-scroll" style={{ maxHeight: "max(200px, calc(100dvh - 320px))", overflowY: "auto", minWidth: 0 }}>
          {!hideRoot && !sections.length && (
            <Text type="secondary" fontSize={12} style={{ display: "block", padding: "8px 4px" }}>{t("未打开目录树，可点击上方按钮添加")}</Text>
          )}
          {sections.map(({ peer, target, rows }) => {
            const isFolded = folded.has(peer.serverId);
            return (
              <div key={peer.serverId} className="fm-tree-section">
                {!hideRoot && <Flexbox horizontal align="center" gap={2} style={{ minWidth: 0, padding: "2px 0", boxShadow: selected.peerId === peer.serverId ? "inset 2px 0 var(--lobe-color-text)" : undefined }}>
                  <ActionIcon icon={isFolded ? ChevronRight : ChevronDown} size="small"
                    title={isFolded ? t("展开客户机目录树") : t("折叠客户机目录树")} aria-label={isFolded ? t("展开客户机目录树") : t("折叠客户机目录树")} aria-expanded={!isFolded}
                    onClick={() => setFolded((current) => { const next = new Set(current); if (isFolded) next.delete(peer.serverId); else next.add(peer.serverId); return next; })} />
                  <Text fontSize={13} strong style={{ minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>@{peer.atName}</Text>
                  <PeerOnlineDot peer={peer} />
                  {onRemoveTree && <ActionIcon icon={X} size="small" title={t("关闭这棵目录树")} aria-label={t("关闭这棵目录树")} onClick={() => onRemoveTree(peer.serverId)} />}
                </Flexbox>}
                {!isFolded && rows.map(({ path, label, level, open, kind }) => {
                  const key = directoryKey(peer.serverId, path);
                  const isDir = kind === "directory";
                  const active = selected.peerId === peer.serverId && selected.path === path;
                  const openRowMenu = menuFor ? (x: number, y: number) => {
                    const items = menuFor(peer, path, { isRoot: level === 0, target, kind });
                    if (items?.length) setMenuState({ items, x, y });
                  } : undefined;
                  const entry: FileEntry = { name: label, kind: kind as FileEntry["kind"] };
                  const cut = isCut?.(peer.serverId, path) ?? false;
                  return (
                    <Flexbox key={key + kind} horizontal align="center" gap={2}
                      data-fmnode="true"
                      data-tree-active={active ? "true" : undefined}
                      className={cut ? "mesh-fm-cut" : undefined}
                      style={{ minWidth: 0, paddingInlineStart: `${Math.min(level, 12) * 14}px`, background: active ? "var(--lobe-color-fill-secondary, rgba(127,127,127,0.10))" : undefined, borderRadius: 6, minHeight: 30 }}
                      draggable={!!onDragNode} onDragStart={(event) => onDragNode?.(event, peer, path, kind)}
                      onContextMenu={openRowMenu ? (event) => { event.preventDefault(); event.stopPropagation(); openRowMenu(event.clientX, event.clientY); } : undefined}
                      onDragOver={(event) => { if (onDrop && isDir) event.preventDefault(); }} onDrop={isDir ? (event) => onDrop?.(event, peer.serverId, path) : undefined}>
                      {isDir
                        ? <ActionIcon icon={open ? ChevronDown : ChevronRight} size="small" title={`${open ? t("折叠") : t("展开")} ${label}`} aria-label={`${open ? t("折叠") : t("展开")} ${label}`} aria-expanded={open} onClick={() => toggle(peer, path, open)} />
                        : <span style={{ width: 22, flexShrink: 0 }} />}
                      <Button htmlType="button" size="small" variant={active ? "secondary" : "ghost"} style={{ minWidth: 0, flex: 1, justifyContent: "flex-start", paddingInline: 4, fontSize: 12.5, fontWeight: active ? 600 : 400 }} title={path}
                        onClick={() => { if (isDir) onOpen(peer.serverId, path); else onOpenEntry?.(peer.serverId, path, kind); }}
                        onDoubleClick={() => { if (isDir) toggle(peer, path, open); }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                          <TreeIcon entry={entry} />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: 1.6, paddingBottom: 1 }}>{label}</span>
                        </span>
                      </Button>
                      {openRowMenu && (
                        <ActionIcon icon={MoreHorizontal} size="small" title={t("{{name}} 操作", { name: label })} aria-label={t("{{name}} 操作", { name: label })}
                          onClick={(event) => { event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect(); openRowMenu(rect.right, rect.bottom); }} />
                      )}
                    </Flexbox>
                  );
                })}
              </div>
            );
          })}
        </div>
      </Flexbox>
      {menuState && createPortal(
        <div ref={menuRef} role="menu" onPointerDown={(event) => event.stopPropagation()}
          style={{
            position: "fixed", zIndex: 15000,
            left: menuPos?.left ?? Math.max(8, Math.min(menuState.x, window.innerWidth - 248)),
            top: menuPos?.top ?? Math.max(8, Math.min(menuState.y, window.innerHeight - 280)),
            width: 240, maxHeight: "min(60dvh, 26rem)", overflowY: "auto", padding: 6, borderRadius: 12,
            border: "1px solid var(--lobe-color-border)", background: "var(--lobe-color-bg-container)", boxShadow: "0 12px 32px rgb(0 0 0 / 18%)",
          }}>
          {menuState.items.filter(Boolean).map((item, index) => {
            if (item && "type" in item && item.type === "divider") {
              return <div key={index} style={{ height: 1, margin: "5px 4px", background: "var(--lobe-color-border)" }} />;
            }
            const disabled = !!(item && "disabled" in item && item.disabled);
            const danger = !!(item && "danger" in item && item.danger);
            return (
              <button key={String(item && "key" in item ? item.key : index)} type="button" role="menuitem" disabled={disabled}
                style={{
                  display: "block", width: "100%", padding: "7px 10px", border: "none", borderRadius: 8, background: "transparent",
                  color: disabled ? "var(--lobe-color-text-secondary)" : danger ? "var(--lobe-color-error)" : "var(--lobe-color-text)",
                  opacity: disabled ? 0.45 : 1,
                  fontSize: 13, textAlign: "left", cursor: disabled ? "not-allowed" : "pointer",
                }}
                onClick={(event) => {
                  if (disabled) return;
                  setMenuState(undefined);
                  if (item && "onClick" in item) item.onClick?.(event as never);
                }}>
                {item && "label" in item ? item.label : ""}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </Block>
  );
}

function TreeIcon({ entry }: { entry: FileEntry }) {
  const kind = fileKindOf(entry);
  const color = kind === "dir" ? "var(--lobe-color-text)" : "var(--lobe-color-text-secondary)";
  const common = { width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: color, strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", style: { flexShrink: 0, display: "block" } } as const;
  if (kind === "dir") return <svg {...common}><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg>;
  if (kind === "img") return <svg {...common}><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><polyline points="21 15 16 10 5 21" /></svg>;
  if (kind === "arc") return <svg {...common}><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" /><polyline points="3.27 6.96 12 12.01 20.73 6.96" /><line x1="12" y1="22.08" x2="12" y2="12" /></svg>;
  if (kind === "code") return <svg {...common}><polyline points="16 18 22 12 16 6" /><polyline points="8 6 2 12 8 18" /></svg>;
  if (kind === "doc") return <svg {...common}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="16" y1="13" x2="8" y2="13" /><line x1="16" y1="17" x2="8" y2="17" /></svg>;
  if (kind === "aud") return <svg {...common}><path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" /></svg>;
  if (kind === "vid") return <svg {...common}><rect x="2" y="2" width="20" height="20" rx="2.18" /><line x1="7" y1="2" x2="7" y2="22" /><line x1="17" y1="2" x2="17" y2="22" /><line x1="2" y1="12" x2="22" y2="12" /><line x1="2" y1="7" x2="7" y2="7" /><line x1="2" y1="17" x2="7" y2="17" /><line x1="17" y1="17" x2="22" y2="17" /><line x1="17" y1="7" x2="22" y2="7" /></svg>;
  return <svg {...common}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /></svg>;
}
