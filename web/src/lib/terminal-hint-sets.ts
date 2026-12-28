import { api } from "@/lib/api";
import i18n from "@/lib/i18n";
import { BUILTIN_HINT_SET_IDS, AI_CLI_COMMANDS, BUILTIN_HINT_SETS, type TerminalHintPlatform } from "@/lib/term-dict";
import type { HintCatalog, HintSlimFlag, HintSlimNode } from "@/lib/hint-engine";

export type TerminalHintCustomSet = {
  id: string;
  name: string;
  enabled: boolean;
  commands: string[];
  descriptions?: Record<string, string>;
  catalog?: HintCatalog;
  source: string;
};

export type TerminalHintSetsStore = {
  disabledBuiltin: string[];
  custom: TerminalHintCustomSet[];
  descriptions?: Record<string, string>;
};

export const MAX_CUSTOM_HINT_SETS = 30;
export const MAX_HINT_SET_COMMANDS = 200;
export const MAX_HINT_COMMAND_LENGTH = 500;
export const MAX_HINT_SET_NAME = 64;
export const MAX_HINT_SET_SOURCE = 2048;
export const MAX_HINT_SET_STORE_CHARS = 262144;
export const MAX_HINT_CATALOG_CHARS = 131072;
export const MAX_HINT_CATALOG_ROOTS = 200;
export const MAX_HINT_CATALOG_NODES = 5000;
export const MAX_HINT_CATALOG_FLAGS = 500;
export const MAX_HINT_CATALOG_VALUES = 100;
export const MAX_HINT_CATALOG_DEPTH = 8;

const CACHE_TTL_MS = 30_000;
const BUILTIN_IDS = new Set([...BUILTIN_HINT_SET_IDS, "ai-cli", "ai-cli-migrated"]);
const VALUE_FLAGS = new Set([
  "-b", "-c", "-d", "-e", "-f", "-i", "-l", "-m", "-n", "-o", "-p", "-q", "-r", "-s", "-t", "-u", "-v", "-w", "-x",
  "--add-host", "--build-arg", "--cache-from", "--config", "--context", "--cwd", "--description", "--env", "--file",
  "--filter", "--format", "--host", "--label", "--message", "--name", "--output", "--port", "--registry", "--tag",
  "--target", "--user", "--volume", "--workdir",
]);
let cached: { value: TerminalHintSetsStore; at: number } | null = null;
let inflight: Promise<TerminalHintSetsStore> | null = null;

export function defaultTerminalHintSets(): TerminalHintSetsStore {
  return { disabledBuiltin: [], custom: [], descriptions: {} };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value: unknown, max: number) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/[\x00-\x1f\x7f]/g, " ").slice(0, max);
}

function validToken(value: string) {
  return !!value && value.length <= 80 && !/[\s\x00-\x1f\x7f]/.test(value);
}

function validCommand(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= MAX_HINT_COMMAND_LENGTH
    && !/[\x00-\x1f\x7f]/.test(value);
}

function cleanCommands(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const commands: string[] = [];
  for (const item of value) {
    if (!validCommand(item) || seen.has(item)) continue;
    seen.add(item);
    commands.push(item);
    if (commands.length === MAX_HINT_SET_COMMANDS) break;
  }
  return commands;
}

function cleanName(value: unknown, fallback = "") {
  if (typeof value !== "string") return fallback;
  return value.trim().replace(/[\x00-\x1f\x7f]/g, " ").slice(0, MAX_HINT_SET_NAME) || fallback;
}

function cleanDescriptions(value: unknown): Record<string, string> {
  if (!record(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter(([key, desc]) => key.length <= MAX_HINT_COMMAND_LENGTH && typeof desc === "string" && desc.trim())
    .slice(0, MAX_HINT_SET_COMMANDS)
    .map(([key, desc]) => [key, String(desc).trim().slice(0, 80)]));
}

function normalizeFlag(value: unknown): HintSlimFlag {
  if (!record(value)) throw new Error(i18n.t("参数必须是对象"));
  const long = cleanText(value.l, 80).replace(/^--/, "");
  const short = cleanText(value.s, 8).replace(/^-/, "");
  if (!long && !short) throw new Error(i18n.t("参数至少需要长名或短名"));
  if (long && !/^[A-Za-z0-9?][A-Za-z0-9_.-]*$/.test(long)) throw new Error(i18n.t("参数长名无效：{{name}}", { name: long }));
  if (short && !/^[A-Za-z0-9?]$/.test(short)) throw new Error(i18n.t("参数短名无效：{{name}}", { name: short }));
  const flag: HintSlimFlag = {};
  if (long) flag.l = long;
  if (short) flag.s = short;
  if (value.v) flag.v = 1;
  if (value.o) flag.o = 1;
  if (value.r) flag.r = 1;
  const desc = cleanText(value.d, 300);
  if (desc) flag.d = desc;
  if (Array.isArray(value.vs) && value.vs.length) {
    if (value.vs.length > MAX_HINT_CATALOG_VALUES) throw new Error(i18n.t("单个参数最多 {{max}} 个可选值", { max: MAX_HINT_CATALOG_VALUES }));
    const seen = new Set<string>();
    flag.vs = [];
    for (const item of value.vs) {
      if (!record(item)) continue;
      const text = cleanText(item.text, 200);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      const itemDesc = cleanText(item.desc, 300);
      flag.vs.push(itemDesc ? { text, desc: itemDesc } : { text });
    }
    if (!flag.vs.length) delete flag.vs;
  }
  return flag;
}

function normalizeFlagList(value: unknown): HintSlimFlag[] {
  if (!Array.isArray(value) || !value.length) return [];
  if (value.length > MAX_HINT_CATALOG_FLAGS) throw new Error(i18n.t("单个命令最多 {{max}} 个参数", { max: MAX_HINT_CATALOG_FLAGS }));
  const seen = new Set<string>();
  const flags: HintSlimFlag[] = [];
  for (const item of value) {
    const flag = normalizeFlag(item);
    const key = flag.l ? `--${flag.l}` : `-${flag.s}`;
    if (seen.has(key)) continue;
    seen.add(key);
    flags.push(flag);
  }
  return flags;
}

function normalizeNode(value: unknown, depth: number, state: { nodes: number }): HintSlimNode {
  if (!record(value)) throw new Error(i18n.t("命令节点必须是对象"));
  if (depth > MAX_HINT_CATALOG_DEPTH) throw new Error(i18n.t("命令层级最多 {{max}} 层", { max: MAX_HINT_CATALOG_DEPTH }));
  const token = cleanText(value.t, 80);
  if (!validToken(token)) throw new Error(i18n.t("命令标识不能为空且不能包含空白"));
  state.nodes++;
  if (state.nodes > MAX_HINT_CATALOG_NODES) throw new Error(i18n.t("命令节点最多 {{max}} 个", { max: MAX_HINT_CATALOG_NODES }));
  const node: HintSlimNode = { t: token };
  const desc = cleanText(value.d, 500);
  if (desc) node.d = desc;
  if (Array.isArray(value.a) && value.a.length) {
    const aliases: string[] = [];
    for (const alias of value.a.slice(0, 16)) {
      const clean = cleanText(alias, 80);
      if (validToken(clean) && !aliases.includes(clean)) aliases.push(clean);
    }
    if (aliases.length) node.a = aliases;
  }
  if (value.h) node.h = 1;
  const persistent = normalizeFlagList(value.p);
  const flags = normalizeFlagList(value.f);
  if (persistent.length) node.p = persistent;
  if (flags.length) node.f = flags;
  if (Array.isArray(value.c) && value.c.length) {
    if (value.c.length > MAX_HINT_CATALOG_ROOTS) throw new Error(i18n.t("单个命令最多 {{max}} 个子命令", { max: MAX_HINT_CATALOG_ROOTS }));
    node.c = value.c.map((child) => normalizeNode(child, depth + 1, state));
  }
  return node;
}

export function normalizeHintCatalog(value: unknown): HintCatalog {
  if (!record(value)) throw new Error(i18n.t("目录必须是 JSON 对象"));
  if (!Array.isArray(value.commands)) throw new Error(i18n.t("目录缺少 commands 数组"));
  if (value.commands.length > MAX_HINT_CATALOG_ROOTS) throw new Error(i18n.t("目录最多 {{max}} 个根命令", { max: MAX_HINT_CATALOG_ROOTS }));
  if (JSON.stringify(value).length > MAX_HINT_CATALOG_CHARS) throw new Error(i18n.t("目录最多 {{max}} 字符", { max: MAX_HINT_CATALOG_CHARS }));
  const state = { nodes: 0 };
  const seen = new Set<string>();
  const commands: HintSlimNode[] = [];
  for (const item of value.commands) {
    const node = normalizeNode(item, 0, state);
    if (seen.has(node.t)) continue;
    seen.add(node.t);
    commands.push(node);
  }
  if (!commands.length) throw new Error(i18n.t("目录至少需要一个命令"));
  const catalog: HintCatalog = { version: 1, commands };
  const name = cleanName(value.name);
  if (name) catalog.name = name;
  return catalog;
}

function splitCommand(line: string): string[] {
  const tokens = line.match(/"[^"]*"|'[^']*'|[^\s]+/g) || [];
  return tokens.map((token) => token.length >= 2 && ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))
    ? token.slice(1, -1)
    : token);
}

function addFlagToNode(node: HintSlimNode, token: string) {
  let long = "";
  let short = "";
  let takesValue = false;
  if (token.startsWith("--")) {
    const body = token.slice(2);
    const separator = body.indexOf("=");
    long = separator >= 0 ? body.slice(0, separator) : body;
    takesValue = separator >= 0;
  } else if (token.startsWith("-") && token.length === 2) {
    short = token.slice(1);
  } else {
    return;
  }
  if ((!long || !/^[A-Za-z0-9?][A-Za-z0-9_.-]*$/.test(long)) && (!short || !/^[A-Za-z0-9?]$/.test(short))) return;
  const list = node.f || (node.f = []);
  const existing = list.find((flag) => (long && flag.l === long) || (short && flag.s === short));
  if (existing) {
    if (takesValue) existing.v = 1;
    return;
  }
  const flag: HintSlimFlag = {};
  if (long) flag.l = long;
  if (short) flag.s = short;
  if (takesValue || VALUE_FLAGS.has(token) || VALUE_FLAGS.has(long ? `--${long}` : `-${short}`)) flag.v = 1;
  list.push(flag);
}

export function hintCatalogFromCommandLines(commands: string[], descriptions: Record<string, string> = {}): HintCatalog {
  const roots: HintSlimNode[] = [];
  for (const command of cleanCommands(commands)) {
    const tokens = splitCommand(command);
    if (!tokens.length || tokens[0].startsWith("-") || !validToken(tokens[0])) continue;
    let root = roots.find((node) => node.t === tokens[0]);
    if (!root) {
      if (roots.length >= MAX_HINT_CATALOG_ROOTS) continue;
      root = { t: tokens[0] };
      roots.push(root);
    }
    let node = root;
    let depth = 0;
    for (let index = 1; index < tokens.length; index++) {
      const token = tokens[index];
      if (token.startsWith("-")) {
        addFlagToNode(node, token);
        const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
        if (VALUE_FLAGS.has(flagName) && index + 1 < tokens.length && !tokens[index + 1].startsWith("-")) index++;
        continue;
      }
      if (!validToken(token) || depth >= MAX_HINT_CATALOG_DEPTH) continue;
      const children = node.c || (node.c = []);
      let child = children.find((item) => item.t === token);
      if (!child) {
        child = { t: token };
        children.push(child);
      }
      node = child;
      depth++;
    }
    const desc = cleanText(descriptions[command], 500);
    if (desc && !node.d) node.d = desc;
  }
  return normalizeHintCatalog({ version: 1, commands: roots });
}

export function hintCommandsFromCatalog(catalog: HintCatalog): string[] {
  const commands: string[] = [];
  const add = (command: string) => {
    if (commands.length >= MAX_HINT_SET_COMMANDS || commands.includes(command)) return;
    commands.push(command);
  };
  const walk = (node: HintSlimNode, parent: string[]) => {
    const path = [...parent, node.t];
    add(path.join(" "));
    if (commands.length >= MAX_HINT_SET_COMMANDS) return;
    for (const child of node.c || []) walk(child, path);
  };
  for (const node of catalog.commands) walk(node, []);
  return commands;
}

export function hintCatalogForSet(item: TerminalHintCustomSet): HintCatalog {
  if (item.catalog) {
    try { return normalizeHintCatalog(item.catalog); } catch {}
  }
  return hintCatalogFromCommandLines(item.commands, item.descriptions);
}

export function parseHintCatalogJSON(text: string): { name: string; catalog: HintCatalog } {
  let source = text.trim();
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) source = fenced[1].trim();
  const start = source.indexOf("{");
  const end = source.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error(i18n.t("没有找到 JSON 对象"));
  let parsed: unknown;
  try { parsed = JSON.parse(source.slice(start, end + 1)); }
  catch (error) { throw new Error(error instanceof Error ? error.message : i18n.t("JSON 解析失败")); }
  const catalog = normalizeHintCatalog(parsed);
  return { name: cleanName(record(parsed) ? parsed.name : ""), catalog };
}

export function formatHintCatalogJSON(name: string, catalog: HintCatalog) {
  return JSON.stringify({ name: cleanName(name), commands: catalog.commands }, null, 2);
}

export function parseTerminalHintSets(value: unknown): TerminalHintSetsStore {
  if (!record(value)) return defaultTerminalHintSets();
  const disabledBuiltin: string[] = [];
  const disabledSeen = new Set<string>();
  if (Array.isArray(value.disabledBuiltin)) {
    for (const item of value.disabledBuiltin) {
      if (typeof item !== "string" || !BUILTIN_IDS.has(item) || disabledSeen.has(item)) continue;
      disabledSeen.add(item);
      disabledBuiltin.push(item);
    }
  }
  const custom: TerminalHintCustomSet[] = [];
  const customIds = new Set<string>();
  if (Array.isArray(value.custom)) {
    for (const item of value.custom) {
      if (!record(item) || typeof item.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id) || customIds.has(item.id)) continue;
      const name = cleanName(item.name);
      if (!name) continue;
      let catalog: HintCatalog | undefined;
      if (record(item.catalog)) {
        try { catalog = normalizeHintCatalog(item.catalog); } catch {}
      }
      const oldCommands = cleanCommands(item.commands);
      if (!catalog && oldCommands.length) {
        try { catalog = hintCatalogFromCommandLines(oldCommands, cleanDescriptions(item.descriptions)); } catch {}
      }
      if (!catalog) continue;
      const commands = hintCommandsFromCatalog(catalog);
      if (!commands.length) continue;
      customIds.add(item.id);
      custom.push({
        id: item.id,
        name,
        enabled: item.enabled !== false,
        commands,
        descriptions: cleanDescriptions(item.descriptions),
        catalog,
        source: typeof item.source === "string" ? item.source.slice(0, MAX_HINT_SET_SOURCE) : "",
      });
      if (custom.length === MAX_CUSTOM_HINT_SETS) break;
    }
  }
  // AI CLI 已从内置移到自定义：首次解析注入为自定义集合，标记防删除后复活
  if (!disabledBuiltin.includes("ai-cli-migrated") && !custom.some((set) => set.id === "ai-cli-custom")) {
    const commands = [...AI_CLI_COMMANDS];
    custom.unshift({
      id: "ai-cli-custom", name: "AI CLI", enabled: !disabledBuiltin.includes("ai-cli"), commands, descriptions: {}, source: "manual",
      catalog: hintCatalogFromCommandLines(commands),
    });
    disabledBuiltin.push("ai-cli-migrated");
  }
  const descriptions = cleanDescriptions(value.descriptions);
  return { disabledBuiltin: disabledBuiltin.filter((id) => id !== "ai-cli"), custom, descriptions };
}

export function parseHintCommandLines(text: string): { commands: string[]; descriptions: Record<string, string> } {
  const seen = new Set<string>();
  const commands: string[] = [];
  const descriptions: Record<string, string> = {};
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const match = line.match(/^(.+?)\s+#\s+(.+)$/);
    const command = (match ? match[1] : line).trim();
    if (!command || seen.has(command)) continue;
    seen.add(command);
    commands.push(command);
    if (match) descriptions[command] = match[2].trim().slice(0, 80);
  }
  return { commands, descriptions };
}

export function hintDescriptions(store: TerminalHintSetsStore): Record<string, string> {
  const out: Record<string, string> = { ...(store.descriptions ?? {}) };
  for (const set of store.custom) if (set.enabled) Object.assign(out, set.descriptions ?? {});
  return out;
}

export function hintCatalogsForPlatform(store: TerminalHintSetsStore): HintCatalog[] {
  return store.custom.filter((set) => set.enabled && set.catalog).map((set) => set.catalog!);
}

export function hintCommandsForPlatform(store: TerminalHintSetsStore, platform: "windows" | "unix"): string[] {
  const disabled = new Set(store.disabledBuiltin);
  const seen = new Set<string>();
  const commands: string[] = [];
  const add = (command: string) => {
    if (seen.has(command)) return;
    seen.add(command);
    commands.push(command);
  };
  for (const set of BUILTIN_HINT_SETS) {
    if (disabled.has(set.id)) continue;
    if (set.platform === "any" || set.platform === platform) set.commands.forEach(add);
  }
  for (const set of store.custom) if (set.enabled) set.commands.forEach(add);
  return commands;
}

export function rememberTerminalHintSets(value: unknown) {
  const parsed = parseTerminalHintSets(value);
  cached = { value: parsed, at: Date.now() };
  return parsed;
}

export function invalidateTerminalHintSetsCache() {
  cached = null;
}

export async function loadTerminalHintSets(force = false): Promise<TerminalHintSetsStore> {
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  if (inflight) return inflight;
  inflight = api<unknown>("/api/terminal-hint-sets")
    .then((value) => {
      const parsed = parseTerminalHintSets(value);
      cached = { value: parsed, at: Date.now() };
      return parsed;
    })
    .catch(() => cached?.value ?? defaultTerminalHintSets())
    .finally(() => { inflight = null; });
  return inflight;
}

export function builtinPlatformLabel(platform: TerminalHintPlatform) {
  return platform === "any" ? "Unix + Windows" : platform === "windows" ? "Windows" : "Unix";
}
