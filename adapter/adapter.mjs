#!/usr/bin/env node
// paseo-mesh adapter — one per Paseo peer machine. Zero dependencies (Node >= 22).
//
// Connects to the paseoTerm Router over WS, receives dispatch/exec tasks, runs them
// against the LOCAL Paseo daemon (or a remote one via PASEO_HOST_URL), and
// reports results back. Phase 2: also serves web terminals (term_*) and file
// transfers (file_*) relayed through the Router — see createAdapterCore.
//
// BRIDGE mode: when BRIDGE_PEERS is set, this one process ALSO serves remote
// peers through their Paseo daemon connections (see createBridgeCore): the
// Worker stamps inbound messages with forPeer=<serverId>, the bridge core's
// replies are stamped back, and the adapter reports presence for each bridged
// peer from ~/.paseo/hosts.json (read at runtime; connection strings are
// never logged and never written anywhere).
//
// File-manager RPC (fs_req/fs_res): BOTH the local core and bridge cores
// answer fs_req ops (list/read/write/create/delete/rename/duplicate/suggest)
// against ABSOLUTE paths on the peer, via a lazily-connected DaemonClient —
// see createFsHandler. One shared implementation, identical semantics.
//
// Env:
//   MESH_URL         ws(s) base of the router, e.g. wss://paseo-mesh.<sub>.workers.dev
//   MESH_TOKEN       shared mesh token (required)
//   PEER_ID          this peer's Paseo serverId, e.g. srv_xxxxxxxxxxxx
//   PASEO_HOST_URL   (optional) pairing URL for `paseo --host`. SECRET: pass via
//                    environment only, never write it to disk/logs. If unset,
//                    the local daemon (127.0.0.1:6767) is used.
//   PASEO_BIN        paseo binary path (default: "paseo")
//   DEFAULT_PROVIDER (optional) provider for dispatch when the task has none,
//                    e.g. "codex" or "pi/muse-local/muse-agent"
//   ALLOW_EXEC       "1" to allow shell exec tasks AND web terminals (default:
//                    disabled — a terminal is full shell access, same switch)
//   EXEC_TIMEOUT_MS  exec timeout (default 120000)
//   MESH_FILES_DIR   file-transfer sandbox dir (default: ~/paseo-mesh-files).
//                    ALL file reads/writes stay inside it; absolute paths and
//                    ".." escapes are rejected.
//   BRIDGE_PEERS     (optional) comma list of serverIds this adapter bridges
//                    for, e.g. "srv_o8CtnstfictY,srv_iKia7rXG1fnD". Their
//                    daemon connections are read from the hosts file below.
//   PASEO_HOSTS_FILE (optional) hosts.json path (default: ~/.paseo/hosts.json)
//   BRIDGE_CWDS      (optional) comma list of serverId=path pairs pinning
//                    each bridged peer's dispatch cwd (paths contain no
//                    commas; a peer without a pin dispatches from "/").
//                    The pinned cwd is also the peer's announced
//                    transferRoot (where received files land).
//   BRIDGE_TERM_CWDS (optional) comma list of serverId=path pairs pinning
//                    each bridged peer's WEB-TERMINAL start directory
//                    (default: the peer's home, resolved on the machine;
//                    dispatch/exec cwd is unaffected).
//   PASEO_DAEMON_ADDR (optional) local daemon address for fs_req when no
//                    PASEO_HOST_URL is set (default: "127.0.0.1:6767").
//   MESH_SSH_PEERS_FILE (optional) ssh-peers.json path (default:
//                    ssh-peers.json next to this file). SSH peers are
//                    machines WITHOUT a Paseo daemon, served directly
//                    over ssh by this adapter (see createSshPeerCore);
//                    the file is hot-loaded and holds the ONLY copy of
//                    their credentials — it never leaves this host.
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL, fileURLToPath } from "node:url";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---------- shared protocol constants (keep in sync with worker/worker.js) ----------
export const MAX_FILE_BYTES = Number.MAX_SAFE_INTEGER; // Worker enforces the configured transfer cap.
export const FILE_CHUNK_BYTES = 196608; // 192 KiB raw per file_chunk
export const FILE_WINDOW = 4; // chunks a sender may run ahead of a receiver ack
export const FILE_QUEUE_MAX_BYTES = 4 * 1024 * 1024;

class FileChunkQueue {
  constructor(maxBytes = FILE_QUEUE_MAX_BYTES) {
    this.maxBytes = maxBytes;
    this.items = [];
    this.bytes = 0;
    this.pending = [];
    this.readers = [];
    this.closed = false;
  }
  _drain() {
    while (this.pending.length) {
      const item = this.pending[0];
      const reader = this.readers.shift();
      if (reader) {
        this.pending.shift();
        reader(item.chunk);
        item.resolve(true);
        continue;
      }
      if (this.bytes + item.chunk.length > this.maxBytes) break;
      this.pending.shift();
      this.items.push(item.chunk);
      this.bytes += item.chunk.length;
      item.resolve(true);
    }
    if (this.closed && !this.items.length) {
      for (const reader of this.readers.splice(0)) reader(null);
      for (const item of this.pending.splice(0)) item.resolve(false);
    }
  }
  push(chunk) {
    if (this.closed) return Promise.resolve(false);
    const reader = this.readers.shift();
    if (reader) { reader(chunk); return Promise.resolve(true); }
    if (this.bytes + chunk.length <= this.maxBytes) {
      this.items.push(chunk);
      this.bytes += chunk.length;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      this.pending.push({ chunk, resolve });
    });
  }
  take() {
    if (this.items.length) {
      const chunk = this.items.shift();
      this.bytes -= chunk.length;
      this._drain();
      return Promise.resolve(chunk);
    }
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.readers.push(resolve);
      this._drain();
    });
  }
  close() {
    this.closed = true;
    this._drain();
  }
  abort() {
    this.closed = true;
    this.items = [];
    this.bytes = 0;
    for (const reader of this.readers.splice(0)) reader(null);
    for (const item of this.pending.splice(0)) item.resolve(false);
  }
}

// ---------- file sandbox ----------
export function defaultFilesDir() {
  return process.env.MESH_FILES_DIR || path.join(os.homedir(), "paseo-mesh-files");
}
// Resolve a peer-supplied relative path inside the sandbox. Throws on
// absolute paths and on anything that escapes the sandbox via "..".
export function resolveSandboxPath(rel, baseDir = defaultFilesDir()) {
  if (typeof rel !== "string" || !rel.trim()) throw new Error("invalid path (empty)");
  if (path.isAbsolute(rel) || /^[a-zA-Z]:[\\/]/.test(rel) || rel.startsWith("\\\\")) {
    throw new Error("absolute paths are not allowed: " + rel);
  }
  const base = path.resolve(baseDir);
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(base + path.sep)) {
    throw new Error("path escapes sandbox: " + rel);
  }
  return full;
}
function sanitizeBaseName(name) {
  const base = String(name || "file").split(/[\\/]/).pop().trim();
  return base && base !== "." && base !== ".." ? base : "file";
}
function fsErrorFields(error) {
  const fields = { error: String((error && error.message) || error) };
  if (typeof error?.code === "string") fields.code = error.code;
  if (Number.isFinite(error?.size)) fields.size = error.size;
  if (Number.isFinite(error?.maxBytes)) fields.maxBytes = error.maxBytes;
  return fields;
}
// Pick a non-colliding destination path inside dir for an incoming file.
function uniqueDestPath(dir, name, reserved = null) {
  const base = sanitizeBaseName(name);
  let dest = path.join(dir, base);
  if (!fs.existsSync(dest) && !reserved?.has(dest)) return dest;
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let i = 1; i < 1000; i++) {
    dest = path.join(dir, `${stem}-${i}${ext}`);
    if (!fs.existsSync(dest) && !reserved?.has(dest)) return dest;
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}

// ---------- process helpers ----------
function runCmd(cmd, args, { timeoutMs = 30 * 60 * 1000, input, onSpawn } = {}) {
  return new Promise((resolve) => {
    // detached on POSIX: the child leads its own process group so
    // killTree can signal the WHOLE tree by -pid. Without this the
    // child shares the adapter's group (group-kill misses), and a
    // surviving grandchild keeps the stdio pipes open, which delays
    // the close event — and with it the task result — until it exits
    // (found by the LAYER-CANCEL local exec test: sh died on cancel
    // but its `sleep` orphan held the pipes for the full 30s).
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    if (typeof onSpawn === "function") { try { onSpawn(p); } catch {} }
    let out = "", err = "";
    const timer = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, timeoutMs);
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out, err: err + String(e) }); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    if (input) p.stdin.end(input); else p.stdin.end();
  });
}
function killTree(proc) {
  if (!proc || proc.killed) return;
  const pid = proc.pid;
  if (process.platform === "win32") {
    try { spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    return;
  }
  // adapter spawns shells detached (own process group) on POSIX
  try { process.kill(-pid, "SIGTERM"); } catch { try { proc.kill("SIGTERM"); } catch {} }
  const t = setTimeout(() => {
    try { process.kill(-pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch {} }
  }, 800);
  if (t.unref) t.unref();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Unique per adapter PROCESS start; sent in the hello so the room can
// distinguish a process restart (terminal sessions lost) from a blip.
const PROCESS_INSTANCE = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

// ---------- paseo CLI with relay warm-up retry (shared by both cores) ----------
export function makePaseo({ paseoBin = "paseo", paseoHostUrl = "" } = {}) {
  const RETRYABLE = /DAEMON_UNREACHABLE|timed out|timeout|Cannot connect/i;
  return async function paseo(args, opts) {
    // Relay first-connect often times out once and succeeds on retry — always retry.
    let last;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const full = paseoHostUrl ? ["--host", paseoHostUrl, ...args] : args;
      last = await runCmd(paseoBin, full, opts);
      const blob = last.out + last.err;
      if (last.code === 0 || !RETRYABLE.test(blob) || attempt === 3) return last;
      console.log(`adapter: paseo ${args[0]} retry ${attempt} (relay warm-up)`);
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
    return last;
  };
}
function extractAgentId(out) {
  try {
    const j = JSON.parse(out);
    const v = j.id || j.agentId || (j.agent && j.agent.id);
    if (v) return v;
  } catch {}
  const m = String(out || "").match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return m ? m[0] : null;
}

// ---------- dispatch result harvesting with reconciliation ----------
// handleDispatch normally learns that an agent finished from a blocking
// `paseo wait` subprocess. That promise can hang indefinitely when the
// wait's event stream dies silently (seen 2026-11-21: three tasks whose
// agents had long finished sat "running" until the Worker's 180s timeout,
// because nobody harvested the result). DispatchWatch gives every
// dispatch a settle-once channel plus an independent reconciler: while a
// task is in flight it polls `paseo ls --json`, and when the daemon says
// the agent reached a terminal state (idle/closed/error — anything but
// "running") while the wait path still has not delivered, it fetches the
// logs itself and settles the task. Whichever path settles first wins;
// the Worker ignores results for already-terminal tasks, so a late
// duplicate would be harmless anyway.
export class DispatchWatch {
  constructor({ run, send, intervalMs = 15000, graceMs = 20000 }) {
    this.run = run;
    this.send = send;
    this.intervalMs = intervalMs;
    this.graceMs = graceMs;
    this.inflight = new Map(); // taskId -> entry
    this.settledIds = new Map(); // taskId -> settle time (catch guards)
    this.timer = null;
  }
  track(taskId, agentId) {
    const entry = { agentId, startedAt: Date.now(), settled: false, misses: 0 };
    entry.settle = (obj) => {
      if (entry.settled) return;
      entry.settled = true;
      this.inflight.delete(taskId);
      this.settledIds.set(taskId, Date.now());
      this.send({ type: "result", taskId, ...obj });
    };
    this.inflight.set(taskId, entry);
    if (!this.timer) {
      this.timer = setInterval(() => { this.reconcile().catch(() => {}); }, this.intervalMs);
      if (this.timer.unref) this.timer.unref();
    }
    return entry;
  }
  wasSettled(taskId) { return this.settledIds.has(taskId); }
  // User cancel (LAYER-CANCEL): stop the agent on the daemon (the
  // CLI's own `paseo agent stop` — cancel_agent_request under the
  // hood), then settle through the same settle-once channel. The
  // blocking `paseo wait` in handleDispatch returns on its own once
  // the agent stops and its settle attempt becomes a no-op; the room
  // has already terminal-cancelled the task and drops this result.
  async cancel(taskId) {
    const entry = this.inflight.get(taskId);
    if (!entry) return false;
    try { await this.run(["agent", "stop", entry.agentId]); } catch {}
    entry.settle({ status: "failed", agentId: entry.agentId, error: "cancelled by user" });
    return true;
  }
  async agentState(agentId) {
    const r = await this.run(["ls", "--json"]);
    if (!r || r.code !== 0) return null;
    let arr;
    try { arr = JSON.parse(r.out); } catch { return null; }
    if (!Array.isArray(arr)) return null;
    const a = arr.find((x) => x && (x.id === agentId || x.shortId === agentId));
    return a ? String(a.status || "") : "missing";
  }
  async reconcile() {
    const now = Date.now();
    for (const [taskId, e] of [...this.inflight]) {
      if (e.settled || now - e.startedAt < this.graceMs) continue;
      const st = await this.agentState(e.agentId);
      if (st === null || st === "running") continue;
      if (st === "missing") {
        if (++e.misses < 2) continue;
        console.log(`adapter: reconciled task ${taskId}: agent ${e.agentId} not found on daemon, settling as failed`);
        e.settle({ status: "failed", agentId: e.agentId, error: "agent not found on daemon (result reconciled by adapter)" });
        continue;
      }
      const logs = await this.run(["logs", e.agentId]);
      const result = ((logs && logs.out) || "").slice(-8000);
      console.log(`adapter: reconciled task ${taskId}: agent state "${st}" but the wait path never delivered; settling from logs`);
      if (st === "error") {
        e.settle({ status: "failed", agentId: e.agentId, result, error: "agent ended in error state (result reconciled by adapter)" });
      } else {
        e.settle({ status: "done", agentId: e.agentId, result: result || "(no output)" });
      }
    }
    for (const [id, ts] of [...this.settledIds]) if (now - ts > 600000) this.settledIds.delete(id);
  }
  shutdown() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.inflight.clear();
  }
}

// ---------- bridge peer list + hosts file ----------
// Parse a comma list of serverIds (BRIDGE_PEERS): trim, drop empties, dedup.
export function parseBridgePeers(v) {
  const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const s = String(item ?? "").trim();
    if (s && !seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}
// Read ~/.paseo/hosts.json into a Map serverId -> {status, lastOnlineAt,
// connection}. The file is a JSON array of host entries (an object map or a
// {hosts:[...]} wrapper is also tolerated). Any error -> empty Map. The
// connection strings are carried in memory only: never logged, never written.
export function loadHostsMap(hostsPath) {
  const map = new Map();
  let data;
  try {
    data = JSON.parse(fs.readFileSync(hostsPath, "utf8"));
  } catch { return map; }
  try {
    const entries = Array.isArray(data) ? data
      : Array.isArray(data?.hosts) ? data.hosts
      : Array.isArray(data?.entries) ? data.entries
      : null;
    if (entries) {
      for (const e of entries) {
        if (e && typeof e.serverId === "string" && e.serverId) {
          map.set(e.serverId, { status: e.status, lastOnlineAt: e.lastOnlineAt, connection: e.connection });
        }
      }
    } else if (data && typeof data === "object") {
      for (const [key, e] of Object.entries(data)) {
        if (e && typeof e === "object") {
          const id = typeof e.serverId === "string" && e.serverId ? e.serverId : key;
          map.set(id, { status: e.status, lastOnlineAt: e.lastOnlineAt, connection: e.connection });
        }
      }
    }
  } catch { return new Map(); }
  return map;
}

// ---------- DaemonClient (SDK) plumbing ----------
// The client package ships inside the paseo CLI install; it is imported
// lazily (only when a file/fs operation actually needs the daemon) so plain
// dispatch/exec peers never pay for it.
// Derived from this host's own layout (npm-global prefix under $HOME) —
// the same value the old absolute literal named, without hardcoding a
// particular user's home directory.
const SDK_CLIENT_PATH = path.join(os.homedir(), ".npm-global/lib/node_modules/@getpaseo/cli/node_modules/@getpaseo/client/dist/node/index.js");
function makeDefaultSdkFactory(connection) {
  return async () => {
    const mod = await import(pathToFileURL(SDK_CLIENT_PATH).href);
    const client = mod.createHostClient(connection, {
      clientId: "paseo-mesh-bridge", clientType: "cli", appVersion: "0.15.4",
      connectTimeoutMs: 30000, reconnect: { enabled: false },
    });
    await client.connect();
    return client;
  };
}
// Lazy, cached SDK client: the factory runs on first use only; the promise
// is cached and reset on failure so a later op can retry a fresh connect.
function createSdkLazy(sdkFactory) {
  let promise = null;
  let client = null;
  function getSdk() {
    if (!promise) {
      promise = Promise.resolve()
        .then(() => sdkFactory())
        .then((c) => { client = c; return c; })
        .catch((e) => { promise = null; client = null; throw e; });
    }
    return promise;
  }
  function shutdown() {
    const c = client;
    client = null;
    promise = null;
    if (c && typeof c.close === "function") {
      try { const r = c.close(); if (r && typeof r.catch === "function") r.catch(() => {}); } catch {}
    }
  }
  return { getSdk, shutdown };
}
// Normalize the many byte shapes an SDK read can produce into a Buffer.
function normalizeBytes(b) {
  if (!b) return Buffer.alloc(0);
  if (Buffer.isBuffer(b)) return b;
  if (b instanceof Uint8Array) return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  if (b instanceof ArrayBuffer) return Buffer.from(b);
  if (Array.isArray(b)) return Buffer.from(b);
  if (typeof b === "object") {
    if (Array.isArray(b.data)) return Buffer.from(b.data);
    const keys = Object.keys(b).filter((k) => /^\d+$/.test(k)).sort((a, c) => Number(a) - Number(c));
    if (keys.length) return Buffer.from(keys.map((k) => b[k]));
  }
  return Buffer.alloc(0);
}
function unwrapPayload(p) {
  return p && typeof p === "object" && p.payload && typeof p.payload === "object" ? p.payload : p;
}
// create/rename/duplicate/delete resolve with a {success, error} payload
// rather than throwing on daemon-side failure — surface it as an error.
function checkEntryResult(raw) {
  const p = unwrapPayload(raw);
  if (p && p.success === false) throw new Error(p.error || "file operation failed");
  return p;
}
// writeFile resolves with a discriminated result:
// {status:"written", modifiedAt, size, revision?} | {status:"conflict",
// version} | {status:"error", error} (possibly wrapped as {result}).
function checkWriteResult(raw) {
  const res = raw && typeof raw === "object" && raw.result && typeof raw.result === "object" ? raw.result : raw;
  if (res && res.status === "error") throw new Error(res.error || "write failed");
  if (res && res.status === "conflict") {
    const v = res.version || {};
    throw new Error("write conflict: file changed on peer" + (v.modifiedAt ? ` (modifiedAt ${v.modifiedAt})` : ""));
  }
  return res;
}

// ---------- path helpers for bridge transfers (relative) + fs RPC (absolute) ----------
// Sanitize a transfer path relative to the bridge peer's cwd. Rejects
// absolute paths (leading /, \ or drive letter) and any ".." segment.
// Returns the path normalized to "/" separators.
function sanitizeBridgeRelPath(rel) {
  if (typeof rel !== "string" || !rel.trim()) throw new Error("invalid path (empty)");
  const s = rel.trim();
  if (s.startsWith("/") || s.startsWith("\\") || /^[a-zA-Z]:/.test(s)) {
    throw new Error("absolute paths are not allowed: " + s);
  }
  const segs = s.split(/[\\/]+/).filter((x) => x !== "" && x !== ".");
  if (segs.some((x) => x === "..")) throw new Error("path escapes sandbox: " + s);
  if (!segs.length) throw new Error("invalid path (empty)");
  return segs.join("/");
}
function relDirname(rel) {
  const i = rel.lastIndexOf("/");
  return i >= 0 ? rel.slice(0, i) : ".";
}
function relBasename(rel) {
  const i = rel.lastIndexOf("/");
  return i >= 0 ? rel.slice(i + 1) : rel;
}
// fs_req paths are ABSOLUTE on the peer by design (file manager), so there
// is no sandbox rejection — only shape validation.
function validateFsPath(p, label = "path") {
  if (typeof p !== "string" || !p.trim()) throw new Error(`invalid ${label} (empty)`);
  if (p.includes("\0")) throw new Error(`invalid ${label} (NUL byte)`);
  return p;
}
// Split an absolute path into (parent, base) for the SDK's (cwd, rel) model.
// Handles win ("E:\a\b\f.txt") and posix ("/a/b/f.txt") separators.
function splitAbsPath(abs, shellKind) {
  const s = String(abs);
  const idx = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
  if (idx < 0) return { parent: shellKind === "win" ? "\\" : "/", base: s };
  let parent = s.slice(0, idx);
  const base = s.slice(idx + 1);
  if (parent === "") parent = "/";
  else if (/^[a-zA-Z]:$/.test(parent)) parent += "\\";
  return { parent, base };
}
function joinAbs(parent, name, shellKind) {
  const sep = shellKind === "win" ? "\\" : "/";
  if (!parent) return name;
  return parent.endsWith("/") || parent.endsWith("\\") ? parent + name : parent + sep + name;
}

// ---------- file-manager RPC: fs_req -> fs_res (shared by local + bridge) ----------
// One implementation used by BOTH cores with identical op semantics and
// (cwd, rel) mapping; the only differences are construction (which daemon
// connection the sdkFactory reaches, and the peer's shellKind).
function createFsHandler({ send, sdkFactory, shellKind = "posix", sdkLazy, resolveHome }) {
  const lazy = sdkLazy || createSdkLazy(sdkFactory || (async () => { throw new Error("no SDK factory configured"); }));
  const getSdk = () => lazy.getSdk();

  async function handleFsReq(msg) {
    const reqId = msg?.reqId;
    const ok = (extra = {}) => send({ type: "fs_res", reqId, ok: true, ...extra });
    const fail = (e) => send({ type: "fs_res", reqId, ok: false, ...fsErrorFields(e) });
    try {
      const op = msg?.op;
      switch (op) {
        case "home": {
          // The peer's HOME — the directory the files view opens at and
          // the tree is rooted at. Supplied by the owning core so there is
          // ONE source of truth: os.homedir() for the local peer; the
          // bridge's terminal-home resolution (pin → on-machine probe)
          // for bridged peers — the same home the web terminal starts in.
          if (typeof resolveHome !== "function") throw new Error("home resolution unsupported by this adapter");
          const home = await resolveHome();
          if (typeof home !== "string" || !home) throw new Error("could not resolve peer home");
          ok({ path: home });
          break;
        }
        case "list": {
          const abs = validateFsPath(msg.path);
          const client = await getSdk();
          const payload = await client.listDirectory(abs, ".");
          const dir = payload && typeof payload === "object" && payload.directory && typeof payload.directory === "object"
            ? payload.directory : payload;
          const entries = dir && typeof dir === "object" && "entries" in dir ? dir.entries : dir;
          // The daemon echoes back the RELATIVE path it was given ("." etc.),
          // not an absolute one — never propagate it: the requested absolute
          // path is the canonical anchor for every later join (preview/tree).
          ok({ path: abs, entries });
          break;
        }
        case "read": {
          const abs = validateFsPath(msg.path);
          const { parent, base } = splitAbsPath(abs, shellKind);
          const client = await getSdk();
          const maxBytes = msg.maxBytes || 1048576;
          let result;
          try {
            result = await client.readFile(parent, base, undefined, maxBytes, 30000);
          } catch (error) {
            if (!error?.code && String((error && error.message) || error).includes("binary or too large")) {
              const listing = await client.listDirectory(parent, ".").catch(() => null);
              const entry = listing?.directory?.entries?.find((item) => item?.name === base)
                || listing?.entries?.find((item) => item?.name === base);
              if (Number.isFinite(entry?.size)) {
                const readError = error instanceof Error ? error : new Error(String(error));
                readError.size = entry.size;
                readError.maxBytes = maxBytes;
                readError.code = entry.size > maxBytes ? "file_too_large" : "file_binary";
                throw readError;
              }
            }
            throw error;
          }
          const bytes = normalizeBytes(result && typeof result === "object" && "bytes" in result ? result.bytes : result);
          const size = result && Number.isFinite(result.size) ? result.size : bytes.length;
          ok({
            size,
            mime: result?.mime ?? result?.mimeType,
            kind: result?.kind,
            modifiedAt: result?.modifiedAt,
            revision: result?.revision,
            contentB64: bytes.toString("base64"),
            truncated: size > bytes.length,
          });
          break;
        }
        case "write": {
          const abs = validateFsPath(msg.path);
          let bytes;
          if (typeof msg.contentB64 === "string") bytes = Buffer.from(msg.contentB64, "base64");
          else if (typeof msg.content === "string") bytes = Buffer.from(msg.content, "utf8");
          else throw new Error("write requires contentB64 or content");
          const { parent, base } = splitAbsPath(abs, shellKind);
          const client = await getSdk();
          let expectedModifiedAt, expectedRevision;
          if (msg.expectedModifiedAt !== undefined && msg.expectedModifiedAt !== null) {
            // Caller pinned the version it read — use it verbatim, no probe.
            expectedModifiedAt = msg.expectedModifiedAt;
            expectedRevision = msg.expectedRevision;
          } else {
            let probe = null;
            try { probe = await client.readFile(parent, base); } catch { probe = null; }
            if (!probe) {
              checkEntryResult(await client.createFileEntry({ cwd: parent, parentPath: ".", name: base, kind: "file" }));
              probe = await client.readFile(parent, base);
            }
            expectedModifiedAt = probe?.modifiedAt;
            expectedRevision = probe?.revision;
          }
          const raw = await client.writeFile({
            cwd: parent, path: base, content: bytes.toString("base64"),
            contentEncoding: "base64", expectedModifiedAt, expectedRevision,
          });
          const res = checkWriteResult(raw);
          ok({
            modifiedAt: res?.modifiedAt ?? res?.version?.modifiedAt,
            revision: res?.revision ?? res?.version?.revision,
            size: res?.size ?? res?.version?.size ?? bytes.length,
          });
          break;
        }
        case "create": {
          const parentPath = validateFsPath(msg.parentPath, "parentPath");
          if (typeof msg.name !== "string" || !msg.name || msg.name.includes("\0")) throw new Error("invalid name");
          const kind = msg.kind === "directory" ? "directory" : "file";
          const client = await getSdk();
          checkEntryResult(await client.createFileEntry({ cwd: parentPath, parentPath: ".", name: msg.name, kind }));
          ok({ path: joinAbs(parentPath, msg.name, shellKind) });
          break;
        }
        case "delete": {
          const abs = validateFsPath(msg.path);
          const { parent, base } = splitAbsPath(abs, shellKind);
          const client = await getSdk();
          checkEntryResult(await client.deleteFileEntry({ cwd: parent, path: base }));
          ok({});
          break;
        }
        case "rename": {
          const abs = validateFsPath(msg.path);
          if (typeof msg.name !== "string" || !msg.name || msg.name.includes("\0")) throw new Error("invalid name");
          const { parent, base } = splitAbsPath(abs, shellKind);
          const client = await getSdk();
          checkEntryResult(await client.renameFileEntry({ cwd: parent, path: base, name: msg.name }));
          ok({ path: joinAbs(parent, msg.name, shellKind) });
          break;
        }
        case "duplicate": {
          const abs = validateFsPath(msg.path);
          const { parent, base } = splitAbsPath(abs, shellKind);
          const client = await getSdk();
          const payload = checkEntryResult(await client.duplicateFileEntry({ cwd: parent, path: base }));
          ok(payload && typeof payload === "object" ? { ...payload } : { result: payload });
          break;
        }
        case "copyto":
        case "moveto": {
          // Cross-directory copy/move (the daemon's rename only renames in
          // place): implemented as a read/write walk over the SDK, recursive
          // for directories. Name collisions auto-rename like duplicate
          // ("name copy.ext", "name copy 2.ext", ...) and are reported via
          // the returned path. Files are capped at 64 MiB per file.
          const abs = validateFsPath(msg.path);
          const destDir = validateFsPath(msg.destDir, "destDir");
          const sepC = shellKind === "win" ? "\\" : "/";
          const norm = (p) => String(p).replace(/[\\/]+$/, "");
          if (norm(destDir) === norm(abs) || norm(destDir).startsWith(norm(abs) + sepC)) {
            throw new Error("不能把文件（夹）复制/移动到它自身或其子目录内");
          }
          const client = await getSdk();
          const res = await fsCopyTree(client, abs, destDir);
          if (op === "moveto") {
            const { parent, base } = splitAbsPath(abs, shellKind);
            checkEntryResult(await client.deleteFileEntry({ cwd: parent, path: base }));
          }
          ok(res);
          break;
        }
        case "suggest": {
          const abs = validateFsPath(msg.path);
          const client = await getSdk();
          if (typeof client.getDirectorySuggestions !== "function") {
            throw new Error("suggestions unsupported by daemon API shape");
          }
          // d.ts: getDirectorySuggestions({query, limit?, cwd?, ...}) — the
          // partial absolute path the user is typing IS the query.
          const opts = { query: typeof msg.query === "string" && msg.query ? msg.query : abs };
          if (Number.isInteger(msg.limit)) opts.limit = msg.limit;
          if (typeof msg.cwd === "string" && msg.cwd) opts.cwd = msg.cwd;
          const payload = await client.getDirectorySuggestions(opts);
          const p = unwrapPayload(payload);
          if (p && p.error) throw new Error(String(p.error));
          ok({ suggestions: payload });
          break;
        }
        default:
          throw new Error("unknown fs op: " + String(op));
      }
    } catch (e) {
      fail(e);
    }
  }
  const COPY_CAP = 64 * 1024 * 1024;
  async function fsListEntries(client, absDir) {
    const payload = await client.listDirectory(absDir, ".");
    const dir = payload && typeof payload === "object" && payload.directory && typeof payload.directory === "object"
      ? payload.directory : payload;
    const entries = dir && typeof dir === "object" && "entries" in dir ? dir.entries : dir;
    return Array.isArray(entries) ? entries : [];
  }
  async function fsFreeName(client, destDir, name) {
    const entries = await fsListEntries(client, destDir);
    const taken = new Set(entries.map((e) => String((e && e.name) || "")));
    if (!taken.has(name)) return name;
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    let cand = stem + " copy" + ext;
    let n = 2;
    while (taken.has(cand)) { cand = stem + " copy " + n + ext; n++; }
    return cand;
  }
  async function fsWriteBytes(client, absPath, bytes) {
    const { parent, base } = splitAbsPath(absPath, shellKind);
    let probe = null;
    try { probe = await client.readFile(parent, base); } catch { probe = null; }
    if (!probe) {
      checkEntryResult(await client.createFileEntry({ cwd: parent, parentPath: ".", name: base, kind: "file" }));
      probe = await client.readFile(parent, base);
    }
    const raw = await client.writeFile({
      cwd: parent, path: base, content: bytes.toString("base64"),
      contentEncoding: "base64", expectedModifiedAt: probe?.modifiedAt, expectedRevision: probe?.revision,
    });
    checkWriteResult(raw);
  }
  async function fsCopyTree(client, srcAbs, destDirAbs) {
    const { parent, base } = splitAbsPath(srcAbs, shellKind);
    const name = await fsFreeName(client, destDirAbs, base);
    const destAbs = joinAbs(destDirAbs, name, shellKind);
    const renamed = name !== base;
    let entry = null;
    try {
      const entries = await fsListEntries(client, parent);
      entry = entries.find((e) => e && e.name === base) || null;
    } catch { entry = null; }
    if (entry && entry.kind === "directory") {
      checkEntryResult(await client.createFileEntry({ cwd: destDirAbs, parentPath: ".", name, kind: "directory" }));
      const kids = await fsListEntries(client, srcAbs);
      for (const kid of kids) {
        if (!kid || !kid.name) continue;
        await fsCopyTree(client, joinAbs(srcAbs, String(kid.name), shellKind), destAbs);
      }
      return { path: destAbs, renamed };
    }
    if (entry && Number.isFinite(entry.size) && entry.size > COPY_CAP) {
      throw new Error("文件超过 64 MiB 复制上限：" + base);
    }
    const r = await client.readFile(parent, base, undefined, COPY_CAP + 1, 60000);
    const bytes = normalizeBytes(r && typeof r === "object" && "bytes" in r ? r.bytes : r);
    const size = r && Number.isFinite(r.size) ? r.size : bytes.length;
    if (size > COPY_CAP || bytes.length > COPY_CAP) throw new Error("文件超过 64 MiB 复制上限：" + base);
    await fsWriteBytes(client, destAbs, bytes);
    return { path: destAbs, renamed };
  }
  function shutdown() { lazy.shutdown(); }
  return { handleFsReq, shutdown, getSdk };
}

// ---------- terminal sessions ----------
// POSIX prefers a real PTY via util-linux `script -qec <shell> /dev/null`;
// anything else falls back to a piped shell. Windows: powershell.exe piped.
let _ptyOk = null;
function ptyAvailable() {
  if (_ptyOk !== null) return _ptyOk;
  if (process.platform === "win32") { _ptyOk = false; return _ptyOk; }
  try {
    const r = spawnSync("script", ["--version"], { encoding: "utf8", timeout: 3000 });
    _ptyOk = r.status === 0 && /util-linux/i.test((r.stdout || "") + (r.stderr || ""));
  } catch { _ptyOk = false; }
  return _ptyOk;
}
function normalizeTermCfg(value) {
  let cfg = value;
  if (typeof cfg === "string") {
    try { cfg = JSON.parse(cfg); } catch { cfg = null; }
  }
  const fallback = { shellMode: "default", startupCmds: [] };
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return fallback;
  const shellMode = cfg.shellMode === undefined ? "default" : cfg.shellMode;
  const startupCmds = cfg.startupCmds === undefined ? [] : cfg.startupCmds;
  if (!["default", "native", "custom"].includes(shellMode) || !Array.isArray(startupCmds) || startupCmds.length > 50) return fallback;
  if (startupCmds.some((cmd) => typeof cmd !== "string" || cmd.length > 4096 || /[\r\n\0]/.test(cmd))) return fallback;
  const commands = startupCmds.map((cmd) => cmd.trim()).filter(Boolean);
  if (shellMode === "custom") {
    if (typeof cfg.shellCmd !== "string" || !cfg.shellCmd.trim() || cfg.shellCmd.length > 512 || /[\r\n\0]/.test(cfg.shellCmd)) return fallback;
    return { shellMode, shellCmd: cfg.shellCmd.trim(), startupCmds: commands };
  }
  return { shellMode, startupCmds: commands };
}
async function runTermStartup(commands, sendInput) {
  if (!commands.length) return;
  const wait = () => new Promise((resolve) => setTimeout(resolve, 350));
  await wait();
  for (let i = 0; i < commands.length; i++) {
    try { await sendInput(commands[i] + "\r"); } catch {}
    if (i + 1 < commands.length) await wait();
  }
}

export class TermManager {
  constructor(send, { allowExec }) {
    this.send = send;
    this.allowExec = allowExec;
    this.sessions = new Map(); // sessionId -> { proc, flushTimer, pending, decoder }
  }
  async open({ sessionId, cwd: openCwd, termCfg: rawTermCfg }) {
    if (!sessionId) return;
    const termCfg = normalizeTermCfg(rawTermCfg);
    // Replace semantics: re-opening the same id (page auto-reconnect)
    // supersedes the previous shell.
    if (this.sessions.has(sessionId)) this.close({ sessionId });
    if (!this.allowExec) {
      this.send({ type: "term_error", sessionId, error: "terminal disabled on this peer: adapter ALLOW_EXEC is not 1 — shell access refused (start the adapter with ALLOW_EXEC=1 to enable terminal)" });
      return;
    }
    let proc;
    try {
      // Web terminals start in the user's home directory (~), not in
      // whatever directory the adapter process happens to run from. An
      // explicit cwd on term_open ("open terminal here") wins for that
      // session; a nonexistent explicit dir falls back to home.
      let homeCwd = os.homedir();
      if (typeof openCwd === "string" && openCwd) {
        try { if (fs.statSync(openCwd).isDirectory()) homeCwd = openCwd; } catch {}
      }
      if (process.platform === "win32") {
        if (termCfg.shellMode === "custom") {
          proc = spawn(process.env.COMSPEC || "cmd.exe", ["/d", "/s", "/c", termCfg.shellCmd], { stdio: ["pipe", "pipe", "pipe"], cwd: homeCwd });
        } else {
          proc = spawn("powershell.exe", ["-NoLogo", "-NoProfile"], { stdio: ["pipe", "pipe", "pipe"], cwd: homeCwd });
        }
      } else if (ptyAvailable()) {
        const shell = termCfg.shellMode === "custom" ? termCfg.shellCmd
          : termCfg.shellMode === "native" ? (os.userInfo().shell || process.env.SHELL || "/bin/sh")
            : (process.env.SHELL || "/bin/bash");
        proc = spawn("script", ["-qec", shell, "/dev/null"], { stdio: ["pipe", "pipe", "pipe"], detached: true, cwd: homeCwd });
      } else {
        if (termCfg.shellMode === "custom") {
          proc = spawn("/bin/sh", ["-c", "exec " + termCfg.shellCmd], { stdio: ["pipe", "pipe", "pipe"], detached: true, cwd: homeCwd });
        } else {
          const shell = termCfg.shellMode === "native" ? (os.userInfo().shell || process.env.SHELL || "/bin/sh") : (process.env.SHELL || "/bin/bash");
          proc = spawn(shell, ["-i"], { stdio: ["pipe", "pipe", "pipe"], detached: true, cwd: homeCwd });
        }
      }
    } catch (e) {
      this.send({ type: "term_error", sessionId, error: "failed to spawn shell: " + String(e) });
      return;
    }
    const sess = { proc, pending: "", decoder: new StringDecoder("utf8"), flushTimer: null };
    this.sessions.set(sessionId, sess);
    const onData = (buf) => {
      sess.pending += sess.decoder.write(buf);
      if (!sess.flushTimer) {
        sess.flushTimer = setTimeout(() => {
          sess.flushTimer = null;
          if (sess.pending) { this.send({ type: "term_output", sessionId, data: sess.pending }); sess.pending = ""; }
        }, 50);
        if (sess.flushTimer.unref) sess.flushTimer.unref();
      }
    };
    proc.stdout.on("data", onData);
    if (proc.stderr) proc.stderr.on("data", onData);
    proc.on("error", (e) => {
      if (this.sessions.get(sessionId) === sess) {
        this.sessions.delete(sessionId);
        this.send({ type: "term_error", sessionId, error: "shell process error: " + String(e) });
      }
    });
    proc.on("close", () => {
      if (sess.flushTimer) { clearTimeout(sess.flushTimer); sess.flushTimer = null; }
      if (sess.pending) { this.send({ type: "term_output", sessionId, data: sess.pending }); sess.pending = ""; }
      if (this.sessions.get(sessionId) === sess) {
        this.sessions.delete(sessionId);
        this.send({ type: "term_close", sessionId });
      }
    });
    await runTermStartup(termCfg.startupCmds, (data) => sess.proc.stdin.write(data));
    if (this.sessions.get(sessionId) === sess) this.send({ type: "term_opened", sessionId });
  }
  input({ sessionId, data }) {
    const sess = this.sessions.get(sessionId);
    if (!sess) {
      // Unknown session (adapter restarted): surface an error so the page
      // re-opens instead of typing into the void.
      if (sessionId) this.send({ type: "term_error", sessionId, error: "terminal session unknown to adapter" });
      return;
    }
    try { sess.proc.stdin.write(String(data ?? "")); } catch {}
  }
  close({ sessionId }) {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    this.sessions.delete(sessionId);
    if (sess.flushTimer) clearTimeout(sess.flushTimer);
    killTree(sess.proc);
  }
  shutdown() { for (const sid of [...this.sessions.keys()]) this.close({ sessionId: sid }); }
}

// ---------- file receiving (this peer is a target) ----------
export class FileReceiver {
  constructor(send, { filesDir }) {
    this.send = send;
    this.filesDir = filesDir;
    this.states = new Map(); // transferId -> state
    this.reservedDestinations = new Set();
  }
  _removePartial(st) {
    const cleanup = () => {
      try { fs.unlinkSync(st.temp); }
      catch (error) { if (error.code !== "ENOENT") return; }
      this.reservedDestinations.delete(st.dest);
    };
    st.ws.once("close", cleanup);
    try { st.ws.destroy(); } catch {}
    cleanup();
  }
  _fail(transferId, error) {
    const st = this.states.get(transferId);
    if (st) {
      this.states.delete(transferId);
      st.aborted = true;
      this._removePartial(st);
    }
    this.send({ type: "file_error", transferId, error });
  }
  handleBegin({ transferId, name, size }) {
    if (!transferId) return;
    if (!Number.isInteger(size) || size < 0) { this.send({ type: "file_error", transferId, error: "invalid file size" }); return; }
    if (size > MAX_FILE_BYTES) { this.send({ type: "file_error", transferId, error: "file size exceeds the supported safe integer range" }); return; }
    try { fs.mkdirSync(this.filesDir, { recursive: true }); } catch (e) {
      this.send({ type: "file_error", transferId, error: "cannot create files dir: " + String(e) }); return;
    }
    const dest = uniqueDestPath(this.filesDir, name, this.reservedDestinations);
    this.reservedDestinations.add(dest);
    const temp = dest + ".meshpart-" + crypto.randomBytes(8).toString("hex");
    const ws = fs.createWriteStream(temp, { flags: "wx" });
    const st = {
      dest, temp, size, received: 0, nextSeq: 0, buffered: new Map(),
      hash: crypto.createHash("sha256"), ws, ended: false, aborted: false, chunkChain: Promise.resolve(),
    };
    this.states.set(transferId, st);
    ws.on("error", (e) => this._fail(transferId, "write failed: " + String(e)));
    this.send({ type: "file_ready", transferId });
  }
  async _drain(transferId, st) {
    let advanced = false;
    while (this.states.get(transferId) === st && !st.aborted && st.buffered.has(st.nextSeq)) {
      const seq = st.nextSeq;
      const chunk = st.buffered.get(seq);
      st.buffered.delete(seq);
      if (st.received + chunk.length > st.size) throw new Error("received more bytes than the declared file size");
      st.hash.update(chunk);
      st.received += chunk.length;
      st.nextSeq++;
      advanced = true;
      if (!st.ws.write(chunk)) {
        await new Promise((resolve, reject) => {
          const cleanup = () => {
            st.ws.removeListener("drain", onDrain);
            st.ws.removeListener("error", onError);
            st.ws.removeListener("close", onClose);
          };
          const onDrain = () => { cleanup(); resolve(); };
          const onError = (error) => { cleanup(); reject(error); };
          const onClose = () => { cleanup(); reject(new Error("file write stream closed before drain")); };
          st.ws.once("drain", onDrain);
          st.ws.once("error", onError);
          st.ws.once("close", onClose);
          if (st.ws.destroyed) onClose();
        });
      }
      if (this.states.get(transferId) !== st || st.aborted) return;
    }
    if (advanced && this.states.get(transferId) === st && !st.aborted) {
      this.send({ type: "file_ack", transferId, seq: st.nextSeq - 1, bytes: st.received });
    }
  }
  handleChunk({ transferId, seq, data }) {
    const st = this.states.get(transferId);
    if (!st || st.ended) return;
    if (!Number.isInteger(seq) || typeof data !== "string") return;
    const buf = Buffer.from(data, "base64");
    if (buf.length > FILE_CHUNK_BYTES) { this._fail(transferId, "chunk too large"); return; }
    if (seq < st.nextSeq) { // duplicate — re-ack and move on
      this.send({ type: "file_ack", transferId, seq: st.nextSeq - 1, bytes: st.received });
      return;
    }
    if (seq >= st.nextSeq + FILE_WINDOW + 1) { this._fail(transferId, "chunk sequence gap too large"); return; }
    if (!st.buffered.has(seq)) st.buffered.set(seq, buf);
    st.chunkChain = st.chunkChain.then(() => this._drain(transferId, st)).catch((error) => {
      if (this.states.get(transferId) === st) this._fail(transferId, "write failed: " + String((error && error.message) || error));
    });
    return st.chunkChain;
  }
  handleEnd({ transferId, sha256 }) {
    const st = this.states.get(transferId);
    if (!st) return;
    if (st.finalizePromise) return st.finalizePromise;
    st.ended = true;
    st.finalizePromise = (async () => {
      await st.chunkChain;
      if (this.states.get(transferId) !== st || st.aborted) return;
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        st.ws.once("error", onError);
        st.ws.end(() => {
          st.ws.removeListener("error", onError);
          resolve();
        });
      });
      if (this.states.get(transferId) !== st || st.aborted) return;
      this.states.delete(transferId);
      if (st.received !== st.size) {
        try { fs.unlinkSync(st.temp); } catch {}
        this.reservedDestinations.delete(st.dest);
        this.send({ type: "file_error", transferId, error: `size mismatch: expected ${st.size} bytes, got ${st.received}` });
        return;
      }
      const digest = st.hash.digest("hex");
      if (sha256 && digest !== sha256) {
        try { fs.unlinkSync(st.temp); } catch {}
        this.reservedDestinations.delete(st.dest);
        this.send({ type: "file_error", transferId, error: "sha256 mismatch" });
        return;
      }
      try { fs.renameSync(st.temp, st.dest); }
      catch (e) {
        try { fs.unlinkSync(st.temp); } catch {}
        this.reservedDestinations.delete(st.dest);
        this.send({ type: "file_error", transferId, error: "cannot finalize file: " + String(e) });
        return;
      }
      this.reservedDestinations.delete(st.dest);
      // Report the absolute landed path so the router/page can tell
      // the sender (and the receiving agent) exactly where the file is.
      this.send({ type: "file_done", transferId, path: st.dest });
    })().catch((error) => {
      if (this.states.get(transferId) === st) this._fail(transferId, "write failed: " + String((error && error.message) || error));
    });
    return st.finalizePromise;
  }
  handleAbort({ transferId }) {
    const st = this.states.get(transferId);
    if (!st) return;
    this.states.delete(transferId);
    st.aborted = true;
    this._removePartial(st);
  }
  shutdown() { for (const tid of [...this.states.keys()]) this.handleAbort({ transferId: tid }); }
}

// ---------- file sending (this peer is the source) ----------
export class FileSender {
  constructor(send, { filesDir }) {
    this.send = send;
    this.filesDir = filesDir;
    this.jobs = new Map(); // transferId -> job
  }
  async pull({ transferId, path: rel }) {
    if (!transferId || this.jobs.has(transferId)) return;
    const job = { transferId, acked: new Map(), active: new Set(), waiters: [], aborted: false, pumping: false };
    this.jobs.set(transferId, job);
    let full;
    try {
      const base = path.resolve(this.filesDir);
      if (path.isAbsolute(rel) || /^[a-zA-Z]:[\\/]/.test(rel) || rel.startsWith("\\\\")) {
        full = path.resolve(rel);
        const relative = path.relative(base, full);
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
          throw new Error("path escapes sandbox: " + rel);
        }
      } else full = resolveSandboxPath(rel, base);
    }
    catch (e) { this.jobs.delete(transferId); this.send({ type: "file_error", transferId, error: e.message }); return; }
    let st;
    try { st = await fs.promises.stat(full); }
    catch { this.jobs.delete(transferId); this.send({ type: "file_error", transferId, error: "file not found in sandbox: " + rel }); return; }
    if (!st.isFile()) { this.jobs.delete(transferId); this.send({ type: "file_error", transferId, error: "not a file: " + rel }); return; }
    if (st.size > MAX_FILE_BYTES) { this.jobs.delete(transferId); this.send({ type: "file_error", transferId, error: "file size exceeds the supported safe integer range" }); return; }
    job.full = full;
    job.size = st.size;
    this.send({ type: "file_meta", transferId, name: path.basename(full), size: st.size });
  }
  handleStart({ transferId, targets }) {
    const job = this.jobs.get(transferId);
    if (!job || job.pumping) return;
    job.active = new Set(targets || []);
    for (const t of job.active) if (!job.acked.has(t)) job.acked.set(t, -1);
    job.pumping = true;
    this._pump(job).catch((e) => {
      if (!job.aborted) this.send({ type: "file_error", transferId, error: "read failed: " + String(e) });
      this.jobs.delete(transferId);
    });
  }
  handleAck({ transferId, peerId, seq }) {
    const job = this.jobs.get(transferId);
    if (!job) return;
    if (Number.isInteger(seq)) job.acked.set(peerId, Math.max(job.acked.get(peerId) ?? -1, seq));
    this._wake(job);
  }
  handleTargetStatus({ transferId, peerId, status }) {
    const job = this.jobs.get(transferId);
    if (!job) return;
    if (status === "done" || status === "error" || status === "skipped") {
      job.active.delete(peerId);
      job.acked.delete(peerId);
      this._wake(job);
    }
  }
  handleAbort({ transferId }) {
    const job = this.jobs.get(transferId);
    if (!job) return;
    job.aborted = true;
    this._wake(job);
    this.jobs.delete(transferId);
  }
  _wake(job) { const w = job.waiters.splice(0); for (const r of w) r(); }
  _wait(job) { return new Promise((r) => job.waiters.push(r)); }
  async _gate(job, seq) {
    // A chunk may be sent only when every still-active receiver has acked
    // at least seq - FILE_WINDOW. Receivers that error/drop are removed by
    // handleTargetStatus, so a dead target never stalls the rest.
    while (!job.aborted && job.active.size) {
      let blocked = false;
      for (const t of job.active) { if (seq > (job.acked.get(t) ?? -1) + FILE_WINDOW) { blocked = true; break; } }
      if (!blocked) return true;
      await this._wait(job);
    }
    return !job.aborted && job.active.size > 0;
  }
  async _pump(job) {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(job.full, { highWaterMark: FILE_CHUNK_BYTES });
    let seq = 0;
    for await (const chunk of stream) {
      if (job.aborted || !job.active.size) { stream.destroy(); return; }
      if (!(await this._gate(job, seq))) { stream.destroy(); return; }
      hash.update(chunk);
      this.send({ type: "file_chunk", transferId: job.transferId, seq, data: chunk.toString("base64") });
      seq++;
    }
    if (job.aborted || !job.active.size) return;
    this.send({ type: "file_end", transferId: job.transferId, sha256: hash.digest("hex") });
    this.jobs.delete(job.transferId);
  }
  shutdown() { for (const job of this.jobs.values()) { job.aborted = true; this._wake(job); } this.jobs.clear(); }
}

// ---------- adapter core: protocol dispatch (WS plumbing lives in main) ----------
export function createAdapterCore({ send, config = {} }) {
  const {
    allowExec = false, filesDir = defaultFilesDir(),
    paseoBin = "paseo", paseoHostUrl = "", defaultProvider = "",
    execTimeoutMs = 120000, daemonAddr = "", sdkFactory = null,
    reconcileMs = 15000, reconcileGraceMs = 20000,
  } = config;
  const cfg = { paseoBin, paseoHostUrl, defaultProvider, execTimeoutMs };
  const paseo = makePaseo({ paseoBin, paseoHostUrl });
  const watch = new DispatchWatch({ run: paseo, send, intervalMs: reconcileMs, graceMs: reconcileGraceMs });

  async function handleDispatch(msg) {
    send({ type: "status", taskId: msg.taskId, status: "running" });
    const args = ["run", "--json", "--no-wait"];
    const provider = msg.provider || cfg.defaultProvider;
    if (provider) args.push("--provider", provider);
    args.push(msg.prompt);
    const started = await paseo(args);
    if (started.code !== 0) {
      send({ type: "result", taskId: msg.taskId, status: "failed", error: (started.err || started.out || "paseo run failed").slice(0, 2000) });
      return;
    }
    const agentId = extractAgentId(started.out);
    if (!agentId) {
      send({ type: "result", taskId: msg.taskId, status: "failed", error: "could not parse agent id from paseo run output" });
      return;
    }
    const entry = watch.track(msg.taskId, agentId);
    const waited = await paseo(["wait", agentId], { timeoutMs: 60 * 60 * 1000 });
    const logs = await paseo(["logs", agentId]);
    const result = (logs.out || "").slice(-8000);
    if (waited.code !== 0) {
      entry.settle({ status: "failed", agentId, result, error: (waited.err || "agent run failed").slice(0, 2000) });
    } else {
      entry.settle({ status: "done", agentId, result: result || "(no output)" });
    }
  }
  const execProcs = new Map(); // taskId -> child proc of a running /exec
  async function handleExec(msg) {
    if (!allowExec) {
      send({ type: "result", taskId: msg.taskId, status: "failed", error: "exec disabled on this peer: adapter ALLOW_EXEC is not 1 — shell execution refused (start the adapter with ALLOW_EXEC=1 to enable /exec)" });
      return;
    }
    send({ type: "status", taskId: msg.taskId, status: "running" });
    const shell = process.platform === "win32" ? ["cmd.exe", "/c", msg.command] : ["/bin/sh", "-c", msg.command];
    const r = await runCmd(shell[0], shell.slice(1), { timeoutMs: Number(cfg.execTimeoutMs), onSpawn: (p) => execProcs.set(msg.taskId, p) });
    execProcs.delete(msg.taskId);
    const out = (r.out + (r.err ? "\n[stderr]\n" + r.err : "")).slice(-8000);
    send({ type: "result", taskId: msg.taskId, status: r.code === 0 ? "done" : "failed", result: out, error: r.code === 0 ? undefined : `exit code ${r.code}` });
  }
  // Room-forwarded user cancel: dispatch tasks stop via the watch
  // (daemon-side agent stop); exec tasks die with their child tree.
  async function handleCancel(msg) {
    if (!msg.taskId) return;
    await watch.cancel(msg.taskId).catch(() => {});
    const proc = execProcs.get(msg.taskId);
    if (proc) killTree(proc);
  }

  const terms = new TermManager(send, { allowExec });
  const receiver = new FileReceiver(send, { filesDir });
  const sender = new FileSender(send, { filesDir });
  // File-manager RPC against the LOCAL daemon. Lazy: the SDK client is only
  // constructed on the first fs_req. Connection: the pairing URL when the
  // adapter is bound to a remote host, else the local daemon address.
  const fsHandler = createFsHandler({
    send,
    shellKind: process.platform === "win32" ? "win" : "posix",
    sdkFactory: sdkFactory || makeDefaultSdkFactory(
      paseoHostUrl || daemonAddr || process.env.PASEO_DAEMON_ADDR || "127.0.0.1:6767"),
    resolveHome: async () => os.homedir(),
  });

  async function handleMessage(msg) {
    if (!msg || typeof msg.type !== "string") return;
    switch (msg.type) {
      case "dispatch": await handleDispatch(msg).catch((e) => { if (!watch.wasSettled(msg.taskId)) send({ type: "result", taskId: msg.taskId, status: "failed", error: String(e) }); }); break;
      case "cancel": await handleCancel(msg).catch(() => {}); break;
      case "exec": await handleExec(msg).catch((e) => send({ type: "result", taskId: msg.taskId, status: "failed", error: String(e) })); break;
      case "term_open": await terms.open(msg).catch((e) => send({ type: "term_error", sessionId: msg.sessionId, error: String((e && e.message) || e) })); break;
      case "term_input": terms.input(msg); break;
      case "term_close": terms.close(msg); break;
      case "file_begin": receiver.handleBegin(msg); break;
      // file_chunk / file_end are only ever sent to receivers by the Router
      case "file_chunk": await receiver.handleChunk(msg); break;
      case "file_end": await receiver.handleEnd(msg); break;
      case "file_pull": await sender.pull(msg); break;
      case "file_start": sender.handleStart(msg); break;
      case "file_ack": sender.handleAck(msg); break;
      case "file_target_status": sender.handleTargetStatus(msg); break;
      case "file_abort":
        if (receiver.states.has(msg.transferId)) receiver.handleAbort(msg);
        sender.handleAbort(msg);
        break;
      case "file_error":
        // relayed source/receiver failure: drop any half-received file
        if (receiver.states.has(msg.transferId)) receiver.handleAbort(msg);
        break;
      case "fs_req": await fsHandler.handleFsReq(msg); break;
    }
  }
  function shutdown() {
    watch.shutdown();
    terms.shutdown();
    receiver.shutdown();
    sender.shutdown();
    fsHandler.shutdown();
  }
  return { handleMessage, shutdown, terms, receiver, sender, fs: fsHandler, watch };
}

// ---------- bridge helpers: remote terminals via the paseo CLI ----------
function parseTerminalId(out) {
  const s = String(out ?? "");
  try {
    const j = JSON.parse(s);
    const v = j.id || j.terminalId || (j.terminal && j.terminal.id);
    if (v) return v;
  } catch {}
  const m = s.match(/"id"\s*:\s*"([^"]+)"/);
  if (m) return m[1];
  const line = s.split(/\r?\n/).map((x) => x.trim()).find(Boolean);
  return line || null;
}
function terminalCaptureText(cap) {
  const out = cap?.out ?? "";
  if (typeof out === "string" && out.trim().startsWith("{")) {
    try {
      const j = JSON.parse(out);
      if (typeof j.output === "string") return j.output;
      if (typeof j.text === "string") return j.text;
      if (typeof j.capture === "string") return j.capture;
    } catch {}
  }
  return String(out ?? "");
}
// Translate web-terminal input bytes into `terminal send-keys` arguments:
// text segments are typed literally, each CR/LF boundary becomes an "Enter"
// key (CRLF counts once), empty text segments are skipped, and other control
// bytes ride along inside the text segments untouched (best effort).
function termDataToKeys(data) {
  const s = String(data ?? "");
  if (!s) return [];
  const parts = s.split(/\r\n|\r|\n/);
  const args = [];
  parts.forEach((part, i) => {
    if (part) args.push(part);
    if (i < parts.length - 1) args.push("Enter");
  });
  return args;
}
// Best-effort cleanup of a captured exec screen: keep only the lines between
// the echoed command and the marker line, and strip shell-prompt residue.
function extractExecOutput(captureText, command, taskId) {
  const lines = String(captureText || "").split(/\r?\n/);
  const markerRe = new RegExp(`__MESH_EXEC_DONE_${escapeRegExp(String(taskId))}_\\d+`);
  const markerIdx = lines.findIndex((l) => markerRe.test(l));
  const firstCmdLine = String(command || "").split(/\r?\n/)[0];
  const cmdIdx = firstCmdLine ? lines.findIndex((l) => l.includes(firstCmdLine)) : -1;
  const start = cmdIdx >= 0 ? cmdIdx + 1 : 0;
  const end = markerIdx >= 0 ? markerIdx : lines.length;
  const promptOnly = [
    /^\s*PS\s+[^>]*>\s*$/,
    /^\s*\S+@\S+:[^\n]*[$#]\s*$/,
    /^\s*[A-Za-z]:\\[^\n]*>\s*$/,
    /^\s*[$#>]\s*$/,
  ];
  const out = [];
  for (const raw of lines.slice(start, end)) {
    if (raw.includes("__MESH_EXEC_DONE_")) continue; // marker echo line
    if (promptOnly.some((re) => re.test(raw))) continue;
    let line = raw;
    line = line.replace(/^PS\s+[^>]*>\s?/, "");
    line = line.replace(/^\S+@\S+:[^\n$#]*[$#]\s?/, "");
    out.push(line);
  }
  while (out.length && out[0].trim() === "") out.shift();
  while (out.length && out[out.length - 1].trim() === "") out.pop();
  return out.join("\n");
}

// ---------- bridge core: serve a REMOTE peer through its daemon connection ----------
// Same protocol surface as the local core, but dispatch/exec/terminals run
// through the peer's own Paseo daemon (paseo CLI bound with --host <its
// pairing connection>) and files/fs go through a DaemonClient on that same
// connection. `send` is pre-wrapped by main to stamp forPeer=<serverId>;
// this core never adds forPeer itself and never logs the connection.
export function createBridgeCore({ send, config = {} }) {
  const {
    peerId = "", connection = "", paseoBin = "paseo",
    cwd = "/", shellKind = "posix", allowExec = false, defaultProvider = "",
    execTimeoutMs = 120000, paseoRun = null, sdkFactory = null,
    reconcileMs = 15000, reconcileGraceMs = 20000,
    // Web terminals (term_open) start in the peer's HOME directory, not the
    // dispatch working directory: an explicit termCwd pins it; otherwise it
    // is resolved once on the machine (see resolveTermCwd). Dispatch and
    // exec keep using `cwd` above — the two are deliberately separate.
    termCwd = "",
    // Fired once when the terminal home finishes resolving (pin or probe),
    // so main can re-announce this peer's fs meta with the real home.
    onFsMeta = null,
  } = config;
  const timeoutMs = Number(execTimeoutMs) || 120000;
  const run = paseoRun || makePaseo({ paseoBin, paseoHostUrl: connection });
  const watch = new DispatchWatch({ run, send, intervalMs: reconcileMs, graceMs: reconcileGraceMs });
  const sdkLazy = createSdkLazy(sdkFactory || makeDefaultSdkFactory(connection));
  const getSdk = () => sdkLazy.getSdk();
  const fsHandler = createFsHandler({ send, shellKind, sdkLazy, resolveHome: () => resolveTermCwd() });

  let termCwdCache = termCwd || null;
  let termCwdPromise = null;
  // Resolve the peer's home ON THE MACHINE via a throwaway SDK probe
  // terminal: echo %USERPROFILE% (win) / $HOME (posix) and read the
  // capture. The marker regex requires the resolved absolute path right
  // after the marker, so the echoed command line itself (which carries
  // the unexpanded variable) can never match. Runs in the background
  // from core creation so it is normally long finished before the first
  // terminal opens; any failure falls back to the dispatch cwd.
  function resolveTermCwd() {
    if (termCwdCache) return Promise.resolve(termCwdCache);
    if (termCwdPromise) return termCwdPromise;
    termCwdPromise = (async () => {
      try {
        const client = await getSdk();
        if (client && typeof client.createTerminal === "function" && typeof client.captureTerminal === "function") {
          const res = await client.createTerminal(cwd, "mesh-probe", undefined, {});
          const term = res && typeof res === "object" && res.terminal && typeof res.terminal === "object" ? res.terminal : res;
          const probeId = term && term.id;
          if (probeId) {
            const probe = shellKind === "win" ? "echo __MESH_HOME__%USERPROFILE%\r" : "echo __MESH_HOME__$HOME\n";
            try { client.sendTerminalInput(probeId, { type: "input", data: probe }); } catch {}
            const re = shellKind === "win" ? /__MESH_HOME__([A-Za-z]:\\[^\r\n]+)/ : /__MESH_HOME__(\/[^\r\n]+)/;
            for (let i = 0; i < 16 && !termCwdCache; i++) {
              await sleep(400);
              try {
                const cap = await client.captureTerminal(probeId, { stripAnsi: true });
                const text = cap && Array.isArray(cap.lines) ? cap.lines.join("\n") : "";
                const m = re.exec(text);
                if (m) termCwdCache = m[1].trim();
              } catch {}
            }
            try { await client.killTerminal(probeId); } catch {}
          }
        }
      } catch {}
      if (!termCwdCache) termCwdCache = cwd;
      if (!fsMetaNotified) {
        fsMetaNotified = true;
        try { if (typeof onFsMeta === "function") onFsMeta(); } catch {}
      }
      return termCwdCache;
    })();
    return termCwdPromise;
  }
  let fsMetaNotified = false;
  // This peer's filesystem meta as resolved HERE (the values the hello
  // announces; the router/page must never hardcode them): home is the
  // resolved terminal home ("" until the pin/probe lands), transferRoot
  // is the dispatch cwd — the directory chat attachments and peer
  // transfers actually land in (see handleFileEnd).
  function fsMeta() {
    return {
      home: termCwdCache || "",
      sep: shellKind === "win" ? "\\" : "/",
      transferRoot: cwd,
    };
  }
  if (!termCwd) resolveTermCwd().catch(() => {});
  // An explicit cwd on term_open ("open terminal here" from the file
  // manager) wins over the home default for that one session. Otherwise
  // the resolved home; if the background probe is still running, give it
  // a short bounded chance before falling back to the dispatch cwd.
  async function termCwdFor(msg) {
    if (msg && typeof msg.cwd === "string" && msg.cwd) return msg.cwd;
    if (termCwdCache) return termCwdCache;
    const winner = await Promise.race([resolveTermCwd(), sleep(6000).then(() => null)]);
    return winner || termCwdCache || cwd;
  }

  // ----- dispatch: identical flow to the local core, via the remote daemon -----
  async function handleDispatch(msg) {
    send({ type: "status", taskId: msg.taskId, status: "running" });
    const args = ["run", "--json", "--no-wait"];
    const provider = msg.provider || defaultProvider;
    if (provider) args.push("--provider", provider);
    // The remote daemon resolves the run's workspace from --cwd; without it
    // the CLI passes THIS process's cwd, which does not exist on the peer.
    if (cwd) args.push("--cwd", cwd);
    args.push(msg.prompt);
    const started = await run(args);
    if (started.code !== 0) {
      send({ type: "result", taskId: msg.taskId, status: "failed", error: (started.err || started.out || "paseo run failed").slice(0, 2000) });
      return;
    }
    const agentId = extractAgentId(started.out);
    if (!agentId) {
      send({ type: "result", taskId: msg.taskId, status: "failed", error: "could not parse agent id from paseo run output" });
      return;
    }
    const entry = watch.track(msg.taskId, agentId);
    const waited = await run(["wait", agentId], { timeoutMs: 60 * 60 * 1000 });
    const logs = await run(["logs", agentId]);
    const result = (logs.out || "").slice(-8000);
    if (waited.code !== 0) {
      entry.settle({ status: "failed", agentId, result, error: (waited.err || "agent run failed").slice(0, 2000) });
    } else {
      entry.settle({ status: "done", agentId, result: result || "(no output)" });
    }
  }

  // ----- exec: one-shot remote terminal + done-marker polling -----
  async function handleExec(msg) {
    if (!allowExec) {
      send({ type: "result", taskId: msg.taskId, status: "failed", error: "exec disabled on this peer: adapter ALLOW_EXEC is not 1 — shell execution refused (start the adapter with ALLOW_EXEC=1 to enable /exec)" });
      return;
    }
    send({ type: "status", taskId: msg.taskId, status: "running" });
    const taskId = msg.taskId;
    const command = String(msg.command ?? "");
    let terminalId = null;
    // Cancel registry: handleCancel flips `cancelled` and kills the
    // remote terminal; the poll loop below notices within one cycle.
    const job = { terminalId: null, cancelled: false };
    execJobs.set(taskId, job);
    try {
      const created = await run(["terminal", "create", "--cwd", cwd, "--json"]);
      if (created.code !== 0) {
        send({ type: "result", taskId, status: "failed", error: ((created.err || created.out || "failed to create remote terminal")).slice(0, 2000) });
        return;
      }
      terminalId = parseTerminalId(created.out);
      job.terminalId = terminalId;
      if (!terminalId) {
        send({ type: "result", taskId, status: "failed", error: "could not parse terminal id from paseo terminal create output" });
        return;
      }
      const markerCmd = shellKind === "win"
        ? `echo __MESH_EXEC_DONE_${taskId}_%ERRORLEVEL%`
        : `echo __MESH_EXEC_DONE_${taskId}_$?`;
      const keys = await run(["terminal", "send-keys", terminalId, command, "Enter", markerCmd, "Enter"]);
      if (keys && keys.code !== 0) {
        throw new Error((keys.err || keys.out || "terminal send-keys failed").slice(0, 2000));
      }
      const markerRe = new RegExp(`__MESH_EXEC_DONE_${escapeRegExp(String(taskId))}_(\\d+)`);
      const deadline = Date.now() + timeoutMs;
      let captureText = "";
      let exitCode = null;
      while (true) {
        if (job.cancelled) break;
        const cap = await run(["terminal", "capture", terminalId]).catch(() => null);
        if (cap) captureText = terminalCaptureText(cap);
        const m = captureText.match(markerRe);
        if (m) { exitCode = parseInt(m[1], 10); break; }
        if (Date.now() >= deadline) break;
        await sleep(400);
      }
      try { await run(["terminal", "kill", terminalId]); } catch {}
      terminalId = null;
      if (job.cancelled) {
        send({ type: "result", taskId, status: "failed", error: "cancelled by user" });
        return;
      }
      if (exitCode === null) {
        send({ type: "result", taskId, status: "failed", error: `exec timed out after ${timeoutMs}ms waiting for remote command to finish` });
        return;
      }
      const output = extractExecOutput(captureText, command, taskId).slice(-8000);
      if (exitCode === 0) {
        send({ type: "result", taskId, status: "done", result: output });
      } else {
        send({ type: "result", taskId, status: "failed", result: output, error: `exit code ${exitCode}` });
      }
    } catch (e) {
      if (terminalId) { try { await run(["terminal", "kill", terminalId]); } catch {} }
      send({ type: "result", taskId, status: "failed", error: String((e && e.message) || e).slice(0, 2000) });
    } finally {
      execJobs.delete(taskId);
    }
  }
  const execJobs = new Map(); // taskId -> { terminalId, cancelled } for /exec
  // Room-forwarded user cancel: dispatch stops via the watch (daemon
  // agent stop); exec stops by killing its remote terminal (the shell
  // and the command running in it die with the terminal).
  async function handleCancel(msg) {
    if (!msg.taskId) return;
    await watch.cancel(msg.taskId).catch(() => {});
    const job = execJobs.get(msg.taskId);
    if (job) {
      job.cancelled = true;
      if (job.terminalId) { try { await run(["terminal", "kill", job.terminalId]); } catch {} }
    }
  }

  // ----- web terminals over remote daemon terminals -----
  // Primary path: SDK terminal STREAMING — createTerminal + observeTerminal
  // (replay snapshot, then live output events) + sendTerminalInput for raw
  // input/resize. Liveness comes from a slow captureTerminal poll: an exited
  // shell captures 0 lines (2 consecutive empties = exited -> term_close);
  // 3 consecutive capture failures = broken stream -> term_error AND the
  // lazy SDK client is reset (its factory runs with reconnect disabled, so
  // the next op must reconnect fresh). Fallback: daemons whose client
  // exposes no terminal methods keep the legacy CLI create + 350ms
  // capture-polling path (termOpenCli).
  const termSessions = new Map(); // sessionId -> sess (stream or cli shape)
  const termLiveMs = Number(config.termLiveMs) > 0 ? Number(config.termLiveMs) : 5000;

  function termCleanup(sess) {
    sess.dead = true;
    if (sess.liveTimer) { clearInterval(sess.liveTimer); sess.liveTimer = null; }
    if (sess.timer) { clearInterval(sess.timer); sess.timer = null; }
    if (sess.sub) {
      try { const r = sess.sub.release(); if (r && typeof r.catch === "function") r.catch(() => {}); } catch {}
      sess.sub = null;
    }
  }
  async function termOpen(msg) {
    const { sessionId } = msg;
    if (!sessionId) return;
    if (!allowExec) {
      send({ type: "term_error", sessionId, error: "terminal disabled on this peer: adapter ALLOW_EXEC is not 1 — shell access refused (start the adapter with ALLOW_EXEC=1 to enable terminal)" });
      return;
    }
    // Replace semantics: re-opening the same session id (the page's
    // auto-reconnect after an error) supersedes the previous terminal.
    if (termSessions.has(sessionId)) await termClose({ sessionId });
    let client = null;
    try { client = await getSdk(); } catch { client = null; }
    if (client && typeof client.createTerminal === "function" && typeof client.observeTerminal === "function") {
      await termOpenStream(msg, client);
    } else {
      await termOpenCli(msg);
    }
  }
  // A replay snapshot is written for a terminal emulator that starts
  // EMPTY: it carries absolute cursor positioning and clear-screen codes.
  // When the page re-attaches after a reconnect it appends the snapshot
  // below the preserved scrollback, where those codes would home the
  // cursor into the old content and garble the view. Strip screen-control
  // sequences from replay data so it prints as plain lines in order; live
  // output is forwarded untouched.
  function sanitizeReplayText(text) {
    return String(text)
      .replace(/\x1b\[\?(?:1049|1047|47)[hl]/g, "")
      .replace(/\x1b\[[0-9;?]*[HJfK]/g, "");
  }
  // The daemon only spawns terminals inside a REGISTERED workspace —
  // createTerminal(home) returns { terminal: null, error: "workspaceId is
  // required" } (measured live on @a). So: create at the wanted directory
  // when the daemon accepts it; otherwise create at the dispatch cwd (the
  // known workspace) and cd to the target as the first input, sent BEFORE
  // term_opened so the shell processes it ahead of any user keystroke.
  function cdCommand(target) {
    const safe = String(target).replace(/"/g, "");
    return shellKind === "win" ? 'cd /d "' + safe + '"\r' : 'cd "' + safe + '"\n';
  }
  async function createTermAt(client, wantCwd, opts) {
    const attempt = async (cwd) => {
      try {
        const res = await client.createTerminal(cwd, "mesh-web", undefined, opts);
        const term = res && typeof res === "object" && res.terminal && typeof res.terminal === "object" ? res.terminal : res;
        return term && term.id ? term.id : null;
      } catch { return null; }
    };
    const direct = await attempt(wantCwd);
    if (direct) return { id: direct, cdTo: null };
    if (wantCwd !== cwd) {
      const fallback = await attempt(cwd);
      if (fallback) return { id: fallback, cdTo: wantCwd };
    }
    throw new Error("createTerminal returned no terminal id");
  }
  async function termOpenStream(msg, client) {
    const { sessionId } = msg;
    const termCfg = normalizeTermCfg(msg.termCfg);
    let terminalId = null;
    let cdTo = null;
    try {
      const opts = {};
      if (Number.isInteger(msg.cols) && Number.isInteger(msg.rows)) opts.size = { cols: msg.cols, rows: msg.rows };
      if (termCfg.shellMode === "custom") opts.command = termCfg.shellCmd;
      const made = await createTermAt(client, await termCwdFor(msg), opts);
      terminalId = made.id; cdTo = made.cdTo;
    } catch (e) {
      send({ type: "term_error", sessionId, error: "failed to create remote terminal: " + String((e && e.message) || e) });
      return;
    }
    const sess = { mode: "stream", client, terminalId, sub: null, liveTimer: null, capFails: 0, emptyCount: 0, dead: false };
    termSessions.set(sessionId, sess);
    if (cdTo) {
      try { await client.sendTerminalInput(terminalId, { type: "input", data: cdCommand(cdTo) }); } catch {}
    }
    const decoder = new StringDecoder("utf8");
    const push = (bytes, isReplay) => {
      if (sess.dead || !bytes || !bytes.length) return;
      const s = decoder.write(Buffer.from(bytes));
      if (s) send({ type: "term_output", sessionId, data: isReplay ? sanitizeReplayText(s) : s });
    };
    try {
      sess.sub = client.observeTerminal(terminalId, (ev) => {
        if (!ev || sess.dead) return;
        if (ev.type === "output") push(ev.data);
        else if (ev.type === "replay" && ev.replay && ev.replay.type === "data") push(ev.replay.data, true);
      }, {});
      if (sess.sub && sess.sub.ready && typeof sess.sub.ready.then === "function") await sess.sub.ready;
    } catch (e) {
      termStreamFail(sessionId, sess, "terminal stream subscribe failed: " + String((e && e.message) || e));
      return;
    }
    if (sess.dead || termSessions.get(sessionId) !== sess) return;
    await runTermStartup(termCfg.startupCmds, (data) => client.sendTerminalInput(terminalId, { type: "input", data }));
    if (sess.dead || termSessions.get(sessionId) !== sess) return;
    send({ type: "term_opened", sessionId });
    const live = async () => {
      if (sess.dead || termSessions.get(sessionId) !== sess) return;
      try {
        const cap = await client.captureTerminal(terminalId, { stripAnsi: true });
        if (sess.dead || termSessions.get(sessionId) !== sess) return;
        sess.capFails = 0;
        const lines = cap && Array.isArray(cap.lines) ? cap.lines : null;
        if (lines && lines.length === 0) {
          sess.emptyCount++;
          if (sess.emptyCount >= 2) {
            termSessions.delete(sessionId);
            termCleanup(sess);
            try { await client.killTerminal(terminalId); } catch {}
            send({ type: "term_close", sessionId });
          }
        } else sess.emptyCount = 0;
      } catch (e) {
        sess.capFails++;
        if (sess.capFails >= 3) termStreamFail(sessionId, sess, "terminal stream liveness failed: " + String((e && e.message) || e));
      }
    };
    sess.liveTimer = setInterval(() => { live().catch(() => {}); }, termLiveMs);
    if (sess.liveTimer.unref) sess.liveTimer.unref();
  }
  function termStreamFail(sessionId, sess, why) {
    if (termSessions.get(sessionId) === sess) termSessions.delete(sessionId);
    const client = sess.client;
    termCleanup(sess);
    if (client && sess.terminalId && typeof client.killTerminal === "function") {
      try { const r = client.killTerminal(sess.terminalId); if (r && r.catch) r.catch(() => {}); } catch {}
    }
    try { sdkLazy.shutdown(); } catch {}
    send({ type: "term_error", sessionId, error: why });
  }
  async function termOpenCli(msg) {
    const { sessionId } = msg;
    const termCfg = normalizeTermCfg(msg.termCfg);
    let terminalId = null;
    let cdTo = null;
    try {
      const want = await termCwdFor(msg);
      const tryCreate = async (dir) => {
        const args = ["terminal", "create", "--cwd", dir];
        args.push("--json");
        const created = await run(args);
        if (created.code !== 0) return null;
        return parseTerminalId(created.out);
      };
      terminalId = await tryCreate(want);
      if (!terminalId && want !== cwd) { terminalId = await tryCreate(cwd); if (terminalId) cdTo = want; }
      if (!terminalId) throw new Error("could not create terminal (daemon accepts only registered workspace directories)");
    } catch (e) {
      send({ type: "term_error", sessionId, error: "failed to create remote terminal: " + String((e && e.message) || e) });
      return;
    }
    const sess = { mode: "cli", terminalId, timer: null, lastText: "", failCount: 0, dead: false };
    termSessions.set(sessionId, sess);
    if (cdTo) {
      try { await run(["terminal", "send-keys", terminalId, cdCommand(cdTo)]); } catch {}
    }
    if (termCfg.shellMode === "custom") {
      const shellCommand = process.platform === "win32" ? termCfg.shellCmd : "exec " + termCfg.shellCmd;
      const args = termDataToKeys(shellCommand + "\r");
      if (args.length) {
        try { await run(["terminal", "send-keys", terminalId, ...args]); } catch {}
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    await runTermStartup(termCfg.startupCmds, async (data) => {
      const args = termDataToKeys(data);
      if (args.length) await run(["terminal", "send-keys", terminalId, ...args]);
    });
    send({ type: "term_opened", sessionId });
    const poll = async () => {
      if (sess.dead || termSessions.get(sessionId) !== sess) return;
      try {
        const cap = await run(["terminal", "capture", terminalId]);
        if (!cap || cap.code !== 0) throw new Error((cap && (cap.err || cap.out)) || "capture failed");
        sess.failCount = 0;
        const cur = terminalCaptureText(cap);
        if (cur !== sess.lastText) {
          const delta = cur.startsWith(sess.lastText) ? cur.slice(sess.lastText.length) : cur;
          sess.lastText = cur;
          if (delta) send({ type: "term_output", sessionId, data: delta });
        }
      } catch (e) {
        sess.failCount++;
        if (sess.failCount >= 3) {
          termSessions.delete(sessionId);
          termCleanup(sess);
          send({ type: "term_error", sessionId, error: "remote terminal capture failed: " + String((e && e.message) || e) });
          try { await run(["terminal", "kill", terminalId]); } catch {}
        }
      }
    };
    sess.timer = setInterval(() => { poll().catch(() => {}); }, 350);
    if (sess.timer.unref) sess.timer.unref();
  }
  async function termInput(msg) {
    const sess = termSessions.get(msg.sessionId);
    if (!sess || sess.dead) {
      // Unknown session (adapter restarted, stream replaced): surface an
      // error so the page re-opens instead of typing into the void.
      if (msg.sessionId) send({ type: "term_error", sessionId: msg.sessionId, error: "terminal session unknown to adapter" });
      return;
    }
    if (sess.mode === "stream") {
      const client = sess.client;
      if (!client || typeof client.sendTerminalInput !== "function") return;
      if (msg.resize && Number.isInteger(msg.resize.cols) && Number.isInteger(msg.resize.rows)) {
        // Keep the daemon PTY the same size as the page's xterm — a size
        // mismatch garbles prompt redraws and full-screen apps.
        try { client.sendTerminalInput(sess.terminalId, { type: "resize", cols: msg.resize.cols, rows: msg.resize.rows }); } catch {}
      }
      if (typeof msg.data === "string" && msg.data) {
        try { client.sendTerminalInput(sess.terminalId, { type: "input", data: msg.data }); } catch {}
      }
      return;
    }
    const args = termDataToKeys(msg.data);
    if (!args.length) return;
    await run(["terminal", "send-keys", sess.terminalId, ...args]).catch(() => {});
  }
  async function termClose(msg) {
    const sess = termSessions.get(msg.sessionId);
    if (!sess) return;
    termSessions.delete(msg.sessionId);
    const client = sess.client;
    termCleanup(sess);
    if (sess.mode === "stream" && client && typeof client.killTerminal === "function") {
      try { await client.killTerminal(sess.terminalId); } catch {}
    } else if (sess.terminalId) {
      try { await run(["terminal", "kill", sess.terminalId]); } catch {}
    }
  }
  function termsShutdown() {
    for (const [sid, sess] of [...termSessions]) {
      termSessions.delete(sid);
      const client = sess.client;
      termCleanup(sess);
      if (sess.mode === "stream" && client && typeof client.killTerminal === "function") {
        try { const r = client.killTerminal(sess.terminalId); if (r && r.catch) r.catch(() => {}); } catch {}
      } else if (sess.terminalId) {
        run(["terminal", "kill", sess.terminalId]).catch(() => {});
      }
    }
  }

  // ----- file receiving via SDK (this peer is a target) -----
  const recvStates = new Map(); // transferId -> state
  const reservedDestinations = new Set();
  const pendingReceiveCancels = new Set();
  function removeStagedUpload(client, absPath) {
    if (!absPath) return Promise.resolve();
    const split = splitAbsPath(absPath, shellKind);
    return client.deleteFileEntry({ cwd: split.parent, path: split.base }).catch(() => {});
  }
  async function runFileMove(src, dst) {
    const created = await run(["terminal", "create", "--cwd", cwd, "--json"]);
    if (!created || created.code !== 0) throw new Error((created && (created.err || created.out)) || "failed to create remote terminal for file finalize");
    const terminalId = parseTerminalId(created.out);
    if (!terminalId) throw new Error("could not parse terminal id for file finalize");
    const taskId = "file_" + crypto.randomBytes(8).toString("hex");
    const marker = "__MESH_EXEC_DONE_" + taskId + "_";
    let keys;
    if (shellKind === "win") {
      const psq = (value) => "'" + String(value).replace(/'/g, "''") + "'";
      const command = "Move-Item -LiteralPath " + psq(src) + " -Destination " + psq(dst) + " -Force; if ($?) { echo " + marker + "0 } else { echo " + marker + "1 }";
      keys = await run(["terminal", "send-keys", terminalId, command, "Enter"]);
    } else {
      const command = "mv -f -- " + shellQuote(src) + " " + shellQuote(dst);
      keys = await run(["terminal", "send-keys", terminalId, command, "Enter", "echo " + marker + "$?", "Enter"]);
    }
    if (!keys || keys.code !== 0) {
      await run(["terminal", "kill", terminalId]).catch(() => {});
      throw new Error((keys && (keys.err || keys.out)) || "remote file move command failed");
    }
    const markerRe = new RegExp(escapeRegExp(marker) + "(\\d+)");
    const deadline = Date.now() + 30000;
    let exitCode = null;
    try {
      while (Date.now() < deadline) {
        const cap = await run(["terminal", "capture", terminalId]).catch(() => null);
        const match = cap && terminalCaptureText(cap).match(markerRe);
        if (match) { exitCode = Number(match[1]); break; }
        await sleep(100);
      }
    } finally {
      await run(["terminal", "kill", terminalId]).catch(() => {});
    }
    if (exitCode !== 0) throw new Error(exitCode === null ? "remote file move timed out" : "remote file move failed");
  }
  function cleanupReceivePartial(st) {
    if (st.cleanupPromise) return st.cleanupPromise;
    st.cleanupPromise = (async () => {
      st.queue.abort();
      const uploaded = await st.streamPromise.catch(() => null);
      if (uploaded && uploaded.path) await removeStagedUpload(st.client, uploaded.path);
      if (st.tempRel) await st.client.deleteFileEntry({ cwd, path: st.tempRel }).catch(() => {});
      reservedDestinations.delete(st.rel);
    })();
    return st.cleanupPromise;
  }
  function recvAbort(transferId) {
    const st = recvStates.get(transferId);
    if (!st) { pendingReceiveCancels.add(transferId); return; }
    recvStates.delete(transferId);
    st.aborted = true;
    st.queue.abort();
    if (st.finalizePromise) st.finalizePromise.then(() => cleanupReceivePartial(st), () => cleanupReceivePartial(st));
    else cleanupReceivePartial(st).catch(() => {});
  }
  function recvFail(transferId, error) {
    const st = recvStates.get(transferId);
    if (st) {
      recvStates.delete(transferId);
      st.aborted = true;
      cleanupReceivePartial(st).catch(() => {});
    }
    send({ type: "file_error", transferId, error });
  }
  async function handleFileBegin(msg) {
    const { transferId, size } = msg;
    if (!transferId) return;
    if (pendingReceiveCancels.delete(transferId)) return;
    if (recvStates.has(transferId)) { send({ type: "file_error", transferId, error: "duplicate transferId" }); return; }
    if (!Number.isSafeInteger(size) || size < 0) { send({ type: "file_error", transferId, error: "invalid file size" }); return; }
    if (size > MAX_FILE_BYTES) { send({ type: "file_error", transferId, error: "file size exceeds the supported safe integer range" }); return; }
    let rel;
    try { rel = sanitizeBridgeRelPath(msg.path || msg.name || ""); }
    catch (e) { send({ type: "file_error", transferId, error: e.message }); return; }
    try {
      const client = await getSdk();
      if (typeof client.uploadFileStream !== "function") throw new Error("peer SDK does not support streamed file uploads");
      const parent = relDirname(rel);
      const listing = await client.listDirectory(cwd, parent);
      if (pendingReceiveCancels.delete(transferId)) return;
      const dir = listing && typeof listing === "object" && listing.directory && typeof listing.directory === "object" ? listing.directory : listing;
      const entries = Array.isArray(dir) ? dir : (dir?.entries ?? []);
      const taken = new Set(entries.map((entry) => String((entry && entry.name) || "")));
      for (const reserved of reservedDestinations) {
        if (relDirname(reserved) === parent) taken.add(relBasename(reserved));
      }
      const finalName = uniqueRemoteName(taken, relBasename(rel));
      rel = parent === "." ? finalName : parent + "/" + finalName;
      reservedDestinations.add(rel);
      const tempName = "." + finalName + ".meshpart-" + crypto.randomBytes(8).toString("hex");
      const tempRel = parent === "." ? tempName : parent + "/" + tempName;
      const tempAbs = joinAbs(cwd, tempRel, shellKind);
      const st = {
        client, rel, size, tempRel, tempAbs, received: 0, nextSeq: 0,
        buffered: new Map(), queue: new FileChunkQueue(), hash: crypto.createHash("sha256"),
        chunkChain: Promise.resolve(), ended: false, aborted: false,
      };
      recvStates.set(transferId, st);
      st.streamPromise = Promise.resolve().then(() => client.uploadFileStream({
        fileName: tempName,
        size,
        producer: () => st.queue.take(),
      }));
      st.streamPromise.catch((e) => {
        if (recvStates.get(transferId) === st && !st.ended) recvFail(transferId, String((e && e.message) || e));
      });
      send({ type: "file_ready", transferId });
    } catch (e) {
      send({ type: "file_error", transferId, error: String((e && e.message) || e) });
    }
  }
  function handleFileChunk(msg) {
    const st = recvStates.get(msg.transferId);
    if (!st || st.ended) return;
    const { seq, data } = msg;
    if (!Number.isInteger(seq) || typeof data !== "string") return;
    const buf = Buffer.from(data, "base64");
    if (buf.length > FILE_CHUNK_BYTES) { recvFail(msg.transferId, "chunk too large"); return; }
    st.chunkChain = st.chunkChain.then(async () => {
      if (recvStates.get(msg.transferId) !== st || st.aborted || st.ended) return;
      if (seq < st.nextSeq) {
        send({ type: "file_ack", transferId: msg.transferId, seq: st.nextSeq - 1, bytes: st.received });
        return;
      }
      if (seq > st.nextSeq) {
        if (seq < st.nextSeq + FILE_WINDOW + 1) { st.buffered.set(seq, buf); return; }
        throw new Error("chunk sequence gap too large");
      }
      let next = buf;
      let ackSeq = st.nextSeq - 1;
      while (next) {
        if (st.received + next.length > st.size) throw new Error("received more bytes than the declared file size");
        if (!(await st.queue.push(next))) throw new Error("stream queue closed before chunk admission");
        st.hash.update(next);
        st.received += next.length;
        ackSeq = st.nextSeq++;
        next = st.buffered.get(st.nextSeq) || null;
        if (next) st.buffered.delete(st.nextSeq);
      }
      send({ type: "file_ack", transferId: msg.transferId, seq: ackSeq, bytes: st.received });
    }).catch((e) => recvFail(msg.transferId, String((e && e.message) || e)));
    return st.chunkChain;
  }
  async function handleFileEnd(msg) {
    const st = recvStates.get(msg.transferId);
    if (!st) return;
    if (st.finalizePromise) return st.finalizePromise;
    st.ended = true;
    st.queue.close();
    st.finalizePromise = (async () => {
      try {
        await st.chunkChain;
        if (st.received !== st.size) throw new Error(`size mismatch: expected ${st.size} bytes, got ${st.received}`);
        if (msg.sha256 && st.hash.digest("hex") !== msg.sha256) throw new Error("sha256 mismatch");
        const uploaded = await st.streamPromise;
        if (uploaded && typeof uploaded.size === "number" && uploaded.size !== st.size) throw new Error(`streamed upload size mismatch: expected ${st.size} bytes, got ${uploaded.size}`);
        if (!uploaded || typeof uploaded.path !== "string" || !uploaded.path) throw new Error("streamed upload returned no staging path");
        if (st.aborted || recvStates.get(msg.transferId) !== st) throw new Error("transfer cancelled before file finalize");
        await runFileMove(uploaded.path, st.tempAbs);
        st.tempMoved = true;
        if (st.aborted || recvStates.get(msg.transferId) !== st) throw new Error("transfer cancelled before file finalize");
        checkEntryResult(await st.client.renameFileEntry({ cwd, path: st.tempRel, name: relBasename(st.rel) }));
        st.tempMoved = false;
        recvStates.delete(msg.transferId);
        reservedDestinations.delete(st.rel);
        send({ type: "file_done", transferId: msg.transferId, path: joinAbs(cwd, st.rel, shellKind) });
      } catch (e) {
        const active = recvStates.get(msg.transferId) === st;
        if (active) recvStates.delete(msg.transferId);
        st.aborted = true;
        await cleanupReceivePartial(st).catch(() => {});
        if (active) send({ type: "file_error", transferId: msg.transferId, error: String((e && e.message) || e) });
      }
    })();
    return st.finalizePromise;
  }

  // ----- file sending via SDK (this peer is the source) -----
  const sendJobs = new Map(); // transferId -> job
  function jobWake(job) { const w = job.waiters.splice(0); for (const r of w) r(); }
  function jobWait(job) { return new Promise((r) => job.waiters.push(r)); }
  async function jobGate(job, seq) {
    // Mirror of the local FileSender window: a chunk may be sent only when
    // every still-active target has acked at least seq - FILE_WINDOW.
    while (!job.aborted && job.active.size) {
      let blocked = false;
      for (const t of job.active) { if (seq > (job.acked.get(t) ?? -1) + FILE_WINDOW) { blocked = true; break; } }
      if (!blocked) return true;
      await jobWait(job);
    }
    return !job.aborted && job.active.size > 0;
  }
  async function handleFilePull(msg) {
    const { transferId } = msg;
    if (!transferId || sendJobs.has(transferId)) return;
    let rel;
    try { rel = sanitizeBridgeRelPath(msg.path || ""); }
    catch (e) { send({ type: "file_error", transferId, error: e.message }); return; }
    const job = { transferId, rel, size: 0, acked: new Map(), active: new Set(), waiters: [], aborted: false, pumping: false };
    sendJobs.set(transferId, job);
    try {
      const client = await getSdk();
      const payload = await client.listDirectory(cwd, relDirname(rel));
      const dir = payload && typeof payload === "object" && payload.directory && typeof payload.directory === "object"
        ? payload.directory : payload;
      const entries = Array.isArray(dir) ? dir : (dir?.entries ?? []);
      const base = relBasename(rel);
      const entry = entries.find((e) => e && e.name === base);
      if (!entry) { sendJobs.delete(transferId); send({ type: "file_error", transferId, error: "file not found on peer: " + rel }); return; }
      const kind = entry.kind ?? entry.type;
      if (kind !== undefined && kind !== "file") { sendJobs.delete(transferId); send({ type: "file_error", transferId, error: "not a file: " + rel }); return; }
      if (Number.isFinite(entry.size) && entry.size > MAX_FILE_BYTES) { sendJobs.delete(transferId); send({ type: "file_error", transferId, error: "file size exceeds the supported safe integer range" }); return; }
      job.size = Number.isFinite(entry.size) ? entry.size : 0;
      send({ type: "file_meta", transferId, name: base, size: job.size });
    } catch (e) {
      sendJobs.delete(transferId);
      send({ type: "file_error", transferId, error: String((e && e.message) || e) });
    }
  }
  async function pumpSendJob(job) {
    const client = await getSdk();
    const result = await client.readFile(cwd, job.rel, undefined, job.size, 0);
    const bytes = normalizeBytes(result && typeof result === "object" && "bytes" in result ? result.bytes : result);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    let seq = 0;
    for (let off = 0; off < bytes.length; off += FILE_CHUNK_BYTES, seq++) {
      if (job.aborted || !job.active.size) return;
      if (!(await jobGate(job, seq))) return;
      const chunk = bytes.subarray(off, Math.min(bytes.length, off + FILE_CHUNK_BYTES));
      send({ type: "file_chunk", transferId: job.transferId, seq, data: chunk.toString("base64") });
    }
    if (job.aborted || !job.active.size) return;
    send({ type: "file_end", transferId: job.transferId, sha256 });
    sendJobs.delete(job.transferId);
  }
  function handleFileStart(msg) {
    const job = sendJobs.get(msg.transferId);
    if (!job || job.pumping) return;
    job.active = new Set(msg.targets || []);
    for (const t of job.active) if (!job.acked.has(t)) job.acked.set(t, -1);
    job.pumping = true;
    pumpSendJob(job).catch((e) => {
      if (!job.aborted) send({ type: "file_error", transferId: job.transferId, error: "read failed: " + String((e && e.message) || e) });
      sendJobs.delete(job.transferId);
    });
  }
  function handleFileAck(msg) {
    const job = sendJobs.get(msg.transferId);
    if (!job) return;
    if (Number.isInteger(msg.seq)) job.acked.set(msg.peerId, Math.max(job.acked.get(msg.peerId) ?? -1, msg.seq));
    jobWake(job);
  }
  function handleFileTargetStatus(msg) {
    const job = sendJobs.get(msg.transferId);
    if (!job) return;
    if (msg.status === "done" || msg.status === "error" || msg.status === "skipped") {
      job.active.delete(msg.peerId);
      job.acked.delete(msg.peerId);
      jobWake(job);
    }
  }
  function dropSendJob(transferId) {
    const job = sendJobs.get(transferId);
    if (!job) return;
    job.aborted = true;
    jobWake(job);
    sendJobs.delete(transferId);
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg.type !== "string") return;
    switch (msg.type) {
      case "dispatch": await handleDispatch(msg).catch((e) => { if (!watch.wasSettled(msg.taskId)) send({ type: "result", taskId: msg.taskId, status: "failed", error: String((e && e.message) || e) }); }); break;
      case "cancel": await handleCancel(msg).catch(() => {}); break;
      case "exec": await handleExec(msg).catch((e) => send({ type: "result", taskId: msg.taskId, status: "failed", error: String((e && e.message) || e) })); break;
      case "term_open": await termOpen(msg).catch((e) => send({ type: "term_error", sessionId: msg.sessionId, error: String((e && e.message) || e) })); break;
      case "term_input": await termInput(msg).catch(() => {}); break;
      case "term_close": await termClose(msg).catch(() => {}); break;
      case "file_begin": await handleFileBegin(msg).catch((e) => send({ type: "file_error", transferId: msg.transferId, error: String((e && e.message) || e) })); break;
      case "file_chunk": await Promise.resolve(handleFileChunk(msg)).catch((e) => send({ type: "file_error", transferId: msg.transferId, error: String((e && e.message) || e) })); break;
      case "file_end": await handleFileEnd(msg).catch((e) => send({ type: "file_error", transferId: msg.transferId, error: String((e && e.message) || e) })); break;
      case "file_pull": await handleFilePull(msg).catch((e) => send({ type: "file_error", transferId: msg.transferId, error: String((e && e.message) || e) })); break;
      case "file_start": handleFileStart(msg); break;
      case "file_ack": handleFileAck(msg); break;
      case "file_target_status": handleFileTargetStatus(msg); break;
      case "file_abort":
        recvAbort(msg.transferId);
        dropSendJob(msg.transferId);
        break;
      case "file_error":
        // Relayed failure for this transfer: drop receiver state and any
        // sender job so nothing half-finished lingers.
        recvAbort(msg.transferId);
        dropSendJob(msg.transferId);
        break;
      case "fs_req": await fsHandler.handleFsReq(msg); break;
    }
  }
  function shutdown() {
    watch.shutdown();
    termsShutdown();
    for (const transferId of recvStates.keys()) recvAbort(transferId);
    pendingReceiveCancels.clear();
    for (const job of sendJobs.values()) { job.aborted = true; jobWake(job); }
    sendJobs.clear();
    fsHandler.shutdown();
    sdkLazy.shutdown();
  }
  return { handleMessage, shutdown, watch, fsMeta };
}

// ---------- SSH peers: machines without Paseo, bridged directly over SSH ----------
// An SSH peer is a first-class mesh peer with no Paseo daemon: this
// adapter claims it in the hello (bridgeFor), reports its presence from
// periodic ssh probes, runs its exec tasks as non-interactive ssh
// commands, and receives its file transfers by assembling the
// chunks in memory (bridge-style) and piping them into the remote
// sandbox dir over ssh. Definitions live in a LOCAL file only
// (adapter/ssh-peers.json, mode 0600): host/user/key path/password
// never leave this host — the router and the page only ever see the
// public descriptor {id, name, atName, kind:"ssh"}.
export const SSH_PEER_DEFAULT_SANDBOX = "~/paseo-mesh-files";
const SSH_AT_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

// Validate + normalize one ssh-peers.json document. Returns
// { peers: [normalized...], errors: [string...] } — bad entries are
// dropped with a reason (reasons never contain credential values).
export function parseSshPeersConfig(data) {
  const peers = [];
  const errors = [];
  const rawList = Array.isArray(data) ? data : (data && Array.isArray(data.peers) ? data.peers : null);
  if (!rawList) return { peers, errors: ["ssh-peers config must be a JSON array (or {peers:[...]})"] };
  const seenIds = new Set(), seenNames = new Set();
  rawList.forEach((raw, i) => {
    const at = `entry ${i + 1}`;
    if (!raw || typeof raw !== "object") { errors.push(`${at}: not an object`); return; }
    const name = String(raw.name || "").trim().toLowerCase();
    if (!SSH_AT_NAME_RE.test(name)) { errors.push(`${at}: bad or missing name (must match ${SSH_AT_NAME_RE})`); return; }
    if (seenNames.has(name)) { errors.push(`${at}: duplicate name "${name}"`); return; }
    const id = String(raw.id || `ssh-${name}`).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) { errors.push(`${at} (@${name}): bad id "${id}"`); return; }
    if (seenIds.has(id)) { errors.push(`${at} (@${name}): duplicate id "${id}"`); return; }
    const host = String(raw.host || "").trim();
    if (!host) { errors.push(`${at} (@${name}): missing host`); return; }
    const user = String(raw.user || "").trim();
    if (!user) { errors.push(`${at} (@${name}): missing user`); return; }
    let port = raw.port === undefined || raw.port === null ? 22 : Number(raw.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) { errors.push(`${at} (@${name}): bad port`); return; }
    const identityFile = typeof raw.identityFile === "string" && raw.identityFile.trim() ? raw.identityFile.trim() : "";
    const password = typeof raw.password === "string" && raw.password ? raw.password : "";
    if (identityFile && password) { errors.push(`${at} (@${name}): identityFile and password are mutually exclusive`); return; }
    const peer = {
      id, name, host, user, port,
      identityFile, password,
      knownHostsFile: typeof raw.knownHostsFile === "string" ? raw.knownHostsFile.trim() : "",
      sandboxDir: typeof raw.sandboxDir === "string" && raw.sandboxDir.trim() ? raw.sandboxDir.trim() : SSH_PEER_DEFAULT_SANDBOX,
    };
    seenIds.add(id); seenNames.add(name);
    peers.push(peer);
  });
  return { peers, errors };
}
// POSIX single-quote a string for the remote shell.
export function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}
// Build the local process invocation for one ssh call. Key auth gets
// BatchMode (fail fast, never prompt); password auth goes through
// sshpass -e with the password in the CHILD ENV ONLY (never argv,
// never logged). Returns { cmd, args, env, passwordAuth }.
export function buildSshCommand(peer, remoteCommand) {
  const args = [
    "-p", String(peer.port),
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=2",
  ];
  if (peer.identityFile) args.push("-i", peer.identityFile);
  if (peer.knownHostsFile) args.push("-o", `UserKnownHostsFile=${peer.knownHostsFile}`);
  const env = {};
  let cmd = "ssh";
  if (peer.password) {
    args.push("-o", "NumberOfPasswordPrompts=1");
    cmd = "sshpass";
    env.SSHPASS = peer.password;
    return { cmd, args: ["-e", "ssh", ...args, `${peer.user}@${peer.host}`, remoteCommand], env, passwordAuth: true };
  }
  args.push("-o", "BatchMode=yes");
  return { cmd, args: [...args, `${peer.user}@${peer.host}`, remoteCommand], env, passwordAuth: false };
}
// Pick a non-colliding file name in a directory listing, mirroring
// uniqueDestPath's "-N" suffix rule (name, name-1, name-2, ...).
export function uniqueRemoteName(existingNames, name) {
  const taken = existingNames instanceof Set ? existingNames : new Set(existingNames || []);
  const base = sanitizeBaseName(name);
  if (!taken.has(base)) return base;
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let i = 1; i < 1000; i++) {
    const cand = `${stem}-${i}${ext}`;
    if (!taken.has(cand)) return cand;
  }
  return `${stem}-${Date.now()}${ext}`;
}
let _sshpassOk = null;
function sshpassAvailable() {
  if (_sshpassOk !== null) return _sshpassOk;
  try {
    const r = spawnSync("sshpass", ["-V"], { encoding: "utf8", timeout: 3000 });
    _sshpassOk = r.status === 0 || /sshpass/i.test((r.stderr || "") + (r.stdout || ""));
  } catch { _sshpassOk = false; }
  return _sshpassOk;
}
// Spawn one ssh invocation with input + a hard timeout. The timeout
// SIGKILLs the local ssh process; dropping the connection kills the
// remote command with its session. Resolves (never rejects) with
// { code, out, err, timedOut }.
function spawnSsh(cmd, args, { input, streamInput, timeoutMs = 30000, env = {}, onSpawn } = {}) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
    } catch (e) {
      resolve({ code: -1, out: "", err: String(e), timedOut: false });
      return;
    }
    if (typeof onSpawn === "function") { try { onSpawn(proc); } catch {} }
    let out = "", err = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { proc.kill("SIGKILL"); } catch {} }, timeoutMs);
    if (timer.unref) timer.unref();
    proc.stdout.on("data", (d) => { out += d; });
    proc.stderr.on("data", (d) => { err += d; });
    proc.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out, err: err + String(e), timedOut }); });
    proc.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out, err, timedOut }); });
    if (typeof streamInput === "function") {
      (async () => {
        try {
          for (;;) {
            const chunk = await streamInput();
            if (!chunk) break;
            if (!proc.stdin.write(chunk)) await new Promise((done) => proc.stdin.once("drain", done));
          }
          proc.stdin.end();
        } catch (e) {
          try { proc.stdin.destroy(e instanceof Error ? e : new Error(String(e))); } catch {}
        }
      })();
    } else {
      try {
        if (input && input.length) proc.stdin.end(input); else proc.stdin.end();
      } catch { resolve({ code: -1, out, err: err + "stdin write failed", timedOut }); }
    }
  });
}
// The real ssh executor for one peer: run a remote command, and write
// a buffer to an absolute remote path (piped to `cat > path`; the
// remote is assumed to run a POSIX shell, like every ssh target this
// mesh serves). Password peers need sshpass on this host.
export function makeSshExec(peer) {
  async function run(remoteCommand, opts = {}) {
    if (peer.password && !sshpassAvailable()) {
      return { code: -1, out: "", err: "password auth requires sshpass on the adapter host (not installed)", timedOut: false };
    }
    const { cmd, args, env } = buildSshCommand(peer, remoteCommand);
    return spawnSsh(cmd, args, { input: opts.input, streamInput: opts.streamInput, timeoutMs: opts.timeoutMs || 30000, env, onSpawn: opts.onSpawn });
  }
  async function write(absPath, buf, opts = {}) {
    const r = await run(`cat > ${shellQuote(absPath)}`, { input: buf, timeoutMs: opts.timeoutMs || 120000 });
    return r;
  }
  async function writeStream(absPath, size, producer, opts = {}) {
    let written = 0;
    const r = await run(`cat > ${shellQuote(absPath)}`, {
      streamInput: async () => {
        const chunk = await producer();
        if (chunk) written += chunk.length;
        return chunk;
      },
      timeoutMs: opts.timeoutMs || 180000,
    });
    if (r.code !== 0 || r.timedOut) return { ...r, size: written };
    if (written !== size) return { ...r, code: -1, err: `streamed ${written} bytes, expected ${size}`, size: written };
    return { ...r, size: written };
  }
  return { run, write, writeStream };
}

// One SSH peer's protocol core. `send` is pre-stamped with forPeer by
// main, exactly like a bridge core. `ssh` is injectable for tests.
export function createSshPeerCore({ send, peer, ssh = null, execTimeoutMs = 120000 }) {
  const exec = ssh || makeSshExec(peer);
  const execMs = Number(execTimeoutMs) || 120000;
  let homeDir = ""; // remote $HOME, learned by probe() ("" = unknown)

  // Presence + home discovery in one shot. Resolves true when the
  // peer answered at all (exit 0); caches $HOME for sandbox paths.
  async function probe() {
    const r = await exec.run("printf '__MESH_HOME__%s\\n' \"$HOME\"", { timeoutMs: 9000 });
    if (r.code !== 0 || r.timedOut) return false;
    const m = /__MESH_HOME__(\/[^\r\n]*|[A-Za-z]:\\[^\r\n]*)/.exec(r.out || "");
    if (m) homeDir = m[1].trim();
    return true;
  }
  const execProcs = new Map(); // taskId -> local ssh child proc in flight
  async function handleDispatch(msg) {
    send({ type: "result", taskId: msg.taskId, status: "failed", error: "此 SSH 通道只提供命令与文件访问；请通过云端主 Agent 的工具执行任务" });
  }
  async function handleExec(msg) {
    send({ type: "status", taskId: msg.taskId, status: "running" });
    const r = await exec.run(String(msg.command ?? ""), { timeoutMs: execMs, onSpawn: (p) => execProcs.set(msg.taskId, p) });
    execProcs.delete(msg.taskId);
    if (r.timedOut) {
      send({ type: "result", taskId: msg.taskId, status: "failed", error: `exec timed out after ${execMs}ms waiting for remote command to finish` });
      return;
    }
    const out = (r.out + (r.err ? "\n[stderr]\n" + r.err : "")).slice(-8000);
    send({ type: "result", taskId: msg.taskId, status: r.code === 0 ? "done" : "failed", result: out, error: r.code === 0 ? undefined : `exit code ${r.code}` });
  }

  // ----- file receiving: assemble in memory (bridge-style), write at end -----
  const recvStates = new Map(); // transferId -> state
  const reservedReceivePaths = new Set();
  const pendingReceiveCancels = new Set();
  function cleanupReceive(st) {
    if (st.cleanupPromise) return st.cleanupPromise;
    st.cleanupPromise = (async () => {
      st.queue.abort();
      await st.writePromise?.catch(() => {});
      if (st.tempPath) await exec.run(`rm -f -- ${shellQuote(st.tempPath)}`, { timeoutMs: 10000 }).catch(() => {});
      reservedReceivePaths.delete(st.finalPath);
    })();
    return st.cleanupPromise;
  }
  function recvAbort(transferId) {
    const st = recvStates.get(transferId);
    if (!st) { pendingReceiveCancels.add(transferId); return; }
    recvStates.delete(transferId);
    st.aborted = true;
    cleanupReceive(st).catch(() => {});
  }
  function recvFail(transferId, error) {
    const st = recvStates.get(transferId);
    if (st) {
      recvStates.delete(transferId);
      st.aborted = true;
      cleanupReceive(st).catch(() => {});
    }
    send({ type: "file_error", transferId, error });
  }
  // One ssh call: create the sandbox dir, print its ABSOLUTE path
  // (the remote shell expands a leading ~), list its entries. The
  // unique destination name is chosen from that real listing.
  async function prepReceive(transferId, name) {
    const d = peer.sandboxDir || SSH_PEER_DEFAULT_SANDBOX;
    const dirShell = d === "~" ? `"$HOME"` : d.startsWith("~/") ? `"$HOME"/` + shellQuote(d.slice(2)) : shellQuote(d);
    const script = `d=${dirShell}; mkdir -p "$d" || exit 3; printf '__MESH_DIR__%s\\n' "$d"; ls -1 "$d"`;
    const r = await exec.run(script, { timeoutMs: 20000 });
    if (r.code !== 0 || r.timedOut) {
      recvFail(transferId, "ssh sandbox prep failed: " + (r.err || `exit code ${r.code}`).slice(0, 300));
      return null;
    }
    const lines = String(r.out || "").split(/\r?\n/);
    const marker = lines.find((l) => l.startsWith("__MESH_DIR__"));
    if (!marker) { recvFail(transferId, "ssh sandbox prep failed: no dir marker in reply"); return null; }
    const absDir = marker.slice("__MESH_DIR__".length).trim();
    const names = lines.filter((l) => l && !l.startsWith("__MESH_DIR__"));
    const unique = uniqueRemoteName(names, name);
    return absDir.replace(/\/+$/, "") + "/" + unique;
  }
  async function handleFileBegin(msg) {
    const { transferId, size } = msg;
    if (!transferId) return;
    if (pendingReceiveCancels.delete(transferId)) return;
    if (recvStates.has(transferId)) { send({ type: "file_error", transferId, error: "duplicate transferId" }); return; }
    if (!Number.isSafeInteger(size) || size < 0) { send({ type: "file_error", transferId, error: "invalid file size" }); return; }
    if (size > MAX_FILE_BYTES) { send({ type: "file_error", transferId, error: "file size exceeds the supported safe integer range" }); return; }
    const absPath = await prepReceive(transferId, msg.name || "file");
    if (!absPath) return; // prepReceive already reported the error
    if (pendingReceiveCancels.delete(transferId)) return;
    if (typeof exec.writeStream !== "function") { send({ type: "file_error", transferId, error: "ssh streaming writes are unavailable" }); return; }
    const finalPath = absPath;
    if (reservedReceivePaths.has(finalPath)) {
      const slash = finalPath.lastIndexOf("/");
      const parent = finalPath.slice(0, slash + 1);
      const requested = finalPath.slice(slash + 1);
      let candidate = requested;
      let suffix = 1;
      while (reservedReceivePaths.has(parent + candidate)) candidate = requested.replace(/(\.[^.]+)?$/, (ext) => "-" + suffix++ + ext);
      absPath = parent + candidate;
    }
    const slash = absPath.lastIndexOf("/");
    const tempPath = absPath.slice(0, slash + 1) + "." + absPath.slice(slash + 1) + ".meshpart-" + crypto.randomBytes(8).toString("hex");
    const st = {
      finalPath: absPath, tempPath, size, received: 0, nextSeq: 0,
      buffered: new Map(), queue: new FileChunkQueue(), hash: crypto.createHash("sha256"),
      chunkChain: Promise.resolve(), ended: false, aborted: false,
    };
    reservedReceivePaths.add(st.finalPath);
    recvStates.set(transferId, st);
    st.writePromise = Promise.resolve().then(() => exec.writeStream(tempPath, size, () => st.queue.take(), { timeoutMs: 180000 }));
    st.writePromise.catch((e) => {
      if (recvStates.get(transferId) === st && !st.ended) recvFail(transferId, String((e && e.message) || e));
    });
    send({ type: "file_ready", transferId });
  }
  function handleFileChunk(msg) {
    const st = recvStates.get(msg.transferId);
    if (!st || st.ended) return;
    const { seq, data } = msg;
    if (!Number.isInteger(seq) || typeof data !== "string") return;
    const buf = Buffer.from(data, "base64");
    if (buf.length > FILE_CHUNK_BYTES) { recvFail(msg.transferId, "chunk too large"); return; }
    st.chunkChain = st.chunkChain.then(async () => {
      if (recvStates.get(msg.transferId) !== st || st.aborted || st.ended) return;
      if (seq < st.nextSeq) {
        send({ type: "file_ack", transferId: msg.transferId, seq: st.nextSeq - 1, bytes: st.received });
        return;
      }
      if (seq > st.nextSeq) {
        if (seq < st.nextSeq + FILE_WINDOW + 1) { st.buffered.set(seq, buf); return; }
        throw new Error("chunk sequence gap too large");
      }
      let next = buf;
      let ackSeq = st.nextSeq - 1;
      while (next) {
        if (st.received + next.length > st.size) throw new Error("received more bytes than the declared file size");
        if (!(await st.queue.push(next))) throw new Error("stream queue closed before writer admission");
        st.hash.update(next);
        st.received += next.length;
        ackSeq = st.nextSeq++;
        next = st.buffered.get(st.nextSeq) || null;
        if (next) st.buffered.delete(st.nextSeq);
      }
      send({ type: "file_ack", transferId: msg.transferId, seq: ackSeq, bytes: st.received });
    }).catch((e) => recvFail(msg.transferId, String((e && e.message) || e)));
    return st.chunkChain;
  }
  async function handleFileEnd(msg) {
    const st = recvStates.get(msg.transferId);
    if (!st) return;
    if (st.finalizePromise) return st.finalizePromise;
    st.ended = true;
    st.queue.close();
    st.finalizePromise = (async () => {
      try {
        await st.chunkChain;
        if (st.received !== st.size) throw new Error(`size mismatch: expected ${st.size} bytes, got ${st.received}`);
        if (msg.sha256 && st.hash.digest("hex") !== msg.sha256) throw new Error("sha256 mismatch");
        const written = await st.writePromise;
        if (!written || written.code !== 0 || written.timedOut) throw new Error("ssh stream write failed: " + ((written && written.err) || "unknown").slice(0, 300));
        if (typeof written.size === "number" && written.size !== st.size) throw new Error(`ssh stream size mismatch: expected ${st.size} bytes, got ${written.size}`);
        if (st.aborted || recvStates.get(msg.transferId) !== st) throw new Error("transfer cancelled before file finalize");
        const moved = await exec.run(`mv -f -- ${shellQuote(st.tempPath)} ${shellQuote(st.finalPath)}`, { timeoutMs: 30000 });
        if (!moved || moved.code !== 0 || moved.timedOut) throw new Error("ssh file finalize failed: " + ((moved && moved.err) || "unknown").slice(0, 300));
        if (st.aborted || recvStates.get(msg.transferId) !== st) throw new Error("transfer cancelled before file finalize");
        recvStates.delete(msg.transferId);
        reservedReceivePaths.delete(st.finalPath);
        send({ type: "file_done", transferId: msg.transferId, path: st.finalPath });
      } catch (e) {
        const active = recvStates.get(msg.transferId) === st;
        if (active) recvStates.delete(msg.transferId);
        st.aborted = true;
        await cleanupReceive(st).catch(() => {});
        if (active) send({ type: "file_error", transferId: msg.transferId, error: String((e && e.message) || e) });
      }
    })();
    return st.finalizePromise;
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg.type !== "string") return;
    switch (msg.type) {
      case "dispatch": await handleDispatch(msg).catch((e) => send({ type: "result", taskId: msg.taskId, status: "failed", error: String((e && e.message) || e) })); break;
      case "cancel": {
        // Killing the local ssh child drops the connection; the remote
        // command dies with its session (same teardown as the timeout
        // SIGKILL in spawnSsh). The in-flight handler then resolves and
        // its result is dropped by the room (task already terminal).
        const proc = execProcs.get(msg.taskId);
        if (proc) { try { proc.kill("SIGKILL"); } catch {} }
        break;
      }
      case "exec": await handleExec(msg).catch((e) => send({ type: "result", taskId: msg.taskId, status: "failed", error: String((e && e.message) || e) })); break;
      case "term_open": send({ type: "term_error", sessionId: msg.sessionId, error: "ssh peer 暂不支持网页终端（本轮未做）" }); break;
      case "term_input": case "term_close": break;
      case "file_begin": await handleFileBegin(msg).catch((e) => send({ type: "file_error", transferId: msg.transferId, error: String((e && e.message) || e) })); break;
      case "file_chunk": await Promise.resolve(handleFileChunk(msg)).catch((e) => send({ type: "file_error", transferId: msg.transferId, error: String((e && e.message) || e) })); break;
      case "file_end": await handleFileEnd(msg).catch((e) => send({ type: "file_error", transferId: msg.transferId, error: String((e && e.message) || e) })); break;
      case "file_pull": send({ type: "file_error", transferId: msg.transferId, error: "ssh peer 暂不支持作为文件来源（下载 / peer 间传输，本轮未做）" }); break;
      case "file_abort": case "file_error": recvAbort(msg.transferId); break;
      case "fs_req": send({ type: "fs_res", reqId: msg.reqId, ok: false, error: "ssh peer 暂不支持文件管理（本轮未做）" }); break;
    }
  }
  function shutdown() {
    for (const transferId of recvStates.keys()) recvAbort(transferId);
    pendingReceiveCancels.clear();
  }
  // This peer's filesystem meta for the hello announcement: home is the
  // probe-learned remote $HOME ("" until a probe lands); transferRoot is
  // the configured sandboxDir with a leading ~ expanded against that
  // home once known — the raw config value until then (the receiving
  // side expands ~ itself at write time, see prepReceive).
  function fsMeta() {
    const d = peer.sandboxDir || SSH_PEER_DEFAULT_SANDBOX;
    let root = d;
    if (homeDir) {
      if (d === "~") root = homeDir;
      else if (d.startsWith("~/")) root = homeDir + d.slice(1);
    }
    return { home: homeDir, sep: "/", transferRoot: root };
  }
  return { handleMessage, shutdown, probe, peer, fsMeta, get homeDir() { return homeDir; } };
}

// ---------- main: WS plumbing (only when run as a script) ----------
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const {
    MESH_URL, MESH_TOKEN, PEER_ID,
    PASEO_HOST_URL, PASEO_BIN = "paseo", DEFAULT_PROVIDER, ALLOW_EXEC,
    EXEC_TIMEOUT_MS = "120000",
    BRIDGE_PEERS, BRIDGE_CWDS, BRIDGE_PROVIDERS, BRIDGE_DEFAULT_PROVIDER, PASEO_HOSTS_FILE,
    BRIDGE_TERM_CWDS,
  } = process.env;
  if (!MESH_URL || !MESH_TOKEN || !PEER_ID) {
    console.error("adapter: MESH_URL, MESH_TOKEN and PEER_ID are required");
    process.exit(2);
  }
  const WS_URL = `${MESH_URL.replace(/\/$/, "")}/adapter?token=${encodeURIComponent(MESH_TOKEN)}&peer=${encodeURIComponent(PEER_ID)}`;
  const filesDir = defaultFilesDir();
  try { fs.mkdirSync(filesDir, { recursive: true }); } catch {}
  console.log("adapter: files dir", filesDir);

  // Bridge mode setup: peers served through their daemon connections.
  const bridgePeers = parseBridgePeers(BRIDGE_PEERS);
  const hostsPath = PASEO_HOSTS_FILE || path.join(os.homedir(), ".paseo", "hosts.json");
  // Per-peer bridge paths are CONFIG, never code: the dispatch cwd pin
  // comes from BRIDGE_CWDS and the web-terminal home pin from
  // BRIDGE_TERM_CWDS (both set in run-local.sh). A bridged peer without
  // a cwd pin dispatches from "/" and its terminal home is probed on
  // the machine. shellKind is derived from the cwd's shape (a drive
  // letter or backslash means win) — no per-peer tables here anymore.
  const bridgeCwdOverrides = new Map();
  if (typeof BRIDGE_CWDS === "string") {
    for (const part of BRIDGE_CWDS.split(",")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const id = part.slice(0, eq).trim();
      const p = part.slice(eq + 1).trim();
      if (id && p) bridgeCwdOverrides.set(id, p);
    }
  }
  // Per-peer web-terminal start directory pins (serverId=path), overriding
  // the defaults / home auto-resolution without touching dispatch cwd.
  const bridgeTermCwdOverrides = new Map();
  if (typeof BRIDGE_TERM_CWDS === "string") {
    for (const part of BRIDGE_TERM_CWDS.split(",")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const id = part.slice(0, eq).trim();
      const p = part.slice(eq + 1).trim();
      if (id && p) bridgeTermCwdOverrides.set(id, p);
    }
  }
  // Bridged peers must NOT inherit the local DEFAULT_PROVIDER (a provider
  // that exists here may not exist on the peer — e.g. local pi vs A).
  // Per-peer providers come from BRIDGE_PROVIDERS=id=provider pairs, with
  // BRIDGE_DEFAULT_PROVIDER as the fallback for unlisted bridged peers.
  const bridgeProviderOverrides = new Map();
  if (typeof BRIDGE_PROVIDERS === "string") {
    for (const part of BRIDGE_PROVIDERS.split(",")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const id = part.slice(0, eq).trim();
      const p = part.slice(eq + 1).trim();
      if (id && p) bridgeProviderOverrides.set(id, p);
    }
  }
  if (bridgePeers.length) console.log("adapter: bridge peers", bridgePeers.join(", "));

  // SSH peers (machines without a Paseo daemon, served directly over
  // ssh by this adapter): definitions come from a LOCAL file only —
  // credentials in it never leave this host. Hot-loaded via watchFile:
  // new/changed peers get cores + a fresh hello on the live socket;
  // removed peers' cores shut down (their room claim lapses at the
  // next reconnect).
  const sshPeersFile = process.env.MESH_SSH_PEERS_FILE
    || path.join(path.dirname(fileURLToPath(import.meta.url)), "ssh-peers.json");
  let sshConfigList = [];
  function loadSshConfig() {
    let parsed = null;
    try { parsed = JSON.parse(fs.readFileSync(sshPeersFile, "utf8")); }
    catch { sshConfigList = []; return; }
    const { peers, errors } = parseSshPeersConfig(parsed);
    for (const e of errors) console.log("adapter: ssh-peers config:", e);
    sshConfigList = peers;
  }
  loadSshConfig();
  if (sshConfigList.length) console.log("adapter: ssh peers", sshConfigList.map((p) => "@" + p.name).join(", "));
  let liveSshSync = null; // set by connect() while a socket is live
  try {
    fs.watchFile(sshPeersFile, { interval: 2000 }, (curr, prev) => {
      if (curr.mtimeMs === prev.mtimeMs) return;
      console.log("adapter: ssh-peers config changed, reloading");
      loadSshConfig();
      if (liveSshSync) liveSshSync();
    });
  } catch {}

  let ws = null;
  let lastPong = 0; // half-open detection: server pongs our 25s pings
  let backoff = 1000;
  function connect() {
    console.log("adapter: connecting", MESH_URL, "as", PEER_ID);
    const sock = new WebSocket(WS_URL);
    ws = sock;
    const send = (obj) => { try { if (sock.readyState === 1) sock.send(JSON.stringify(obj)); } catch {} };
    const core = createAdapterCore({
      send,
      config: {
        allowExec: ALLOW_EXEC === "1",
        filesDir,
        paseoBin: PASEO_BIN,
        paseoHostUrl: PASEO_HOST_URL || "",
        defaultProvider: DEFAULT_PROVIDER || "",
        execTimeoutMs: Number(EXEC_TIMEOUT_MS),
      },
    });
    // One bridge core per bridged peer that has a daemon connection in the
    // hosts file. Peers without one are skipped (presence still reports
    // them). Connection strings are handed to the core only — never logged.
    const bridgeCores = new Map();
    if (bridgePeers.length) {
      const hostsMap = loadHostsMap(hostsPath);
      for (const peerId of bridgePeers) {
        const entry = hostsMap.get(peerId);
        if (!entry || !entry.connection) {
          console.log(`adapter: bridge peer ${peerId} has no connection in hosts file, skipping bridge core (presence still reported)`);
          continue;
        }
        const cwdPin = bridgeCwdOverrides.get(peerId) || "/";
        const shellKind = /^[a-zA-Z]:[\\/]/.test(cwdPin) || cwdPin.includes("\\") ? "win" : "posix";
        const bridgeSend = (obj) => send({ ...obj, forPeer: peerId });
        bridgeCores.set(peerId, createBridgeCore({
          send: bridgeSend,
          config: {
            peerId,
            connection: entry.connection,
            paseoBin: PASEO_BIN,
            cwd: cwdPin,
            termCwd: bridgeTermCwdOverrides.get(peerId) || "",
            shellKind,
            allowExec: ALLOW_EXEC === "1",
            defaultProvider: bridgeProviderOverrides.get(peerId) || BRIDGE_DEFAULT_PROVIDER || "",
            execTimeoutMs: Number(EXEC_TIMEOUT_MS),
            // The home probe finishing changes this peer's announced
            // fs meta — refresh the hello so the router learns it.
            onFsMeta: () => { try { sendHello(); } catch {} },
          },
        }));
      }
    }
    // SSH peer cores for THIS connection, keyed by peer id. Rebuilt by
    // syncSshCores() from the current config snapshot (initial build +
    // every hot-reload); unchanged peers keep their core object.
    const sshCores = new Map(); // id -> { core, cfgJson }
    const sshProbers = new Set();
    const stopSshProbers = () => { for (const t of sshProbers) clearInterval(t); sshProbers.clear(); };
    const startSshProbers = () => {
      stopSshProbers();
      let idx = 0;
      for (const [pid, entry] of sshCores) {
        const probeOnce = async () => {
          let online = false;
          try { online = await entry.core.probe(); } catch { online = false; }
          send({ type: "presence", serverId: pid, online });
          // A probe that learned (or refined) the remote $HOME changes
          // this peer's announced fs meta — refresh the hello.
          try {
            const metaJson = JSON.stringify(entry.core.fsMeta());
            if (entry.fsMetaJson !== metaJson) { entry.fsMetaJson = metaJson; sendHello(); }
          } catch {}
        };
        const t0 = setTimeout(probeOnce, 400 + idx * 1500);
        if (t0.unref) t0.unref();
        const timer = setInterval(probeOnce, 30000);
        if (timer.unref) timer.unref();
        sshProbers.add(timer);
        idx++;
      }
    };
    const sendHello = () => {
      const sshPeers = [];
      for (const p of sshConfigList) {
        if (!sshCores.has(p.id)) continue;
        sshPeers.push({ id: p.id, name: p.name, atName: p.name });
      }
      // Filesystem meta for every peer this socket serves, resolved on
      // the machines themselves (own: homedir + the files dir; bridged:
      // dispatch cwd + resolved terminal home; ssh: sandbox config +
      // probe-learned $HOME). The router stores these and the page
      // reads them — no peer path is hardcoded anywhere anymore.
      const fsMeta = {
        [PEER_ID]: { home: os.homedir(), sep: path.sep, transferRoot: filesDir },
      };
      for (const [pid, bcore] of bridgeCores) {
        try { fsMeta[pid] = bcore.fsMeta(); } catch {}
      }
      for (const [pid, entry] of sshCores) {
        try { fsMeta[pid] = entry.core.fsMeta(); } catch {}
      }
      send({ type: "hello", bridgeFor: [...bridgePeers, ...sshCores.keys()], instance: PROCESS_INSTANCE, sshPeers, fsMeta });
    };
    const syncSshCores = () => {
      const wanted = new Map(sshConfigList.map((p) => [p.id, p]));
      for (const [pid, entry] of [...sshCores]) {
        const cfg = wanted.get(pid);
        if (!cfg || JSON.stringify(cfg) !== entry.cfgJson) {
          try { entry.core.shutdown(); } catch {}
          sshCores.delete(pid);
        }
      }
      for (const [pid, cfg] of wanted) {
        if (sshCores.has(pid)) continue;
        const sshSend = (obj) => send({ ...obj, forPeer: pid });
        sshCores.set(pid, {
          cfgJson: JSON.stringify(cfg),
          core: createSshPeerCore({ send: sshSend, peer: cfg, execTimeoutMs: Number(EXEC_TIMEOUT_MS) }),
        });
      }
    };
    syncSshCores();
    liveSshSync = () => { syncSshCores(); sendHello(); startSshProbers(); };

    let pingTimer = null, watchdog = null, presenceTimer = null;
    const cleanup = () => {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (watchdog) { clearInterval(watchdog); watchdog = null; }
      if (presenceTimer) { clearInterval(presenceTimer); presenceTimer = null; }
      liveSshSync = null;
      stopSshProbers();
      for (const entry of sshCores.values()) { try { entry.core.shutdown(); } catch {} }
      sshCores.clear();
      core.shutdown();
      for (const bc of bridgeCores.values()) { try { bc.shutdown(); } catch {} }
      bridgeCores.clear();
    };
    const sendPresenceRound = () => {
      if (!bridgePeers.length) return;
      const hostsMap = loadHostsMap(hostsPath);
      for (const peerId of bridgePeers) {
        send({ type: "presence", serverId: peerId, online: hostsMap.get(peerId)?.status === "online" });
      }
    };
    sock.addEventListener("open", () => {
      backoff = 1000;
      lastPong = Date.now();
      console.log("adapter: connected");
      // Always hello (even with no bridged peers): the instance id lets the
      // room tell a fresh adapter PROCESS (whose in-memory terminal
      // sessions are gone) apart from a mere socket blip of the same one.
      sendHello();
      if (sshCores.size) startSshProbers();
      if (bridgePeers.length) {
        sendPresenceRound();
        presenceTimer = setInterval(sendPresenceRound, 20000);
        if (presenceTimer.unref) presenceTimer.unref();
      }
      pingTimer = setInterval(() => { if (sock.readyState === 1) send({ type: "ping" }); }, 25000);
      // Half-open guard: pings go out every 25s; if no pong lands within 75s
      // the socket is a zombie — force it closed so the close handler runs
      // and the reconnect/backoff path takes over.
      watchdog = setInterval(() => {
        if (sock.readyState === 1 && Date.now() - lastPong > 75000) {
          console.log("adapter: no pong within 75s (half-open socket), forcing reconnect");
          try { if (typeof sock.terminate === "function") sock.terminate(); else sock.close(); } catch {}
        }
      }, 10000);
    });
    sock.addEventListener("message", (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.forPeer && bridgeCores.has(msg.forPeer)) { bridgeCores.get(msg.forPeer).handleMessage(msg); return; }
      if (msg.forPeer && sshCores.has(msg.forPeer)) { sshCores.get(msg.forPeer).core.handleMessage(msg); return; }
      if (msg.type === "pong") { lastPong = Date.now(); return; }
      core.handleMessage(msg);
    });
    const retry = () => {
      cleanup();
      if (ws === sock) ws = null;
      console.log(`adapter: disconnected, reconnect in ${backoff}ms`);
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30000);
    };
    sock.addEventListener("close", retry);
    sock.addEventListener("error", () => { try { sock.close(); } catch {} });
  }
  connect();
}
