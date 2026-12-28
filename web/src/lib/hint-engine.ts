// TypeScript port of motty's internal/completion/matcher.go + catalog.go.
// Upstream: github.com/t8y2/motty (Apache-2.0). Catalog data: carapace-bin (MIT).

export type HintFlagValue = { text: string; desc?: string };

export type HintSlimFlag = {
  l?: string;
  s?: string;
  v?: boolean | number;
  o?: boolean | number;
  r?: boolean | number;
  d?: string;
  vs?: HintFlagValue[];
};

export type HintSlimNode = {
  t: string;
  d?: string;
  a?: string[];
  h?: boolean | number;
  p?: HintSlimFlag[];
  f?: HintSlimFlag[];
  c?: HintSlimNode[];
};

export type HintCatalog = {
  version?: number;
  name?: string;
  commands: HintSlimNode[];
};

export type HintCandidateKind = "命令" | "子命令" | "参数" | "参数值";

export type HintCompletionCandidate = {
  text: string;
  insert: string;
  desc: string;
  kind: HintCandidateKind;
};

export type HintCompletionResult = {
  suppressed: boolean;
  candidates: HintCompletionCandidate[];
  word: string;
};

export type HintEngine = {
  complete(line: string): HintCompletionResult;
};

type NormalFlag = {
  long: string;
  short: string;
  value: boolean;
  optional: boolean;
  repeatable: boolean;
  desc: string;
  values: { text: string; desc: string }[];
};

type NormalNode = {
  token: string;
  desc: string;
  aliases: string[];
  hidden: boolean;
  flags: NormalFlag[];
  persistent: NormalFlag[];
  children: NormalNode[];
  parent: NormalNode | null;
};

type Wrapper = { operands?: number; assignments?: boolean; fileFlags?: string[] };

const MAX_CANDIDATES = 100;
const MAX_LINE_BYTES = 4096;
const MAX_TOKENS = 128;
const COMMAND_WRAPPERS: Record<string, Wrapper> = {
  sudo: { operands: 0, assignments: false, fileFlags: ["-e", "--edit"] },
  doas: {},
  env: { assignments: true },
  nice: {},
  nohup: {},
  timeout: { operands: 1 },
  watch: {},
  xargs: {},
};

function normalizeFlag(raw: HintSlimFlag): NormalFlag | null {
  if (!raw || typeof raw !== "object") return null;
  const long = typeof raw.l === "string" ? raw.l : "";
  const short = typeof raw.s === "string" ? raw.s : "";
  if (!long && !short) return null;
  const values = Array.isArray(raw.vs)
    ? raw.vs
        .filter((value) => value && typeof value.text === "string" && value.text)
        .map((value) => ({ text: value.text, desc: typeof value.desc === "string" ? value.desc : "" }))
    : [];
  return {
    long,
    short,
    value: !!raw.v,
    optional: !!raw.o,
    repeatable: !!raw.r,
    desc: typeof raw.d === "string" ? raw.d : "",
    values,
  };
}

function normalizeNode(raw: HintSlimNode, parent: NormalNode | null): NormalNode | null {
  if (!raw || typeof raw !== "object" || typeof raw.t !== "string" || !raw.t) return null;
  const node: NormalNode = {
    token: raw.t,
    desc: typeof raw.d === "string" ? raw.d : "",
    aliases: Array.isArray(raw.a) ? raw.a.filter((alias): alias is string => typeof alias === "string" && !!alias) : [],
    hidden: !!raw.h,
    flags: Array.isArray(raw.f) ? raw.f.map(normalizeFlag).filter((flag): flag is NormalFlag => !!flag) : [],
    persistent: Array.isArray(raw.p) ? raw.p.map(normalizeFlag).filter((flag): flag is NormalFlag => !!flag) : [],
    children: [],
    parent,
  };
  if (Array.isArray(raw.c)) {
    for (const child of raw.c) {
      const normalized = normalizeNode(child, node);
      if (normalized) node.children.push(normalized);
    }
  }
  return node;
}

function flagToken(flag: NormalFlag) {
  return flag.long ? "--" + flag.long : "-" + flag.short;
}

function mergeFlags(target: NormalFlag[], source: NormalFlag[]) {
  const seen = new Set(target.map(flagToken));
  for (const flag of source) {
    const key = flagToken(flag);
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(flag);
  }
}

function mergeNode(target: NormalNode, source: NormalNode) {
  if (!target.desc) target.desc = source.desc;
  for (const alias of source.aliases) if (!target.aliases.includes(alias)) target.aliases.push(alias);
  target.hidden = target.hidden || source.hidden;
  mergeFlags(target.persistent, source.persistent);
  mergeFlags(target.flags, source.flags);
  for (const child of source.children) {
    const existing = target.children.find((item) => item.token === child.token);
    if (existing) mergeNode(existing, child);
    else {
      child.parent = target;
      target.children.push(child);
    }
  }
}

export function createHintEngine(catalogs: HintCatalog[]): HintEngine {
  const roots: NormalNode[] = [];
  const rootByTokenMap = new Map<string, NormalNode>();
  for (const catalog of catalogs) {
    if (!catalog || !Array.isArray(catalog.commands)) continue;
    for (const raw of catalog.commands) {
      const node = normalizeNode(raw, null);
      if (!node) continue;
      const existing = rootByTokenMap.get(node.token);
      if (existing) mergeNode(existing, node);
      else {
        rootByTokenMap.set(node.token, node);
        roots.push(node);
      }
    }
  }

  const aliasByTokenMap = new Map<string, NormalNode>();
  for (const root of roots) {
    for (const alias of root.aliases) {
      if (!rootByTokenMap.has(alias) && !aliasByTokenMap.has(alias)) aliasByTokenMap.set(alias, root);
    }
  }
  const pluginCache = new Map<string, { name: string; node: NormalNode }[]>();

  function rootByToken(token: string) {
    return rootByTokenMap.get(token) ?? aliasByTokenMap.get(token) ?? null;
  }

  function visibleFlags(node: NormalNode | null) {
    if (!node) return [];
    const chain: NormalNode[] = [];
    for (let current: NormalNode | null = node; current; current = current.parent) chain.push(current);
    const seen = new Set<string>();
    const flags: NormalFlag[] = [];
    const add = (flag: NormalFlag) => {
      const key = flagToken(flag);
      if (seen.has(key)) return;
      seen.add(key);
      flags.push(flag);
    };
    for (let index = chain.length - 1; index >= 0; index--) for (const flag of chain[index].persistent) add(flag);
    for (const flag of node.flags) add(flag);
    return flags;
  }

  function findFlag(node: NormalNode | null, token: string) {
    for (const flag of visibleFlags(node)) {
      if (flag.long && token === "--" + flag.long) return flag;
      if (flag.short && token === "-" + flag.short) return flag;
    }
    return null;
  }

  function plugins(host: string) {
    let cached = pluginCache.get(host);
    if (cached) return cached;
    cached = roots
      .filter((root) => root.token.startsWith(host + "-"))
      .map((node) => ({ name: node.token.slice(host.length + 1), node }))
      .filter((plugin) => plugin.name)
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    pluginCache.set(host, cached);
    return cached;
  }

  function childByToken(node: NormalNode, token: string) {
    for (const child of node.children) {
      if (child.token === token || child.aliases.includes(token)) return child;
    }
    return null;
  }

  function addCandidate(result: HintCompletionResult, text: string, prefix: string, desc: string, kind: HintCandidateKind) {
    if (result.candidates.length >= MAX_CANDIDATES) return;
    if (!text.startsWith(prefix) || text === prefix) return;
    if (result.candidates.some((candidate) => candidate.text === text && candidate.kind === kind)) return;
    result.candidates.push({ text, insert: text.slice(prefix.length), desc, kind });
  }

  function addRoots(prefix: string, result: HintCompletionResult) {
    for (const root of roots) {
      addCandidate(result, root.token, prefix, root.desc, "命令");
      for (const alias of root.aliases) addCandidate(result, alias, prefix, root.desc, "命令");
    }
  }

  function addChildren(node: NormalNode, root: NormalNode, prefix: string, result: HintCompletionResult) {
    const pluginNodes = node === root ? plugins(root.token) : [];
    let childIndex = 0;
    let pluginIndex = 0;
    for (;;) {
      while (childIndex < node.children.length && node.children[childIndex].hidden) childIndex++;
      if (childIndex >= node.children.length && pluginIndex >= pluginNodes.length) return;
      if (pluginIndex >= pluginNodes.length
        || (childIndex < node.children.length && node.children[childIndex].token < pluginNodes[pluginIndex].name)) {
        const child = node.children[childIndex++];
        addCandidate(result, child.token, prefix, child.desc, "子命令");
        for (const alias of child.aliases) addCandidate(result, alias, prefix, child.desc, "子命令");
      } else {
        const plugin = pluginNodes[pluginIndex++];
        if (childByToken(node, plugin.name)) continue;
        addCandidate(result, plugin.name, prefix, plugin.node.desc, "子命令");
      }
    }
  }

  function addLongFlags(node: NormalNode, prefix: string, used: Set<string>, result: HintCompletionResult) {
    for (const flag of visibleFlags(node)) {
      if (!flag.long) continue;
      if (used.has(flagToken(flag)) && !flag.repeatable) continue;
      addCandidate(result, flagToken(flag), prefix, flag.desc, "参数");
    }
  }

  function addShortFlags(node: NormalNode, prefix: string, used: Set<string>, result: HintCompletionResult) {
    for (const flag of visibleFlags(node)) {
      if (!flag.short) continue;
      if (used.has(flagToken(flag)) && !flag.repeatable) continue;
      addCandidate(result, "-" + flag.short, prefix, flag.desc, "参数");
    }
  }

  function addValues(flag: NormalFlag, prefix: string, result: HintCompletionResult) {
    for (const value of flag.values) {
      if (!value.text.startsWith(prefix)) continue;
      addCandidate(result, value.text, prefix, value.desc, "参数值");
    }
  }

  function isAssignment(token: string) {
    const index = token.indexOf("=");
    if (index <= 0) return false;
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, index));
  }

  function wrapperFlag(node: NormalNode, token: string) {
    if (token.startsWith("--")) {
      const name = token.split("=")[0];
      const flag = findFlag(node, name);
      return flag ? { flag, attached: token.includes("=") } : null;
    }
    if (token.length !== 2) return null;
    const flag = findFlag(node, token);
    return flag ? { flag, attached: false } : null;
  }

  function wrapperOffset(wrapper: Wrapper, node: NormalNode, args: string[]) {
    let expectValue = false;
    let flagsStopped = false;
    let operands = 0;
    for (let index = 0; index < args.length; index++) {
      const token = args[index];
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (!flagsStopped && token === "--") {
        flagsStopped = true;
        continue;
      }
      if (!flagsStopped && token.startsWith("-") && token.length > 1) {
        const parsed = wrapperFlag(node, token);
        if (!parsed || (wrapper.fileFlags || []).includes(token.split("=")[0])) return { atCommand: false, next: -1 };
        if (!parsed.attached && parsed.flag.value && !parsed.flag.optional) expectValue = true;
        continue;
      }
      if (wrapper.assignments && isAssignment(token)) continue;
      if (operands < (wrapper.operands || 0)) {
        operands++;
        continue;
      }
      return { next: index, atCommand: true };
    }
    if (expectValue || operands < (wrapper.operands || 0)) return { atCommand: false, next: -1 };
    return { next: -1, atCommand: true };
  }

  function commandOffset(tokens: string[]) {
    if (!tokens.length) return { start: 0, root: null as NormalNode | null, pending: null as NormalNode | null };
    for (let start = 0;;) {
      const root = rootByToken(tokens[start]);
      if (!root) return { start, root: null, pending: null };
      const wrapper = COMMAND_WRAPPERS[root.token];
      if (!wrapper) return { start, root, pending: null };
      const offset = wrapperOffset(wrapper, root, tokens.slice(start + 1));
      if (!offset.atCommand) return { start, root, pending: null };
      if (offset.next < 0) return { start: tokens.length, root: null, pending: root };
      start += offset.next + 1;
    }
  }

  function complete(line: string): HintCompletionResult {
    const suppressed: HintCompletionResult = { suppressed: true, candidates: [], word: "" };
    if (line.length > MAX_LINE_BYTES || /[\t\r\n]/.test(line)) return suppressed;
    for (const character of line) {
      const code = character.codePointAt(0) || 0;
      if (code >= 0x80) continue;
      if (/[A-Za-z0-9]/.test(character)) continue;
      if (character === " " || "-_.:@%+,=/".includes(character)) continue;
      return suppressed;
    }
    if (line.startsWith(" ") || line.includes("  ")) return suppressed;

    let prefix: string;
    let word: string;
    if (line.endsWith(" ")) {
      prefix = line;
      word = "";
    } else {
      const index = line.lastIndexOf(" ");
      if (index >= 0) {
        prefix = line.slice(0, index + 1);
        word = line.slice(index + 1);
      } else {
        prefix = "";
        word = line;
      }
    }
    const result: HintCompletionResult = { suppressed: false, candidates: [], word };
    const trimmed = prefix.endsWith(" ") ? prefix.slice(0, -1) : prefix;
    const tokens = trimmed === "" ? [] : trimmed.split(" ");
    if (tokens.length > MAX_TOKENS) return suppressed;
    if (!tokens.length) {
      addRoots(word, result);
      return result;
    }

    let { start, root, pending } = commandOffset(tokens);
    if (pending) {
      if (word.startsWith("--")) addLongFlags(pending, word, new Set(), result);
      else if (word.startsWith("-")) addShortFlags(pending, word, new Set(), result);
      else addRoots(word, result);
      return result;
    }
    const commandTokens = tokens.slice(start);
    if (!root) return result;

    let node = root;
    let expect: NormalFlag | null = null;
    let positional = false;
    let flagsStopped = false;
    const used = new Set<string>();
    for (const token of commandTokens.slice(1)) {
      if (expect) {
        expect = null;
        continue;
      }
      if (!flagsStopped) {
        if (token === "--") {
          flagsStopped = true;
          continue;
        }
        if (token.startsWith("--")) {
          const name = token.split("=")[0];
          const hasValue = token.includes("=");
          const flag = findFlag(node, name);
          if (!flag) return suppressed;
          used.add(flagToken(flag));
          if (!hasValue && flag.value && !flag.optional) expect = flag;
          continue;
        }
        if (token.startsWith("-") && token.length > 1) {
          if (token.length !== 2) return suppressed;
          const flag = findFlag(node, token);
          if (!flag) return suppressed;
          used.add(flagToken(flag));
          if (flag.value && !flag.optional) expect = flag;
          continue;
        }
      }
      if (flagsStopped || positional || token === "-") {
        positional = true;
        continue;
      }
      const child = childByToken(node, token);
      if (child) {
        node = child;
        continue;
      }
      if (node === root) {
        const plugin = plugins(root.token).find((entry) => entry.name === token);
        if (plugin) {
          node = plugin.node;
          continue;
        }
      }
      positional = true;
    }

    if (expect) {
      addValues(expect, word, result);
      return result;
    }
    if (flagsStopped) return result;
    if (word === "") {
      if (positional) return result;
      addChildren(node, root, "", result);
      addLongFlags(node, "", used, result);
      return result;
    }
    if (word.startsWith("--")) {
      if (word.includes("=")) {
        const separator = word.indexOf("=");
        const name = word.slice(0, separator);
        const value = word.slice(separator + 1);
        const flag = findFlag(node, name);
        if (!flag || !flag.value) return result;
        addValues(flag, value, result);
        return result;
      }
      addLongFlags(node, word, used, result);
      return result;
    }
    if (word.startsWith("-")) {
      if (word.length > 2) return result;
      addShortFlags(node, word, used, result);
      return result;
    }
    if (positional) return result;
    addChildren(node, root, word, result);
    return result;
  }

  return { complete };
}
