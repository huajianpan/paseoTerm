import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActionIcon, Block, Button, DropdownMenu, Flexbox, Text } from "@lobehub/ui";
import { AlignLeft, Binary, Check, Crosshair, Download, Eye, FileText, Image as ImageIcon, Info, MoreHorizontal, PenLine, RefreshCw, X } from "lucide-react";
import { CopyButton, MeshMarkdown } from "@/components/markdown";
import { Modal } from "@/components/page-dialogs";
import { byteSize, Feedback, Pager, timestampFull } from "@/components/page-tools";
import type { Mesh } from "@/hooks/use-mesh";
import { usePageActive } from "@/hooks/use-page-active";
import { errorMessage } from "@/lib/api";
import { decodeBytes } from "@/lib/file-transfer";
import { fsRequest, mediaType, readStream, type FileLimits, type FileRead, type FileRef } from "@/lib/files";
import { highlightLines } from "@/lib/highlight";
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

export function FileViewer({ mesh, tab, limits, onPatch, onDownload, onSaved, peerName, onCloseTab, onLocate, registerSaver }: {
  mesh: Mesh; tab: FileTab; limits: FileLimits; onPatch: (id: string, changes: Partial<FileTab>) => void; onDownload: (file: FileRef) => void; onSaved: () => void;
  peerName?: string; onCloseTab?: () => void; onLocate?: () => void;
  registerSaver?: (id: string, save: (() => Promise<boolean>) | undefined) => void;
}) {
  const [error, setError] = useState("");
  const { t } = useTranslation();
  const active = usePageActive();
  const [message, setMessage] = useState<UiMessage>("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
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
  const { file, data, draft } = tab;
  const size = data?.size ?? file.size;
  const mime = mediaType(file.name, data?.mime ?? file.mime);
  const isMarkdown = /\.(md|markdown|mdown|mkd)$/i.test(file.name) || data?.mime === "text/markdown";
  const isHtml = /\.(html|htm)$/i.test(file.name);
  const fxKind = isMarkdown ? "md" : isHtml ? "html" : null;
  const mode = tab.mode || (mime ? "media" : isMarkdown ? "markdown" : "text");
  const limit = mode === "hex" ? limits.hex : mode === "media" ? limits.stream : editRead ? limits.edit : limits.preview;
  const { send, subscribe, generation, status } = mesh;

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

  useEffect(() => {
    if (status !== "connected") { work.current?.abort(); return; }
    if ((mode === "text" || mode === "markdown" || mode === "edit" || mode === "htmlfx") && tab.data && revision === 0 && !editRead) return;
    const controller = new AbortController();
    work.current = controller;
    setLoading(true);
    setError("");
    setPage(0);
    const channel = { send, subscribe };

    async function read() {
      if (mode === "media" || mode === "hex") {
        const output = await readStream(channel, file, limit, { signal: controller.signal });
        if (controller.signal.aborted) { output.dispose(); return; }
        if (mode === "hex") {
          try { const bytes = new Uint8Array(await output.blob.arrayBuffer()); if (!controller.signal.aborted) setHex(bytes); }
          finally { output.dispose(); }
        } else {
          const url = URL.createObjectURL(output.blob.slice(0, output.blob.size, mime));
          dispose.current?.();
          dispose.current = () => { URL.revokeObjectURL(url); output.dispose(); };
          setMedia(url);
        }
        return;
      }
      const read = await fsRequest<FileRead>(channel, file.peerId, "read", { path: file.path, maxBytes: limit }, { signal: controller.signal });
      const bytes = decodeBytes(read.contentB64 ?? "");
      let text: string | null = null;
      if (!bytes.includes(0)) {
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: !!read.truncated }); }
        catch {}
      }
      if (controller.signal.aborted) return;
      onPatch(tab.id, { data: { ...read, contentB64: "" }, text });
      // 底部常驻上限说明已移除（用户 2026-12-25）：只在真正触发截停时 Toast 提示一次。
      if (read.truncated) setMessage(uiMessage("文本预览已按 {{size}} 上限截断。", { size: byteSize(limit) }));
      if (editRead && text !== null && !read.truncated) onPatch(tab.id, { mode: "edit" });
    }
    void read().catch((failure) => { if (!controller.signal.aborted) setError(errorMessage(failure)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); };
  }, [tab.id, file, mode === "media", mode === "hex", editRead, limit, revision, send, subscribe, onPatch, generation, status]);

  useEffect(() => () => { dispose.current?.(); }, []);

  // classic fmReloadTab parity: a re-read restores the editor's
  // scroll position and selection once the fresh text lands.
  useEffect(() => {
    if (loading || !viewKeep.current) return;
    const keep = viewKeep.current;
    viewKeep.current = null;
    const area = areaRef.current;
    if (!area) return;
    area.scrollTop = keep.scroll;
    if (keep.start !== null) { try { area.setSelectionRange(keep.start, keep.end); } catch {} }
  }, [loading]);

  function reload() {
    const area = areaRef.current;
    if (area) viewKeep.current = { scroll: area.scrollTop, start: area.selectionStart, end: area.selectionEnd };
    if (mode === "media") { dispose.current?.(); dispose.current = undefined; setMedia(""); }
    setHex(undefined);
    refresh((current) => current + 1);
  }

  function openMode(value: string) {
    setError(""); setMessage(""); setPage(0); setLoading(false);
    if (mode === "media" && value !== "media") { dispose.current?.(); dispose.current = undefined; setMedia(""); }
    if (value === "edit" && data?.truncated) { setEditRead(true); refresh((current) => current + 1); return; }
    onPatch(tab.id, { mode: value });
  }

  async function save(): Promise<boolean> {
    if (!data || tab.text == null || data.truncated || saving) return false;
    const text = draft ?? tab.text;
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > limits.edit) { setError(t("内容超过编辑上限 {{size}}", { size: byteSize(limits.edit) })); return false; }
    setError(""); setMessage(""); setSaving(true);
    try {
      const answer = await fsRequest<Partial<FileRead>>(mesh, file.peerId, "write", {
        path: file.path, content: text, expectedModifiedAt: data.modifiedAt, expectedRevision: data.revision,
      });
      onPatch(tab.id, { text, draft: undefined, data: { ...data, ...answer, size: answer.size ?? bytes } });
      setMessage(uiMessage("文件已保存")); onSaved();
      return true;
    } catch (failure) { setError(errorMessage(failure)); return false; }
    finally { setSaving(false); }
  }
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    registerSaver?.(tab.id, () => saveRef.current());
    return () => registerSaver?.(tab.id, undefined);
  }, [registerSaver, tab.id]);

  const canEdit = tab.text != null && (size ?? 0) <= limits.edit && !mime;
  const canHex = (size ?? 0) <= limits.hex;
  const editing = mode === "edit";
  const modeItem = (value: string, label: string, icon: typeof FileText) => ({
    key: `mode-${value}`, label, icon: mode === value ? <Check size={14} /> : (() => { const Icon = icon; return <Icon size={14} />; })(),
    onClick: () => openMode(value),
  });
  const menuItems = [
    ...(mime ? [modeItem("media", t("媒体"), ImageIcon)] : []),
    ...(isMarkdown ? [modeItem("markdown", "Markdown", FileText)] : []),
    ...(isHtml ? [modeItem("htmlfx", t("效果预览"), Eye)] : []),
    ...(!mime ? [modeItem("text", t("文本"), AlignLeft)] : []),
    ...(canHex ? [modeItem("hex", t("十六进制"), Binary)] : []),
    ...(canEdit ? [modeItem("edit", t("编辑"), PenLine)] : []),
    { key: "reload", label: t("重新读取"), icon: <RefreshCw size={14} />, onClick: reload },
    { key: "download", label: t("下载"), icon: <Download size={14} />, disabled: size !== undefined && size > limits.stream, onClick: () => onDownload({ ...file, size }) },
    { key: "detail", label: t("详细信息"), icon: <Info size={14} />, onClick: () => setDetailOpen(true) },
    ...(tab.text != null ? [{ key: "copy-full", label: t("复制全文"), icon: <FileText size={14} />, onClick: () => void navigator.clipboard?.writeText(tab.text || "") }] : []),
    ...(onLocate ? [{ key: "locate", label: t("定位到所在目录"), icon: <Crosshair size={14} />, onClick: onLocate }] : []),
    ...(onCloseTab ? [{ key: "close", label: t("关闭标签"), icon: <X size={14} />, danger: true, onClick: onCloseTab }] : []),
  ];
  const detailRows: Array<[string, string]> = [
    [t("文件名"), file.name],
    [t("完整路径"), file.path],
    [t("所在设备"), peerName ?? file.peerId],
    [t("大小"), size === undefined ? "—" : `${byteSize(size)}${t("（{{n}} 字节）", { n: size })}`],
    [t("修改时间"), data?.modifiedAt ? timestampFull(data.modifiedAt) : "—"],
    [t("类型"), data?.mime || mime || (isMarkdown ? "Markdown" : t("文件"))],
    [t("修订号"), data?.revision === undefined ? "—" : String(data.revision)],
  ];
  const metaLine = `${t("大小")}：${size === undefined ? "—" : byteSize(size)} · ${t("类型")}：${data?.mime || mime || ""} · ${t("修改时间")}：${data?.modifiedAt ? new Date(data.modifiedAt).toLocaleString() : ""}`;
  const text = draft ?? tab.text ?? "";
  const codeLines = mode === "text" && tab.text != null ? highlightLines(tab.text, file.name) : [];
  const draftLines = text.split("\n").length;
  const hexPageRows = hex ? hexRows(hex, page * 8192, Math.min((page + 1) * 8192, hex.length)) : [];
  const failed = !!error && !data && !loading;

  return (
    <Block variant="outlined" padding={0} style={{ display: "flex", flexDirection: "column", maxHeight: "var(--mesh-file-viewer-max-height, 82dvh)", height: "var(--mesh-file-viewer-height, auto)", minHeight: "var(--mesh-file-viewer-min-height, min(560px, 82dvh))", minWidth: 0, overflow: "hidden" }}>
      <div data-preview-header style={{ minWidth: 0, flexShrink: 0, borderBottom: "1px solid var(--lobe-color-border)", padding: "8px 12px" }}>
        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "nowrap" }}>
          <Text as="h2" fontSize={14} strong ellipsis style={{ margin: 0, minWidth: 0, flex: "1 1 auto" }} title={file.path}>{file.name}{draft !== undefined ? " *" : ""}</Text>
          {data?.truncated && <Text type="secondary" fontSize={12}>{t("文件较大，仅显示部分内容，不可编辑")}</Text>}
          {editing && <Button htmlType="button" size="small" variant="primary" loading={saving} disabled={saving || draft === undefined} onClick={() => void save()}>{saving ? t("保存中…") : t("保存")}</Button>}
          {fxKind === "md" && !editing && <Button htmlType="button" size="small" variant="ghost" icon={<Eye size={14} />} onClick={() => openMode(mode === "markdown" ? "text" : "markdown")}>{mode === "markdown" ? t("查看源码") : t("效果预览")}</Button>}
          {fxKind === "html" && !editing && <Button htmlType="button" size="small" variant="ghost" icon={<Eye size={14} />} onClick={() => openMode(mode === "htmlfx" ? "text" : "htmlfx")}>{mode === "htmlfx" ? t("查看源码") : t("效果预览")}</Button>}
          {canEdit && <Button htmlType="button" size="small" variant="ghost" onClick={() => openMode(editing ? "text" : "edit")}>{editing ? t("预览") : t("编辑")}</Button>}
          <span style={{ position: "relative", display: "inline-flex", flexShrink: 0 }}>
            <ActionIcon icon={MoreHorizontal} size="small" title={t("文件操作")} aria-label={t("文件操作")} onClick={() => setMenuOpen(!menuOpen)} />
            {menuOpen && (
              <span className="mesh-file-viewer-menu">
                {menuItems.map((item: any) => (
                  <button key={item.key} type="button" disabled={item.disabled} style={item.danger ? { color: "#ff4d4f" } : undefined}
                    onClick={() => { setMenuOpen(false); item.onClick?.(); }}>{item.icon}{item.label}</button>
                ))}
              </span>
            )}
          </span>
          {onCloseTab && <ActionIcon icon={X} size="small" title={t("关闭标签")} aria-label={t("关闭标签")} onClick={onCloseTab} />}
        </Flexbox>
      </div>
      <div data-preview-body style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0, overflowY: "auto", overflowX: "hidden", padding: mode === "text" || mode === "edit" ? 0 : 12, overflowWrap: "anywhere" }}>
        <Flexbox gap={12} style={{ flex: 1, minHeight: 0 }}>
          {!failed && <Feedback inline error={error} message={loading ? t("正在读取文件…") : undefined} />}
          {!failed && !loading && <Feedback message={message} />}
          {failed && (
            <Flexbox gap={10} style={{ padding: 4 }}>
              <Text fontSize={14} style={{ color: "var(--lobe-color-error)" }}>{error}</Text>
              <Flexbox horizontal gap={4} style={{ flexWrap: "wrap" }}>
                {tab.text === null && canHex && <Button htmlType="button" size="small" variant="ghost" onClick={() => openMode("hex")}>{t("十六进制查看")}</Button>}
                <Button htmlType="button" size="small" variant="ghost" onClick={reload}>{t("重试")}</Button>
                <Button htmlType="button" size="small" variant="ghost" onClick={() => onDownload({ ...file, size })}>{t("下载")}</Button>
                {onCloseTab && <Button htmlType="button" size="small" variant="ghost" onClick={onCloseTab}>{t("关闭标签")}</Button>}
              </Flexbox>
            </Flexbox>
          )}
          {mode === "media" && media && (mime.startsWith("image/") ? <img src={media} alt={file.name} onClick={() => setImgActual((value) => !value)} style={{ maxHeight: imgActual ? undefined : "55dvh", maxWidth: imgActual ? "none" : "100%", objectFit: "contain", cursor: imgActual ? "zoom-out" : "zoom-in" }} />
            : mime.startsWith("audio/") ? <audio ref={(element) => { mediaElement.current = element; }} controls src={media} style={{ width: "100%" }} />
              : <video ref={(element) => { mediaElement.current = element; }} controls playsInline src={media} style={{ maxHeight: "55dvh", width: "100%" }} />)}
          {mode === "hex" && hex && (
            <>
              <div style={{ overflowX: "auto" }}>
                <table style={{ borderCollapse: "collapse", fontFamily: "Menlo, Consolas, monospace", fontSize: 12, whiteSpace: "pre" }}>
                  <thead><tr><th style={{ textAlign: "left", padding: "2px 8px" }}>{t("偏移")}</th><th style={{ textAlign: "left", padding: "2px 8px" }}>{t("十六进制")}</th><th style={{ textAlign: "left", padding: "2px 8px" }}>ASCII</th></tr></thead>
                  <tbody>{hexPageRows.map((row) => <tr key={row.offset}><td style={{ padding: "1px 8px", color: "var(--lobe-color-text-secondary)" }}>{row.offset}</td><td style={{ padding: "1px 8px" }}>{row.hex}</td><td style={{ padding: "1px 8px" }}>{row.ascii}</td></tr>)}</tbody>
                </table>
              </div>
              <Pager page={page} count={hex.length} size={8192} onPage={setPage} />
              <Text type="secondary" fontSize={12}>{t("只读十六进制视图")}</Text>
            </>
          )}
          {editing && tab.text != null && !data?.truncated && (
            <div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
              <div ref={gutterRef} aria-hidden="true" style={{ flex: "0 0 auto", overflow: "hidden", textAlign: "right", padding: "8px 10px 8px 12px", marginRight: 0, color: "var(--lobe-color-text-secondary)", opacity: 0.7, fontFamily: "Menlo, Consolas, monospace", fontSize: 13, lineHeight: "18px", borderRight: "1px solid var(--lobe-color-border)", minWidth: 52, userSelect: "none", height: "100%" }}>
                {Array.from({ length: draftLines }, (_, index) => <div key={index}>{index + 1}</div>)}
              </div>
              <textarea ref={areaRef} aria-label={t("文件编辑器")} spellCheck={false} value={text} disabled={saving}
                onChange={(event) => onPatch(tab.id, { draft: event.target.value === tab.text ? undefined : event.target.value })}
                onScroll={(event) => { if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop; }}
                onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void save(); } }}
                style={{
                  flex: 1, minWidth: 0, minHeight: 0, height: "100%", boxSizing: "border-box", display: "block",
                  padding: "8px 12px", outline: "none", resize: "none", border: "none",
                  background: "transparent", color: "var(--lobe-color-text)",
                  fontFamily: "Menlo, Consolas, monospace", fontSize: 13, lineHeight: "18px", whiteSpace: "pre-wrap", overflowWrap: "anywhere", overflowX: "hidden", overflowY: "auto",
                }} />
            </div>
          )}
          {(mode === "text" || mode === "markdown" || mode === "htmlfx") && tab.text === null && !failed && <Text type="secondary" fontSize={14}>{t("二进制文件，可使用十六进制查看或下载。")}</Text>}
          {mode === "htmlfx" && tab.text != null && <iframe title={t("HTML 效果预览")} sandbox="allow-scripts" srcDoc={tab.text} style={{ width: "100%", height: "55dvh", border: "1px solid var(--lobe-color-border)", borderRadius: 8, background: "#fff" }} />}
          {mode === "markdown" && tab.text != null && (
            <>
              {data?.truncated && <Text type="secondary" fontSize={12}>{t("文本预览已按 {{size}} 上限截断。", { size: byteSize(limits.preview) })}</Text>}
              <MeshMarkdown text={tab.text} />
            </>
          )}
          {mode === "text" && tab.text != null && (
            <>
              {data?.truncated && <Text type="secondary" fontSize={12} style={{ padding: "8px 12px 0" }}>{t("文本预览已按 {{size}} 上限截断。", { size: byteSize(limits.preview) })}</Text>}
              <div className="fm-code">
                {codeLines.map((html, index) => (
                  <div key={index} className="fm-code-row"><span className="fm-ln">{index + 1}</span><span className="fm-lc" dangerouslySetInnerHTML={{ __html: html || " " }} /></div>
                ))}
              </div>
            </>
          )}
        </Flexbox>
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
    </Block>
  );
}
