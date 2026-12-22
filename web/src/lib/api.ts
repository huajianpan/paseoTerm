import i18n from "@/lib/i18n";
export const SESSION_EXPIRED = "mesh:session-expired";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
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
