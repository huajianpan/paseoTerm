import i18n from "@/lib/i18n";
export const SESSION_EXPIRED = "mesh:session-expired";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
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
];
export function errorMessage(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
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
  const response = await fetch(path, { credentials: "same-origin", cache: "no-store", ...init, headers });
  if (response.status === 401) window.dispatchEvent(new Event(SESSION_EXPIRED));
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.message || (response.status === 401 ? i18n.t("会话已过期，请重新登录") : data?.error ? `${data.error} (HTTP ${response.status})` : i18n.t("请求失败（HTTP {{status}}）", { status: response.status })),
      response.status, data?.error);
  }
  return response;
}

export async function api<Data>(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<Data> {
  const response = await request(path, {
    method,
    signal,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  return response.status === 204 ? undefined as Data : response.json();
}
