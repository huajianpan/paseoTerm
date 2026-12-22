// 聊天页格式：时间函数统一在 lib/time.ts，这里只保留聊天专属的发送者色相。
export { dayKey, dayLabel, formatClock, formatDateTime, formatFull } from "@/lib/time";

export function senderHue(name: string) {
  let hash = 0;
  for (const character of name) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) % 360;
  return hash;
}
