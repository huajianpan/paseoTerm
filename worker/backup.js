import { CRON_SETTINGS, cronPreview } from "./cron-rules.js";
import { parseDeviceScope } from "./conversations.js";
import { DEFAULT_PLATFORM_DOMAIN, DEFAULT_SERVICE_DOMAINS, normalizeDomain, parseStoredDomainPool } from "./dommap.js";

export const BACKUP_FORMAT = {
  format: "paseo-mesh-config", version: 1, kdf: "PBKDF2-SHA256", iterations: 600_000, cipher: "AES-256-GCM",
};
export const BACKUP_MAX_BYTES = 16 * 1024 * 1024;
const MAX_ROWS = 100_000;
const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const ERRORS = {
  invalid_backup: "备份格式无效或文件已损坏。",
  unsupported_version: "此备份的版本不受支持，请使用支持该版本的 PaseoTerm 控制台。",
  integrity_failed: "口令不正确，或备份文件已损坏。",
  invalid_content: "备份内容包含无效或重复的配置，未写入任何数据。",
  too_large: "备份超过大小上限或配置条数超过上限。",
  confirmation_required: "请先确认导入。",
  export_failed: "导出失败，无法读取或加密配置。",
  import_failed: "导入失败，本次更改已全部回滚。",
};
class BackupError extends Error {
  constructor(code, status = 400) {
    super(ERRORS[code]);
    this.code = code;
    this.status = status;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const reply = (data, status = 200) => Response.json(data, { status, headers: HEADERS });
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const fields = (value, schema) => record(value) && Object.keys(value).length === Object.keys(schema).length
  && Object.entries(schema).every(([key, validate]) => Object.hasOwn(value, key) && validate(value[key]));
const text = (max, min = 0) => (value) => typeof value === "string" && value.length >= min
  && value.length <= max && !value.includes("\0");
const nullableText = (max, min = 0) => (value) => value === null || text(max, min)(value);
const int = (min, max) => (value) => Number.isSafeInteger(value) && value >= min && value <= max;
const oneOf = (...options) => (value) => options.includes(value);
const list = (max, validate) => (value) => Array.isArray(value) && value.length <= max && value.every(validate);
const domain = (value) => typeof value === "string" && normalizeDomain(value) === value;
const domainList = list(50, domain);
const allowedDomainList = (value) => value === null || domainList(value);
const platformDomain = (value) => value === "" || domain(value);
const id = (value) => typeof value === "string" && /^[\w-]{1,128}$/.test(value);
const stamp = int(0, 8_640_000_000_000_000);
const mode = oneOf("ask", "plan", "auto", "bypass");
const brand = oneOf("paseo", "kettu", "ssh");
const deviceScope = (value) => {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  try { return Array.isArray(parseDeviceScope(value)); } catch { return false; }
};
const SCOPES = {
  peers: {
    server_id: id, name: text(256, 1), at_name: text(128, 1), kind: brand,
    relay: (value) => value === null || text(512)(value), note: text(2000),
    groups_json: list(64, text(128, 1)),
    agent_backend: oneOf("local", "cloud"), agent_endpoint_id: text(128), agent_model: text(512),
    agent_mode: oneOf("", "ask", "plan", "auto", "bypass"), session_limit: int(0, 10_000_000),
    svc_forward: oneOf("inherit", "on", "off"), svc_public: oneOf("inherit", "public", "private"),
  },
  peer_services: { peer_id: id, name: text(64, 1), port: int(1, 65_535), path: text(8192, 1), created: stamp,
    visibility: oneOf("inherit", "public", "private"), allowed_domains: allowedDomainList },
  paseo_cloud_peers: { id, cwd: text(4096), provider: text(128), home: text(4096), files_dir: text(4096), sep: oneOf("/", "\\") },
  ssh_cloud_peers: { id, sandbox_dir: text(4096) },
  kettu_cloud_peers: { id, sandbox_dir: text(4096), home: text(4096) },
  llm_endpoints: {
    id, name: text(256, 1), base_url: (value) => text(2048, 1)(value) && /^https?:\/\/[^\s]+$/.test(value),
    api_style: oneOf("openai"), models_json: list(500, (value) => fields(value, { name: text(128, 1) })),
    default_model: text(128), max_retries: int(0, 5), created: stamp,
  },
  llm_settings: {
    active_endpoint_id: text(128), active_model: text(512), default_mode: mode, max_steps: int(0, 100_000),
    run_timeout_min: int(0, 525_600), budget_tokens: int(0, 1_000_000_000), approval_timeout_s: int(0, 31_536_000),
    auto_up_to: oneOf("low", "medium"), redact_tool_results: oneOf(0, 1), session_ctx_limit: int(0, 10_000_000),
    exec_timeout_s: int(0, 31_536_000), stream_max_mb: int(0, 1_048_576), attach_max_mb: int(0, 1_048_576),
    xcopy_ssh_window: (value) => value === null || int(0, 16)(value),
    stall_threshold_min: int(1, 1440),
    fm_edit_max_mb: int(1, 512), fm_preview_max_mb: int(1, 512), fm_hex_max_mb: int(1, 512),
    agent_read_max_kb: int(32, 65_536), agent_result_cap_chars: int(1000, 1_000_000),
    agent_exec_tool_timeout_max_s: int(5, 86_400), handover_summary_max_chars: int(1000, 1_000_000),
    upload_pace_mib_s: int(0, 64), web_search_provider: oneOf("tavily", "brave"), web_search_api_key: text(4096),
    conv_idle_days: int(0, 3650), terminal_hint_sets: text(262_144),
  },
  cron_settings: {
    retentionDays: int(1, 3650), outputChars: int(100, 8000), webhookTimeoutSeconds: int(1, 30), misfireGraceSeconds: int(15, 3600),
  },
  cron_jobs: {
    id: (value) => typeof value === "string" && /^cronjob_[0-9a-f-]{36}$/.test(value),
    name: text(100, 1), peer_id: (value) => value === "" || id(value), kind: oneOf("command", "agent"), created: stamp, spec_json: record,
  },
  snippets: {
    id, title: text(1024, 1), lang: (value) => value === null || text(128)(value),
    tags: (value) => value === null || text(1024)(value), content: text(300_000, 1),
    created_at: stamp, updated_at: stamp,
  },
  cloud_skills: {
    id, name: text(64, 1), description: text(4096, 1), body: text(300_000, 1),
    enabled: oneOf(0, 1), created_at: stamp, updated_at: stamp,
  },
  mcp_servers: {
    id, name: text(64, 1), url: text(2048, 1), headers: (value) => value === null || text(16_384)(value),
    enabled: oneOf(0, 1), created_at: stamp, updated_at: stamp,
  },
  agent_notes: { key: text(128, 1), value: text(70_000), updated_at: stamp },
  agent_documents: { key: oneOf("agents", "identity"), content: text(32_000), updated_at: stamp },
  conversations: {
    id, title: text(256, 1), pinned: oneOf(0, 1), archived: oneOf(0, 1),
    created_at: stamp, last_user_msg_at: stamp, last_at: stamp, device_scope: deviceScope,
  },
  messages: {
    id, ts: stamp, sender: text(64, 1), text: text(1_500_000), mentions: text(200_000),
    batch_id: nullableText(128), hop: int(0, 1000), kind: text(64, 1), client_id: nullableText(512),
    conversation_id: id,
  },
  agent_runs: {
    id, task_id: nullableText(128), peer_id: id, batch_id: nullableText(128), conversation_id: id,
    endpoint_id: text(128), model: text(512), mode, instruction: text(100_000), status: text(64, 1),
    step_no: int(0, 1_000_000), history_json: text(1_500_000), history_bytes: int(0, 10_000_000),
    queue_json: text(1_500_000), tokens_in: int(0, 1_000_000_000), tokens_out: int(0, 1_000_000_000),
    tokens_cached: int(0, 1_000_000_000), last_prompt_tokens: int(0, 1_000_000_000),
    tokens_incomplete: oneOf(0, 1), budget_tokens: int(0, 1_000_000_000), max_steps: int(0, 1_000_000),
    deadline: stamp, pending_approval_json: nullableText(1_500_000), pending_delegate_json: nullableText(1_500_000),
    pending_xcopy_json: nullableText(1_500_000), lease_until: stamp, last_error: text(100_000),
    final_text: text(1_500_000), created: stamp, updated: stamp,
  },
  svc_settings: {
    auto_forward: oneOf(0, 1), auto_public: oneOf(0, 1),
    service_domains: domainList, platform_domain: platformDomain,
  },
  monitor_config: { json: record, updated: stamp },
};
const COLLECTIONS = ["peers", "peer_services", "paseo_cloud_peers", "kettu_cloud_peers", "ssh_cloud_peers", "llm_endpoints", "cron_jobs",
  "snippets", "cloud_skills", "mcp_servers", "agent_notes", "agent_documents", "conversations", "messages", "agent_runs"];
const SINGLETONS = ["llm_settings", "cron_settings", "svc_settings", "monitor_config"];
const JSON_FIELDS = new Set(["groups_json", "models_json", "spec_json", "allowed_domains", "service_domains"]);
const SYNTHETIC_CONVERSATION = Symbol("syntheticConversation");
const LEGACY_DEVICE_SCOPE = Symbol("legacyDeviceScope");
const defaultConversation = () => ({
  id: "main", title: "主聊天", pinned: 0, archived: 0, created_at: 0, last_user_msg_at: 0, last_at: 0, device_scope: null,
  [SYNTHETIC_CONVERSATION]: true,
});

function jobSpec(spec, kind, blocked) {
  const schema = {
    ...(Object.hasOwn(spec, "peerIds") ? { peerIds: list(256, id) } : {}),
    ...(Object.hasOwn(spec, "conversationId") ? { conversationId: id } : {}),
    // Monitor-derived jobs are ordinary command jobs whose spec carries a
    // monitor flag (cron-jobs.js sets spec.monitor = true). Allow it, or
    // every backup export fails invalid_content once monitoring exists.
    ...(Object.hasOwn(spec, "monitor") ? { monitor: oneOf(true) } : {}),
    schedule: record, timeoutSeconds: int(5, 86_400), retryCount: int(0, 10), retryDelaySeconds: int(5, 86_400),
    ...(kind === "command" ? { command: text(8000, 1), cwd: text(1024) } : { prompt: text(8000, 1), mode: oneOf("inherit", "ask", "plan", "auto", "bypass") }),
  };
  if (!fields(spec, schema)) return false;
  if (Object.hasOwn(spec, "peerIds") && (kind === "command" && !spec.peerIds.length || new Set(spec.peerIds).size !== spec.peerIds.length)) return false;
  if (kind === "command" && (/[\r\n]/.test(spec.command) || blocked(spec.command, spec.cwd))) return false;
  const schedule = spec.schedule;
  if (schedule.type === "once") {
    if (!fields(schedule, { type: oneOf("once"), timezone: text(128, 1), local: text(32, 1), at: stamp })) return false;
  } else if (!fields(schedule, { type: oneOf("cron"), timezone: text(128, 1), expression: text(256, 1) })) return false;
  try {
    const normalized = cronPreview(schedule, Date.now(), 1).schedule;
    return Object.keys(schedule).every((key) => schedule[key] === normalized[key]);
  } catch {
    return false;
  }
}

function validateConfig(config, ops) {
  const legacyAgentFields = {
    peers: ["providers", "provider"],
    ssh_cloud_peers: ["agent_cmd", "work_dir", "label"],
  };
  for (const [table, fields] of Object.entries(legacyAgentFields)) {
    if (!Array.isArray(config?.[table])) continue;
    config[table] = config[table].map((row) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return row;
      const active = { ...row };
      for (const field of fields) delete active[field];
      return active;
    });
  }
  const newLlmDefaults = {
    fm_edit_max_mb: 8, fm_preview_max_mb: 4, fm_hex_max_mb: 2, agent_read_max_kb: 1024,
    agent_result_cap_chars: 64000, agent_exec_tool_timeout_max_s: 1800,
    handover_summary_max_chars: 24000, upload_pace_mib_s: 2,
    web_search_provider: "tavily", web_search_api_key: "", conv_idle_days: 30, terminal_hint_sets: "",
  };
  const legacyLlmSchema = Object.fromEntries(Object.entries(SCOPES.llm_settings)
    .filter(([key]) => !Object.hasOwn(newLlmDefaults, key)));
  if (fields(config?.llm_settings, legacyLlmSchema)) {
    config.llm_settings = { ...newLlmDefaults, ...config.llm_settings };
  }
  if (record(config?.llm_settings) && !Object.hasOwn(config.llm_settings, "conv_idle_days")) {
    config.llm_settings = { ...config.llm_settings, conv_idle_days: 30 };
  }
  if (record(config?.llm_settings) && !Object.hasOwn(config.llm_settings, "terminal_hint_sets")) {
    config.llm_settings = { ...config.llm_settings, terminal_hint_sets: "" };
  }
  // Backups written before the service/snippet/skill/MCP/notes/monitor
  // Backups written before the service/snippet/skill/MCP/notes/docs/monitor
  // scopes existed lack those sections entirely; default them instead of
  // rejecting the whole file, and default the per-peer/per-service
  // service-layer fields added by SVC1.
  if (record(config)) {
    for (const table of ["snippets", "cloud_skills", "mcp_servers", "agent_notes", "agent_documents"]) {
      if (config[table] === undefined) config[table] = [];
    }
    if (config.conversations === undefined) config.conversations = [defaultConversation()];
    else if (Array.isArray(config.conversations) && !config.conversations.some((row) => record(row) && row.id === "main")) {
      config.conversations.unshift(defaultConversation());
    }
    if (Array.isArray(config.conversations)) config.conversations = config.conversations.map((row) =>
      record(row) && !Object.hasOwn(row, "device_scope") ? { ...row, device_scope: null, [LEGACY_DEVICE_SCOPE]: true } : row);
    if (config.messages === undefined) config.messages = [];
    if (config.agent_runs === undefined) config.agent_runs = [];
    if (Array.isArray(config.messages)) config.messages = config.messages.map((row) => (record(row) && !Object.hasOwn(row, "conversation_id")
      ? { ...row, conversation_id: "main" } : row));
    if (Array.isArray(config.agent_runs)) config.agent_runs = config.agent_runs.map((row) => (record(row) && !Object.hasOwn(row, "conversation_id")
      ? { ...row, conversation_id: "main" } : row));
    const svcDefaults = {
      auto_forward: 0, auto_public: 0,
      service_domains: [...DEFAULT_SERVICE_DOMAINS], platform_domain: DEFAULT_PLATFORM_DOMAIN,
    };
    if (config.svc_settings === undefined) config.svc_settings = svcDefaults;
    else if (record(config.svc_settings)) config.svc_settings = { ...svcDefaults, ...config.svc_settings };
    if (config.monitor_config === undefined) config.monitor_config = null;
    if (Array.isArray(config.peers)) config.peers = config.peers.map((row) => (record(row)
      ? { svc_forward: "inherit", svc_public: "inherit", ...row } : row));
    if (Array.isArray(config.peer_services)) config.peer_services = config.peer_services.map((row) => (record(row)
      ? { visibility: "inherit", allowed_domains: null, ...row } : row));
  }
  const schema = {
    ...Object.fromEntries(COLLECTIONS.map((table) => [table, list(MAX_ROWS, (row) => fields(row, SCOPES[table]))])),
    ...Object.fromEntries(SINGLETONS.map((table) => [table, table === "monitor_config"
      ? (row) => row === null || fields(row, SCOPES[table])
      : (row) => fields(row, SCOPES[table])])),
    default_endpoint: (value) => value === null || id(value),
  };
  if (!fields(config, schema)) throw new BackupError("invalid_content");
  if (COLLECTIONS.reduce((total, table) => total + config[table].length, 0) > MAX_ROWS) throw new BackupError("too_large", 413);
  const unique = (items, key) => new Set(items.map(key)).size === items.length;
  const valid = unique(config.peers, (row) => row.server_id) && unique(config.peers, (row) => row.at_name.toLowerCase())
    && unique(config.peer_services, (row) => JSON.stringify([row.peer_id, row.name]))
    && unique(config.cloud_skills, (row) => row.name) && unique(config.mcp_servers, (row) => row.name)
    && unique(config.agent_notes, (row) => row.key)
    && unique(config.agent_documents, (row) => row.key)
    && COLLECTIONS.slice(2).filter((table) => table !== "agent_notes" && table !== "agent_documents").every((table) => unique(config[table], (row) => row.id))
    && (config.default_endpoint === null || config.llm_endpoints.some((row) => row.id === config.default_endpoint))
    && config.peer_services.every((row) => {
      const service = ops.serviceInput(row);
      return service && service.name === row.name && service.path === row.path;
    })
    && config.cron_jobs.every((row) => jobSpec(row.spec_json, row.kind, ops.blocked)
      && (row.peer_id !== "" || row.kind === "agent")
      && (!Object.hasOwn(row.spec_json, "peerIds") || ((row.spec_json.peerIds[0] ?? "") === row.peer_id
        && row.spec_json.peerIds.every((peerId) => config.peers.some((peer) => peer.server_id === peerId)))))
    && config.messages.every((row) => row.conversation_id === "main"
      || config.conversations.some((conversation) => conversation.id === row.conversation_id))
    && config.agent_runs.every((row) => row.conversation_id === "main"
      || config.conversations.some((conversation) => conversation.id === row.conversation_id));
  if (!valid) throw new BackupError("invalid_content");
}

function encodeBase64(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function decodeBase64(value, min, max = min) {
  if (typeof value !== "string" || value.length > Math.ceil(max / 3) * 4 || value.length % 4 !== 0) {
    throw new BackupError("invalid_backup");
  }
  try {
    const bytes = typeof Uint8Array.fromBase64 === "function"
      ? Uint8Array.fromBase64(value, { lastChunkHandling: "strict" })
      : Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
    if (bytes.length >= min && bytes.length <= max && encodeBase64(bytes) === value) return bytes;
  } catch {}
  throw new BackupError("invalid_backup");
}

async function readRequest(request) {
  const max = BACKUP_MAX_BYTES + 2048;
  if (Number(request.headers.get("content-length")) > max) throw new BackupError("too_large", 413);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json" || !request.body) {
    throw new BackupError("invalid_backup");
  }
  const reader = request.body.getReader();
  const bytes = new Uint8Array(max);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > max) {
        await reader.cancel();
        throw new BackupError("too_large", 413);
      }
      bytes.set(value, size);
      size += value.length;
    }
    const input = JSON.parse(decoder.decode(bytes.subarray(0, size)));
    if (record(input)) return input;
  } catch (error) {
    if (error instanceof BackupError) throw error;
  } finally {
    reader.releaseLock();
  }
  throw new BackupError("invalid_backup");
}

const aad = (file) => encoder.encode(JSON.stringify([
  file.format, file.version, file.kdf, file.iterations, file.cipher, file.createdAt, file.salt, file.iv,
]));
const keyFor = (bytes, usage) => crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [usage]);

async function sealConfig(config, key, salt) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const file = { ...BACKUP_FORMAT, createdAt: new Date().toISOString(), salt, iv: encodeBase64(iv) };
  const bytes = encoder.encode(JSON.stringify(config));
  if (bytes.length > Math.floor(BACKUP_MAX_BYTES * 0.75)) throw new BackupError("too_large", 413);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(file) }, key, bytes);
  file.ciphertext = encodeBase64(new Uint8Array(sealed));
  const content = JSON.stringify(file) + "\n";
  if (content.length > BACKUP_MAX_BYTES) throw new BackupError("too_large", 413);
  const filename = "paseo-mesh-config-" + file.createdAt.slice(0, 19).replaceAll(":", "-") + "Z.json";
  return new Response(content, { headers: {
    ...HEADERS, "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="${filename}"`,
  } });
}

async function openConfig(file, keyText, ops) {
  if (!record(file) || file.format !== BACKUP_FORMAT.format || !Number.isInteger(file.version)) throw new BackupError("invalid_backup");
  if (file.version !== BACKUP_FORMAT.version) throw new BackupError("unsupported_version");
  const created = typeof file.createdAt === "string" ? new Date(file.createdAt) : new Date(NaN);
  if (Object.keys(file).length !== 9 || Object.entries(BACKUP_FORMAT).some(([key, value]) => file[key] !== value)
    || !Number.isFinite(+created) || created.toISOString() !== file.createdAt) throw new BackupError("invalid_backup");
  if (JSON.stringify(file).length > BACKUP_MAX_BYTES) throw new BackupError("too_large", 413);
  decodeBase64(file.salt, 16);
  const iv = decodeBase64(file.iv, 12);
  const sealed = decodeBase64(file.ciphertext, 17, Math.floor(BACKUP_MAX_BYTES * 0.75));
  const key = await keyFor(decodeBase64(keyText, 32), "decrypt");
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad(file) }, key, sealed);
  } catch {
    throw new BackupError("integrity_failed");
  }
  let config;
  try { config = JSON.parse(decoder.decode(plain)); } catch { throw new BackupError("invalid_content"); }
  validateConfig(config, ops);
  return config;
}

async function readConfig(db, ops) {
  const columns = (table) => Object.keys(SCOPES[table]).join(", ");
  const queries = [
    `SELECT ${columns("peers")} FROM peers ORDER BY server_id`,
    `SELECT ${columns("peer_services")} FROM peer_services ORDER BY peer_id, name`,
    `SELECT ${columns("paseo_cloud_peers")} FROM paseo_cloud_peers ORDER BY id`,
    `SELECT ${columns("ssh_cloud_peers")} FROM ssh_cloud_peers ORDER BY id`,
    `SELECT ${columns("kettu_cloud_peers")} FROM kettu_cloud_peers ORDER BY id`,
    `SELECT ${columns("llm_endpoints")}, is_default FROM llm_endpoints ORDER BY created, id`,
    `SELECT id, name, peer_id, kind, created, json_remove(spec_json, '$.notification') AS spec_json FROM cron_jobs ORDER BY id`,
    `SELECT ${columns("snippets")} FROM snippets ORDER BY id`,
    `SELECT ${columns("cloud_skills")} FROM cloud_skills ORDER BY id`,
    `SELECT ${columns("mcp_servers")} FROM mcp_servers ORDER BY id`,
    `SELECT ${columns("agent_notes")} FROM agent_notes ORDER BY key`,
    `SELECT ${columns("agent_documents")} FROM agent_documents ORDER BY key`,
    `SELECT ${columns("conversations")} FROM conversations ORDER BY created_at, id`,
    `SELECT ${columns("messages")} FROM messages ORDER BY ts, id`,
    `SELECT ${columns("agent_runs")} FROM agent_runs ORDER BY created, id`,
    `SELECT ${columns("llm_settings")} FROM llm_settings WHERE id = 'global'`,
    "SELECT spec_json FROM cron_settings WHERE id = 'global'",
    "SELECT auto_forward, auto_public, service_domains, platform_domain FROM svc_settings WHERE id = 1",
    "SELECT json, updated FROM monitor_config WHERE id = 1",
  ];
  const results = await db.batch(queries.map((sql) => db.prepare(sql + " LIMIT " + (MAX_ROWS + 1))));
  const config = {};
  for (const [index, table] of COLLECTIONS.entries()) {
    const rows = results[index].results;
    if (rows.length > MAX_ROWS) throw new BackupError("too_large", 413);
    if (table === "llm_endpoints") config.default_endpoint = rows.find((row) => row.is_default === 1)?.id ?? null;
    config[table] = rows.map((row) => Object.fromEntries(Object.keys(SCOPES[table]).map((key) => [key,
      key === "models_json" ? ops.modelList(JSON.parse(row[key]))
        : JSON_FIELDS.has(key) ? (row[key] == null ? null : JSON.parse(row[key])) : row[key],
    ])));
  }
  const [llm, cron, svc, monitor] = results.slice(COLLECTIONS.length);
  config.llm_settings = ops.llmSettings(llm.results[0]);
  const cronSettings = JSON.parse(cron.results[0]?.spec_json ?? "{}");
  config.cron_settings = Object.fromEntries(Object.entries(CRON_SETTINGS).map(([key, value]) => [key, cronSettings[key] ?? value]));
  const svcRow = svc.results[0];
  config.svc_settings = {
    auto_forward: svcRow?.auto_forward === 1 ? 1 : 0,
    auto_public: svcRow?.auto_public === 1 ? 1 : 0,
    service_domains: svcRow ? parseStoredDomainPool(svcRow.service_domains) : [...DEFAULT_SERVICE_DOMAINS],
    platform_domain: svcRow ? normalizeDomain(svcRow.platform_domain) : DEFAULT_PLATFORM_DOMAIN,
  };
  const monitorRow = monitor.results[0];
  config.monitor_config = monitorRow ? { json: JSON.parse(monitorRow.json ?? "{}"), updated: monitorRow.updated } : null;
  validateConfig(config, ops);
  return config;
}

const source = (columns) => columns.map((key) => `json_extract(backup.value, '$.${key}') AS ${key}`).join(", ");
const changed = (table, columns, other = "excluded") => columns.map((key) => `${table}.${key} IS NOT ${other}.${key}`).join(" OR ");
const assignments = (columns, other = "excluded") => columns.map((key) => `${key} = ${other}.${key}`).join(", ");

function merge(db, table, rows, { keys, fixed = [], extra = {}, match = "1", filter = "1", bindings = [] }) {
  const columns = Object.keys(rows[0]);
  const updates = columns.filter((key) => !keys.includes(key) && !fixed.includes(key));
  return db.prepare(`INSERT INTO ${table} (${[...columns, ...Object.keys(extra)].join(", ")})
    SELECT ${[...columns.map((key) => `incoming.${key}`), ...Object.values(extra)].join(", ")}
    FROM (SELECT ${source(columns)} FROM json_each(?) AS backup) AS incoming WHERE ${filter}
    ON CONFLICT(${keys.join(", ")}) DO UPDATE SET ${assignments([...updates, ...Object.keys(extra)])}
    WHERE (${match}) AND (${changed(table, updates)})`).bind(JSON.stringify(rows), ...bindings);
}

const toD1 = (rows) => rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
  JSON_FIELDS.has(key) ? (value == null ? null : JSON.stringify(value)) : value,
])));

function importBatch(db, config, origin, now) {
  const batch = [];
  const add = (table, statement) => batch.push({ table, statement });
  const column = (key) => `json_extract(backup.value, '$.${key}')`;
  const kinds = JSON.stringify(Object.fromEntries(config.peers.map((row) => [row.server_id, row.kind])));
  const peerKind = "peers.kind = json_extract(?, '$.' || peers.server_id)";
  if (config.peers.length) add("peers", merge(db, "peers", toD1(config.peers), {
    keys: ["server_id"], fixed: ["kind"], match: "peers.kind = excluded.kind",
    filter: "NOT EXISTS (SELECT 1 FROM peers WHERE peers.server_id <> incoming.server_id AND lower(peers.at_name) = lower(incoming.at_name))",
  }));
  if (config.peer_services.length) add("peer_services", merge(db, "peer_services", toD1(config.peer_services), {
    keys: ["peer_id", "name"], fixed: ["created"], bindings: [kinds],
    extra: { is_public: "CASE incoming.visibility WHEN 'public' THEN 1 ELSE 0 END" },
    filter: `EXISTS (SELECT 1 FROM peers WHERE server_id = incoming.peer_id AND ${peerKind})`,
  }));
  for (const [table, kind] of [["paseo_cloud_peers", "paseo"], ["kettu_cloud_peers", "kettu"], ["ssh_cloud_peers", "ssh"]]) {
    if (!config[table].length) continue;
    const columns = Object.keys(SCOPES[table]);
    const updates = columns.filter((key) => key !== "id");
    const modified = kind === "ssh" ? "" : `, updated_at = ${now}`;
    add(table, db.prepare(`UPDATE ${table} SET ${assignments(updates, "incoming")}${modified}
      FROM (SELECT ${source(columns)} FROM json_each(?) AS backup) AS incoming
      WHERE ${table}.id = incoming.id AND (${changed(table, updates, "incoming")})
        AND EXISTS (SELECT 1 FROM peers WHERE server_id = incoming.id AND kind = ?)`).bind(JSON.stringify(config[table]), kind));
  }
  if (config.llm_endpoints.length) add("llm_endpoints", merge(db, "llm_endpoints", toD1(config.llm_endpoints), {
    keys: ["id"], fixed: ["base_url", "created"], match: "llm_endpoints.base_url = excluded.base_url", extra: { updated: now },
  }));
  if (config.default_endpoint) {
    const endpoint = config.llm_endpoints.find((row) => row.id === config.default_endpoint);
    add("default_endpoint", db.prepare(`UPDATE llm_endpoints SET is_default = (id = ?) WHERE is_default IS NOT (id = ?)
      AND EXISTS (SELECT 1 FROM llm_endpoints WHERE id = ? AND base_url = ?)`).bind(endpoint.id, endpoint.id, endpoint.id, endpoint.base_url));
  }
  add("llm_settings", merge(db, "llm_settings", [{ id: "global", ...config.llm_settings }], { keys: ["id"] }));
  add("cron_settings", merge(db, "cron_settings", [{ id: "global", spec_json: JSON.stringify(config.cron_settings) }], { keys: ["id"] }));
  add("svc_settings", merge(db, "svc_settings", toD1([{ id: 1, ...config.svc_settings }]), { keys: ["id"] }));
  if (config.monitor_config) add("monitor_config", merge(db, "monitor_config",
    [{ id: 1, json: JSON.stringify(config.monitor_config.json), updated: config.monitor_config.updated }], { keys: ["id"] }));
  if (config.snippets.length) add("snippets", merge(db, "snippets", config.snippets, { keys: ["id"] }));
  if (config.cloud_skills.length) add("cloud_skills", merge(db, "cloud_skills", config.cloud_skills, { keys: ["name"] }));
  if (config.mcp_servers.length) add("mcp_servers", merge(db, "mcp_servers", config.mcp_servers, { keys: ["name"] }));
  if (config.agent_notes.length) add("agent_notes", merge(db, "agent_notes", config.agent_notes, { keys: ["key"] }));
  if (config.agent_documents.length) add("agent_documents", merge(db, "agent_documents", config.agent_documents, { keys: ["key"] }));
  const conversations = config.conversations.filter((row) => !row?.[SYNTHETIC_CONVERSATION]);
  const scopedConversations = conversations.filter((row) => !row[LEGACY_DEVICE_SCOPE]);
  const legacyConversations = conversations.filter((row) => row[LEGACY_DEVICE_SCOPE]).map(({ device_scope, ...row }) => row);
  if (scopedConversations.length) add("conversations", merge(db, "conversations", scopedConversations, { keys: ["id"] }));
  if (legacyConversations.length) add("conversations", merge(db, "conversations", legacyConversations, { keys: ["id"] }));
  if (config.messages.length) add("messages", merge(db, "messages", config.messages, { keys: ["id"] }));
  if (config.agent_runs.length) add("agent_runs", merge(db, "agent_runs", config.agent_runs, { keys: ["id"] }));
  if (config.cron_jobs.length) add("cron_jobs", db.prepare(`INSERT INTO cron_jobs
    (id, name, peer_id, peer_name, kind, spec_json, enabled, next_at, revision, created, updated, origin)
    SELECT ${column("id")}, ${column("name")}, ${column("peer_id")}, COALESCE(peers.name, '云端'), ${column("kind")},
      json_set(${column("spec_json")}, '$.notification', NULL), 0, NULL, 1, ${column("created")}, ?, ?
    FROM json_each(?) AS backup LEFT JOIN peers ON peers.server_id = ${column("peer_id")} WHERE ${column("peer_id")} = '' OR ${peerKind}
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, peer_name = excluded.peer_name,
      spec_json = json_set(CASE WHEN json_type(excluded.spec_json, '$.conversationId') IS NULL
        AND json_type(cron_jobs.spec_json, '$.conversationId') IS NOT NULL
        THEN json_set(excluded.spec_json, '$.conversationId', json_extract(cron_jobs.spec_json, '$.conversationId'))
        ELSE excluded.spec_json END, '$.notification', json_extract(cron_jobs.spec_json, '$.notification')),
      enabled = 0, next_at = NULL, revision = cron_jobs.revision + 1, updated = excluded.updated, origin = excluded.origin
    WHERE cron_jobs.peer_id = excluded.peer_id AND cron_jobs.kind = excluded.kind
      AND NOT EXISTS (SELECT 1 FROM cron_runs WHERE job_id = cron_jobs.id AND status IN ('running', 'pending'))
      AND (cron_jobs.name IS NOT excluded.name OR json_remove(cron_jobs.spec_json, '$.notification') IS NOT json_remove(excluded.spec_json, '$.notification'))`)
    .bind(now, origin, JSON.stringify(toD1(config.cron_jobs)), kinds));
  return batch;
}

const countsFor = (config) => ({
  ...Object.fromEntries(COLLECTIONS.map((table) => [table, table === "conversations"
    ? config[table].filter((row) => !row?.[SYNTHETIC_CONVERSATION]).length
    : config[table].length])),
  llm_settings: 1, cron_settings: 1, svc_settings: 1,
  monitor_config: Number(config.monitor_config !== null && config.monitor_config !== undefined),
  default_endpoint: Number(config.default_endpoint !== null),
});

export async function backupFetch(request, url, db, ops) {
  const action = url.pathname.slice("/api/backup/".length);
  if (!["export", "preview", "import"].includes(action)) return reply({ error: "not_found" }, 404);
  if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return reply({ error: "origin_mismatch", message: "请在 PaseoTerm 控制台内使用备份功能。" }, 403);
  let counts;
  try {
    const input = await readRequest(request);
    if (action === "export") {
      decodeBase64(input.salt, 16);
      const key = await keyFor(decodeBase64(input.key, 32), "encrypt");
      return await sealConfig(await readConfig(db, ops), key, input.salt);
    }
    if (action === "import" && input.confirmed !== true) throw new BackupError("confirmation_required");
    const config = await openConfig(input.file, input.key, ops);
    counts = countsFor(config);
    if (action === "preview") return reply({ createdAt: input.file.createdAt, counts });

    const batch = importBatch(db, config, url.origin, Date.now());
    const results = await db.batch(batch.map(({ statement }) => statement));
    const applied = new Map(batch.map(({ table }, index) => [table, results[index].meta.changes]));
    const details = Object.fromEntries(Object.entries(counts).map(([table, count]) => {
      const changes = applied.get(table) ?? 0;
      const success = table === "default_endpoint" || table === "monitor_config" ? Number(changes > 0) : changes;
      return [table, { success, skipped: count - success, failed: 0 }];
    }));
    const success = Object.values(details).reduce((total, row) => total + row.success, 0);
    return reply({ success, skipped: Object.values(counts).reduce((total, count) => total + count, 0) - success, failed: 0, details });
  } catch (error) {
    if (error instanceof BackupError) return reply({ error: error.code, message: error.message }, error.status);
    const code = action === "export" ? "export_failed" : "import_failed";
    const report = counts ? { success: 0, skipped: 0, failed: Object.values(counts).reduce((total, count) => total + count, 0) } : {};
    return reply({ error: code, message: ERRORS[code], ...report }, 500);
  }
}
