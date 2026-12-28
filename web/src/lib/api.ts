import i18n from "@/lib/i18n";
export const SESSION_EXPIRED = "mesh:session-expired";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

// 服务端 Worker 错误码映射为可读中文 i18n 文案。
export const API_ERROR_KEYS: Record<string, string> = {
  bad_atName: "@名格式无效",
  atName_exists: "@名已被使用",
  serverId_exists: "设备 ID 已存在",
  ssh_credential_required: "请提供 SSH 密码或私钥",
  bad_key: "密钥格式无效",
  bad_offer: "连接信息格式无效",
  bad_link: "连接地址格式无效",
  bad_host: "主机地址格式无效",
  bad_port: "端口号无效",
  bad_user: "用户名无效",
  bad_ssh: "SSH 配置无效",
  bad_token: "令牌无效",
  bad_base_url: "接口地址格式无效",
  bad_term_cfg: "终端配置无效",
  bad_svc_override: "服务覆盖配置无效",
  bad_decision: "审批决定无效",
  bad_device_code: "设备码无效",
  bad_kettu_account_token: "Kettu 账号令牌无效",
  service_name_exists: "服务名称已存在",
  service_not_found: "服务不存在",
  invalid_service: "服务配置无效",
  invalid_preview_hash: "预览 hash 格式无效",
  invalid_hash: "预览 hash 格式无效",
  preview_hash_disabled: "预览 hash 功能未启用",
  no_hash_available: "没有可用的预览 hash",
  paseo_not_configured: "Paseo 未配置",
  kettu_not_configured: "Kettu 未配置",
  cf_not_configured: "Cloudflare 未配置",
  cf_api_error: "Cloudflare API 请求失败",
  cf_unreachable: "无法连接 Cloudflare API",
  platform_domain_unconfigured: "平台主域名未配置",
  peer_offline: "设备离线",
  peer_not_found: "设备不存在",
  peer_unknown: "未知设备",
  endpoint_not_found: "模型端点不存在",
  ai_not_configured: "模型端点未配置",
  ai_failed: "模型调用失败",
  ai_output_invalid: "模型返回格式异常",
  models_fetch_failed: "获取模型列表失败",
  skill_unavailable: "技能不可用",
  cloud_skills_unavailable: "云端技能不可用",
  conversation_not_found: "会话不存在",
  default_conversation: "默认会话不可删除",
  terminal_unavailable: "终端不可用",
  terminal_list_unavailable: "无法获取终端列表",
  terminal_status_unavailable: "无法获取终端状态",
  invalid_terminal: "终端参数无效",
  invalid_json: "请求数据格式无效",
  invalid_request: "请求参数无效",
  invalid_name: "名称格式无效",
  invalid_port: "端口号无效",
  invalid_url: "URL 格式无效",
  invalid_domain: "域名格式无效",
  invalid_token: "令牌无效",
  invalid_version: "版本不受支持",
  invalid_device_scope: "设备范围配置无效",
  rate_limited: "请求过于频繁，请稍后重试",
  forbidden: "无权限执行此操作",
  unauthorized: "会话已过期，请重新登录",
  not_found: "请求的资源不存在",
  conflict: "操作冲突，请刷新后重试",
  key_conflict: "标识冲突，请更换后重试",
  name_taken: "名称已被使用",
  name_required: "名称不能为空",
  text_required: "内容不能为空",
  title_required: "标题不能为空",
  content_required: "内容不能为空",
  body_required: "请求内容不能为空",
  body_too_large: "请求内容过大",
  request_too_large: "请求内容过大",
  content_too_large: "内容超出大小限制",
  message_too_large: "消息内容过长",
  avatar_too_large: "头像文件过大",
  method_not_allowed: "不支持的请求方式",
  origin_mismatch: "请求来源校验失败",
  session_busy: "会话正在处理中，请稍候",
  message_batch_busy: "消息正在处理中，请稍候",
  message_not_found: "消息不存在",
  message_edit_conflict: "消息编辑冲突，请刷新后重试",
  message_fork_conflict: "消息分支冲突，请刷新后重试",
  message_summarized: "该消息已被压缩，无法修改",
  message_context_locked: "当前消息上下文已锁定",
  approval_expired: "审批已过期",
  approval_resolved: "审批已处理",
  approval_stale: "审批状态已变化，请刷新",
  no_pending_approval: "没有待处理的审批",
  run_not_found: "运行记录不存在",
  run_finished: "该运行已结束",
  task_not_found: "任务不存在",
  unknown_task: "未知任务",
  cron_input: "定时任务参数无效",
  cron_unavailable: "定时任务服务不可用",
  monitor_unavailable: "监控服务不可用",
  mcp_servers_unavailable: "MCP 服务不可用",
  snippets_unavailable: "代码片段服务不可用",
  agent_notes_unavailable: "Agent 记忆服务不可用",
  agent_documents_unavailable: "Agent 文档服务不可用",
  builtin_read_only: "内置项为只读，无法修改",
  cloud_role_immutable: "云端角色不可修改",
  reserved_name: "该名称为系统保留，请更换",
  reserved_cloud_role: "该角色为系统保留，请更换",
  confirmation_required: "需要二次确认",
  confirm_text_mismatch: "确认文本不匹配",
  pair_failed: "设备配对失败",
  no_route: "无可用路由",
  aborted: "操作已取消",
  termbot_ai_failed: "termBot 模型调用失败",
  termbot_session_too_large: "termBot 会话内容过大",
};

export function apiErrorMessage(code?: string): string | undefined {
  if (!code) return undefined;
  const key = API_ERROR_KEYS[code];
  return key ? i18n.t(key) : undefined;
}

// 服务端通道类英文错误走 i18n（用户 2026-12-25：文件页英文报错）。
const CHANNEL_ERROR_KEYS: [RegExp, string][] = [
  [/Paseo channel is temporarily offline/i, "Paseo 通道暂时离线（重连退避中），已自动重试仍未恢复"],
  [/Paseo channel connect timed out/i, "Paseo 通道连接超时"],
  [/(source )?peer offline \(no adapter connected\)/i, "设备离线（无可用通道连接）"],
  [/no target available \(all offline or refused\)/i, "没有可用目标（全部离线或拒绝）"],
  [/too many pending fs requests/i, "文件请求过多，请稍候重试"],
  [/cloud (kettu|ssh) engine unavailable/i, "通道引擎不可用"],
  [/could not resolve peer home/i, "无法解析设备家目录"],
  [/Failed to fetch|Load failed|NetworkError|network error|ERR_NETWORK|fetch failed/i, "网络请求失败，请检查网络连接"],
  [/Unexpected token|Unexpected end of JSON|JSON\.parse/i, "服务端返回格式异常"],
];

export function errorMessage(error: unknown) {
  if (error instanceof SyntaxError) return i18n.t("服务端返回格式异常");
  if (error instanceof ApiError && error.code) {
    const mapped = apiErrorMessage(error.code);
    if (mapped && (!error.message || error.message === error.code || error.message.startsWith(`${error.code} (`))) {
      return mapped;
    }
  }
  const text = error instanceof Error ? error.message : String(error);
  const direct = apiErrorMessage(text.trim());
  if (direct) return direct;
  const codePrefix = text.match(/^([A-Za-z][A-Za-z0-9_]*)\s*\(HTTP \d+\)$/)?.[1];
  if (codePrefix) {
    const mapped = apiErrorMessage(codePrefix);
    if (mapped) return mapped;
  }
  for (const [pattern, key] of CHANNEL_ERROR_KEYS) if (pattern.test(text)) return i18n.t(key);
  return text;
}

export function isChannelOfflineError(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  return /temporarily offline|reconnect backoff|peer offline|connect timed out|engine unavailable|handshake|relay|4403|4404/i.test(text);
}

export async function request(path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set("x-platform-lang", i18n.resolvedLanguage ?? i18n.language ?? "zh-CN");
  let response: Response;
  try {
    response = await fetch(path, { credentials: "same-origin", cache: "no-store", ...init, headers });
  } catch (failure) {
    if (failure instanceof DOMException && failure.name === "AbortError") throw failure;
    throw new Error(i18n.t("网络请求失败，请检查网络连接"));
  }
  if (response.status === 401) window.dispatchEvent(new Event(SESSION_EXPIRED));
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const code = typeof data?.error === "string" ? data.error : undefined;
    const fallback = response.status === 401
      ? i18n.t("会话已过期，请重新登录")
      : apiErrorMessage(code)
        ?? (code ? `${code} (HTTP ${response.status})` : i18n.t("请求失败（HTTP {{status}}）", { status: response.status }));
    throw new ApiError(data?.message || fallback, response.status, code);
  }
  return response;
}

export async function api<Data>(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<Data> {
  const response = await request(path, {
    method,
    signal,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.status === 204) return undefined as Data;
  try {
    return await response.json();
  } catch {
    throw new Error(i18n.t("服务端返回格式异常"));
  }
}
