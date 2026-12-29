import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { ActionIcon, Block, Button, DropdownMenu, Flexbox, Tag, Text, type ContextMenuItem } from "@lobehub/ui";
import { AlignLeft, Binary, Check, Crosshair, Download, Eye, FileText, Image as ImageIcon, Info, LoaderCircle, MoreHorizontal, PenLine, RefreshCw, X } from "lucide-react";
import { HelpTip } from "@/components/form-tools";
import { MeshMarkdown } from "@/components/markdown";
import { Modal } from "@/components/page-dialogs";
import { byteSize, Feedback, Pager, timestampFull } from "@/components/page-tools";
import type { Mesh } from "@/hooks/use-mesh";
import { usePageActive } from "@/hooks/use-page-active";
import { errorMessage } from "@/lib/api";
import { decodeBytes } from "@/lib/file-transfer";
import { fsRequest, isSvgFile, mediaType, readStream, type FileLimits, type FileRead, type FileRef } from "@/lib/files";
import { uiMessage, type UiMessage } from "@/lib/message";

export type FileTab = { id: string; file: FileRef; data?: FileRead; text?: string | null; draft?: string; mode?: string };

function hexRows(bytes: Uint8Array, first: number, last: number) {
  const rows: { offset: string; hex: string; ascii: string }[] = [];
  for (let index = first; index < last; index += 16) {
    const part = bytes.subarray(index, Math.min(index + 16, last));
    const values = Array.from(part, (value) => value.toString(16).padStart(2, "0"));
    while (values.length < 16) values.push("  ");
    const text = Array.from(part, (value) => value >= 32 && value <= 126 ? String.fromCharCode(value) : ".").join("");
    rows.push({ offset: index.toString(16).padStart(8, "0"), hex: `${values.slice(0, 8).join(" ")}  ${values.slice(8).join(" ")}`, ascii: text });
  }
  return rows;
}

function svgPreviewDoc(svgText: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;display:grid;place-items:center;background:#fff;overflow:auto}svg{max-width:100%;max-height:100%;height:auto}</style></head><body>${svgText}</body></html>`;
}

export function FileViewer({ mesh, tab, limits, onPatch, onDownload, onSaved, onSaveTab, peerName, onCloseTab, onLocate }: {
  mesh: Mesh; tab: FileTab; limits: FileLimits;
  onPatch: (id: string, changes: Partial<FileTab>) => void;
  onDownload: (file: FileRef) => void;
  onSaved: () => void;
  onSaveTab?: (tab: FileTab, text: string) => Promise<string | null>;
  peerName?: string; onCloseTab?: () => void; onLocate?: () => void;
}) {
  const [error, setError] = useState("");
  const { t } = useTranslation();
  const active = usePageActive();
  const [message, setMessage] = useState<UiMessage>("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<"reload" | "discard" | null>(null);
  const [media, setMedia] = useState("");
  const mediaElement = useRef<HTMLMediaElement | null>(null);
  const playing = useRef<HTMLMediaElement | null>(null);
  const [hex, setHex] = useState<Uint8Array>();
  const [page, setPage] = useState(0);
  const [revision, refresh] = useState(0);
  const [editRead, setEditRead] = useState(false);
  const [imgActual, setImgActual] = useState(false);
  const work = useRef<AbortController | undefined>(undefined);
  const dispose = useRef<(() => void) | undefined>(undefined);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const viewKeep = useRef<{ scroll: number; start: number | null; end: number | null } | null>(null);
  const mediaLoadedRev = useRef(-1);
  const hexLoadedRev = useRef(-1);
  const textLoadedRev = useRef(-1);

  const { file, data, draft } = tab;
  const size = data?.size ?? file.size;
  const isSvg = isSvgFile(file.name, data?.mime ?? file.mime);
  const mime = mediaType(file.name, data?.mime ?? file.mime);
  const isMarkdown = /\.(md|markdown|mdown|mkd)$/i.test(file.name) || data?.mime === "text/markdown";
  const isHtml = /\.(html|htm)$/i.test(file.name);
  const fxKind = isMarkdown ? "md" : isHtml ? "html" : isSvg ? "svg" : null;
  const mode = tab.mode || (mime ? "media" : isMarkdown ? "markdown" : isSvg ? "svgfx" : "text");
  const limit = mode === "hex" ? limits.hex : mode === "media" ? limits.stream : (mode === "edit" || editRead) ? limits.edit : limits.preview;
  const { send, subscribe, waitReady, generation, status } = mesh;

  const [localText, setLocalText] = useState(() => draft ?? tab.text ?? "");
  const lastSyncedRef = useRef<{ id: string; text: string | null | undefined; draft: string | undefined }>({
    id: tab.id, text: tab.text, draft: tab.draft,
  });
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingDraftRef = useRef<{ id: string; draft: string | undefined } | null>(null);

  const flushDraft = useCallback(() => {
    clearTimeout(draftTimerRef.current);
    draftTimerRef.current = undefined;
    const pending = pendingDraftRef.current;
    if (!pending) return;
    pendingDraftRef.current = null;
    lastSyncedRef.current = { ...lastSyncedRef.current, draft: pending.draft };
    onPatch(pending.id, { draft: pending.draft });
  }, [onPatch]);

  useEffect(() => () => { flushDraft(); }, [flushDraft]);

  useEffect(() => {
    const prev = lastSyncedRef.current;
    if (prev.id !== tab.id || prev.text !== tab.text || prev.draft !== tab.draft) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = undefined;
      pendingDraftRef.current = null;
      lastSyncedRef.current = { id: tab.id, text: tab.text, draft: tab.draft };
      setLocalText(tab.draft ?? tab.text ?? "");
    }
  }, [tab.id, tab.text, tab.draft]);

  function handleEditorChange(next: string) {
    setLocalText(next);
    const nextDraft = next === tab.text ? undefined : next;
    const wasDirty = lastSyncedRef.current.draft !== undefined;
    const isDirty = nextDraft !== undefined;
    if (wasDirty !== isDirty) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = undefined;
      pendingDraftRef.current = null;
      lastSyncedRef.current = { ...lastSyncedRef.current, draft: nextDraft };
      onPatch(tab.id, { draft: nextDraft });
      return;
    }
    pendingDraftRef.current = { id: tab.id, draft: nextDraft };
    clearTimeout(draftTimerRef.current);
    draftTimerRef.current = setTimeout(flushDraft, 200);
  }

  useEffect(() => {
    const element = mediaElement.current;
    if (!active && element && !element.paused) {
      playing.current = element;
      element.pause();
    } else if (active && playing.current) {
      if (playing.current === element) void element?.play().catch(() => {});
      playing.current = null;
    }
  }, [active, media]);

  const isTextMode = mode === "text" || mode === "markdown" || mode === "edit" || mode === "htmlfx" || mode === "svgfx";
  useEffect(() => {
    if (status !== "connected") { work.current?.abort(); setLoading(false); return; }
    if (isTextMode && tab.data && (revision === 0 || textLoadedRev.current === revision) && !editRead) return;
    if (mode === "media" && mediaLoadedRev.current === revision) return;
    if (mode === "hex" && hexLoadedRev.current === revision) return;
    const controller = new AbortController();
    work.current = controller;
    setLoading(true);
    setError("");
    setPage(0);
    const channel = { send, subscribe, waitReady };

    async function read() {
      if (mode === "media" || mode === "hex") {
        const output = await readStream(channel, file, limit, { signal: controller.signal });
        if (controller.signal.aborted) { output.dispose(); return; }
        if (mode === "hex") {
          try {
            const bytes = new Uint8Array(await output.blob.arrayBuffer());
            if (!controller.signal.aborted) {
              hexLoadedRev.current = revision;
              setHex(bytes);
            }
          } finally { output.dispose(); }
        } else {
          const url = URL.createObjectURL(output.blob.slice(0, output.blob.size, mime));
          dispose.current?.();
          dispose.current = () => { URL.revokeObjectURL(url); output.dispose(); };
          mediaLoadedRev.current = revision;
          setMedia(url);
        }
        return;
      }
      const readRes = await fsRequest<FileRead>(channel, file.peerId, "read", { path: file.path, maxBytes: limit }, { signal: controller.signal });
      const bytes = decodeBytes(readRes.contentB64 ?? "");
      let text: string | null = null;
      if (!bytes.includes(0)) {
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: !!readRes.truncated }); }
        catch {}
      }
      if (controller.signal.aborted) return;
      textLoadedRev.current = revision;
      onPatch(tab.id, { data: { ...readRes, contentB64: "" }, text });
      if (readRes.truncated) setMessage(uiMessage("文本预览已按 {{size}} 上限截断。", { size: byteSize(limit) }));
      if (editRead) {
        setEditRead(false);
        if (text !== null && !readRes.truncated) onPatch(tab.id, { mode: "edit" });
      }
    }
    void read().catch((failure) => {
      if (!controller.signal.aborted) {
        if (editRead) setEditRead(false);
        setError(errorMessage(failure));
      }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); };
  }, [tab.id, file, isTextMode, mode === "media", mode === "hex", editRead, limit, revision, send, subscribe, waitReady, onPatch, generation, status]);

  useEffect(() => () => { dispose.current?.(); }, []);

  useEffect(() => {
    if (loading || !viewKeep.current) return;
    const keep = viewKeep.current;
    viewKeep.current = null;
    const area = areaRef.current;
    if (!area) return;
    area.scrollTop = keep.scroll;
    if (keep.start !== null) { try { area.setSelectionRange(keep.start, keep.end); } catch {} }
  }, [loading]);

  const hasDraft = tab.text != null && (draft !== undefined || localText !== tab.text);

  function doReload(clearDraft = false) {
    clearTimeout(draftTimerRef.current);
    draftTimerRef.current = undefined;
    pendingDraftRef.current = null;
    if (clearDraft) {
      lastSyncedRef.current = { ...lastSyncedRef.current, draft: undefined };
      setLocalText(tab.text ?? "");
      onPatch(tab.id, { draft: undefined });
    }
    const area = areaRef.current;
    if (area) viewKeep.current = { scroll: area.scrollTop, start: area.selectionStart, end: area.selectionEnd };
    if (mode === "media") { dispose.current?.(); dispose.current = undefined; setMedia(""); }
    mediaLoadedRev.current = -1;
    hexLoadedRev.current = -1;
    textLoadedRev.current = -1;
    setHex(undefined);
    setConfirmAction(null);
    refresh((current) => current + 1);
  }

  function requestReload() {
    if (hasDraft) { setConfirmAction("reload"); return; }
    doReload(false);
  }

  function discardDraft() {
    clearTimeout(draftTimerRef.current);
    draftTimerRef.current = undefined;
    pendingDraftRef.current = null;
    lastSyncedRef.current = { ...lastSyncedRef.current, draft: undefined };
    setLocalText(tab.text ?? "");
    onPatch(tab.id, { draft: undefined });
    setConfirmAction(null);
  }

  function openMode(value: string) {
    flushDraft();
    setError(""); setMessage(""); setPage(0); setLoading(false);
    if (mode === "media" && value !== "media") {
      dispose.current?.(); dispose.current = undefined; setMedia("");
      mediaLoadedRev.current = -1;
    }
    if (value === "edit" && data?.truncated) { setEditRead(true); refresh((current) => current + 1); return; }
    onPatch(tab.id, { mode: value });
  }

  async function save(): Promise<boolean> {
    if (!data || tab.text == null || data.truncated || saving) return false;
    clearTimeout(draftTimerRef.current);
    draftTimerRef.current = undefined;
    pendingDraftRef.current = null;
    const text = localText;
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > limits.edit) { setError(t("内容超过编辑上限 {{size}}", { size: byteSize(limits.edit) })); return false; }
    setError(""); setMessage(""); setSaving(true);
    try {
      if (onSaveTab) {
        const failure = await onSaveTab(tab, text);
        if (failure) { setError(failure); return false; }
        lastSyncedRef.current = { id: tab.id, text, draft: undefined };
        setMessage(uiMessage("文件已保存"));
        return true;
      }
      const answer = await fsRequest<Partial<FileRead>>({ send, subscribe, waitReady }, file.peerId, "write", {
        path: file.path, content: text, expectedModifiedAt: data.modifiedAt, expectedRevision: data.revision,
      });
      lastSyncedRef.current = { id: tab.id, text, draft: undefined };
      onPatch(tab.id, { text, draft: undefined, data: { ...data, ...answer, size: answer.size ?? bytes } });
      setMessage(uiMessage("文件已保存")); onSaved();
      return true;
    } catch (failure) { setError(errorMessage(failure)); return false; }
    finally { setSaving(false); }
  }

  function handleEditorKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save();
      return;
    }
    if (event.key !== "Tab") return;
    event.preventDefault();
    const area = event.currentTarget;
    const value = area.value;
    const start = area.selectionStart;
    const end = area.selectionEnd;
    if (!event.shiftKey && start === end) {
      const next = `${value.slice(0, start)}  ${value.slice(end)}`;
      handleEditorChange(next);
      requestAnimationFrame(() => area.setSelectionRange(start + 2, start + 2));
      return;
    }
    const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const effectiveEnd = end > start && value[end - 1] === "\n" ? end - 1 : end;
    const nextNewline = value.indexOf("\n", effectiveEnd);
    const blockEnd = nextNewline < 0 ? value.length : nextNewline;
    const lines = value.slice(lineStart, blockEnd).split("\n");
    let newStart = start;
    let newEnd = end;
    let updated: string[];
    if (!event.shiftKey) {
      updated = lines.map((line) => `  ${line}`);
      newStart = start + 2;
      newEnd = end + 2 * lines.length;
    } else {
      let firstRemoved = 0;
      let totalRemoved = 0;
      updated = lines.map((line, index) => {
        const match = line.match(/^(?:\t| {1,2})/);
        const removed = match ? match[0].length : 0;
        if (index === 0) firstRemoved = removed;
        totalRemoved += removed;
        return line.slice(removed);
      });
      newStart = Math.max(lineStart, start - firstRemoved);
      newEnd = Math.max(newStart, end - totalRemoved);
    }
    const next = `${value.slice(0, lineStart)}${updated.join("\n")}${value.slice(blockEnd)}`;
    handleEditorChange(next);
    requestAnimationFrame(() => area.setSelectionRange(newStart, newEnd));
  }

  function copyFullText() {
    if (!navigator.clipboard?.writeText) { setError(t("复制失败")); return; }
    void navigator.clipboard.writeText(localText).then(
      () => setMessage(uiMessage("已复制")),
      () => setError(t("复制失败")),
    );
  }

  const canEdit = tab.text != null && (size ?? 0) <= limits.edit && !mime;
  const canHex = (size ?? 0) <= limits.hex;
  const editing = mode === "edit";
  const modeItem = (value: string, label: string, Icon: typeof FileText): ContextMenuItem => ({
    key: `mode-${value}`, label, icon: mode === value ? <Check size={14} /> : <Icon size={14} />,
    onClick: () => openMode(value),
  });
  const menuItems: ContextMenuItem[] = [
    ...(mime ? [modeItem("media", t("媒体"), ImageIcon)] : []),
    ...(isMarkdown ? [modeItem("markdown", "Markdown", FileText)] : []),
    ...(isHtml ? [modeItem("htmlfx", t("效果预览"), Eye)] : []),
    ...(isSvg ? [modeItem("svgfx", t("效果预览"), Eye)] : []),
    ...(!mime ? [modeItem("text", t("文本"), AlignLeft)] : []),
    ...(canHex ? [modeItem("hex", t("十六进制"), Binary)] : []),
    ...(canEdit ? [modeItem("edit", t("编辑"), PenLine)] : []),
    { key: "reload", label: t("重新读取"), icon: <RefreshCw size={14} />, onClick: requestReload },
    { key: "download", label: t("下载"), icon: <Download size={14} />, disabled: size !== undefined && size > limits.stream, onClick: () => onDownload({ ...file, size }) },
    { key: "detail", label: t("详细信息"), icon: <Info size={14} />, onClick: () => setDetailOpen(true) },
    ...(tab.text != null ? [{ key: "copy-full", label: t("复制全文"), icon: <FileText size={14} />, onClick: copyFullText }] : []),
    ...(onLocate ? [{ key: "locate", label: t("定位到所在目录"), icon: <Crosshair size={14} />, onClick: onLocate }] : []),
    ...(onCloseTab ? [{ key: "close", label: t("关闭标签"), icon: <X size={14} />, danger: true, onClick: onCloseTab }] : []),
  ];
  const detailRows: Array<[string, string]> = [
    [t("文件名"), file.name],
    [t("完整路径"), file.path],
    [t("所在设备"), peerName ?? file.peerId],
    [t("大小"), size === undefined ? "—" : `${byteSize(size)}${t("（{{n}} 字节）", { n: size })}`],
    [t("修改时间"), data?.modifiedAt ? timestampFull(data.modifiedAt) : "—"],
    [t("类型"), data?.mime || mime || (isSvg ? "image/svg+xml" : isMarkdown ? "Markdown" : t("文件"))],
    [t("修订号"), data?.revision === undefined ? "—" : String(data.revision)],
  ];
  const displayText = localText;
  // 代码高亮懒加载（用户 2026-12-29）：打开文本预览才动态 import 高亮模块，
  // 不进首屏包；加载完成前先显示转义纯文本行。
  const [codeLines, setCodeLines] = useState<string[]>([]);
  useEffect(() => {
    if (mode !== "text" || tab.text == null) { setCodeLines([]); return; }
    let cancelled = false;
    const plain = displayText.split("\n").map((line) => line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
    setCodeLines(plain);
    void import("@/lib/highlight").then(({ highlightLines }) => {
      if (!cancelled) setCodeLines(highlightLines(displayText, file.name));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [mode, tab.text, displayText, file.name]);
  const draftLines = useMemo(() => (editing ? displayText.split("\n").length : 0), [editing, displayText]);
  const hexPageRows = useMemo(
    () => (hex ? hexRows(hex, page * 8192, Math.min((page + 1) * 8192, hex.length)) : []),
    [hex, page],
  );
  const failed = !!error && !data && !loading;

  return (
    <Block variant="outlined" padding={0} style={{ display: "flex", flexDirection: "column", maxHeight: "var(--mesh-file-viewer-max-height, 82dvh)", height: "var(--mesh-file-viewer-height, auto)", minHeight: "var(--mesh-file-viewer-min-height, min(560px, 82dvh))", minWidth: 0, overflow: "hidden" }}>
      <div data-preview-header style={{ minWidth: 0, flexShrink: 0, borderBottom: "1px solid var(--lobe-color-border)", padding: "8px 12px" }}>
        <Flexbox horizontal align="center" gap={6} style={{ flexWrap: "nowrap" }}>
          <Text as="h2" fontSize={14} strong ellipsis style={{ margin: 0, minWidth: 0, flex: "1 1 auto" }} title={file.path}>{file.name}{hasDraft ? " *" : ""}</Text>
          {!editing && hasDraft && <Tag color="orange">{t("未保存草稿")}</Tag>}
          {data?.truncated && (
            <HelpTip
              label={t("预览内容已截断")}
              help={`${t("文件较大，仅显示部分内容，不可编辑")} ${t("文本预览已按 {{size}} 上限截断。", { size: byteSize(limit) })}`}
            />
          )}
          {mode === "hex" && <HelpTip label={t("十六进制")} help={t("只读十六进制视图")} />}
          {editing && (
            <>
              <Button htmlType="button" size="small" variant="ghost" disabled={saving || !hasDraft} onClick={() => setConfirmAction("discard")}>{t("放弃修改")}</Button>
              <Button htmlType="button" size="small" variant="primary" loading={saving} disabled={saving || !hasDraft} onClick={() => void save()}>{saving ? t("保存中…") : t("保存")}</Button>
            </>
          )}
          {fxKind === "md" && !editing && <Button htmlType="button" size="small" variant="ghost" icon={<Eye size={14} />} onClick={() => openMode(mode === "markdown" ? "text" : "markdown")}>{mode === "markdown" ? t("查看源码") : t("效果预览")}</Button>}
          {fxKind === "html" && !editing && <Button htmlType="button" size="small" variant="ghost" icon={<Eye size={14} />} onClick={() => openMode(mode === "htmlfx" ? "text" : "htmlfx")}>{mode === "htmlfx" ? t("查看源码") : t("效果预览")}</Button>}
          {fxKind === "svg" && !editing && <Button htmlType="button" size="small" variant="ghost" icon={<Eye size={14} />} onClick={() => openMode(mode === "svgfx" ? "text" : "svgfx")}>{mode === "svgfx" ? t("查看源码") : t("效果预览")}</Button>}
          {canEdit && <Button htmlType="button" size="small" variant="ghost" onClick={() => openMode(editing ? "text" : "edit")}>{editing ? t("预览") : t("编辑")}</Button>}
          <DropdownMenu placement="bottomRight" items={menuItems}>
            <ActionIcon icon={MoreHorizontal} size="small" title={t("文件操作")} aria-label={t("文件操作")} />
          </DropdownMenu>
          {onCloseTab && <ActionIcon icon={X} size="small" title={t("关闭标签")} aria-label={t("关闭标签")} onClick={onCloseTab} />}
        </Flexbox>
      </div>
      <div data-preview-body style={{ position: "relative", flex: 1, display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0 }}>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0, overflowY: "auto", overflowX: "hidden", padding: mode === "text" || mode === "edit" ? 0 : 12, overflowWrap: "anywhere" }}>
        <Flexbox gap={12} style={{ flex: 1, minHeight: 0 }}>
          {!failed && error && <Feedback inline error={error} />}
          {!failed && !loading && <Feedback message={message} />}
          {failed && (
            <Flexbox gap={10} style={{ padding: 4 }}>
              <Text fontSize={14} style={{ color: "var(--lobe-color-error)" }}>{error}</Text>
              <Flexbox horizontal gap={4} style={{ flexWrap: "wrap" }}>
                {tab.text === null && canHex && <Button htmlType="button" size="small" variant="ghost" onClick={() => openMode("hex")}>{t("十六进制查看")}</Button>}
                <Button htmlType="button" size="small" variant="ghost" onClick={requestReload}>{t("重试")}</Button>
                <Button htmlType="button" size="small" variant="ghost" onClick={() => onDownload({ ...file, size })}>{t("下载")}</Button>
                {onCloseTab && <Button htmlType="button" size="small" variant="ghost" onClick={onCloseTab}>{t("关闭标签")}</Button>}
              </Flexbox>
            </Flexbox>
          )}
          {mode === "media" && media && (mime?.startsWith("image/") ? <img src={media} alt={file.name} onClick={() => setImgActual((value) => !value)} style={imgActual ? { maxWidth: "none", objectFit: "contain", cursor: "zoom-out" } : { flex: "1 1 auto", minHeight: 0, width: "100%", objectFit: "contain", cursor: "zoom-in" }} />
            : mime?.startsWith("audio/") ? <audio ref={(element) => { mediaElement.current = element; }} controls src={media} style={{ width: "100%" }} />
              : <video ref={(element) => { mediaElement.current = element; }} controls playsInline src={media} style={{ flex: "1 1 auto", minHeight: 0, width: "100%" }} />)}
          {mode === "hex" && hex && (
            <>
              <div style={{ overflowX: "auto" }}>
                <table style={{ borderCollapse: "collapse", fontFamily: "Menlo, Consolas, monospace", fontSize: 12, whiteSpace: "pre" }}>
                  <thead><tr><th style={{ textAlign: "left", padding: "2px 8px" }}>{t("偏移")}</th><th style={{ textAlign: "left", padding: "2px 8px" }}>{t("十六进制")}</th><th style={{ textAlign: "left", padding: "2px 8px" }}>ASCII</th></tr></thead>
                  <tbody>{hexPageRows.map((row) => <tr key={row.offset}><td style={{ padding: "1px 8px", color: "var(--lobe-color-text-secondary)" }}>{row.offset}</td><td style={{ padding: "1px 8px" }}>{row.hex}</td><td style={{ padding: "1px 8px" }}>{row.ascii}</td></tr>)}</tbody>
                </table>
              </div>
              <Pager page={page} count={hex.length} size={8192} onPage={setPage} />
            </>
          )}
          {editing && tab.text != null && !data?.truncated && (
            <div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
              <div ref={gutterRef} aria-hidden="true" style={{ flex: "0 0 auto", overflow: "hidden", textAlign: "right", padding: "8px 10px 8px 12px", marginRight: 0, color: "var(--lobe-color-text-secondary)", opacity: 0.7, fontFamily: "Menlo, Consolas, monospace", fontSize: 13, lineHeight: "18px", borderRight: "1px solid var(--lobe-color-border)", minWidth: 52, userSelect: "none", height: "100%" }}>
                {Array.from({ length: draftLines }, (_, index) => <div key={index}>{index + 1}</div>)}
              </div>
              <textarea ref={areaRef} aria-label={t("文件编辑器")} spellCheck={false} value={displayText} disabled={saving}
                onChange={(event) => handleEditorChange(event.target.value)}
                onBlur={flushDraft}
                onScroll={(event) => { if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop; }}
                onKeyDown={handleEditorKeyDown}
                style={{
                  flex: 1, minWidth: 0, minHeight: 0, height: "100%", boxSizing: "border-box", display: "block",
                  padding: "8px 12px", outline: "none", resize: "none", border: "none",
                  background: "transparent", color: "var(--lobe-color-text)",
                  fontFamily: "Menlo, Consolas, monospace", fontSize: 13, lineHeight: "18px", whiteSpace: "pre", overflowX: "auto", overflowY: "auto",
                }} />
            </div>
          )}
          {(mode === "text" || mode === "markdown" || mode === "htmlfx" || mode === "svgfx") && tab.text === null && !failed && (
            <Flexbox gap={8}>
              <Text type="secondary" fontSize={14}>{t("二进制文件，可使用十六进制查看或下载。")}</Text>
              <Flexbox horizontal gap={6}>
                {canHex && <Button htmlType="button" size="small" variant="outline" onClick={() => openMode("hex")}>{t("十六进制查看")}</Button>}
                <Button htmlType="button" size="small" variant="outline" onClick={() => onDownload({ ...file, size })}>{t("下载")}</Button>
              </Flexbox>
            </Flexbox>
          )}
          {mode === "htmlfx" && tab.text != null && <iframe title={t("HTML 效果预览")} sandbox="allow-scripts" srcDoc={displayText} style={{ width: "100%", flex: "1 1 auto", minHeight: "55dvh", border: "1px solid var(--lobe-color-border)", borderRadius: 8, background: "#fff" }} />}
          {mode === "svgfx" && tab.text != null && <iframe title={t("SVG 预览")} sandbox="" srcDoc={svgPreviewDoc(displayText)} style={{ width: "100%", flex: "1 1 auto", minHeight: "55dvh", border: "1px solid var(--lobe-color-border)", borderRadius: 8, background: "#fff" }} />}
          {mode === "markdown" && tab.text != null && <MeshMarkdown text={displayText} />}
          {mode === "text" && tab.text != null && (
            <div className="fm-code" style={{ flex: "1 1 auto", minHeight: 0 }}>
              {codeLines.map((html, index) => (
                <div key={index} className="fm-code-row"><span className="fm-ln">{index + 1}</span><span className="fm-lc" dangerouslySetInnerHTML={{ __html: html || " " }} /></div>
              ))}
            </div>
          )}
        </Flexbox>
        </div>
        {loading && (
          <div aria-live="polite" style={{ position: "absolute", inset: 0, zIndex: 5, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, background: "color-mix(in srgb, var(--lobe-color-bg-container) 72%, transparent)", backdropFilter: "blur(2px)" }}>
            <LoaderCircle size={28} style={{ animation: "spin 1s linear infinite", color: "var(--lobe-color-text-secondary)" }} />
            <Text type="secondary" fontSize={13}>{t("正在读取文件…")}</Text>
          </div>
        )}
      </div>
      <Modal open={detailOpen} title={t("详细信息")} footer={null} onCancel={() => setDetailOpen(false)}>
        <Flexbox gap={10}>
          {detailRows.map(([label, value]) => (
            <Flexbox key={label} horizontal gap={12} align="flex-start">
              <Text type="secondary" fontSize={13} style={{ width: 76, flexShrink: 0 }}>{label}</Text>
              <Text fontSize={13} style={{ minWidth: 0, wordBreak: "break-all" }}>{value}</Text>
            </Flexbox>
          ))}
        </Flexbox>
      </Modal>
      <Modal
        open={confirmAction !== null}
        onCancel={() => setConfirmAction(null)}
        title={confirmAction === "reload" ? t("重新读取") : t("放弃修改")}
        footer={(
          <>
            <Button htmlType="button" variant="outline" onClick={() => setConfirmAction(null)}>{t("取消")}</Button>
            <Button htmlType="button" variant="primary" danger onClick={() => { if (confirmAction === "reload") doReload(true); else discardDraft(); }}>
              {confirmAction === "reload" ? t("放弃修改并重新读取") : t("放弃修改")}
            </Button>
          </>
        )}
      >
        <Text fontSize={14}>
          {confirmAction === "reload"
            ? t("「{{name}}」有未保存的修改，重新读取将覆盖当前草稿，确定继续吗？", { name: file.name })
            : t("确定放弃对「{{name}}」的未保存修改吗？", { name: file.name })}
        </Text>
      </Modal>
    </Block>
  );
}
