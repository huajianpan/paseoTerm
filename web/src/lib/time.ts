// 全站统一时间格式（zh-CN 紧凑）：今天 HH:mm / 昨天 HH:mm / 同年 M月d日 HH:mm / 跨年 yyyy年M月d日 HH:mm。
// en-US 时改走 Intl 本地化格式，相对日标签走 i18n 词典。
import i18n from "@/lib/i18n";
const isEn = () => (i18n.resolvedLanguage ?? i18n.language) === "en-US";
const pad = (n: number) => String(n).padStart(2, "0");

export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDateTime(value?: number, opts?: { seconds?: boolean }): string {
  if (!value) return "—";
  if (isEn()) return new Date(value).toLocaleString("en-US", { month: "short", day: "numeric", year: new Date(value).getFullYear() === new Date().getFullYear() ? undefined : "numeric", hour: "2-digit", minute: "2-digit", second: opts?.seconds ? "2-digit" : undefined, hour12: false });
  const d = new Date(value);
  const now = new Date();
  const clock = `${formatClock(value)}${opts?.seconds ? `:${pad(d.getSeconds())}` : ""}`;
  const sameDay = dayKey(value) === dayKey(now.getTime());
  if (sameDay) return clock;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  if (dayKey(value) === dayKey(yesterday)) return `${i18n.t("昨天")} ${clock}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${clock}`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${clock}`;
}

export function formatFull(ts: number): string {
  if (isEn()) return new Date(ts).toLocaleString("en-US", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  const d = new Date(ts);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${formatClock(ts)}:${pad(d.getSeconds())}`;
}

export function dayLabel(ts: number): string {
  const now = Date.now();
  if (dayKey(ts) === dayKey(now)) return i18n.t("今天");
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (dayKey(ts) === dayKey(yesterday.getTime())) return i18n.t("昨天");
  const d = new Date(ts);
  if (isEn()) return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: d.getFullYear() === new Date(now).getFullYear() ? undefined : "numeric" });
  return d.getFullYear() === new Date(now).getFullYear()
    ? `${d.getMonth() + 1}月${d.getDate()}日`
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

export function relativeTime(ts: number): string {
  if (!ts) return "—";
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return i18n.t("刚刚");
  if (diff < 3_600_000) return i18n.t("{{count}} 分钟前", { count: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return i18n.t("{{count}} 小时前", { count: Math.floor(diff / 3_600_000) });
  if (diff < 30 * 86_400_000) return i18n.t("{{count}} 天前", { count: Math.floor(diff / 86_400_000) });
  return dayLabel(ts);
}
