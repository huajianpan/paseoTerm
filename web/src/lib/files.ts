import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import type { Mesh, MeshFrame } from "@/hooks/use-mesh";
import type { Peer } from "@/hooks/use-peers";
import { decodeBytes } from "@/lib/file-transfer";
import { errorMessage, isChannelOfflineError } from "@/lib/api";
import i18n from "@/lib/i18n";

export type FileEntry = { name: string; kind: string; size?: number; modifiedAt?: number; mime?: string };
export type FileRef = FileEntry & { peerId: string; path: string };
export type FileRead = { size: number; mime?: string; kind: string; modifiedAt?: number; revision?: string; contentB64: string; truncated?: boolean };
export type Directory = { path: string; entries: FileEntry[] };
export type FileLimits = { stream: number; upload: number; preview: number; edit: number; hex: number };
type Channel = Pick<Mesh, "send" | "subscribe"> & { waitReady?: Mesh["waitReady"] };

// 发起帧：WS 未连接时先触发重连并等待连上再发，不直接失败
export async function sendWhenReady(mesh: Channel, frame: MeshFrame) {
  if (mesh.send(frame)) return true;
  if (!mesh.waitReady || !(await mesh.waitReady())) return false;
  return mesh.send(frame);
}
type FileOptions = { signal?: AbortSignal; progress?: (text: string) => void; timeout?: number; cancellable?: boolean };

export function fileLimits(config?: Record<string, number>): FileLimits {
  const max = (key: string, fallback: number) => (config?.[key] ?? fallback) * 1048576 || Infinity;
  return { stream: max("streamMaxMb", 512), upload: max("attachMaxMb", 512), preview: max("fmPreviewMaxMb", 1), edit: max("fmEditMaxMb", 4), hex: max("fmHexMaxMb", 1) };
}

export function separator(peer?: Peer, path = "") {
  return peer?.fsSep === "\\" || /^[A-Za-z]:|^\\\\/.test(path || peer?.fsHome || "") ? "\\" : "/";
}

export function normalizePath(input: string, sep: string) {
  if (sep === "/") return input.replace(/\/{2,}/g, "/").replace(/(.+)\/$/, "$1");
  const path = input.replace(/\//g, "\\");
  const collapsed = (path.startsWith("\\\\") ? "\\" : "") + path.replace(/\\{2,}/g, "\\");
  if (/^[A-Za-z]:\\?$/.test(collapsed)) return `${collapsed.slice(0, 2)}\\`;
  return collapsed.replace(/\\$/, "");
}

export function rootPath(path: string, sep: string) {
  if (sep === "/") return path.startsWith("/") ? "/" : "";
  return path.match(/^[A-Za-z]:\\|^\\\\[^\\]+\\[^\\]+/)?.[0] ?? "";
}

export function joinPath(dir: string, name: string, sep: string) {
  return dir ? normalizePath(`${dir}${sep}${name}`, sep) : name;
}

export function parentPath(path: string, sep: string) {
  const root = rootPath(path, sep);
  return path === root ? root : path.slice(0, path.lastIndexOf(sep)).length < root.length ? root : path.slice(0, path.lastIndexOf(sep));
}

export function baseName(path: string, sep: string) { return path.split(sep).at(-1) || path; }

export function relativePath(path: string, parent: string, sep: string) {
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  const source = sep === "\\" ? path.toLowerCase() : path;
  const expected = sep === "\\" ? prefix.toLowerCase() : prefix;
  return source.startsWith(expected) ? path.slice(prefix.length) : "";
}

export function directoryKey(peerId: string, path: string) { return JSON.stringify([peerId, path]); }
const ICON_CODE = new Set(["js", "mjs", "ts", "tsx", "jsx", "json", "css", "html", "htm", "xml", "py", "sh", "java", "c", "h", "cpp", "go", "rs", "php", "rb", "sql", "yml", "yaml", "toml"]);
const ICON_IMG = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"]);
const ICON_ARC = new Set(["zip", "tar", "gz", "bz2", "xz", "rar", "7z", "tgz"]);
export type FileKind = "dir" | "img" | "arc" | "code" | "doc" | "aud" | "vid" | "file";
export function fileKindOf(entry: { name: string; kind: string }): FileKind {
  if (entry.kind === "directory") return "dir";
  const ext = String(entry.name || "").split(".").pop()?.toLowerCase() ?? "";
  if (ICON_IMG.has(ext)) return "img";
  if (ICON_ARC.has(ext)) return "arc";
  if (ICON_CODE.has(ext)) return "code";
  if (ext === "md" || ext === "txt" || ext === "log" || ext === "pdf") return "doc";
  if (ext === "mp3" || ext === "wav" || ext === "flac" || ext === "ogg") return "aud";
  if (ext === "mp4" || ext === "mkv" || ext === "webm" || ext === "mov") return "vid";
  return "file";
}

export function directoriesFirst(entries: FileEntry[]) {
  return entries.slice().sort((first, second) => Number(second.kind === "directory") - Number(first.kind === "directory")
    || first.name.localeCompare(second.name, undefined, { numeric: true, sensitivity: "base" }));
}

export async function fsRequest<Data>(mesh: Channel, peerId: string, op: string, args: Record<string, unknown> = {}, options: FileOptions = {}): Promise<Data> {
  try {
    return await fsRequestOnce<Data>(mesh, peerId, op, args, options);
  } catch (failure) {
    // 通道离线自动重试一次（服务端会换 P/K/S 中通的通道；只读操作安全重发，
    // 写操作不盲目重发防重复执行，用户 2026-12-25）。
    const readOnly = op === "home" || op === "list" || op === "read" || op === "suggest";
    if (!readOnly || options.signal?.aborted || !isChannelOfflineError(failure)) throw failure;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (options.signal?.aborted) throw failure;
    return fsRequestOnce<Data>(mesh, peerId, op, args, options);
  }
}

function fsRequestOnce<Data>(mesh: Channel, peerId: string, op: string, args: Record<string, unknown> = {}, options: FileOptions = {}) {
  const reqId = `fs-${crypto.randomUUID()}`;
  return new Promise<Data>((resolve, reject) => {
    let idle: ReturnType<typeof setTimeout>;
    let settled = false;
    function cleanup() {
      clearTimeout(timeout);
      clearTimeout(idle);
      unsubscribe();
      options.signal?.removeEventListener("abort", abort);
    }
    function failure(message: string, frame?: MeshFrame) {
      if (settled) return;
      settled = true;
      cleanup();
      if (options.cancellable && !frame) mesh.send({ type: "fs_req", reqId: `abort-${crypto.randomUUID()}`, op: "abort", targetReqId: reqId });
      reject(Object.assign(new Error(message), frame ? { code: frame.code, size: frame.size, maxBytes: frame.maxBytes } : {}));
    }
    function abort() { failure(i18n.t("操作已取消")); }
    function pulse() {
      clearTimeout(idle);
      idle = setTimeout(() => failure(i18n.t("跨设备复制超时（长时间无进度）")), 120000);
    }
    const unsubscribe = mesh.subscribe((frame) => {
      if (frame.reqId !== reqId) return;
      if (frame.type === "fs_progress" && options.cancellable) {
        options.progress?.(String(frame.text ?? ""));
        pulse();
      } else if (frame.type === "fs_res") {
        if (frame.ok) { settled = true; cleanup(); resolve(frame as Data); }
        else failure(String(frame.error || i18n.t("文件操作失败")), frame);
      }
    });
    const timeout = setTimeout(() => failure(i18n.t("文件操作超时")), options.timeout ?? 60000);
    if (options.cancellable) pulse();
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    else void sendWhenReady(mesh, { type: "fs_req", reqId, peerId, op, ...args }).then((sent) => { if (!sent) failure(i18n.t("WebSocket 未连接（重连超时）")); });
  });
}

type StreamResult = { blob: Blob; name: string; dispose: () => void };
type Sink = { write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>; close: () => Promise<Blob>; dispose: () => void };

async function createSink(transferId: string, size: number): Promise<Sink> {
  if (navigator.storage?.getDirectory) {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle("mesh-v2-streams", { create: true });
    const handle = await directory.getFileHandle(transferId, { create: true });
    const dispose = () => { void directory.removeEntry(transferId).catch(() => {}); };
    try {
      const output = await handle.createWritable();
      return {
        write: (bytes) => output.write(bytes),
        async close() { await output.close(); return handle.getFile(); },
        dispose() { void output.abort().catch(() => {}).finally(dispose); },
      };
    } catch (error) { dispose(); throw error; }
  }
  if (size > 16 * 1048576) throw new Error(i18n.t("此浏览器不支持大文件所需的流式临时存储"));
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  return { async write(bytes) { chunks.push(bytes); }, async close() { return new Blob(chunks); }, dispose() { chunks.length = 0; } };
}

export function readStream(mesh: Channel, file: FileRef, limit: number, options: { signal?: AbortSignal; progress?: (bytes: number, size: number) => void } = {}) {
  if (file.size !== undefined && file.size > limit) return Promise.reject(new Error(i18n.t("文件超过当前流式读取上限")));
  const transferId = `dl-${crypto.randomUUID()}`;
  return new Promise<StreamResult>((resolve, reject) => {
    const hash = sha256.create();
    let sink: Promise<Sink> | undefined;
    let chain: Promise<void> = Promise.resolve();
    let sequence = 0;
    let bytes = 0;
    let expected = 0;
    let name = file.name;
    let ended = false;
    let settled = false;
    let idle: ReturnType<typeof setTimeout> | undefined;

    function pulse() {
      clearTimeout(idle);
      idle = setTimeout(() => fail(i18n.t("流式读取超时（长时间无数据）")), 90000);
    }

    function cleanup() {
      clearTimeout(timer);
      clearTimeout(idle);
      unsubscribe();
      options.signal?.removeEventListener("abort", abort);
    }
    function fail(message: string) {
      if (settled) return;
      settled = true;
      cleanup();
      mesh.send({ type: "file_abort", transferId });
      void sink?.then((value) => value.dispose()).catch(() => {});
      reject(new Error(message));
    }
    function abort() { fail(i18n.t("传输已取消")); }
    const parts = new Map<number, Uint8Array<ArrayBuffer>>();
    const unsubscribe = mesh.subscribe((frame) => {
      if (frame.transferId !== transferId || settled) return;
      if (frame.type === "file_error") { fail(String(frame.error || i18n.t("读取失败"))); return; }
      if (frame.type === "file_begin" && !sink) {
        pulse();
        const size = Number(frame.size);
        if (!Number.isSafeInteger(size) || size < 0 || size > limit) { fail(i18n.t("文件大小无效或超过当前流式读取上限")); return; }
        expected = size;
        name = String(frame.name || name);
        sink = createSink(transferId, size);
        void sink.catch((error) => fail(errorMessage(error)));
        return;
      }
      if (!sink || ended) return;
      if (frame.type === "file_chunk") {
        pulse();
        const index = Number(frame.seq);
        if (!Number.isSafeInteger(index) || index < 0 || index > sequence + 4) { fail(i18n.t("下载分块序号异常")); return; }
        if (index < sequence || parts.has(index)) return;
        let block: Uint8Array<ArrayBuffer>;
        try { block = decodeBytes(String(frame.data ?? "")); }
        catch { fail(i18n.t("下载分块编码错误")); return; }
        if (block.length > 196608) { fail(i18n.t("下载分块大小超出预期")); return; }
        parts.set(index, block);
        while (parts.has(sequence)) {
          const partIndex = sequence++;
          const part = parts.get(partIndex)!;
          parts.delete(partIndex);
          const output = sink;
          chain = chain.then(async () => {
            const writer = await output;
            if (settled) return;
            if (bytes + part.length > expected) throw new Error(i18n.t("下载大小超出预期"));
            await writer.write(part);
            if (settled) return;
            hash.update(part);
            bytes += part.length;
            if (!mesh.send({ type: "file_ack", transferId, seq: partIndex, bytes })) throw new Error(i18n.t("WebSocket 未连接"));
            options.progress?.(bytes, expected);
          });
        }
        void chain.catch((error) => fail(errorMessage(error)));
      } else if (frame.type === "file_end") {
        pulse();
        ended = true;
        const output = sink;
        void chain.then(async () => {
          const writer = await output;
          if (settled) return;
          if (bytes !== expected || parts.size) throw new Error(i18n.t("下载不完整"));
          if (frame.sha256 && bytesToHex(hash.digest()) !== frame.sha256) throw new Error(i18n.t("SHA-256 校验失败"));
          const blob = await writer.close();
          if (settled) { writer.dispose(); return; }
          settled = true;
          cleanup();
          mesh.send({ type: "file_done", transferId });
          resolve({ blob, name, dispose: writer.dispose });
        }).catch((error) => fail(errorMessage(error)));
      }
    });
    const timer = setTimeout(() => fail(i18n.t("流式读取超时")), 4200000);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    else void sendWhenReady(mesh, { type: "file_begin", transferId, mode: "download", sourcePeerId: file.peerId, path: file.path }).then((sent) => { if (!sent) fail(i18n.t("WebSocket 未连接（重连超时）")); else pulse(); });
  });
}

export function legacyCopy(mesh: Channel, source: FileRef, relative: string, peerId: string, options: FileOptions = {}) {
  const transferId = `tr-${crypto.randomUUID()}`;
  return new Promise<string>((resolve, reject) => {
    function cleanup() {
      clearTimeout(timer);
      unsubscribe();
      options.signal?.removeEventListener("abort", abort);
    }
    let settled = false;
    function fail(message: string) { if (settled) return; settled = true; cleanup(); reject(new Error(message)); }
    function abort() { mesh.send({ type: "file_abort", transferId }); fail(i18n.t("复制已取消")); }
    const unsubscribe = mesh.subscribe((frame) => {
      if (frame.transferId !== transferId) return;
      if (frame.type === "file_error") fail(String(frame.error || i18n.t("复制失败")));
      if (frame.type === "file_target_status" && frame.peerId === peerId) {
        if (frame.status === "done") { settled = true; cleanup(); resolve(String(frame.path ?? "")); }
        else if (frame.status === "error" || frame.status === "skipped") fail(String(frame.error || i18n.t("复制未完成")));
      }
      if (frame.type === "file_ack" && frame.peerId === peerId) options.progress?.(String(frame.bytes || 0));
    });
    const timer = setTimeout(() => { mesh.send({ type: "file_abort", transferId }); fail(i18n.t("复制超时")); }, 4200000);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    else void sendWhenReady(mesh, { type: "file_begin", transferId, mode: "peer", sourcePeerId: source.peerId, path: relative, targets: [peerId] }).then((sent) => { if (!sent) fail(i18n.t("WebSocket 未连接（重连超时）")); });
  });
}

const mediaTypes: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac", opus: "audio/ogg",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogv: "video/ogg", m4v: "video/mp4", mkv: "video/x-matroska",
};

export function isSvgFile(name: string, mime?: string) {
  return /\.svg$/i.test(name) || mime?.toLowerCase().split(";")[0].trim() === "image/svg+xml";
}

export function mediaType(name: string, mime?: string) {
  if (isSvgFile(name, mime)) return undefined;
  return mime && /^(?:image|video|audio)\//.test(mime) ? mime : mediaTypes[name.split(".").at(-1)?.toLowerCase() || ""];
}
