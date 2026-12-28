import type { Attachment } from "@/lib/chat";
import { encodeBytes } from "@/lib/file-transfer";
import i18n from "@/lib/i18n";
import { extractOfficeText } from "@/lib/office-text";
import { classifyFile, inferFileMime, normalizeFileMime } from "../../../worker/file-types.js";

export const CHAT_ATTACHMENT_COUNT = 60;
export const CHAT_ATTACHMENT_BYTES = 640 * 1024;
export const INLINE_IMAGE_BYTES = 256 * 1024;
export const INLINE_IMAGE_TOTAL = 384 * 1024;
export const EXTRACTED_TEXT_CHARS = 8000;
export const EXTRACTED_TEXT_TOTAL = 16000;
export const DEFAULT_IMAGE_COMPRESSION = { quality: 80, edge: 1280 };
export type ImageCompression = typeof DEFAULT_IMAGE_COMPRESSION;
const IMAGE_COMPRESSION_STORAGE_KEY = "mesh-v2.image-compression";
const VALID_IMAGE_EDGES = [640, 960, 1280, 1600, 1920];

export function readImageCompression(): ImageCompression {
  try {
    const saved = JSON.parse(localStorage.getItem(IMAGE_COMPRESSION_STORAGE_KEY) || "null") as Partial<ImageCompression> | null;
    const quality = typeof saved?.quality === "number" && Number.isInteger(saved.quality) && saved.quality >= 30 && saved.quality <= 95
      ? saved.quality : DEFAULT_IMAGE_COMPRESSION.quality;
    const edge = typeof saved?.edge === "number" && VALID_IMAGE_EDGES.includes(saved.edge)
      ? saved.edge : DEFAULT_IMAGE_COMPRESSION.edge;
    return { quality, edge };
  } catch { return DEFAULT_IMAGE_COMPRESSION; }
}

export function saveImageCompression(compression: ImageCompression) {
  try { localStorage.setItem(IMAGE_COMPRESSION_STORAGE_KEY, JSON.stringify(compression)); } catch {}
}

export type AttachmentKind = "image" | "text" | "docx" | "xlsx" | "transfer";
export type InlineImage = { name: string; size: number; mime: "image/jpeg"; contentB64: string };
export type ExtractedText = { name: string; size: number; content: string; truncated?: boolean };
export type ChatAttachment = Attachment | InlineImage | ExtractedText;
export type TerminalReference = { sessionId: string };
export type ChatPost = {
  sender: "user"; text: string; clientId: string; conversationId: string; quoteId?: string; literal?: boolean;
  mesh_attach?: { v: 2; files: ChatAttachment[]; terminals?: TerminalReference[] };
};

export function attachmentKind(file: File): AttachmentKind {
  const types = [inferFileMime(file.name), normalizeFileMime(file.type)];
  if (types.some((mime) => mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || mime === "application/vnd.ms-word.document.macroenabled.12")) return "docx";
  if (types.some((mime) => mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" || mime === "application/vnd.ms-excel.sheet.macroenabled.12")) return "xlsx";
  const { kind } = classifyFile(file.name, file.type);
  if (kind === "image" || kind === "svg") return "image";
  if (kind === "text") return "text";
  return "transfer";
}

export async function compressImage(file: File, compression: typeof DEFAULT_IMAGE_COMPRESSION): Promise<InlineImage> {
  const source = URL.createObjectURL(file);
  const canvas = document.createElement("canvas");
  let blob: Blob;
  try {
    const image = new Image();
    image.src = source;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error();
    const ratio = Math.min(1, compression.edge / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
    const paint = canvas.getContext("2d", { alpha: false });
    if (!paint) throw new Error();
    paint.fillStyle = "#fff";
    paint.fillRect(0, 0, canvas.width, canvas.height);
    paint.drawImage(image, 0, 0, canvas.width, canvas.height);
    const encoded = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", compression.quality / 100));
    if (!encoded || encoded.type !== "image/jpeg") throw new Error();
    blob = encoded;
  } catch {
    throw new Error(i18n.t("无法压缩图片 {{name}}，请确认浏览器支持此图片格式", { name: file.name }));
  } finally {
    URL.revokeObjectURL(source);
    canvas.width = canvas.height = 0;
  }
  if (blob.size > INLINE_IMAGE_BYTES) {
    throw new Error(i18n.t("{{name}} 压缩后超过 256 KiB，请调低图片质量或最长边", { name: file.name }));
  }
  const stem = file.name.replace(/\.[^.]+$/, "").slice(0, 251) || "image";
  return { name: `${stem}.jpg`, size: blob.size, mime: "image/jpeg", contentB64: encodeBytes(new Uint8Array(await blob.arrayBuffer())) };
}

async function extractPlainText(file: File, limit: number) {
  const bytes = new Uint8Array(await file.slice(0, limit * 4 + 4).arrayBuffer());
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  try {
    const partial = bytes.length < file.size;
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: partial });
    return { content: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ""), truncated: partial || text.length > limit };
  } catch {
    throw new Error(i18n.t("文本编码无法读取，请使用 UTF-8 或带 BOM 的 UTF-16"));
  }
}

export async function extractText(file: File, kind: "text" | "docx" | "xlsx", limit: number): Promise<ExtractedText> {
  try {
    const excerpt = kind === "text" ? await extractPlainText(file, limit) : await extractOfficeText(file, kind, limit);
    return { name: file.name, size: file.size, ...excerpt };
  } catch (error) {
    throw new Error(i18n.t("无法提取 {{name}} 的内容：{{reason}}", { name: file.name, reason: error instanceof Error ? error.message : String(error) }));
  }
}
