import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronRight, Download, Eye, File, FileText, ImageIcon } from "lucide-react";
import { ActionIcon, Block, Button, Flexbox, Text } from "@lobehub/ui";
import { byteSize, Feedback } from "@/components/page-tools";
import type { QueueChat } from "@/hooks/use-chat-outbox";
import type { Mesh } from "@/hooks/use-mesh";
import { errorMessage } from "@/lib/api";
import type { Attachment } from "@/lib/chat";
import { fileLimits, fsRequest, readStream, type FileRead } from "@/lib/files";
import { decodeBytes, saveBlob } from "@/lib/file-transfer";
import type { ReplyOption } from "../../../worker/chat-options.js";
import { classifyFile } from "../../../worker/file-types.js";

export type MessageFile = {
  name: string; mime?: string; size?: number; content?: string; contentB64?: string; truncated?: boolean;
  to?: Attachment["to"]; failed?: string[];
};

const CHAT_FILE_LIMITS = fileLimits();
const PREVIEW_HEAD = "<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src blob:; style-src 'unsafe-inline'\">";
type PreviewFile = { blob: Blob; size: number; mime?: string; truncated?: boolean };

function fileSize(file: MessageFile) {
  if (typeof file.content === "string") return new TextEncoder().encode(file.content).length;
  const base64 = file.contentB64;
  if (typeof base64 !== "string") return file.size ?? 0;
  return base64.length * 3 / 4 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
}

async function readText({ blob, truncated }: PreviewFile) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding).decode(bytes, { stream: truncated });
}

function showBlobPreview(tab: Window, blob: Blob, image: boolean, dispose?: () => void) {
  const source = URL.createObjectURL(blob);
  const address = image ? URL.createObjectURL(new Blob([
    PREVIEW_HEAD, `<img style="display:block;max-width:100%;margin:auto" alt="" src="${source}">`,
  ], { type: "text/html;charset=utf-8" })) : source;
  function revoke() {
    URL.revokeObjectURL(source);
    if (address !== source) URL.revokeObjectURL(address);
  }
  try { tab.location.replace(address); }
  catch (failure) { revoke(); throw failure; }
  setTimeout(() => { revoke(); dispose?.(); }, 5 * 60 * 1000);
}

function textPreview(name: string, content: string) {
  const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
  return new Blob([PREVIEW_HEAD, `<title>${escape(name)}</title><pre style="font-family:monospace;white-space:pre-wrap;overflow-wrap:anywhere;tab-size:4">\n`,
    escape(content), "</pre>"], { type: "text/html;charset=utf-8" });
}

async function binaryPreview(name: string, { blob, size }: PreviewFile) {
  const prefix = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
  const rows: string[] = [];
  for (let offset = 0; offset < prefix.length; offset += 16) {
    const bytes = Array.from(prefix.subarray(offset, offset + 16), (byte) => byte.toString(16).padStart(2, "0"));
    rows.push(`${offset.toString(16).padStart(4, "0")}  ${bytes.join(" ")}`);
  }
  return textPreview(name, `${name} · ${byteSize(size)}\n\n${rows.join("\n")}${prefix.length < size ? "\n…" : ""}`);
}

export function MessageFileCard({ file, mesh, onlinePeers }: { file: MessageFile; mesh: Mesh; onlinePeers: ReadonlySet<string> }) {
  const { t } = useTranslation();
  const { name, content, contentB64 } = file;
  const { send, subscribe, status } = mesh;
  const destinations = Array.isArray(file.to) ? file.to.filter((target) => target && typeof target.peer === "string" && typeof target.path === "string" && target.path) : [];
  const target = destinations.find((entry) => onlinePeers.has(entry.peer)) ?? destinations[0];
  const peerId = target?.peer;
  const path = target?.path;
  const peerOnline = !!peerId && onlinePeers.has(peerId);
  const inline = typeof content === "string" || typeof contentB64 === "string";
  const accessible = inline || (!!peerId && !!path && status === "connected");
  const [remoteMime, setRemoteMime] = useState<string>();
  const { kind, mime } = useMemo(() => classifyFile(name, file.mime ?? remoteMime, typeof content === "string"), [name, file.mime, remoteMime, content]);
  const size = useMemo(() => fileSize(file), [file]);
  const image = kind === "image" || kind === "svg";
  const [thumbnail, setThumbnail] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [text, setText] = useState<{ value: string; truncated?: boolean }>();
  const card = useRef<HTMLDivElement>(null);
  const work = useRef<AbortController | undefined>(undefined);
  const loadPreview = useCallback(async (signal: AbortSignal): Promise<PreviewFile> => {
    if (inline) {
      const blob = new Blob([content ?? decodeBytes(contentB64 ?? "")]);
      return { blob, size: blob.size };
    }
    if (!peerId || !path) throw new Error(t("无法读取文件"));
    const data = await fsRequest<FileRead>({ send, subscribe }, peerId, "read", { path, maxBytes: CHAT_FILE_LIMITS.preview }, { signal });
    const blob = new Blob([decodeBytes(data.contentB64)]);
    return { blob, size: data.size, mime: data.mime, truncated: data.truncated || blob.size < data.size };
  }, [inline, content, contentB64, peerId, path, send, subscribe, t]);

  useEffect(() => () => { work.current?.abort(); }, []);

  useEffect(() => {
    if (!image || !accessible) return;
    if (!inline && !peerOnline) return;
    const controller = new AbortController();
    let url = "";
    let observer: IntersectionObserver | undefined;
    async function load() {
      try {
        const data = await loadPreview(controller.signal);
        if (controller.signal.aborted || data.truncated) return;
        url = URL.createObjectURL(data.blob.slice(0, data.blob.size, mime));
        setThumbnail(url);
      } catch {}
    }
    if (inline) void load();
    else if (card.current && (file.size ?? 0) <= CHAT_FILE_LIMITS.preview) {
      observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) { observer?.disconnect(); void load(); }
      });
      observer.observe(card.current);
    }
    return () => {
      controller.abort();
      observer?.disconnect();
      if (url) {
        URL.revokeObjectURL(url);
        setThumbnail("");
      }
    };
  }, [image, accessible, inline, peerOnline, file.size, mime, loadPreview]);

  async function perform(operation: (signal: AbortSignal) => Promise<void>, fallback: string) {
    if (work.current) return;
    const controller = new AbortController();
    work.current = controller;
    setBusy(true);
    setError("");
    try { await operation(controller.signal); }
    catch (failure) { if (!controller.signal.aborted) setError(inline ? fallback : errorMessage(failure)); }
    finally {
      work.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function download() {
    void perform(async (signal) => {
      if (inline) {
        const { blob } = await loadPreview(signal);
        const original = classifyFile(name);
        const downloadName = typeof content === "string" && kind === "text" && original.kind === "binary" && original.mime !== "application/octet-stream" ? `${name}.txt` : name;
        if (!signal.aborted) saveBlob(blob.slice(0, blob.size, mime), downloadName);
      } else if (peerId && path) {
        const output = await readStream(mesh, { name, kind: "file", peerId, path, size: file.size }, CHAT_FILE_LIMITS.stream, { signal });
        if (signal.aborted) output.dispose();
        else saveBlob(output.blob, name, output.dispose);
      }
    }, t("无法生成下载文件 {{name}}", { name }));
  }

  function openPreview() {
    if (work.current) return;
    const failure = t("无法预览文件 {{name}}", { name });
    const tab = window.open("about:blank", "_blank");
    if (!tab) { setError(failure); return; }
    tab.opener = null;
    void perform(async (signal) => {
      let navigated = false;
      let dispose: (() => void) | undefined;
      try {
        if (kind === "pdf" && navigator.pdfViewerEnabled === false) {
          showBlobPreview(tab, textPreview(name, t("此浏览器不支持 PDF 预览，请使用下载按钮。")), false);
          navigated = true;
          return;
        }
        let data: PreviewFile;
        if (!inline && peerId && path && (kind === "pdf" || (image && size > CHAT_FILE_LIMITS.preview))) {
          const output = await readStream(mesh, { name, kind: "file", peerId, path, size }, CHAT_FILE_LIMITS.stream, { signal });
          data = { blob: output.blob, size: output.blob.size, mime };
          dispose = output.dispose;
        } else {
          data = await loadPreview(signal);
        }
        const type = classifyFile(name, file.mime ?? data.mime, typeof content === "string");
        if (data.mime && !signal.aborted) setRemoteMime(data.mime);
        let preview: Blob;
        if (type.kind === "text") {
          const value = await readText(data);
          preview = textPreview(name, data.truncated || file.truncated ? `${value}\n\n${t("预览内容已截断")}` : value);
        } else if (type.kind === "binary") {
          preview = await binaryPreview(name, data);
        } else if (type.kind === "pdf" && navigator.pdfViewerEnabled === false) {
          preview = textPreview(name, t("此浏览器不支持 PDF 预览，请使用下载按钮。"));
        } else {
          if (data.truncated) throw new Error(t("预览内容已截断"));
          preview = data.blob.slice(0, data.blob.size, type.mime);
        }
        if (signal.aborted || tab.closed) return;
        showBlobPreview(tab, preview, type.kind === "image" || type.kind === "svg", dispose);
        navigated = true;
      } finally {
        if (!navigated) { dispose?.(); tab.close(); }
      }
    }, failure);
  }

  function toggleText() {
    if (text) { setExpanded(!expanded); return; }
    void perform(async (signal) => {
      const data = await loadPreview(signal);
      const value = await readText(data);
      if (signal.aborted) return;
      setText({ value, truncated: data.truncated });
      setExpanded(true);
    }, t("无法预览文件 {{name}}", { name }));
  }

  const Icon = image ? ImageIcon : kind === "text" || kind === "pdf" ? FileText : File;
  const ToggleIcon = expanded ? ChevronDown : ChevronRight;
  return (
    <Block ref={card} className="mesh-file-card" variant="outlined" padding={8} aria-busy={busy}>
      <Flexbox gap={4}>
        <Flexbox horizontal align="center" gap={6} style={{ minWidth: 0 }}>
          <Icon size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
          <Flexbox style={{ flex: 1, minWidth: 0 }}>
            {kind === "text" && (accessible || text) ? <button type="button" className="mesh-file-name mesh-file-name-toggle" disabled={busy}
              onClick={toggleText} aria-expanded={expanded} title={t(expanded ? "收起" : "展开全文")}>
              <span>{name}</span><ToggleIcon size={12} aria-hidden="true" />
            </button> : <span className="mesh-file-name">{name}</span>}
            <Text type="secondary" fontSize={11}>{byteSize(size)}{file.truncated ? ` · ${t("提取文本已截断")}` : ""}</Text>
          </Flexbox>
          <ActionIcon className="mesh-file-action" icon={Eye} size="small" disabled={!accessible || busy} title={t("在新标签页预览 {{name}}", { name })}
            aria-label={t("在新标签页预览 {{name}}", { name })} onClick={openPreview} />
          <ActionIcon className="mesh-file-action" icon={Download} size="small" disabled={!accessible || busy} title={t("下载 {{name}}", { name })}
            aria-label={t("下载 {{name}}", { name })} onClick={download} />
        </Flexbox>
        {image && thumbnail && <img className="mesh-file-image" src={thumbnail} alt={name} loading="lazy" decoding="async" onError={() => setThumbnail("")} />}
        {kind === "text" && expanded && text && <pre className="mesh-file-text">{text.value}{text.truncated ? `\n\n${t("预览内容已截断")}` : ""}</pre>}
        {destinations.length > 0 && <Flexbox horizontal gap={6} style={{ flexWrap: "wrap" }}>
          {destinations.map((entry, index) => (
            <Link key={`${entry.peer}-${index}`} className="mesh-file-target" to={`/files?${new URLSearchParams({ peer: entry.peer, path: entry.path, preview: "1" })}`}>@{entry.name || entry.peer}</Link>
          ))}
        </Flexbox>}
        {Array.isArray(file.failed) && file.failed.length > 0 && <Text type="secondary" fontSize={11}>{t("未送达")} {file.failed.join(", ")}</Text>}
        <Feedback error={error} />
      </Flexbox>
    </Block>
  );
}

export function ReplyOptions({ options, conversationId, enqueue, isQueued }: {
  options: ReplyOption[]; conversationId: string; enqueue: QueueChat; isQueued: (id: string) => boolean;
}) {
  const { t } = useTranslation();
  const attempt = useRef<string | undefined>(undefined);
  const [error, setError] = useState("");
  const busy = !!attempt.current && isQueued(attempt.current);
  function choose(content: string) {
    if (attempt.current && isQueued(attempt.current)) return;
    setError("");
    try {
      const clientId = `cm-${crypto.randomUUID()}`;
      enqueue({ sender: "user", text: content, clientId, literal: true, conversationId });
      attempt.current = clientId;
    } catch (failure) { setError(errorMessage(failure)); }
  }

  return (
    <Flexbox gap={4} className="mesh-reply-options">
      <Flexbox horizontal gap={4} role="group" aria-label={t("回复选项")} style={{ flexWrap: "wrap" }}>
        {options.map((option, index) => (
          <Button key={index} htmlType="button" variant="outline" size="small" disabled={busy} title={option.content}
            onClick={() => choose(option.content)} style={{ maxWidth: "100%", whiteSpace: "normal", overflowWrap: "anywhere", height: "auto", minHeight: 28 }}>
            {option.label}
          </Button>
        ))}
      </Flexbox>
      <Feedback error={error} />
    </Flexbox>
  );
}
