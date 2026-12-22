const BG = "#09090b";
const MUTED_BG = "#27272a";
const TEXT = "#fafafa";
const OLD_MUTED = "#a1a1aa";
const NEW_MUTED = "#b4b4bb";
const OLD_DOT = "#52525b";
const NEW_DOT = "#71717a";
const RED = "#f87171";
const DESTRUCTIVE = "hsl(0 62.8% 30.6%)";

function rgb(value) {
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16) };
  }
  const match = value.match(/^hsl\(([\d.]+) ([\d.]+)% ([\d.]+)%\)$/);
  if (!match) throw new Error(`unsupported color: ${value}`);
  const h = Number(match[1]) / 360;
  const s = Number(match[2]) / 100;
  const l = Number(match[3]) / 100;
  const hue = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return {
    r: Math.round(hue(p, q, h + 1 / 3) * 255),
    g: Math.round(hue(p, q, h) * 255),
    b: Math.round(hue(p, q, h - 1 / 3) * 255),
  };
}

function blend(fg, bg, alpha) {
  return {
    r: Math.round(fg.r * alpha + bg.r * (1 - alpha)),
    g: Math.round(fg.g * alpha + bg.g * (1 - alpha)),
    b: Math.round(fg.b * alpha + bg.b * (1 - alpha)),
  };
}

function luminance(color) {
  const channel = (value) => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

function contrast(a, b) {
  const high = Math.max(luminance(a), luminance(b));
  const low = Math.min(luminance(a), luminance(b));
  return (high + 0.05) / (low + 0.05);
}

function hex(color) {
  return "#" + [color.r, color.g, color.b].map((v) => v.toString(16).padStart(2, "0")).join("");
}

const rows = [
  { label: "--muted-foreground / --faint", oldColor: OLD_MUTED, newColor: NEW_MUTED, bg: BG },
  { label: ".peer.off 次级编号 .psid", oldColor: OLD_MUTED, oldAlpha: 0.5, newColor: NEW_MUTED, newAlpha: 0.75, bg: BG },
  { label: ".peer.off 主文字与图标", oldColor: TEXT, oldAlpha: 0.5, newColor: TEXT, newAlpha: 0.75, bg: BG },
  { label: ".tk 最近任务 / #sideHelp", oldColor: OLD_MUTED, newColor: NEW_MUTED, bg: BG },
  { label: "未选中 tab 文字（tabs-list 底）", oldColor: OLD_MUTED, newColor: NEW_MUTED, bg: MUTED_BG },
  { label: "输入占位符", oldColor: OLD_MUTED, newColor: NEW_MUTED, bg: BG },
  { label: ".fmPeerBtn.fmOff 离线文件页 peer", oldColor: OLD_MUTED, oldAlpha: 0.55, newColor: NEW_MUTED, newAlpha: 0.75, bg: BG },
  { label: ".fmLn / .fmEditGutter 行号", oldColor: OLD_MUTED, oldAlpha: 0.6, newColor: NEW_MUTED, newAlpha: 0.8, bg: BG },
  { label: ".ttab.ended 结束终端 tab", oldColor: OLD_MUTED, oldAlpha: 0.55, newColor: NEW_MUTED, newAlpha: 0.72, bg: BG },
  { label: ".ttab.ended .trefresh 刷新图标", oldColor: TEXT, oldAlpha: 0.55 * 0.35, newColor: TEXT, newAlpha: 0.72 * 0.65, bg: BG },
  { label: "#fmEyes .fmEyeOff 关闭分栏图标", oldColor: OLD_MUTED, oldAlpha: 0.45, newColor: NEW_MUTED, newAlpha: 0.65, bg: BG },
  { label: ".fmTreeAddEmpty 空树提示", oldColor: OLD_MUTED, oldAlpha: 0.5, newColor: NEW_MUTED, newAlpha: 0.75, bg: BG },
  { label: ".fmCtxItem.off 禁用菜单项", oldColor: TEXT, oldAlpha: 0.5, newColor: TEXT, newAlpha: 0.7, bg: BG },
  { label: ".msgActs 移动端静止图标/时间", oldColor: TEXT, oldAlpha: 0.55, newColor: TEXT, newAlpha: 0.65, bg: BG },
  { label: ".fmTreeMore 桌面静止更多按钮", oldColor: TEXT, oldAlpha: 0, newColor: TEXT, newAlpha: 0.65, bg: BG },
  { label: "--dot-off 离线状态点", oldColor: OLD_DOT, newColor: NEW_DOT, bg: BG },
  { label: "uiWarningIcon / cron 错误文字", oldColor: DESTRUCTIVE, newColor: RED, bg: BG },
  { label: ".cronTop p 说明文字", oldColor: "#71717a", newColor: NEW_MUTED, bg: BG },
  { label: "cron 下拉箭头 / 禁用勾选框", oldColor: TEXT, oldAlpha: 0.5, newColor: TEXT, newAlpha: 0.65, bg: BG },
];

console.log("| 位置 | 旧值 | 新值 | 对背景对比度（旧 → 新） |");
console.log("| --- | --- | --- | --- |");
for (const row of rows) {
  const oldAlpha = row.oldAlpha ?? 1;
  const newAlpha = row.newAlpha ?? 1;
  const bg = rgb(row.bg);
  const oldFg = rgb(row.oldColor);
  const newFg = rgb(row.newColor);
  const oldRendered = blend(oldFg, bg, oldAlpha);
  const newRendered = blend(newFg, bg, newAlpha);
  const oldCss = `${row.oldColor}${oldAlpha < 1 ? ` @${Math.round(oldAlpha * 1000) / 10}%` : ""}`;
  const newCss = `${row.newColor}${newAlpha < 1 ? ` @${Math.round(newAlpha * 1000) / 10}%` : ""}`;
  console.log(`| ${row.label} | ${oldCss} → ${hex(oldRendered)} | ${newCss} → ${hex(newRendered)} | ${contrast(oldRendered, bg).toFixed(2)}:1 → ${contrast(newRendered, bg).toFixed(2)}:1 |`);
}
