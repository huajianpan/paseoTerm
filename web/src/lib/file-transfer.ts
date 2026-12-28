import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import type { Mesh } from "@/hooks/use-mesh";
import i18n from "@/lib/i18n";

const CHUNK_BYTES = 196608;
const WINDOW = 4;
const TRANSFER_TIMEOUT = 4200000;
const IDLE_TIMEOUT = 90000;

export function encodeBytes(bytes: Uint8Array) {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(text);
}

export function decodeBytes(text: string) {
  return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
}

export type UploadResult = { status: string; error?: string; path?: string };

export function uploadFile(mesh: Pick<Mesh, "send" | "subscribe"> & { waitReady?: Mesh["waitReady"] }, file: File, targets: string[], options: {
  signal?: AbortSignal;
  progress?: (sent: number) => void;
  transferId?: string;
  destination?: Record<string, unknown>;
  idemKeys?: Record<string, string>;
} = {}) {
  const transferId = options.transferId ?? `tr-${crypto.randomUUID()}`;
  return new Promise<Record<string, UploadResult>>((resolve) => {
    const results = new Map<string, UploadResult>();
    const acknowledgements = new Map<string, number>();
    const hash = sha256.create();
    let ready: string[] = [];
    let sequence = 0;
    let pumping = false;
    let ended = false;
    let settled = false;
    let idle: ReturnType<typeof setTimeout> | undefined;

    function pulse() {
      clearTimeout(idle);
      idle = setTimeout(() => finish(i18n.t("传输超时（长时间无响应）")), IDLE_TIMEOUT);
    }

    function finish(error?: string) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(idle);
      unsubscribe();
      options.signal?.removeEventListener("abort", cancel);
      if (error) mesh.send({ type: "file_abort", transferId });
      resolve(Object.fromEntries(targets.map((target) => [target, results.get(target) ?? { status: "error", error }])));
    }

    function cancel() { finish(i18n.t("传输已取消")); }

    async function pump() {
      if (pumping || ended || settled || !ready.length) return;
      pumping = true;
      try {
        while (!settled) {
          const active = ready.filter((target) => !results.has(target));
          if (!active.length) break;
          const start = sequence * CHUNK_BYTES;
          if (start >= file.size) {
            ended = true;
            if (!mesh.send({ type: "file_end", transferId, sha256: bytesToHex(hash.digest()) })) finish(i18n.t("WebSocket 未连接"));
            break;
          }
          if (active.some((target) => sequence > (acknowledgements.get(target) ?? -1) + WINDOW)) break;
          const bytes = new Uint8Array(await file.slice(start, start + CHUNK_BYTES).arrayBuffer());
          if (settled) break;
          if (!mesh.send({ type: "file_chunk", transferId, seq: sequence, data: encodeBytes(bytes) })) {
            finish(i18n.t("WebSocket 未连接"));
            break;
          }
          hash.update(bytes);
          sequence += 1;
          options.progress?.(start + bytes.length);
        }
      } catch (error) {
        finish(error instanceof Error ? error.message : i18n.t("无法读取文件"));
      } finally { pumping = false; }
    }

    const unsubscribe = mesh.subscribe((frame) => {
      if (frame.transferId !== transferId) return;
      if (frame.type === "file_targets_ready") {
        pulse();
        ready = Array.isArray(frame.targets) ? frame.targets as string[] : [];
        void pump();
      } else if (frame.type === "file_ack" && typeof frame.peerId === "string" && typeof frame.seq === "number") {
        pulse();
        acknowledgements.set(frame.peerId, frame.seq);
        void pump();
      } else if (frame.type === "file_target_status" && typeof frame.peerId === "string" && typeof frame.status === "string") {
        pulse();
        if (!["done", "error", "skipped"].includes(frame.status)) return;
        results.set(frame.peerId, { status: frame.status, error: frame.error as string | undefined, path: frame.path as string | undefined });
        if (targets.every((target) => results.has(target))) finish();
        else void pump();
      } else if (frame.type === "file_error") {
        finish(String(frame.error || i18n.t("传输失败")));
      }
    });
    const timer = setTimeout(() => finish(i18n.t("传输超时")), TRANSFER_TIMEOUT);
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    else if (!targets.length) finish(i18n.t("WebSocket 未连接"));
    else void (async () => {
      const frame = { type: "file_begin", transferId, mode: "upload", name: file.name, size: file.size, targets, ...options.destination, idemKeys: options.idemKeys };
      if (mesh.send(frame)) { pulse(); return; }
      if (mesh.waitReady && await mesh.waitReady() && mesh.send(frame)) { pulse(); return; }
      finish(i18n.t("WebSocket 未连接（重连超时）"));
    })();
  });
}

export function saveBlob(blob: Blob, filename: string, cleanup?: () => void) {
  const address = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = address;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => { URL.revokeObjectURL(address); cleanup?.(); }, 60000);
}
