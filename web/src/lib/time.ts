// 全站统一时间格式：今天 HH:mm / 昨天 HH:mm 覆盖全部 8 种语言；
// 较早日期在 zh-CN/zh-TW 使用紧凑中文日期，其余语言走 Intl.DateTimeFormat 本地化格式。
import i18n from "@/lib/i18n";

const currentLang = () => i18n.resolvedLanguage ?? i18n.language ?? "zh-CN";
const isZh = (lang: string) => lang === "zh-CN" || lang === "zh-TW";
const pad = (n: number) => String(n).padStart(2, "0");

export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function formatClock(ts: number): string {
  if (!Number.isFinite(ts)) return "—";
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDateTime(value?: number, opts?: { seconds?: boolean }): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  const d = new Date(value);
  const now = new Date();
  const clock = `${formatClock(value)}${opts?.seconds ? `:${pad(d.getSeconds())}` : ""}`;
  if (dayKey(value) === dayKey(now.getTime())) return clock;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  if (dayKey(value) === dayKey(yesterday)) return `${i18n.t("昨天")} ${clock}`;
  const lang = currentLang();
  const sameYear = d.getFullYear() === now.getFullYear();
  if (isZh(lang)) {
    return sameYear
      ? `${d.getMonth() + 1}月${d.getDate()}日 ${clock}`
      : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${clock}`;
  }
  return new Intl.DateTimeFormat(lang, {
    month: "short",
    day: "numeric",
    year: sameYear ? undefined : "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: opts?.seconds ? "2-digit" : undefined,
    hour12: false,
  }).format(d);
}

export function formatFull(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "—";
  const d = new Date(ts);
  const lang = currentLang();
  if (isZh(lang)) {
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${formatClock(ts)}:${pad(d.getSeconds())}`;
  }
  return new Intl.DateTimeFormat(lang, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(d);
}

export function dayLabel(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "—";
  const now = Date.now();
  if (dayKey(ts) === dayKey(now)) return i18n.t("今天");
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (dayKey(ts) === dayKey(yesterday.getTime())) return i18n.t("昨天");
  const d = new Date(ts);
  const lang = currentLang();
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  if (isZh(lang)) {
    return sameYear
      ? `${d.getMonth() + 1}月${d.getDate()}日`
      : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  }
  return new Intl.DateTimeFormat(lang, {
    month: "short",
    day: "numeric",
    year: sameYear ? undefined : "numeric",
  }).format(d);
}

export function relativeTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "—";
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return i18n.t("刚刚");
  if (diff < 3_600_000) return i18n.t("{{count}} 分钟前", { count: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return i18n.t("{{count}} 小时前", { count: Math.floor(diff / 3_600_000) });
  if (diff < 30 * 86_400_000) return i18n.t("{{count}} 天前", { count: Math.floor(diff / 86_400_000) });
  return dayLabel(ts);
}
