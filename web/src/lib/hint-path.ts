export type HintPathEntry = { name: string; kind: string };

export type HintPathPlatform = "windows" | "unix";

export type HintPathOptions = {
  platform: HintPathPlatform;
  separator: string;
  cwd?: string;
  home?: string;
};

export type HintPathQuery = {
  line: string;
  word: string;
  wordStart: number;
  listPath: string;
  namePrefix: string;
  displayDirectory: string;
  separator: string;
  caseInsensitive: boolean;
  bareTilde: boolean;
  key: string;
};

export type HintPathCandidate = {
  text: string;
  insert: string;
  desc?: string;
  kind: "目录" | "文件";
};

const UNIX_PATH_COMMANDS = new Set([
  "cd", "pushd", "popd", "ls", "cat", "tac", "less", "more", "head", "tail", "nl", "wc",
  "grep", "egrep", "fgrep", "rg", "ag", "ack", "find", "fd", "locate", "stat", "file",
  "readlink", "realpath", "dirname", "basename", "du", "df", "tree", "touch", "mkdir", "rmdir",
  "rm", "cp", "mv", "ln", "install", "chmod", "chown", "chgrp", "vim", "vi", "nvim", "nano",
  "emacs", "code", "open", "xdg-open", "source", ".", "tar", "zip", "unzip", "gzip", "gunzip",
  "xz", "unxz", "bzip2", "bunzip2", "sed", "awk", "cut", "sort", "uniq", "diff", "cmp",
]);

const WINDOWS_PATH_COMMANDS = new Set([
  "cd", "chdir", "dir", "type", "copy", "move", "del", "erase", "md", "mkdir", "rd", "rmdir",
  "ren", "rename", "attrib", "find", "findstr", "where", "notepad", "more", "start", "fc",
  "xcopy", "robocopy", "certutil", "powershell", "pwsh",
]);

const PATH_COMMAND_PREFIXES: string[][] = [
  ["git", "add"], ["git", "rm"], ["git", "mv"], ["git", "checkout"], ["git", "restore"],
  ["git", "clean"], ["git", "diff"], ["git", "show"], ["git", "status"], ["git", "log"],
  ["docker", "cp"], ["docker", "build"], ["docker", "compose"], ["kubectl", "cp"],
  ["kubectl", "apply"], ["kubectl", "create"], ["kubectl", "delete"], ["helm", "install"],
  ["helm", "upgrade"], ["helm", "template"], ["cargo", "install"], ["go", "build"], ["go", "run"],
  ["npm", "init"], ["pnpm", "init"], ["yarn", "init"],
];

const PATH_VALUE_FLAGS = new Set([
  "-f", "--file", "--filename", "-o", "--output", "--out", "--cwd", "--directory", "--dir",
  "--path", "--target", "--destination", "--dest", "--source", "--input", "-C", "--config",
  "--log", "--root", "--workdir", "--prefix", "--chdir", "--template",
]);

const WRAPPER_OPERANDS: Record<string, number> = { timeout: 1 };
const WRAPPER_VALUE_FLAGS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-p", "--prompt", "-r", "--role", "-t", "--type"]),
  doas: new Set(["-u", "-C"]),
  nice: new Set(["-n", "--adjustment"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  xargs: new Set(["-a", "--arg-file", "-d", "--delimiter", "-E", "-e", "-I", "-i", "-L", "-l", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars"]),
};
const WRAPPERS = new Set(["sudo", "doas", "env", "nice", "nohup", "timeout", "watch", "xargs", "command", "builtin", "exec", "time"]);

function commandName(token: string, platform: HintPathPlatform) {
  const name = token.slice(Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\")) + 1) || token;
  return platform === "windows" ? name.toLowerCase() : name;
}

function isAssignment(token: string) {
  const index = token.indexOf("=");
  return index > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, index));
}

function commandTokens(tokens: string[], platform: HintPathPlatform) {
  let index = 0;
  while (index < tokens.length) {
    const command = commandName(tokens[index], platform);
    if (isAssignment(tokens[index])) { index++; continue; }
    if (!WRAPPERS.has(command)) return { command, args: tokens.slice(index + 1) };
    const values = WRAPPER_VALUE_FLAGS[command] || new Set<string>();
    let operands = WRAPPER_OPERANDS[command] || 0;
    index++;
    while (index < tokens.length) {
      const token = tokens[index];
      if (isAssignment(token)) { index++; continue; }
      if (token === "--") { index++; break; }
      if (token.startsWith("-") && token.length > 1) {
        const flag = token.split("=")[0];
        index++;
        if (!token.includes("=") && values.has(flag)) index++;
        continue;
      }
      if (operands > 0) { operands--; index++; continue; }
      break;
    }
  }
  return { command: "", args: [] as string[] };
}

function expectsPath(lineBeforeWord: string, platform: HintPathPlatform) {
  const trimmed = lineBeforeWord.trim();
  if (!trimmed) return false;
  const tokens = trimmed.split(/\s+/);
  const { command, args } = commandTokens(tokens, platform);
  if (!command) return false;
  if ((platform === "windows" ? WINDOWS_PATH_COMMANDS : UNIX_PATH_COMMANDS).has(command)) return true;
  if (PATH_COMMAND_PREFIXES.some((parts) => parts[0] === command && parts.slice(1).every((part, index) => args[index] === part))) return true;
  const previous = args.at(-1)?.split("=")[0] || "";
  return PATH_VALUE_FLAGS.has(previous);
}

function looksLikePath(word: string, platform: HintPathPlatform) {
  if (!word || word.startsWith("-") || word.startsWith("\"") || word.startsWith("'")) return false;
  if (/[\x00-\x1f\x7f|;&<>]/.test(word)) return false;
  if (platform === "windows") return /[\\/]/.test(word) || word === "~";
  return word.includes("/") || word === "~";
}

function normalizeSeparators(path: string, separator: string) {
  return separator === "\\" ? path.replace(/\//g, "\\") : path;
}

function stripTrailing(path: string) {
  if (path === "/" || /^[A-Za-z]:\\$/.test(path)) return path;
  return path.replace(/[\\/]+$/, "");
}

function joinPath(directory: string, base: string, separator: string) {
  if (!directory) return base;
  if (!base) return directory;
  return stripTrailing(`${base}${separator}${directory}`);
}

function resolveDirectory(directory: string, options: HintPathOptions): string | null {
  const separator = options.separator === "\\" ? "\\" : "/";
  const home = options.home ? stripTrailing(normalizeSeparators(options.home, separator)) : "";
  const cwd = options.cwd ? stripTrailing(normalizeSeparators(options.cwd, separator)) : "";
  const normalized = normalizeSeparators(directory, separator);
  if (normalized === "~" || normalized === `~${separator}`) return home || null;
  if (normalized.startsWith(`~${separator}`)) {
    if (!home) return null;
    return joinPath(normalized.slice(2), home, separator);
  }
  if (separator === "/" && normalized.startsWith("/")) return stripTrailing(normalized) || "/";
  if (separator === "\\") {
    if (/^[A-Za-z]:[\\/]/.test(normalized)) return stripTrailing(normalized) || `${normalized.slice(0, 2)}\\`;
    if (/^\\\\/.test(normalized)) return stripTrailing(normalized);
    if (normalized.startsWith("\\")) {
      const drive = /^[A-Za-z]:/.exec(cwd)?.[0];
      return drive ? stripTrailing(`${drive}${normalized}`) : null;
    }
  }
  const base = cwd || home;
  if (!base) return null;
  return joinPath(normalized, base, separator);
}

export function hintPathQuery(line: string, cursor: number, options: HintPathOptions): HintPathQuery | null {
  if (cursor !== line.length || line.length > 4096 || /[\x00-\x1f\x7f"'|;&<>]/.test(line)) return null;
  const separator = options.separator === "\\" ? "\\" : "/";
  const start = /(?:^|\s)(\S*)$/.exec(line.slice(0, cursor));
  if (!start) return null;
  const word = start[1] || "";
  const wordStart = cursor - word.length;
  const before = line.slice(0, wordStart);
  if (!looksLikePath(word, options.platform) && !expectsPath(before, options.platform)) return null;
  if (word.startsWith("-")) return null;
  if (options.platform === "windows" && /^[A-Za-z]:$/.test(word)) return null;

  let directory = "";
  let namePrefix = word;
  let displayDirectory = "";
  let bareTilde = false;
  if (word === "~") {
    bareTilde = true;
    namePrefix = "";
    displayDirectory = `~${separator}`;
  } else {
    const separatorPattern = options.platform === "windows" ? /[\\/]/g : /\//g;
    let last = -1;
    for (const match of word.matchAll(separatorPattern)) last = (match.index ?? -1) + match[0].length - 1;
    if (last >= 0) {
      directory = word.slice(0, last + 1);
      namePrefix = word.slice(last + 1);
      displayDirectory = normalizeSeparators(directory, separator);
    }
  }
  const listPath = resolveDirectory(directory || (bareTilde ? "~" : ""), options);
  if (!listPath) return null;
  return {
    line,
    word,
    wordStart,
    listPath,
    namePrefix,
    displayDirectory,
    separator,
    caseInsensitive: options.platform === "windows",
    bareTilde,
    key: JSON.stringify([line, listPath, namePrefix, displayDirectory, bareTilde, options.platform]),
  };
}

export function hintPathCandidates(query: HintPathQuery, entries: HintPathEntry[]): HintPathCandidate[] {
  const seen = new Set<string>();
  const sorted = entries
    .filter((entry) => entry && typeof entry.name === "string" && entry.name && entry.name !== "." && entry.name !== "..")
    .filter((entry) => !/[\x00-\x1f\x7f/\\]/.test(entry.name))
    .filter((entry) => !entry.name.startsWith(".") || query.namePrefix.startsWith("."))
    .filter((entry) => {
      const name = query.caseInsensitive ? entry.name.toLowerCase() : entry.name;
      const prefix = query.caseInsensitive ? query.namePrefix.toLowerCase() : query.namePrefix;
      return name.startsWith(prefix) && (name !== prefix || entry.kind === "directory");
    })
    .sort((left, right) => Number(right.kind === "directory") - Number(left.kind === "directory")
      || left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }));
  const candidates: HintPathCandidate[] = [];
  for (const entry of sorted) {
    const key = query.caseInsensitive ? entry.name.toLowerCase() : entry.name;
    if (seen.has(key)) continue;
    seen.add(key);
    const directory = entry.kind === "directory";
    const rawSuffix = entry.name.slice(query.namePrefix.length);
    const nameSuffix = query.separator === "/" ? rawSuffix.replace(/([ \t()[\]{}&;|<>'"$`\\])/g, "\\$1") : rawSuffix;
    let insert = nameSuffix;
    if (query.bareTilde) insert = query.separator + insert;
    else if (!directory && !rawSuffix) continue;
    if (directory) insert += query.separator;
    candidates.push({ text: query.line + insert, insert, kind: directory ? "目录" : "文件" });
    if (candidates.length >= 64) break;
  }
  return candidates;
}

