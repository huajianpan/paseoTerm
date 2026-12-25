import { normalizeChatOptions } from "./chat-options.js";
import { inferFileMime, normalizeFileMime } from "./file-types.js";

export const CHAT_ATTACHMENT_MESSAGE_BYTES = 640 * 1024;
const IMAGE_BYTES = 256 * 1024;
const IMAGE_TOTAL_BYTES = 384 * 1024;
const TEXT_CHARS = 8000;
const TEXT_TOTAL_CHARS = 16000;
const REPLY_FILE_BYTES = 512 * 1024;
const REPLY_FILE_TOTAL = 768 * 1024;
const REPLY_FILE_COUNT = 10;
const REPLY_RAW_CHARS = REPLY_FILE_TOTAL * 6 + 128 * 1024;
const REPLY_WIRE_BYTES = 1152 * 1024;
const ATTACH_PREFIX = '{"mesh_attach":{"v":2,"files":';
const REPLY_WRAPPER = /<\/?(?:final_json|json|mesh_payload|mesh_reply|mesh_options|mesh_files)\b[^<>]*(?:>|$)/gi;
const REPLY_START = /(?:<(?:final_json|json|mesh_payload|mesh_reply|mesh_options|mesh_files)\b[^<>]*>|```(?:json)?(?=\s|\{)|(?:^|\n)(?=\s*\{\s*"mesh_(?:options|files)"\s*:))[ \t\r\n]*(\{)/gi;
const REPLY_KEY = /"mesh_(?:options|files)"\s*:/i;
const encoder = new TextEncoder();

function base64Size(value, limit) {
  if (typeof value !== "string" || value.length > Math.ceil(limit / 3) * 4 || value.length % 4 !== 0
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return -1;
  return value.length * 3 / 4 - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
}

export function validChatAvatar(value) {
  const prefix = "data:image/jpeg;base64,";
  if (typeof value !== "string" || !value.startsWith(prefix + "/9j/")) return false;
  const size = base64Size(value.slice(prefix.length), 24 * 1024);
  return size > 0 && size <= 24 * 1024;
}

function fileName(value) {
  if (typeof value !== "string") return "";
  const name = value.split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_").trim().replace(/\.+$/, "");
  return name.length <= 255 ? name : "";
}

export function formatChatAttachments(prose, attachments) {
  const payload = JSON.stringify({ mesh_attach: attachments });
  return prose ? `${prose}\n${payload}` : payload;
}

export function normalizeChatAttachments(value, prose) {
  const inputFiles = Array.isArray(value?.files) ? value.files : [];
  const inputTerminals = Array.isArray(value?.terminals) ? value.terminals : [];
  if (value?.v !== 2 || inputFiles.length > 60 || inputTerminals.length > 8 || (!inputFiles.length && !inputTerminals.length)) {
    throw new Error("附件清单无效，每条消息最多 60 个附件。");
  }
  let imageBytes = 0;
  let textChars = 0;
  const files = inputFiles.map((file) => {
    const name = fileName(file?.name);
    if (!name) throw new Error("附件文件名无效。");
    const size = Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : 0;
    if (file.contentB64 !== undefined) {
      const length = base64Size(file.contentB64, IMAGE_BYTES);
      if (file.mime !== "image/jpeg" || length <= 0 || !file.contentB64.startsWith("/9j/")) {
        throw new Error(`图片无效或超过 256 KiB 上限：${name}`);
      }
      imageBytes += length;
      if (length > IMAGE_BYTES || imageBytes > IMAGE_TOTAL_BYTES) throw new Error("压缩图片每张最多 256 KiB，合计最多 384 KiB。");
      return { name, size: length, mime: file.mime, contentB64: file.contentB64 };
    }
    if (file.content !== undefined) {
      if (typeof file.content !== "string" || file.content.length > TEXT_CHARS) throw new Error(`提取文本超过 8000 字符或格式无效：${name}`);
      textChars += file.content.length;
      if (textChars > TEXT_TOTAL_CHARS) throw new Error("提取文本合计最多 16000 字符。");
      return { name, size, content: file.content, ...(file.truncated === true ? { truncated: true } : {}) };
    }
    if (!Array.isArray(file.to) || !Array.isArray(file.failed)) throw new Error(`附件投递记录无效：${name}`);
    const to = file.to.filter((item) => typeof item?.peer === "string" && item.peer && typeof item.path === "string")
      .map((item) => ({ peer: item.peer, name: typeof item.name === "string" ? item.name : item.peer, path: item.path }));
    return { name, size, to, failed: file.failed.filter((item) => typeof item === "string") };
  });
  const seenSessions = new Set();
  const terminals = inputTerminals.map((terminal) => {
    const sessionId = typeof terminal === "string" ? terminal : terminal?.sessionId;
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 128 || seenSessions.has(sessionId)) {
      throw new Error("终端附件无效或重复。");
    }
    seenSessions.add(sessionId);
    if (typeof terminal === "string" || !Object.hasOwn(terminal, "output")) return { sessionId };
    if (typeof terminal.output !== "string" || terminal.output.length > 6000
      || typeof terminal.peerId !== "string" || terminal.peerId.length > 128
      || typeof terminal.device !== "string" || terminal.device.length > 160
      || typeof terminal.cwd !== "string" || terminal.cwd.length > 8192
      || !["live", "parked", "ended"].includes(terminal.status)
      || !Number.isSafeInteger(terminal.createdAt) || typeof terminal.truncated !== "boolean") {
      throw new Error("终端上下文无效或超过上限。");
    }
    return {
      sessionId, peerId: terminal.peerId, device: terminal.device,
      cwd: terminal.cwd, status: terminal.status, createdAt: terminal.createdAt,
      ...(Number.isSafeInteger(terminal.mark) && terminal.mark > 0 ? { mark: terminal.mark } : {}),
      output: terminal.output, truncated: terminal.truncated,
    };
  });
  const attachments = { v: 2, files, ...(terminals.length ? { terminals } : {}) };
  if (encoder.encode(formatChatAttachments(prose, attachments)).length > CHAT_ATTACHMENT_MESSAGE_BYTES) {
    throw new Error("附件消息超过 640 KiB 上限，请减少附件。");
  }
  return attachments;
}

export function splitChatAttachments(text) {
  const start = text.lastIndexOf("\n") + 1;
  if (!text.startsWith(ATTACH_PREFIX, start)) return null;
  try {
    const prose = text.slice(0, start).trimEnd();
    const { mesh_attach: attachments } = JSON.parse(text.slice(start));
    const normalized = normalizeChatAttachments(attachments, prose);
    return { prose, files: normalized.files, terminals: normalized.terminals || [] };
  } catch { return null; }
}

export function chatAttachmentText(text, files, includeImageNames = false) {
  const sections = [text];
  for (const file of files) {
    if (typeof file.content === "string") {
      sections.push(`【附件：${file.name}${file.truncated ? "（内容已截断）" : ""}】\n${file.content}`);
    } else if (includeImageNames && file.contentB64) {
      sections.push(`【图片附件：${file.name}】`);
    }
  }
  return sections.filter(Boolean).join("\n\n");
}

export function withChatAttachments(history, turn, files) {
  if (!turn || !files.length) return history;
  const text = chatAttachmentText(turn.content, files);
  const images = [];
  for (const file of files) {
    if (!file.contentB64) continue;
    images.push({ type: "text", text: `【图片附件：${file.name}】` });
    images.push({ type: "image_url", image_url: { url: `data:${file.mime};base64,${file.contentB64}` } });
  }
  const content = images.length ? [{ type: "text", text: text || "请查收图片附件" }, ...images] : text;
  return history.map((entry) => entry === turn ? { ...entry, content } : entry);
}

function scanReplyObject(text, start, end) {
  const limit = Math.min(end, start + REPLY_RAW_CHARS);
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < limit; index++) {
    const character = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{") depth++;
    else if (character === "}" && --depth === 0) return { end: index + 1 };
  }
  return { oversized: limit < end };
}

export function stripReplyWrappers(text) {
  return text.replace(REPLY_WRAPPER, "");
}

function payloadProse(text) {
  const prose = stripReplyWrappers(text).trimEnd();
  const fences = Array.from(prose.matchAll(/^[ \t]*```[^\r\n]*$/gm));
  const last = fences.at(-1);
  return fences.length % 2 && last && /^[ \t]*```(?:json)?$/i.test(last[0])
    ? prose.slice(0, last.index).trimEnd() : prose;
}

function splitChatReply(text) {
  let previous;
  let last;
  let scannedUntil = 0;
  let scanBudget = REPLY_RAW_CHARS * 3;
  for (const match of text.matchAll(REPLY_START)) {
    const start = match.index + match[0].lastIndexOf(match[1]);
    if (start < scannedUntil) continue;
    const span = scanReplyObject(text, start, text.length);
    const end = span.end ?? Math.min(text.length, start + REPLY_RAW_CHARS);
    scanBudget -= end - start;
    let block;
    try { if (span.end) block = JSON.parse(text.slice(start, span.end)); }
    catch {}
    if (block) scannedUntil = end;
    const keys = block ? ["mesh_options", "mesh_files"].filter((key) => Object.hasOwn(block, key)) : [];
    const incomplete = !block && REPLY_KEY.test(text.slice(start, end));
    if (keys.length || incomplete) {
      previous = last;
      last = { start: match.index, end, payload: Object.fromEntries(keys.map((key) => [key, block[key]])), incomplete, oversized: !!span.oversized };
    }
    if (scanBudget <= 0) break;
  }
  if (!last) return null;
  const gap = previous && stripReplyWrappers(text.slice(previous.end, last.start)).replace(/```(?:json)?/gi, "").trim();
  const combine = previous && previous.end <= last.start && !gap;
  return {
    prose: payloadProse(text.slice(0, combine ? previous.start : last.start)),
    payload: { ...(combine ? previous.payload : {}), ...last.payload },
    incomplete: last.incomplete && !last.oversized,
    oversized: last.oversized,
  };
}

export function splitStoredChatReply(text) {
  const start = text.lastIndexOf("\n") + 1;
  if (!text.startsWith('{"mesh_options":', start) && !text.startsWith('{"mesh_files":', start)) return null;
  try { return { prose: text.slice(0, start).trimEnd(), payload: JSON.parse(text.slice(start)) }; }
  catch { return null; }
}

export function formatChatReply(prose, payload) {
  return Object.keys(payload).length ? [prose, JSON.stringify(payload)].filter(Boolean).join("\n") : prose;
}

export function summarizeChatReply(text) {
  const reply = splitStoredChatReply(text);
  if (!reply) return text;
  const fileNames = Array.isArray(reply.payload.mesh_files) ? reply.payload.mesh_files.map((file) => file?.name).filter(Boolean) : [];
  const options = normalizeChatOptions(reply.payload.mesh_options).map((option) => option.content);
  return [reply.prose, fileNames.length ? `随回复附上：${fileNames.join("、")}` : "",
    options.length ? `提供了选项：${options.join(" / ")}` : ""].filter(Boolean).join("\n");
}

function packReplyFile(name, mime, content, bytes) {
  if (encoder.encode(JSON.stringify(content)).length <= Math.ceil(bytes.length / 3) * 4 + 100) {
    return { name, ...mime, content };
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return { name, ...mime, contentB64: btoa(binary) };
}

export function normalizeChatReply(text) {
  const reply = splitChatReply(text);
  if (!reply) return stripReplyWrappers(text);
  const { payload } = reply;
  const options = normalizeChatOptions(payload.mesh_options);
  const files = [];
  let remaining = REPLY_FILE_TOTAL;
  let wireBytes = REPLY_WIRE_BYTES - 96 * 1024;
  let omitted = 0;
  if (Object.hasOwn(payload, "mesh_files")) {
    const entries = Array.isArray(payload.mesh_files) ? payload.mesh_files : [];
    for (const file of entries.slice(0, REPLY_FILE_COUNT)) {
      const name = fileName(file?.name);
      const plain = typeof file?.content === "string";
      const binary = typeof file?.contentB64 === "string";
      if (!name || plain === binary) continue;
      const mime = normalizeFileMime(file.mime) || inferFileMime(name) || (plain ? "text/plain" : "");
      const type = mime ? { mime } : {};
      const limit = Math.min(remaining, REPLY_FILE_BYTES);
      if (plain && file.content.length > limit) continue;
      const bytes = plain ? encoder.encode(file.content) : null;
      const size = bytes?.length ?? base64Size(file.contentB64, limit);
      if (size < 0 || size > limit) continue;
      const packed = bytes ? packReplyFile(name, type, file.content, bytes) : { name, ...type, contentB64: file.contentB64 };
      const cost = encoder.encode(JSON.stringify(packed)).length + 1;
      if (cost > wireBytes) continue;
      files.push(packed);
      remaining -= size;
      wireBytes -= cost;
    }
    omitted = Array.isArray(payload.mesh_files) ? entries.length - files.length : 1;
  }
  const prose = [reply.prose.slice(0, 7800),
    omitted ? `有 ${omitted} 个回复文件未附上：格式无效或超过每条 10 个文件、单个 512 KiB、合计 768 KiB 的上限。` : "",
    reply.oversized ? "回复载荷过大，已省略。每条最多 10 个文件，单个 512 KiB，合计 768 KiB。" : "",
    reply.incomplete ? "回复中的选项或文件数据不完整，已省略。" : "",
  ].filter(Boolean).join("\n\n");
  return formatChatReply(prose || (options.length || files.length ? "" : "没有可用的回复选项或文件。"), {
    ...(options.length ? { mesh_options: options } : {}),
    ...(files.length ? { mesh_files: files } : {}),
  });
}
