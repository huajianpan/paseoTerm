export const DEFAULT_CONVERSATION_ID = "main";
export const DEFAULT_CONVERSATION_TITLE = "主聊天";
export const NEW_CONVERSATION_TITLE = "新会话";
export const CONVERSATION_ID_PATTERN = /^[\w-]{1,128}$/;
export const CONVERSATION_PAGE_LIMIT = 50;
const CONVERSATION_FIELDS = "id, title, pinned, archived, created_at, last_user_msg_at, last_at, device_scope";

const DAY_MS = 86_400_000;

export function normalizeConversationId(value, fallback = DEFAULT_CONVERSATION_ID) {
  const id = typeof value === "string" ? value.trim() : "";
  return CONVERSATION_ID_PATTERN.test(id) ? id : fallback;
}

export function isConversationId(value) {
  return typeof value === "string" && CONVERSATION_ID_PATTERN.test(value);
}

export function conversationSessionKey(peerId, conversationId = DEFAULT_CONVERSATION_ID) {
  return conversationId === DEFAULT_CONVERSATION_ID ? peerId : "conv:" + conversationId + ":" + peerId;
}

export function validDeviceScope(value) {
  return value === null || Array.isArray(value) && value.every(isConversationId);
}

export function parseDeviceScope(raw) {
  if (raw == null) return null;
  const value = JSON.parse(raw);
  if (value === null || !validDeviceScope(value)) throw new Error("Invalid device scope");
  return [...new Set(value)];
}

export function conversationView(row) {
  if (!row) return null;
  let deviceScope = [];
  try { deviceScope = parseDeviceScope(row.device_scope); } catch {}
  return {
    id: row.id,
    title: row.title || NEW_CONVERSATION_TITLE,
    deviceScope,
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    createdAt: row.created_at || 0,
    lastUserMsgAt: row.last_user_msg_at || 0,
    lastAt: row.last_at || 0,
    runningCount: Number(row.running_count || 0),
    approvalCount: Number(row.approval_count || 0),
  };
}

async function first(db, sql, ...args) {
  const result = await db.prepare(sql).bind(...args).all();
  return result.results?.[0] || null;
}

export async function getConversation(db, id) {
  return first(db, "SELECT * FROM conversations WHERE id = ?", id);
}

export async function ensureDefaultConversation(db, at = Date.now()) {
  await db.prepare(`INSERT OR IGNORE INTO conversations
    (id, title, pinned, archived, created_at, last_user_msg_at, last_at)
    VALUES (?, ?, 0, 0, ?, 0, ?)`)
    .bind(DEFAULT_CONVERSATION_ID, DEFAULT_CONVERSATION_TITLE, at, at).run();
}

function parseCursorNumber(value) {
  if (!/^\d+$/.test(value || "")) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

export function parseConversationCursor(searchParams) {
  const keys = ["before_archived", "before_pinned", "before_last_at", "before_created_at", "before_id"];
  if (!keys.some((key) => searchParams.has(key))) return { cursor: null, invalid: false };
  const archived = searchParams.get("before_archived");
  const pinned = searchParams.get("before_pinned");
  const lastAt = parseCursorNumber(searchParams.get("before_last_at"));
  const createdAt = parseCursorNumber(searchParams.get("before_created_at"));
  const id = searchParams.get("before_id") || "";
  if (!/^[01]$/.test(archived || "") || !/^[01]$/.test(pinned || "") || lastAt === null || createdAt === null || !isConversationId(id)) {
    return { cursor: null, invalid: true };
  }
  return { cursor: { archived: Number(archived), pinned: Number(pinned), lastAt, createdAt, id }, invalid: false };
}

function nextConversationCursor(row) {
  if (!row) return null;
  return { archived: row.archived, pinned: row.pinned, lastAt: row.last_at, createdAt: row.created_at, id: row.id };
}

async function attachConversationCounts(db, conversations) {
  if (!conversations.length) return conversations;
  const ids = conversations.map((conversation) => conversation.id);
  // Running/approval counts must only touch ACTIVE runs. Counting over the
  // full run history per conversation (correlated COUNT subqueries) reads
  // one index row per historical run on every list call, which burned the
  // D1 free daily read quota on 2026-12-04 (3.38M rows in one hour). The
  // partial index keeps this O(active), and the IN list limits it to the
  // conversations actually returned on this page.
  const chunks = Array.from({ length: Math.ceil(ids.length / 80) }, (_, index) => ids.slice(index * 80, index * 80 + 80));
  const active = await Promise.all(chunks.map((chunk) => db.prepare(`SELECT conversation_id,
      COUNT(*) AS running_count,
      SUM(CASE WHEN status IN ('awaiting_approval','awaiting_delegate') THEN 1 ELSE 0 END) AS approval_count
    FROM agent_runs INDEXED BY idx_agent_runs_active_conversation
    WHERE status NOT IN ('done','failed','cancelled','timeout')
      AND conversation_id IN (${chunk.map(() => "?").join(",")})
    GROUP BY conversation_id`).bind(...chunk).all()));
  const counts = new Map(active.flatMap((page) => page.results || []).map((row) => [row.conversation_id, row]));
  for (const conversation of conversations) {
    const row = counts.get(conversation.id);
    conversation.running_count = Number(row?.running_count || 0);
    conversation.approval_count = Number(row?.approval_count || 0);
  }
  return conversations;
}

export async function listConversations(db, { state = "active", limit = CONVERSATION_PAGE_LIMIT, cursor = null } = {}) {
  const conditions = [];
  const args = [];
  if (state === "active") conditions.push("archived = 0");
  else if (state === "archived") conditions.push("archived = 1");
  if (cursor) {
    conditions.push(`(archived > ? OR
      (archived = ? AND pinned < ?) OR
      (archived = ? AND pinned = ? AND last_at < ?) OR
      (archived = ? AND pinned = ? AND last_at = ? AND created_at < ?) OR
      (archived = ? AND pinned = ? AND last_at = ? AND created_at = ? AND id > ?))`);
    args.push(
      cursor.archived,
      cursor.archived, cursor.pinned,
      cursor.archived, cursor.pinned, cursor.lastAt,
      cursor.archived, cursor.pinned, cursor.lastAt, cursor.createdAt,
      cursor.archived, cursor.pinned, cursor.lastAt, cursor.createdAt, cursor.id,
    );
  }
  const where = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
  const result = await db.prepare(`SELECT ${CONVERSATION_FIELDS} FROM conversations INDEXED BY idx_conversations_recent${where}
    ORDER BY archived ASC, pinned DESC, last_at DESC, created_at DESC, id ASC LIMIT ?`)
    .bind(...args, limit + 1).all();
  const rows = result.results || [];
  const conversations = rows.slice(0, limit);
  await attachConversationCounts(db, conversations);
  return {
    conversations,
    next: rows.length > limit ? nextConversationCursor(conversations.at(-1)) : null,
  };
}

export async function getConversationDetail(db, id, knownRow = null) {
  const row = knownRow || await getConversation(db, id);
  if (!row) return null;
  await attachConversationCounts(db, [row]);
  return row;
}

export function prepareConversationInsert(db, { id, title, at = Date.now(), lastUserMsgAt = 0, summaryCursor = "", deviceScope = null }, guard = "", args = []) {
  const conversationTitle = Array.from(String(title || "").trim()).slice(0, 80).join("") || NEW_CONVERSATION_TITLE;
  return db.prepare(`INSERT INTO conversations
    (id, title, pinned, archived, created_at, last_user_msg_at, last_at, context_summary_cursor, device_scope)
    SELECT ?, ?, 0, 0, ?, ?, ?, ?, ?${guard ? ` WHERE ${guard}` : ""}`)
    .bind(id, conversationTitle, at, lastUserMsgAt, at, summaryCursor, deviceScope, ...args);
}

export async function createConversation(db, options) {
  await prepareConversationInsert(db, options).run();
  return getConversation(db, options.id);
}

export async function updateConversation(db, id, patch) {
  const sets = [];
  const args = [];
  if (patch.title !== undefined) {
    sets.push("title = ?");
    args.push(patch.title);
  }
  if (patch.pinned !== undefined) {
    sets.push("pinned = ?");
    args.push(patch.pinned ? 1 : 0);
  }
  if (patch.archived !== undefined) {
    sets.push("archived = ?");
    args.push(patch.archived ? 1 : 0);
  }
  if (patch.deviceScope !== undefined) {
    sets.push("device_scope = ?");
    args.push(patch.deviceScope === null ? null : JSON.stringify(patch.deviceScope));
  }
  if (!sets.length) return getConversation(db, id);
  args.push(id);
  await db.prepare(`UPDATE conversations SET ${sets.join(", ")} WHERE id = ?`).bind(...args).run();
  return getConversation(db, id);
}

function conversationTitleFromText(text) {
  const line = String(text || "").split("\n").map((part) => part.trim()).find(Boolean) || NEW_CONVERSATION_TITLE;
  return line.replace(/^@\S+\s+/, "").replace(/[`*_#>[\]()]/g, "").trim().slice(0, 42) || NEW_CONVERSATION_TITLE;
}

export async function touchConversation(db, { id, at = Date.now(), isUser = false, titleText = "" }) {
  const title = conversationTitleFromText(titleText);
  await db.prepare(`UPDATE conversations SET
      title = CASE WHEN ? = 1 AND last_user_msg_at = 0 AND (title = '' OR title = ?) THEN ? ELSE title END,
      last_user_msg_at = CASE WHEN ? = 1 THEN ? ELSE last_user_msg_at END,
      last_at = MAX(last_at, ?)
    WHERE id = ?`)
    .bind(isUser ? 1 : 0, NEW_CONVERSATION_TITLE, title, isUser ? 1 : 0, at, at, id).run();
}

export async function deleteConversationData(db, id) {
  if (id === DEFAULT_CONVERSATION_ID) throw new Error("default_conversation");
  const prefix = "conv:" + id + ":";
  await db.batch([
    db.prepare("DELETE FROM agent_tool_outputs WHERE run_id IN (SELECT id FROM agent_runs WHERE conversation_id = ?)").bind(id),
    db.prepare("DELETE FROM agent_steps WHERE run_id IN (SELECT id FROM agent_runs WHERE conversation_id = ?)").bind(id),
    db.prepare("DELETE FROM agent_runs WHERE conversation_id = ?").bind(id),
    db.prepare("DELETE FROM messages WHERE conversation_id = ?").bind(id),
    db.prepare("DELETE FROM peer_sessions WHERE substr(peer_id, 1, ?) = ?").bind(prefix.length, prefix),
  ]);
}

export async function deleteConversation(db, id) {
  if (id === DEFAULT_CONVERSATION_ID) throw new Error("default_conversation");
  await deleteConversationData(db, id);
  await db.prepare("DELETE FROM conversations WHERE id = ?").bind(id).run();
}

export async function sweepIdleConversations(db, idleDays, at = Date.now()) {
  const days = Number(idleDays);
  if (!Number.isFinite(days) || days <= 0) return [];
  const cutoff = at - days * DAY_MS;
  const result = await db.prepare(`SELECT id FROM conversations
    WHERE id <> ? AND pinned = 0 AND last_user_msg_at > 0 AND last_user_msg_at < ?
    ORDER BY last_user_msg_at ASC`)
    .bind(DEFAULT_CONVERSATION_ID, cutoff).all();
  const deleted = [];
  for (const row of result.results || []) {
    await deleteConversation(db, row.id);
    deleted.push(row.id);
  }
  return deleted;
}
