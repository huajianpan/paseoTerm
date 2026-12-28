import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent} from "react";
import { useTranslation} from "react-i18next";
import { Keyboard, Move, Settings2, X } from "lucide-react";

// 移动端自定义键盘：真实键盘布局、双刻印、中/英字符集、候选区组字/直达、
// 上滑出上档、长按连击、机械键帽质感与敲击声、透明度/大小可调、拖动定位。
// 激活期间终端不聚焦，原生输入法永不唤醒（由 terminal-pane 守卫）。

type Cell = { k: string; up?: string; cls?: string};
const LAYOUT: Cell[][] = [
[{ k: "`", up: "~"}, { k: "1", up: "!"}, { k: "2", up: "@"}, { k: "3", up: "#"}, { k: "4", up: "$"}, { k: "5", up: "%"}, { k: "6", up: "^"}, { k: "7", up: "&"}, { k: "8", up: "*"}, { k: "9", up: "("}, { k: "0", up: ")"}, { k: "-", up: "_"}, { k: "=", up: "+"}, { k: "⌫", cls: "fn wide"}],
[{ k: "Tab", cls: "fn wide"},..."qwertyuiop".split("").map((k) => ({ k})), { k: "[", up: "{"}, { k: "]", up: "}"}, { k: "\\", up: "|"}],
[{ k: "Caps", cls: "fn wide"},..."asdfghjkl".split("").map((k) => ({ k})), { k: ";", up: ":"}, { k: "'", up: '"'}, { k: "⏎", cls: "fn wide2"}],
[{ k: "⇧ Shift", cls: "fn wide2"},..."zxcvbnm".split("").map((k) => ({ k})), { k: ",", up: "<"}, { k: ".", up: ">"}, { k: "/", up: "?"}, { k: "中/英", cls: "fn"}],
[{ k: "Ctrl", cls: "fn wide"}, { k: "Alt", cls: "fn wide"}, { k: "空格", cls: "space"}, { k: "←", cls: "fn"}, { k: "↑", cls: "fn"}, { k: "↓", cls: "fn"}, { k: "→", cls: "fn"}],
];
const NO_REPEAT_KEYS = new Set(["Ctrl", "Alt", "⇧ Shift", "Caps", "中/英"]);
const REPEAT_DELAY = 450;
const REPEAT_INTERVAL = 70;
const SWIPE_THRESHOLD = 28;
const DOUBLE_TAP_DELAY = 350;
const TAP_SLOP = 16;
const ZH_MAP: Record<string, string> = {
"$": "¥", ";": "；", "'": "‘", ",": "，", ".": "。", "/": "、", "?": "？",
"[": "【", "]": "】", "{": "『", "}": "』", "(": "（", ")": "）", "!": "！",
":": "：", '"': "“", "<": "《", ">": "》", "`": "·", "~": "～", "_": "—", "^": "……", "\\": "、",
};
const SETTINGS_KEY = "paseoTerm.termKeyboard.v1";
const KEYBOARD_MODE_KEY = "paseoTerm.termKeyboard.mode";
const LEGACY_KEYBOARD_OPEN_KEY = "paseoTerm.termKeyboard.open";
export type KeyboardMode = "native" | "custom" | "off";
type KbSettings = { compose: boolean; opacity: number; size: "s" | "m" | "l"; sound: boolean; zh: boolean; bottom: number};
type RepeatGesture = {
cell: Cell;
element: HTMLButtonElement;
startY: number;
swiped: boolean;
repeated: boolean;
cancelled: boolean;
timer?: ReturnType<typeof setTimeout>;
interval?: ReturnType<typeof setInterval>;
};
type CandidateTap = { pointerId: number; pointerType: string; x: number; y: number; time: number };
type GripDrag = { pointerId: number; element: HTMLButtonElement; startX: number; startY: number; bottom: number; moved: boolean };
const EMPTY_DRAFT = { buf: "", caret: 0 };
const DEFAULTS: KbSettings = { compose: true, opacity: 96, size: "m", sound: true, zh: false, bottom: 0};
function loadSettings(): KbSettings {
try { return {...DEFAULTS,...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}")};}
catch { return DEFAULTS;}
}

let audioCtx: AudioContext | undefined;
let clickNoiseBuf: AudioBuffer | undefined;
function clickSound() {
try {
audioCtx??= new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext}).webkitAudioContext)();
const ctx = audioCtx;
if (ctx.state === "suspended") void ctx.resume().catch(() => {});
const t = ctx.currentTime;
if (!clickNoiseBuf || clickNoiseBuf.sampleRate !== ctx.sampleRate) {
  const len = Math.floor(ctx.sampleRate * 0.03);
  clickNoiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
  const ch = clickNoiseBuf.getChannelData(0);
  for (let i = 0; i < len; i++) ch[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.2);
}
const noise = ctx.createBufferSource(); noise.buffer = clickNoiseBuf;
const bp = ctx.createBiquadFilter(); bp.type = "bandpass"; bp.frequency.value = 2100 + Math.random() * 500; bp.Q.value = 0.8;
const ng = ctx.createGain(); ng.gain.setValueAtTime(0.18, t); ng.gain.exponentialRampToValueAtTime(0.001, t + 0.03);
noise.connect(bp); bp.connect(ng); ng.connect(ctx.destination); noise.start(t);
[3800, 5400].forEach((fq, i) => {
const o = ctx.createOscillator(), g = ctx.createGain();
o.type = "sine"; o.frequency.value = fq * (0.96 + Math.random() * 0.08);
g.gain.setValueAtTime(i? 0.015: 0.03, t); g.gain.exponentialRampToValueAtTime(0.0008, t + 0.05);
o.connect(g); g.connect(ctx.destination); o.start(t); o.stop(t + 0.06);
});
const th = ctx.createOscillator(), tg = ctx.createGain();
th.type = "triangle"; th.frequency.setValueAtTime(160, t); th.frequency.exponentialRampToValueAtTime(80, t + 0.04);
tg.gain.setValueAtTime(0.07, t); tg.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
th.connect(tg); tg.connect(ctx.destination); th.start(t); th.stop(t + 0.07);
} catch { /* 音频不可用时静默 */}
}

export function TerminalKeyboard({ onData, onSpecial, onHeightChange }: {
onData: (data: string) => void;
onSpecial: (data: string, key: string, modifiers?: { ctrl: boolean; shift: boolean; alt: boolean }) => void;
onHeightChange?: (height: number) => void;
}) {
const { t} = useTranslation();
const [settings, setSettings] = useState<KbSettings>(loadSettings);
const [{ buf, caret }, setDraft] = useState(EMPTY_DRAFT);
const [shift, setShift] = useState(false);
const [caps, setCaps] = useState(false);
const [ctrl, setCtrl] = useState(false);
const [alt, setAlt] = useState(false);
const [settingsOpen, setSettingsOpen] = useState(false);
const [pastePreview, setPastePreview] = useState<string | null>(null);
const [collapsed, setCollapsed] = useState(false);
const [ballPos, setBallPos] = useState<{ side: "left" | "right"; top: number }>(() => {
  try { const v = JSON.parse(localStorage.getItem("paseoTerm.termKeyboard.ball") || "null");
    if (v && (v.side === "left" || v.side === "right") && typeof v.top === "number") return v; } catch {}
  return { side: "right", top: Math.max(80, window.innerHeight - 220) };
});
const [ballXY, setBallXY] = useState<{ x: number; y: number } | null>(null);
const ballDragRef = useRef<{ pointerId: number; startX: number; startY: number; moved: boolean } | null>(null);
const [pressedKeys, setPressedKeys] = useState<Record<string, number>>({});
const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
const panelRef = useRef<HTMLDivElement>(null);
const candRef = useRef<HTMLDivElement>(null);
const candidateTextRef = useRef<HTMLSpanElement>(null);
const caretRef = useRef<HTMLSpanElement>(null);
const pendingTapRef = useRef<CandidateTap | null>(null);
const lastTapRef = useRef<CandidateTap | null>(null);
const dragRef = useRef<GripDrag | null>(null);
const stateRef = useRef({ settings, buf, shift, caps, ctrl, alt});
stateRef.current = { settings, buf, shift, caps, ctrl, alt};
const gesturesRef = useRef(new Map<number, RepeatGesture>());

useLayoutEffect(() => {
  const candidate = candRef.current;
  const content = candidateTextRef.current;
  const caretElement = caretRef.current;
  if (!candidate || !content || !caretElement) return;

  const contentLeft = content.getBoundingClientRect().left;
  let caretX = contentLeft;
  if (caret > 0 && content.firstChild instanceof Text) {
    const range = document.createRange();
    range.setStart(content.firstChild, caret);
    range.collapse(true);
    caretX = range.getBoundingClientRect().left;
  }
  caretElement.style.left = `${caretX - contentLeft}px`;

  const left = candidate.getBoundingClientRect().left + candidate.clientLeft + 4;
  const right = left + candidate.clientWidth - 8;
  if (caretX < left) candidate.scrollLeft -= Math.ceil(left - caretX);
  if (caretX > right) candidate.scrollLeft += Math.ceil(caretX - right);
}, [buf, caret, settings.compose]);

useEffect(() => {
  const panel = panelRef.current;
  if (!panel) return;
  const prevent = (event: Event) => event.preventDefault();
  const preventKeyTouch = (event: TouchEvent) => {
    if (event.target instanceof Element && event.target.closest(".mesh-terminal-key")) event.preventDefault();
  };
  panel.addEventListener("selectstart", prevent, true);
  panel.addEventListener("contextmenu", prevent, true);
  panel.addEventListener("touchstart", preventKeyTouch, { capture: true, passive: false });
  return () => {
    panel.removeEventListener("selectstart", prevent, true);
    panel.removeEventListener("contextmenu", prevent, true);
    panel.removeEventListener("touchstart", preventKeyTouch, true);
  };
}, []);

useLayoutEffect(() => {
  const panel = panelRef.current;
  if (!panel) return;
  const keepPanelInView = () => {
    const { bottom } = stateRef.current.settings;
    const clamped = clampBottom(bottom);
    if (clamped !== bottom) update({ bottom: clamped });
  };
  keepPanelInView();
  const observer = new ResizeObserver(keepPanelInView);
  observer.observe(panel);
  window.addEventListener("resize", keepPanelInView);
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", keepPanelInView);
  };
}, []);

useLayoutEffect(() => {
  if (collapsed || settings.bottom > 0) {
    onHeightChange?.(0);
    return () => { onHeightChange?.(0); };
  }
  const panel = panelRef.current;
  if (!panel) {
    onHeightChange?.(0);
    return;
  }
  const report = () => onHeightChange?.(Math.ceil(panel.getBoundingClientRect().height));
  report();
  const observer = new ResizeObserver(report);
  observer.observe(panel);
  return () => {
    observer.disconnect();
    onHeightChange?.(0);
  };
}, [collapsed, onHeightChange, settings.bottom, settings.size]);

useEffect(() => {
  const clampBall = () => {
    setBallPos((current) => {
      const clampedTop = Math.min(Math.max(8, window.innerHeight - 50), Math.max(8, current.top));
      return clampedTop === current.top ? current : { ...current, top: clampedTop };
    });
  };
  clampBall();
  window.addEventListener("resize", clampBall);
  return () => window.removeEventListener("resize", clampBall);
}, []);

useEffect(() => {
  const observer = new MutationObserver(() => setDark(document.documentElement.classList.contains("dark")));
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}, []);

function update(patch: Partial<KbSettings>) {
setSettings((prev) => {
const next = {...prev,...patch};
try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));} catch {}
return next;
});
}

function markPressed(key: string, down: boolean) {
  setPressedKeys((current) => {
    const count = Math.max(0, (current[key] ?? 0) + (down ? 1 : -1));
    if (count === (current[key] ?? 0)) return current;
    if (!count) {
      const next = { ...current };
      delete next[key];
      return next;
    }
    return { ...current, [key]: count };
  });
}

function emit(text: string) {
if (stateRef.current.settings.compose) {
  setDraft((draft) => ({
    buf: draft.buf.slice(0, draft.caret) + text + draft.buf.slice(draft.caret),
    caret: draft.caret + text.length,
  }));
} else onData(text);
}

function press(cell: Cell, forceShift = false) {
const st = stateRef.current;
if (st.settings.sound) clickSound();
const k = cell.k;
if (k === "中/英") { update({ zh:!st.settings.zh}); return;}
if (k === "⇧ Shift") { setShift(!st.shift); return;}
if (k === "Caps") { setCaps(!st.caps); return;}
if (k === "Ctrl") { setCtrl(!st.ctrl); return;}
if (k === "Alt") { setAlt(!st.alt); return;}
const shifted = forceShift || st.shift;
const activeMods = { ctrl: st.ctrl, shift: shifted, alt: st.alt };
if (k === "⌫") {
if (st.settings.compose && st.buf && !st.ctrl && !st.alt) {
  setDraft((draft) => draft.caret === 0 ? draft : {
    buf: draft.buf.slice(0, draft.caret - 1) + draft.buf.slice(draft.caret),
    caret: draft.caret - 1,
  });
} else onSpecial("\x7f", "Backspace", activeMods);
} else if (k === "⏎") {
if (st.settings.compose && st.buf && !st.ctrl && !st.alt) { onData(st.buf + "\r"); setDraft(EMPTY_DRAFT);}
else onSpecial("\r", "Enter", activeMods);
} else if (k === "Tab") onSpecial("\t", "Tab", activeMods);
else if (k === "←") onSpecial("\x1b[D", "ArrowLeft", activeMods);
else if (k === "→") onSpecial("\x1b[C", "ArrowRight", activeMods);
else if (k === "↑") onSpecial("\x1b[A", "ArrowUp", activeMods);
else if (k === "↓") onSpecial("\x1b[B", "ArrowDown", activeMods);
else {
let ch = k === "空格"? " ": k;
if (shifted && cell.up) ch = cell.up;
else if (/^[a-z]$/.test(ch) && shifted!== st.caps) ch = ch.toUpperCase();
if (st.settings.zh && !st.ctrl && !st.alt && ZH_MAP[ch]) ch = ZH_MAP[ch];
// 控制指令（Ctrl/Alt 组合，含 Ctrl+Alt+<key>）不是字符输入：绕过候选区直接发送
if (st.ctrl || st.alt) {
  let out = ch;
  if (st.ctrl) {
    const upper = ch.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? upper.charCodeAt(0) - 64
      : upper === "@" || upper === " " ? 0
      : upper === "[" ? 27 : upper === "\\" ? 28 : upper === "]" ? 29
      : upper === "^" ? 30 : upper === "_" ? 31 : upper === "?" ? 127
      : upper >= "3" && upper <= "7" ? upper.charCodeAt(0) - 51 + 27 : undefined;
    if (code !== undefined) out = String.fromCharCode(code);
  }
  if (st.alt) out = "\x1b" + out;
  if (st.ctrl && !st.alt && out === ch) emit(ch);
  else onData(out);
} else emit(ch);
}
if (st.shift &&!forceShift) setShift(false);
if (st.ctrl) setCtrl(false);
if (st.alt) setAlt(false);
}
const pressRef = useRef(press);
pressRef.current = press;

function clearGestureTimers(gesture: RepeatGesture) {
if (gesture.timer !== undefined) { clearTimeout(gesture.timer); gesture.timer = undefined;}
if (gesture.interval !== undefined) { clearInterval(gesture.interval); gesture.interval = undefined;}
}

function pauseGesture(pointerId: number) {
const gesture = gesturesRef.current.get(pointerId);
if (gesture) clearGestureTimers(gesture);
}

function forgetGesture(pointerId: number) {
const gesture = gesturesRef.current.get(pointerId);
if (!gesture) return;
gesturesRef.current.delete(pointerId);
clearGestureTimers(gesture);
if (!gesture.cancelled) markPressed(gesture.cell.k, false);
try { if (gesture.element.hasPointerCapture(pointerId)) gesture.element.releasePointerCapture(pointerId);} catch {}
return gesture;
}

function cancelAllGestures() {
for (const pointerId of gesturesRef.current.keys()) forgetGesture(pointerId);
if (dragRef.current) finishGrip(dragRef.current.pointerId);
pendingTapRef.current = null;
lastTapRef.current = null;
}

function beginRepeat(pointerId: number, gesture: RepeatGesture) {
if (gesturesRef.current.get(pointerId) !== gesture || gesture.swiped) return;
gesture.timer = undefined;
gesture.repeated = true;
pressRef.current(gesture.cell);
if (gesturesRef.current.get(pointerId) !== gesture) return;
gesture.interval = setInterval(() => {
if (gesturesRef.current.get(pointerId) !== gesture) {
if (gesture.interval !== undefined) clearInterval(gesture.interval);
gesture.interval = undefined;
return;
}
if (!gesture.swiped) pressRef.current(gesture.cell);
}, REPEAT_INTERVAL);
}

function moveGesture(event: { pointerId: number; clientX: number; clientY: number}) {
const gesture = gesturesRef.current.get(event.pointerId);
if (!gesture || gesture.cancelled) return;
const canSwipeUp = !!(gesture.cell.up || /^[a-z]$/.test(gesture.cell.k));
if (!gesture.swiped && canSwipeUp && gesture.startY - event.clientY > SWIPE_THRESHOLD) {
gesture.swiped = true;
clearGestureTimers(gesture);
}
const rect = gesture.element.getBoundingClientRect();
const outsideHoriz = event.clientX < rect.left || event.clientX > rect.right;
const outsideBottom = event.clientY > rect.bottom;
const outsideTop = event.clientY < rect.top && !canSwipeUp;
if (outsideHoriz || outsideBottom || outsideTop) {
gesture.cancelled = true;
clearGestureTimers(gesture);
markPressed(gesture.cell.k, false);
}
}

function startGesture(event: ReactPointerEvent<HTMLButtonElement>, cell: Cell) {
if (event.button !== 0) return;
event.preventDefault();
forgetGesture(event.pointerId);
const gesture: RepeatGesture = { cell, element: event.currentTarget, startY: event.clientY, swiped: false, repeated: false, cancelled: false };
gesturesRef.current.set(event.pointerId, gesture);
markPressed(cell.k, true);
if (!NO_REPEAT_KEYS.has(cell.k)) {
gesture.timer = setTimeout(() => beginRepeat(event.pointerId, gesture), REPEAT_DELAY);
}
try { event.currentTarget.setPointerCapture(event.pointerId);} catch {}
}

function finishGesture(pointerId: number) {
const gesture = forgetGesture(pointerId);
if (!gesture || gesture.repeated || gesture.cancelled) return;
const forceShift = gesture.swiped && !!(gesture.cell.up || /^[a-z]$/.test(gesture.cell.k));
pressRef.current(gesture.cell, forceShift);
}

useEffect(() => {
const onPointerMove = (event: PointerEvent) => {
  onGripMove(event);
  moveGesture(event);
};
const onPointerUp = (event: PointerEvent) => {
  finishGrip(event.pointerId);
  finishGesture(event.pointerId);
};
const onPointerCancel = (event: PointerEvent) => {
  finishGrip(event.pointerId);
  forgetGesture(event.pointerId);
};
const onBlur = () => cancelAllGestures();
const onVisibilityChange = () => { if (document.visibilityState === "hidden") cancelAllGestures();};
window.addEventListener("pointermove", onPointerMove, true);
window.addEventListener("pointerup", onPointerUp, true);
window.addEventListener("pointercancel", onPointerCancel, true);
window.addEventListener("blur", onBlur);
document.addEventListener("visibilitychange", onVisibilityChange);
return () => {
window.removeEventListener("pointermove", onPointerMove, true);
window.removeEventListener("pointerup", onPointerUp, true);
window.removeEventListener("pointercancel", onPointerCancel, true);
window.removeEventListener("blur", onBlur);
document.removeEventListener("visibilitychange", onVisibilityChange);
cancelAllGestures();
};
}, []);

function pressEsc() {
const st = stateRef.current;
if (st.settings.sound) clickSound();
onSpecial("\x1b", "Escape", { ctrl: st.ctrl, shift: st.shift, alt: st.alt });
if (st.shift) setShift(false);
if (st.ctrl) setCtrl(false);
if (st.alt) setAlt(false);
}
function sendBuf() {
if (!buf) return;
if (settings.sound) clickSound();
onData(buf + "\r");
setDraft(EMPTY_DRAFT);
}

function clampBottom(bottom: number) {
  const height = panelRef.current?.getBoundingClientRect().height ?? 0;
  return Math.max(0, Math.min(window.innerHeight - height, bottom));
}

function suppressNextClick() {
  // 收缩/还原发生在 pointerup，紧随的 click 会落到下层元素上，必须吞掉
  const swallow = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    window.removeEventListener("click", swallow, true);
  };
  window.addEventListener("click", swallow, true);
  setTimeout(() => window.removeEventListener("click", swallow, true), 350);
}

function onGripDown(event: ReactPointerEvent<HTMLButtonElement>) {
  if (!event.isPrimary || event.button !== 0 || dragRef.current) return;
  event.preventDefault();
  const { currentTarget: element, pointerId } = event;
  dragRef.current = { pointerId, element, startX: event.clientX, startY: event.clientY, bottom: stateRef.current.settings.bottom, moved: false };
  try { element.setPointerCapture(pointerId); } catch {}
}

function onGripMove(event: PointerEvent) {
  const drag = dragRef.current;
  if (!drag || drag.pointerId !== event.pointerId) return;
  if (Math.abs(event.clientX - drag.startX) + Math.abs(event.clientY - drag.startY) > 6) drag.moved = true;
  const bottom = clampBottom(drag.bottom + drag.startY - event.clientY);
  if (bottom !== stateRef.current.settings.bottom) update({ bottom });
}

function finishGrip(pointerId: number) {
  const drag = dragRef.current;
  if (!drag || drag.pointerId !== pointerId) return;
  dragRef.current = null;
  try { if (drag.element.hasPointerCapture(pointerId)) drag.element.releasePointerCapture(pointerId); } catch {}
  // 单击十字图标（未拖动）→ 收缩成悬浮球
  if (!drag.moved) { suppressNextClick(); setTimeout(() => setCollapsed(true), 0); }
}

function onBallDown(event: ReactPointerEvent<HTMLButtonElement>) {
  if (!event.isPrimary || event.button !== 0) return;
  event.preventDefault();
  ballDragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, moved: false };
  try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
}
function onBallMove(event: ReactPointerEvent<HTMLButtonElement>) {
  const drag = ballDragRef.current;
  if (!drag || drag.pointerId !== event.pointerId) return;
  if (Math.abs(event.clientX - drag.startX) + Math.abs(event.clientY - drag.startY) > 6) drag.moved = true;
  if (drag.moved) setBallXY({
    x: Math.min(window.innerWidth - 42, Math.max(0, event.clientX - 21)),
    y: Math.min(window.innerHeight - 42, Math.max(0, event.clientY - 21)),
  });
}
function onBallUp(event: ReactPointerEvent<HTMLButtonElement>) {
  const drag = ballDragRef.current;
  if (!drag || drag.pointerId !== event.pointerId) return;
  ballDragRef.current = null;
  if (!drag.moved) { suppressNextClick(); setTimeout(() => { setBallXY(null); setCollapsed(false); }, 0); return; }
  // 吸附到最近的左/右边缘
  const next = { side: (event.clientX < window.innerWidth / 2 ? "left" : "right") as "left" | "right",
    top: Math.min(window.innerHeight - 50, Math.max(8, event.clientY - 21)) };
  setBallPos(next);
  setBallXY(null);
  try { localStorage.setItem("paseoTerm.termKeyboard.ball", JSON.stringify(next)); } catch {}
}

function placeCaret(clientX: number) {
  const text = candidateTextRef.current?.firstChild;
  if (!(text instanceof Text)) return;

  const range = document.createRange();
  let start = 0;
  let end = text.length;
  while (start < end) {
    const index = Math.floor((start + end) / 2);
    range.setStart(text, index);
    range.setEnd(text, index + 1);
    const character = range.getBoundingClientRect();
    if (clientX < character.left + character.width / 2) end = index;
    else start = index + 1;
  }
  setDraft((draft) => {
    const nextCaret = Math.min(start, draft.buf.length);
    return draft.caret === nextCaret ? draft : { ...draft, caret: nextCaret };
  });
}

function onCandidateDown(event: ReactPointerEvent<HTMLDivElement>) {
  if (!event.isPrimary || event.button !== 0) return;
  pendingTapRef.current = {
    pointerId: event.pointerId, pointerType: event.pointerType,
    x: event.clientX, y: event.clientY, time: event.timeStamp,
  };
}

function cancelCandidateTap(event: ReactPointerEvent<HTMLDivElement>) {
  if (pendingTapRef.current?.pointerId !== event.pointerId) return;
  pendingTapRef.current = null;
  lastTapRef.current = null;
}

function onCandidateMove(event: ReactPointerEvent<HTMLDivElement>) {
  const pending = pendingTapRef.current;
  if (pending?.pointerId === event.pointerId && Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > TAP_SLOP) {
    cancelCandidateTap(event);
  }
}

function onCandidateUp(event: ReactPointerEvent<HTMLDivElement>) {
  const pending = pendingTapRef.current;
  if (pending?.pointerId !== event.pointerId) return;
  pendingTapRef.current = null;
  if (event.timeStamp - pending.time > DOUBLE_TAP_DELAY || Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > TAP_SLOP) {
    lastTapRef.current = null;
    return;
  }

  const last = lastTapRef.current;
  if (last?.pointerType === event.pointerType && event.timeStamp - last.time <= DOUBLE_TAP_DELAY &&
      Math.hypot(event.clientX - last.x, event.clientY - last.y) <= TAP_SLOP) {
    lastTapRef.current = null;
    update({ compose: !stateRef.current.settings.compose });
    return;
  }

  lastTapRef.current = { ...pending, x: event.clientX, y: event.clientY, time: event.timeStamp };
  if (settings.compose) placeCaret(event.clientX);
}

const keyHeight = settings.size === "s"? 34: settings.size === "l"? 52: 42;
const keyFont = settings.size === "s"? 12: settings.size === "l"? 16: 14;

const pal = dark ? {
    panel: "rgba(29,34,50,.96)", drawer: "#1d2232", border: "#333c55", candBg: "#10131d", candBorder: "#2b3247",
    candText: "#ffd479", candPh: "#5c657c", segOff: "#151926", segOffText: "#aeb8cf",
    setText: "#9aa3b8", gear: "#c6ccdb",
    keyBorder: "#0d1017", keyBg: "linear-gradient(180deg,#39415a 0%,#2b3249 55%,#232a3f 100%)",
    fnBg: "linear-gradient(180deg,#2b3249,#1d2334)", keyText: "#eef1f8",
    shadow: "0 3px 0 #12151f,0 4px 6px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.22),inset 0 -6px 10px rgba(0,0,0,.28)",
    upText: "#aeb9d4", upShift: "#fff", loShift: "#8b96b3",
  } : {
    panel: "rgba(243,245,250,.97)", drawer: "#f3f5fa", border: "#dde3ef", candBg: "#ffffff", candBorder: "#dde3ef",
    candText: "#9a6a00", candPh: "#9aa6bd", segOff: "#ffffff", segOffText: "#5c6a86",
    setText: "#72809c", gear: "#5c6a86",
    keyBorder: "#d8deec", keyBg: "linear-gradient(180deg,#ffffff 0%,#f7f9fc 55%,#eef1f8 100%)",
    fnBg: "linear-gradient(180deg,#eef1f8,#e3e9f4)", keyText: "#2c3a55",
    shadow: "0 2px 0 #ccd4e6,0 3px 5px rgba(90,105,140,.16),inset 0 1px 0 rgba(255,255,255,.95),inset 0 -5px 8px rgba(140,160,200,.12)",
    upText: "#6b7a99", upShift: "#17469a", loShift: "#8b96b3",
  };
  function keyStyle(cell: Cell, armed: boolean, pressed = false): React.CSSProperties {
return {
flex: cell.cls?.includes("space")? 5: cell.cls?.includes("wide2")? 2: cell.cls?.includes("wide")? 1.5: 1,
height: keyHeight, minWidth: 0, borderRadius: 9, border: `1px solid ${pal.keyBorder}`, padding: 0,
background: pressed || armed
? "linear-gradient(180deg,#3d6fe0,#2f6bff)"
: cell.cls?.includes("fn") ? pal.fnBg : pal.keyBg,
color: pressed || armed ? "#fff" : pal.keyText, fontSize: cell.cls?.includes("fn")? 11: keyFont,
fontFamily: "Menlo, Consolas, monospace", cursor: "pointer",
display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", lineHeight: 1.05,
boxShadow: pal.shadow,
textShadow: dark ? "0 1px 1px rgba(0,0,0,.6)" : "none",
transform: pressed ? "translateY(2px)" : undefined,
};
}

function renderKey(cell: Cell) {
const armed = (cell.k === "Ctrl" && ctrl) || (cell.k === "Alt" && alt) ||
(cell.k === "⇧ Shift" && shift) || (cell.k === "Caps" && caps) || (cell.k === "中/英" && settings.zh);
const pressed = (pressedKeys[cell.k] ?? 0) > 0;
const zh = (c: string) => (settings.zh && !ctrl && !alt && ZH_MAP[c]? ZH_MAP[c]: c);
const lo = cell.k === "空格" ? t("空格") : /^[a-z]$/.test(cell.k)? (shift!== caps? cell.k.toUpperCase(): cell.k): zh(cell.k);
const up = cell.up? zh(cell.up): undefined;
const ariaLabel = cell.k === "中/英" ? t("中/英") : cell.k === "空格" ? t("空格") : undefined;
return (
<button
key={cell.k}
type="button"
className="mesh-terminal-key"
aria-label={ariaLabel}
style={keyStyle(cell, armed, pressed)}
data-pressed={pressed || undefined}
onPointerDown={(event) => startGesture(event, cell)}
onPointerLeave={(event) => pauseGesture(event.pointerId)}
onLostPointerCapture={(event) => forgetGesture(event.pointerId)}
>
{cell.k === "中/英"? (settings.zh? t("中"): t("英")): up? (
<>
<span style={{ fontSize: 9, lineHeight: 1, color: shift ? pal.upShift : pal.upText, fontWeight: shift ? 700 : 400 }}>{up}</span>
<span style={{ fontSize: keyFont - 1, lineHeight: 1.1, color: shift ? pal.loShift : undefined }}>{lo}</span>
</>
): lo}
</button>
);
}

const segBtn = (on: boolean): React.CSSProperties => ({
padding: "5px 8px", background: on ? "#2f6bff" : pal.segOff, color: on ? "#fff" : pal.segOffText,
border: "none", fontSize: 12, cursor: "pointer", minWidth: 0, overflowWrap: "anywhere",
});
const segGroup = { display: "flex", width: "max-content", border: `1px solid ${pal.border}`, borderRadius: 9, maxWidth: "100%", overflow: "hidden" };
const iconButton: React.CSSProperties = {
  width: 34, height: 34, display: "grid", placeItems: "center", borderRadius: 8,
  border: "none", background: "none", color: pal.gear, cursor: "pointer", flexShrink: 0,
};
const preventFocus = (event: ReactPointerEvent<HTMLButtonElement>) => event.preventDefault();

if (collapsed) {
  return (
    <button type="button" className="mesh-terminal-keyboard-ball"
      aria-label={t("自定义键盘")} title={t("自定义键盘")}
      onPointerDown={onBallDown} onPointerMove={onBallMove} onPointerUp={onBallUp}
      onPointerCancel={() => { ballDragRef.current = null; setBallXY(null); }}
      style={{
        position: "fixed", zIndex: 9999, width: 42, height: 42, borderRadius: "50%",
        display: "grid", placeItems: "center", cursor: "move", touchAction: "none",
        opacity: 0.75, color: pal.gear,
        background: dark ? "linear-gradient(180deg,#39415a,#232a3f)" : "linear-gradient(180deg,#ffffff,#eef1f8)",
        border: `1px solid ${pal.border}`,
        boxShadow: dark ? "0 6px 18px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.18)"
          : "0 6px 18px rgba(90,105,140,.28),inset 0 1px 0 rgba(255,255,255,.95)",
        ...(ballXY ? { left: ballXY.x, top: ballXY.y }
          : { top: ballPos.top, ...(ballPos.side === "left" ? { left: 8 } : { right: 8 }) }),
        transition: ballXY ? "none" : "left .22s cubic-bezier(.34,1.4,.64,1),right .22s cubic-bezier(.34,1.4,.64,1),top .22s ease",
      }}>
      <Keyboard size={19} />
    </button>
  );
}

return (
<div
  ref={panelRef}
  className="mesh-terminal-keyboard"
  style={{ position: "fixed", left: 0, right: 0, bottom: settings.bottom, zIndex: 9999, maxHeight: "100dvh" }}
  onPointerDownCapture={(event) => {
    if (event.target instanceof Node && !candRef.current?.contains(event.target)) lastTapRef.current = null;
  }}
>
  <div className="mesh-terminal-keyboard-surface" style={{
    maxHeight: "inherit", overflowY: "auto", background: pal.panel, borderTop: `1px solid ${pal.border}`,
    borderRadius: "16px 16px 0 0", padding: "8px 4px calc(8px + env(safe-area-inset-bottom))",
    boxShadow: "0 -18px 44px rgba(0,0,0,.55)", opacity: settings.opacity / 100,
  }}>
    <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "2px 2px 8px" }}>
      <button type="button" className="mesh-terminal-key"
        style={{ ...keyStyle({ k: "Esc", cls: "fn" }, false), flex: "0 0 40px", height: 34 }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          pressEsc();
        }}>Esc</button>
      <button type="button" className="mesh-terminal-key" aria-label={t("粘贴")} title={t("粘贴")}
        style={{ ...keyStyle({ k: "粘贴", cls: "fn" }, pastePreview !== null), flex: "0 0 40px", height: 34 }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          if (pastePreview !== null) { setPastePreview(null); return; }
          void navigator.clipboard?.readText()
            .then((text) => setPastePreview(text || ""))
            .catch(() => setPastePreview(""));
        }}>{t("粘贴")}</button>
      <div style={{ position: "relative", flex: 1, minWidth: 0 }}>
        <span aria-hidden="true" title={settings.compose ? t("候选区组字") : t("直达终端")}
          style={{ position: "absolute", top: 3, left: 5, width: 7, height: 7, borderRadius: "50%", zIndex: 1,
            pointerEvents: "none", background: settings.compose ? "#f5a623" : "#2fbf71", boxShadow: "0 0 4px rgba(0,0,0,.35)" }} />
        <div ref={candRef} className="mesh-terminal-keyboard-candidate no-scrollbar"
          onPointerDown={onCandidateDown} onPointerMove={onCandidateMove} onPointerUp={onCandidateUp}
          onPointerCancel={cancelCandidateTap} onPointerLeave={cancelCandidateTap}
          style={{
            minHeight: 34, display: "flex", alignItems: "center", background: pal.candBg,
            border: `1px solid ${pal.candBorder}`, borderRadius: 10, padding: "4px 10px 4px 18px",
            fontFamily: "Menlo, Consolas, monospace", fontSize: 13, color: pal.candText,
            overflowX: "auto", overflowY: "hidden", whiteSpace: "nowrap", scrollbarWidth: "none",
            cursor: settings.compose ? "text" : "default",
          }}>
          <span ref={candidateTextRef} style={{ position: "relative", flexShrink: 0, whiteSpace: "nowrap" }}>
            {buf || <span style={{ color: pal.candPh }}>{settings.compose ? t("候选区（组字模式）") : t("直达模式：逐字进终端")}</span>}
            {settings.compose && <span ref={caretRef} className="mesh-terminal-keyboard-caret" aria-hidden="true" />}
          </span>
        </div>
      </div>
      <button type="button" disabled={!buf} onPointerDown={preventFocus} onClick={sendBuf}
        style={{ ...keyStyle({ k: "⏎", cls: "fn" }, !!buf), flex: "0 0 40px", height: 34, padding: 0,
          opacity: buf ? 1 : 0.45 }}>
        ⏎
      </button>
      <button type="button" aria-label={t("键盘设置")} title={t("键盘设置")} aria-expanded={settingsOpen}
        onPointerDown={preventFocus} onClick={() => setSettingsOpen(!settingsOpen)} style={iconButton}>
        <Settings2 size={16} />
      </button>
      <button type="button" aria-label={t("拖动键盘")} title={t("拖动键盘")}
        onPointerDown={onGripDown} onLostPointerCapture={(event) => finishGrip(event.pointerId)}
        style={{ ...iconButton, cursor: "move", touchAction: "none" }}>
        <Move size={16} />
      </button>
    </div>
    {pastePreview !== null && (
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "0 2px 8px" }}>
        <button type="button" disabled={!pastePreview}
          onPointerDown={preventFocus}
          onClick={() => { if (pastePreview) emit(pastePreview); setPastePreview(null); }}
          style={{ flex: 1, minWidth: 0, textAlign: "left", background: pal.candBg, border: `1px solid ${pal.candBorder}`,
            borderRadius: 10, padding: "7px 10px", fontFamily: "Menlo, Consolas, monospace", fontSize: 13,
            color: pastePreview ? pal.candText : pal.candPh, whiteSpace: "pre", overflowX: "auto", overflowY: "hidden" }}>
          {pastePreview || t("剪贴板为空或无法读取")}
        </button>
        <button type="button" aria-label={t("关闭")} title={t("关闭")} onPointerDown={preventFocus}
          onClick={() => setPastePreview(null)} style={iconButton}>✕</button>
      </div>
    )}
    {LAYOUT.map((row, index) => (
      <div key={index} style={{ display: "flex", gap: 4, marginTop: index ? 4 : 0 }}>
        {row.map(renderKey)}
      </div>
    ))}
  </div>
  {settingsOpen && (
    <div className="mesh-terminal-keyboard-drawer" style={{
      position: "absolute", top: 0, right: 0, width: "max-content", maxWidth: "min(100%, 16rem)", zIndex: 2,
      background: pal.drawer, borderLeft: `1px solid ${pal.border}`, borderRadius: "12px 0 0 0",
      boxShadow: "-10px 0 24px rgba(0,0,0,.28)", padding: "8px 10px calc(8px + env(safe-area-inset-bottom))",
      display: "flex", flexDirection: "column", gap: 6, fontSize: 12, color: pal.setText, overflowY: "auto",
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <span>{t("输入模式")}</span>
        <button type="button" aria-label={t("关闭")} title={t("关闭")}
          onPointerDown={preventFocus} onClick={() => setSettingsOpen(false)}
          style={{ ...iconButton, width: 28, height: 28, background: pal.segOff }}>
          <X size={16} />
        </button>
      </div>
      <div style={{ ...segGroup, alignSelf: "flex-start" }}>
        <button type="button" style={segBtn(!settings.compose)} aria-pressed={!settings.compose}
          onPointerDown={preventFocus} onClick={() => update({ compose: false })}>{t("直达终端")}</button>
        <button type="button" style={segBtn(settings.compose)} aria-pressed={settings.compose}
          onPointerDown={preventFocus} onClick={() => update({ compose: true })}>{t("候选区组字")}</button>
      </div>
      <span>{t("键盘大小")}</span>
      <div style={{ ...segGroup, alignSelf: "flex-start" }}>
        {(["s", "m", "l"] as const).map((size) => (
          <button key={size} type="button" style={segBtn(settings.size === size)} aria-pressed={settings.size === size}
            onPointerDown={preventFocus} onClick={() => update({ size })}>
            {size === "s" ? t("小") : size === "m" ? t("中") : t("大")}
          </button>
        ))}
      </div>
      <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        {t("透明度")}
        <input type="range" min={35} max={100} value={settings.opacity} style={{ accentColor: "#2f6bff", width: 100, minWidth: 0 }}
          onChange={(event) => update({ opacity: Number(event.target.value) })} />
      </label>
      <span>{t("敲击声")}</span>
      <div style={{ ...segGroup, alignSelf: "flex-start" }}>
        <button type="button" style={segBtn(settings.sound)} aria-pressed={settings.sound}
          onPointerDown={preventFocus} onClick={() => { update({ sound: true }); clickSound(); }}>{t("开")}</button>
        <button type="button" style={segBtn(!settings.sound)} aria-pressed={!settings.sound}
          onPointerDown={preventFocus} onClick={() => update({ sound: false })}>{t("关")}</button>
      </div>
    </div>
  )}
</div>
);
}

export function loadKeyboardMode(): KeyboardMode {
try {
const saved = localStorage.getItem(KEYBOARD_MODE_KEY);
if (saved === "native" || saved === "custom" || saved === "off") return saved;
return localStorage.getItem(LEGACY_KEYBOARD_OPEN_KEY) === "1" ? "custom" : "native";
} catch { return "native";}
}
export function saveKeyboardMode(mode: KeyboardMode) {
try {
localStorage.setItem(KEYBOARD_MODE_KEY, mode);
localStorage.setItem(LEGACY_KEYBOARD_OPEN_KEY, mode === "custom" ? "1" : "0");
} catch {}
}
