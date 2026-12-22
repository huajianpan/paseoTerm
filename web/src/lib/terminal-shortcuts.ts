export type TerminalModifiers = { ctrl: boolean; shift: boolean; alt: boolean };

type ShortcutIdentity = {
  id: string;
  name: string;
};

export type TerminalKeyShortcut = ShortcutIdentity & {
  kind: "key";
  key: string;
  modifiers: TerminalModifiers;
};

type TerminalCommandShortcut = ShortcutIdentity & {
  kind: "command";
  command: string;
  enter: boolean;
};

export type TerminalShortcut = TerminalKeyShortcut | TerminalCommandShortcut;

export const TERMINAL_SHORTCUTS_KEY = "paseoterm.terminal.shortcuts.v1";
export const MAX_TERMINAL_SHORTCUTS = 24;
export const MAX_TERMINAL_SHORTCUT_NAME = 48;
export const MAX_TERMINAL_SHORTCUT_COMMAND = 4000;

export const TERMINAL_SHORTCUT_MODIFIERS = { ctrl: "Ctrl", alt: "Alt", shift: "Shift" } as const;
export const TERMINAL_SHORTCUT_KEYS = [
  ...Array.from("abcdefghijklmnopqrstuvwxyz0123456789`-=[]\\;',./ ", (key) => ({ value: key, label: key === " " ? "Space" : key.toUpperCase() })),
  { value: "Escape", label: "Esc" },
  { value: "Tab", label: "Tab" },
  { value: "Enter", label: "Enter" },
  { value: "Backspace", label: "Backspace" },
  { value: "ArrowUp", label: "↑" },
  { value: "ArrowDown", label: "↓" },
  { value: "ArrowLeft", label: "←" },
  { value: "ArrowRight", label: "→" },
  { value: "Home", label: "Home" },
  { value: "End", label: "End" },
  { value: "PageUp", label: "PgUp" },
  { value: "PageDown", label: "PgDn" },
  { value: "Insert", label: "Insert" },
  { value: "Delete", label: "Delete" },
  ...Array.from({ length: 12 }, (_, index) => ({ value: `F${index + 1}`, label: `F${index + 1}` })),
];

const keyLabels = new Map(TERMINAL_SHORTCUT_KEYS.map(({ value, label }) => [value, label]));
const ctrlOnly = { ctrl: true, alt: false, shift: false };
const defaults: TerminalShortcut[] = [
  { id: "ctrl-r", name: "", kind: "key", key: "r", modifiers: ctrlOnly },
  { id: "ctrl-l", name: "", kind: "key", key: "l", modifiers: ctrlOnly },
  { id: "ctrl-a", name: "", kind: "key", key: "a", modifiers: ctrlOnly },
  { id: "ctrl-e", name: "", kind: "key", key: "e", modifiers: ctrlOnly },
  { id: "alt-dot", name: "", kind: "key", key: ".", modifiers: { ctrl: false, alt: true, shift: false } },
];

export function shortcutSummary(shortcut: TerminalShortcut) {
  if (shortcut.kind === "command") {
    const preview = Array.from(shortcut.command.trim().replace(/\s+/g, " "));
    return preview.length > 48 ? `${preview.slice(0, 48).join("")}…` : preview.join("");
  }
  const { key, modifiers } = shortcut;
  const names = (Object.keys(TERMINAL_SHORTCUT_MODIFIERS) as (keyof TerminalModifiers)[])
    .filter((modifier) => modifiers[modifier])
    .map((modifier) => TERMINAL_SHORTCUT_MODIFIERS[modifier]);
  return [...names, keyLabels.get(key) ?? key].join("+");
}

export function isValidShortcutCommand(command: string) {
  return command.length <= MAX_TERMINAL_SHORTCUT_COMMAND && !!command.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(command);
}

function readShortcut(value: unknown): TerminalShortcut | undefined {
  if (!value || typeof value !== "object") return;
  const { id, name, kind, key, modifiers, command, enter } = value as Record<string, unknown>;
  if (typeof id !== "string" || !id || id.length > 64 || typeof name !== "string" || name.length > MAX_TERMINAL_SHORTCUT_NAME) return;
  if (kind === "command") {
    if (typeof command !== "string" || !isValidShortcutCommand(command) || typeof enter !== "boolean") return;
    return { id, name: name.trim(), kind, command: command.replace(/\r\n?/g, "\n"), enter };
  }
  if (kind !== "key" || typeof key !== "string" || !keyLabels.has(key) || !modifiers || typeof modifiers !== "object") return;
  const { ctrl, alt, shift } = modifiers as Record<string, unknown>;
  if (typeof ctrl !== "boolean" || typeof alt !== "boolean" || typeof shift !== "boolean") return;
  return { id, name: name.trim(), kind, key, modifiers: { ctrl, alt, shift } };
}

export function parseTerminalShortcuts(value: unknown): TerminalShortcut[] | null {
  if (!Array.isArray(value)) return null;
  const shortcuts: TerminalShortcut[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const shortcut = readShortcut(entry);
    if (!shortcut || seen.has(shortcut.id)) continue;
    shortcuts.push(shortcut);
    seen.add(shortcut.id);
    if (shortcuts.length === MAX_TERMINAL_SHORTCUTS) break;
  }
  return shortcuts;
}

export function loadTerminalShortcuts(): TerminalShortcut[] {
  try {
    return parseTerminalShortcuts(JSON.parse(localStorage.getItem(TERMINAL_SHORTCUTS_KEY) ?? "null")) ?? defaults;
  } catch { return defaults; }
}

export function hasLocalTerminalShortcuts() {
  try { return localStorage.getItem(TERMINAL_SHORTCUTS_KEY) !== null; } catch { return false; }
}

export function saveTerminalShortcuts(shortcuts: TerminalShortcut[]) {
  localStorage.setItem(TERMINAL_SHORTCUTS_KEY, JSON.stringify(shortcuts));
}
