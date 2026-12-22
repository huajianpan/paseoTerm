#!/usr/bin/env node
// mesh — paseoTerm 终端客户端 (CLI)
//
// 与网页端协议完全兼容的单文件 Node CLI，零依赖（Node >= 20 的全局
// fetch / WebSocket）。干和网页群聊一样的事：看 peer、看消息、发消息
// （同一条 createMessageWithTasks 链路）、发附件（同一套 file_begin/
// file_chunk/file_end 分块协议 + mesh_attach 清单，网页端能渲染成
// 同样的文件卡片）、看任务、交互式 repl。
//
// 配置：
//   MESH_URL    服务地址，默认 https://paseo-mesh.example.workers.dev
//               （http(s):// 或 ws(s):// 均可）
//   MESH_TOKEN  mesh 令牌；未设置时读 ../.mesh-token（相对本文件）
//               或 ~/workspace/paseo-mesh/.mesh-token。令牌绝不回显。
//   例外：`mesh peer add-ssh` 是纯本地操作（写 Adapter 的
//   ssh-peers.json），不需要令牌、也不连 mesh 服务。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const FILE_MAX_BYTES = 67108864; // 64 MiB, mirrors worker FILE_MAX_BYTES
const CHUNK = 196608;            // FILE_CHUNK_BYTES
const WINDOW = 4;                // FILE_WINDOW
const UPLOAD_TIMEOUT_MS = 300000; // same as the web page's chat upload guard

// ---------- config ----------
function loadConfig() {
  let raw = (process.env.MESH_URL || "https://paseo-mesh.example.workers.dev").trim().replace(/\/+$/, "");
  if (raw.startsWith("ws://")) raw = "http://" + raw.slice(5);
  if (raw.startsWith("wss://")) raw = "https://" + raw.slice(6);
  const httpBase = raw;
  const wsBase = raw.replace(/^http:\/\//, "ws://").replace(/^https:\/\//, "wss://");
  let token = (process.env.MESH_TOKEN || "").trim();
  if (!token) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.join(here, "..", ".mesh-token"),
      path.join(os.homedir(), "workspace", "paseo-mesh", ".mesh-token"),
    ];
    for (const c of candidates) {
      try { token = fs.readFileSync(c, "utf8").trim(); if (token) break; } catch {}
    }
  }
  if (!token) fail("没有找到 paseoTerm 令牌：请设置环境变量 MESH_TOKEN，或把令牌放在 ~/workspace/paseo-mesh/.mesh-token");
  return { httpBase, wsBase, token };
}
// Lazy: `mesh peer add-ssh` is a purely local operation and must work
// without a mesh token, so the config (which hard-fails without one)
// is only loaded when a command actually talks to the mesh service.
let _cfg = null;
function cfg() { if (!_cfg) _cfg = loadConfig(); return _cfg; }
const H = { "content-type": "application/json", get "x-mesh-token"() { return cfg().token; } };

// ---------- small helpers ----------
function fail(msg) { console.error("错误：" + msg); process.exit(1); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function fmtSize(n) {
  if (!Number.isFinite(n)) return "?";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, "") + " KiB";
  return (n / 1024 / 1024).toFixed(1).replace(/\.0$/, "") + " MiB";
}
function fmtTime(ts) {
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}
function fmtTimeFull(ts) {
  const d = new Date(ts);
  const today = new Date(); 
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return (sameDay ? "" : (d.getMonth() + 1) + "/" + d.getDate() + " ") + fmtTime(ts);
}
function oneLine(s, max = 100) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

// ---------- HTTP ----------
async function api(method, p, body) {
  let res;
  try {
    res = await fetch(cfg().httpBase + p, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  } catch (e) {
    throw new Error("连不上 paseoTerm 服务（" + cfg().httpBase + "）：" + (e.cause ? e.cause.message : e.message));
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new Error("鉴权失败（HTTP " + res.status + "）：令牌无效或缺失");
    throw new Error("请求失败（HTTP " + res.status + "）：" + ((data && data.error) || res.statusText || "unknown"));
  }
  return data;
}
const getPeers = async () => (await api("GET", "/api/peers")).peers || [];
const peerNameOf = (peers, serverId) => {
  const p = peers.find((x) => x.serverId === serverId);
  return p ? p.atName : serverId;
};

// ---------- attachment manifest (mirrors worker.js findJsonSpan/attachFromObj) ----------
function findJsonSpan(s, from) {
  s = String(s || "");
  let start = s.indexOf("{", from || 0);
  while (start >= 0) {
    let depth = 0, inStr = false, escCh = false, end = -1;
    for (let i = start; i < s.length; i++) {
      const cc = s.charCodeAt(i);
      if (inStr) {
        if (escCh) escCh = false;
        else if (cc === 92) escCh = true;
        else if (cc === 34) inStr = false;
        continue;
      }
      if (cc === 34) { inStr = true; continue; }
      if (cc === 123) depth++;
      else if (cc === 125) { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end > start) {
      try { const obj = JSON.parse(s.slice(start, end + 1)); if (obj && typeof obj === "object") return { start, end, obj }; } catch {}
    }
    start = s.indexOf("{", start + 1);
  }
  return null;
}
function attachFromObj(obj) {
  const ma = obj && typeof obj === "object" ? obj.mesh_attach : null;
  if (!ma || typeof ma !== "object" || !Array.isArray(ma.files) || !ma.files.length) return null;
  const files = [];
  for (const f of ma.files) {
    if (!f || typeof f !== "object" || typeof f.name !== "string" || !f.name) return null;
    const to = [];
    if (Array.isArray(f.to)) for (const t of f.to) {
      if (t && typeof t === "object" && typeof t.peer === "string" && t.peer) to.push({ peer: t.peer, name: typeof t.name === "string" ? t.name : "", path: typeof t.path === "string" ? t.path : "" });
    }
    files.push({ name: f.name, size: Number.isFinite(f.size) ? f.size : 0, to, failed: Array.isArray(f.failed) ? f.failed.filter((x) => typeof x === "string") : [] });
  }
  return { files };
}
function extractAttach(text) {
  const s = String(text || "");
  let from = 0;
  while (true) {
    const span = findJsonSpan(s, from);
    if (!span) return null;
    const att = attachFromObj(span.obj);
    if (att) { att.start = span.start; att.end = span.end; return att; }
    from = span.end + 1;
  }
}

// ---------- message rendering (plain text) ----------
// Returns an array of display lines for one message. Summary and error
// cards collapse to one line; attachment manifests render as 📎 lines
// and never as raw JSON.
function renderMessage(m) {
  const head = "[" + fmtTimeFull(m.ts) + "] ";
  const sender = m.sender === "user" ? "user" : m.sender;
  if (m.kind === "summary") {
    const first = String(m.text || "").split("\n")[0] || "批次汇总";
    return [head + "📦 " + first];
  }
  const att = extractAttach(m.text);
  let prose = String(m.text || "");
  if (att) prose = (prose.slice(0, att.start) + prose.slice(att.end + 1)).replace(/[ \t]+\n/g, "\n").trim();
  const disp = sender === "user" || sender === "mesh-router" ? sender : "@" + sender;
  const lines = [];
  const failPrefix = /^(执行失败|已跳过|执行超时)：/.test(prose);
  if (failPrefix) {
    lines.push(head + disp + " " + oneLine(prose.split("\n")[0], 140));
  } else if (prose) {
    const pl = prose.split("\n");
    lines.push(head + disp + (m.kind === "notice" ? "（通知）" : "") + ": " + pl[0]);
    for (let i = 1; i < pl.length; i++) lines.push("    " + pl[i]);
  } else if (att) {
    lines.push(head + disp + ":");
  }
  if (att) {
    for (const f of att.files) {
      let s = "    📎 " + f.name + " (" + fmtSize(f.size) + ")";
      const tos = f.to.map((t) => "@" + (t.name || t.peer)).join("、");
      if (tos) s += " · 已送达 " + tos;
      if (f.failed && f.failed.length) s += " · 未送达 " + f.failed.map((n) => "@" + n).join("、");
      lines.push(s);
    }
  }
  return lines;
}

// ---------- room WebSocket (shared by uploads + repl) ----------
class Room {
  constructor() {
    this.ws = null;
    this.listeners = new Set();
    this.openWaiters = [];
  }
  connect() {
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
    const ws = new WebSocket(cfg().wsBase + "/ws?token=" + encodeURIComponent(cfg().token));
    this.ws = ws;
    ws.addEventListener("open", () => {
      const w = this.openWaiters.splice(0);
      w.forEach((r) => r(true));
    });
    ws.addEventListener("message", (ev) => {
      let d; try { d = JSON.parse(ev.data); } catch { return; }
      for (const fn of [...this.listeners]) { try { fn(d); } catch {} }
    });
    ws.addEventListener("close", () => {
      if (this.ws === ws) this.ws = null;
      const w = this.openWaiters.splice(0);
      w.forEach((r) => r(false));
    });
    ws.addEventListener("error", () => { try { ws.close(); } catch {} });
  }
  async waitOpen(timeoutMs = 15000) {
    this.connect();
    if (this.ws && this.ws.readyState === 1) return true;
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), timeoutMs);
      this.openWaiters.push((ok) => { clearTimeout(t); resolve(ok); });
    });
  }
  send(obj) {
    if (this.ws && this.ws.readyState === 1) {
      try { this.ws.send(JSON.stringify(obj)); return true; } catch { return false; }
    }
    return false;
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  close() { try { this.ws && this.ws.close(); } catch {} this.ws = null; }
}

// ---------- attachment delivery targets (mirror of the page's attTargetsFor) ----------
function attTargetsFor(text, peers) {
  const found = {}, missed = [];
  let all = false, matched = false;
  const re = /@([A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const tok = m[1];
    if (tok === "all") { all = true; matched = true; continue; }
    if (tok.indexOf("group:") === 0) {
      const g = tok.slice(6);
      peers.forEach((p) => { if ((p.groups || []).indexOf(g) >= 0) { found[p.serverId] = 1; matched = true; } });
      continue;
    }
    for (const p of peers) if (p.atName === tok || p.name === tok) { found[p.serverId] = 1; matched = true; }
  }
  let ids;
  if (all || !matched) ids = peers.map((p) => p.serverId);
  else ids = peers.filter((p) => found[p.serverId]).map((p) => p.serverId);
  const online = [];
  ids.forEach((id) => {
    const p = peers.find((x) => x.serverId === id);
    if (p && p.online) online.push(id);
    else if (matched && p) missed.push(p.atName);
  });
  return { online, missed, matched };
}

// One file -> many peers over the room WS, mirroring the web page's
// chatUploadOne/pumpUpload: file_begin -> file_targets_ready -> windowed
// file_chunk stream -> file_end(sha256); settles per target on
// file_target_status. Resolves {peerId: {status, path, error}}.
function uploadOne(room, filePath, targetIds) {
  return new Promise((resolve) => {
    (async () => {
      const results = {};
      const done = (r) => resolve(r);
      let buf;
      try { buf = fs.readFileSync(filePath); }
      catch (e) {
        targetIds.forEach((pid) => { results[pid] = { status: "error", error: "读取文件失败：" + e.message }; });
        return done(results);
      }
      const name = path.basename(filePath);
      const size = buf.length;
      const sha = crypto.createHash("sha256").update(buf).digest("hex");
      const tid = "tr_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      const total = Math.ceil(size / CHUNK);
      const acked = {}, terminal = {};
      let ready = null, nextSeq = 0, settled = false, pumping = false;

      const finish = () => {
        if (settled) return;
        for (const pid of targetIds) if (!results[pid]) return;
        settled = true;
        clearTimeout(timer);
        off();
        done(results);
      };
      const timer = setTimeout(() => {
        targetIds.forEach((pid) => { if (!results[pid]) results[pid] = { status: "error", error: "传输超时" }; });
        finish();
      }, UPLOAD_TIMEOUT_MS);

      const pump = async () => {
        if (pumping || !ready) return;
        pumping = true;
        const activeTargets = () => ready.filter((p) => !terminal[p]);
        while (nextSeq < total) {
          const act = activeTargets();
          if (!act.length) break;
          const seq = nextSeq;
          let gated = false;
          for (const pid of act) { if (seq > (acked[pid] === undefined ? -1 : acked[pid]) + WINDOW) { gated = true; break; } }
          if (gated) { await sleep(15); continue; }
          const slice = buf.subarray(seq * CHUNK, Math.min(size, (seq + 1) * CHUNK));
          if (!room.send({ type: "file_chunk", transferId: tid, seq, data: slice.toString("base64") })) { await sleep(250); continue; }
          nextSeq++;
        }
        if (activeTargets().length || total === 0) room.send({ type: "file_end", transferId: tid, sha256: sha });
        pumping = false;
      };

      const off = room.on((d) => {
        if (d.transferId !== tid) return;
        if (d.type === "file_targets_ready") { ready = d.targets || []; pump(); return; }
        if (d.type === "file_ack") { acked[d.peerId] = d.seq; pump(); return; }
        if (d.type === "file_target_status") {
          if (d.status === "done" || d.status === "error" || d.status === "skipped") {
            terminal[d.peerId] = d.status;
            results[d.peerId] = { status: d.status, path: d.path || "", error: d.error || "" };
            finish();
          }
          return;
        }
        if (d.type === "file_error") {
          targetIds.forEach((pid) => { if (!results[pid]) results[pid] = { status: "error", error: d.error || "传输失败" }; });
          finish();
        }
      });

      if (!room.send({ type: "file_begin", transferId: tid, mode: "upload", name, size, targets: targetIds })) {
        targetIds.forEach((pid) => { results[pid] = { status: "error", error: "WebSocket 未连接" }; });
        finish();
      }
    })();
  });
}

// Full attach flow shared by `send --attach`, `attach` and repl /attach.
// Returns true when a message was posted.
async function sendWithAttach(room, peers, text, filePaths) {
  for (const fp of filePaths) {
    let st;
    try { st = fs.statSync(fp); } catch { throw new Error("附件不存在：" + fp); }
    if (!st.isFile()) throw new Error("附件不是文件：" + fp);
    if (st.size > FILE_MAX_BYTES) throw new Error("附件超过 64 MiB 上限：" + fp + "（" + fmtSize(st.size) + "）");
  }
  const tg = attTargetsFor(text, peers);
  if (!tg.online.length) throw new Error(tg.matched ? "目标 peer 均离线，附件未发送" : "没有在线的 peer，附件未发送");
  const filesJson = [];
  let anyDelivered = false;
  for (const fp of filePaths) {
    const name = path.basename(fp);
    const size = fs.statSync(fp).size;
    process.stderr.write("📎 " + name + "（" + fmtSize(size) + "）→ " + tg.online.map((id) => "@" + peerNameOf(peers, id)).join("、") + " 传输中…\n");
    const res = await uploadOne(room, fp, tg.online);
    const to = [], failed = tg.missed.slice();
    tg.online.forEach((pid) => {
      const r = res[pid];
      if (r && r.status === "done") to.push({ peer: pid, name: peerNameOf(peers, pid), path: r.path || "" });
      else failed.push(peerNameOf(peers, pid));
    });
    if (to.length) anyDelivered = true;
    filesJson.push({ name, size, to, failed });
    process.stderr.write("   " + (to.length ? "已送达 " + to.map((t) => "@" + t.name).join("、") : "全部投递失败") + (failed.length ? "；未送达 " + failed.map((n) => "@" + n).join("、") : "") + "\n");
  }
  if (!anyDelivered) throw new Error("附件全部投递失败，消息未发送");
  const fullText = (text ? text + "\n" : "") + JSON.stringify({ mesh_attach: { v: 1, files: filesJson } });
  const out = await api("POST", "/api/messages", { sender: "user", text: fullText });
  reportPosted(out);
  return true;
}

function reportPosted(out) {
  const tasks = (out && out.tasks) || [];
  if (!tasks.length) { console.log("已发送（无派发任务）"); return; }
  const parts = tasks.map((t) => {
    if (t.status === "skipped") return "⏭ 已跳过（peer 离线）";
    return t.status;
  });
  console.log("已发送，派发 " + tasks.length + " 个任务：" + parts.join("、"));
}

// ---------- commands ----------
async function cmdPeers() {
  const peers = await getPeers();
  if (!peers.length) { console.log("（没有 peer）"); return; }
  for (const p of peers) {
    const channel = p.cloud && p.cloud.enabled ? "云端直连" : (p.kind === "ssh" ? "SSH" : "Adapter");
    const groups = (p.groups || []).length ? " [" + p.groups.join(",") + "]" : "";
    console.log("@" + p.atName + "\t" + (p.online ? "● 在线" : "○ 离线") + "\t" + channel + "\t" + p.name + groups);
  }
}

async function cmdLog(n) {
  const data = await api("GET", "/api/messages?limit=" + n);
  const msgs = (data.messages || []).slice().reverse();
  if (!msgs.length) { console.log("（暂无消息）"); return; }
  for (const m of msgs) for (const line of renderMessage(m)) console.log(line);
}

async function cmdTasks(n) {
  const [data, peers] = await Promise.all([api("GET", "/api/tasks?limit=" + n), getPeers()]);
  const tasks = data.tasks || [];
  if (!tasks.length) { console.log("（暂无任务）"); return; }
  for (const t of tasks) {
    let s = "[" + fmtTimeFull(t.created) + "] @" + peerNameOf(peers, t.peerId) + " " + t.kind + " " + t.status + " · " + oneLine(t.prompt, 60);
    if (t.error) s += " · 错误：" + oneLine(t.error, 80);
    console.log(s);
  }
}

async function cmdSend(text, attachFiles) {
  if (attachFiles.length) {
    const peers = await getPeers();
    const room = new Room();
    if (!(await room.waitOpen())) fail("WebSocket 连接失败，附件未发送");
    try { await sendWithAttach(room, peers, text, attachFiles); }
    finally { room.close(); }
    return;
  }
  const out = await api("POST", "/api/messages", { sender: "user", text });
  reportPosted(out);
}

async function cmdRepl() {
  const peers = await getPeers();
  const nameOf = (pid) => { const p = peers.find((x) => x.serverId === pid); return p ? "@" + p.atName : pid; };
  const room = new Room();
  const seen = new Set();
  // Recent history first, like opening the web page.
  const data = await api("GET", "/api/messages?limit=20");
  const msgs = (data.messages || []).slice().reverse();
  for (const m of msgs) { seen.add(m.id); for (const line of renderMessage(m)) console.log(line); }
  console.log("— mesh repl：回车发送消息；/attach 文件… [文本]、/peers、/quit；Ctrl-C 退出 —");

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "mesh> " });
  let closed = false;
  const printAbove = (lines) => {
    // Clear the current prompt line, print, then redraw the prompt.
    process.stdout.write("\r\x1b[2K");
    for (const l of lines) process.stdout.write(l + "\n");
    rl.prompt(true);
  };
  room.on((d) => {
    if (closed) return;
    if (d.type === "message" && d.message && !seen.has(d.message.id)) {
      seen.add(d.message.id);
      printAbove(renderMessage(d.message));
    } else if (d.type === "peer") {
      printAbove(["· " + nameOf(d.peerId) + (d.online ? " 上线" : " 离线")]);
    }
  });
  let backoff = 1000;
  const ensureWs = async () => {
    while (!closed) {
      if (await room.waitOpen(10000)) { backoff = 1000; return; }
      await sleep(backoff); backoff = Math.min(backoff * 2, 15000);
    }
  };
  await ensureWs();
  rl.prompt();

  const shutdown = () => {
    if (closed) return;
    closed = true;
    room.close();
    rl.close();
    process.stdout.write("\n");
    process.exit(0);
  };
  rl.on("SIGINT", shutdown);
  process.on("SIGINT", shutdown);

  rl.on("line", async (line) => {
    const text = line.trim();
    if (!text) { rl.prompt(); return; }
    try {
      if (text === "/quit" || text === "/exit") { shutdown(); return; }
      if (text === "/peers") { await cmdPeers(); rl.prompt(); return; }
      if (text === "/help") {
        console.log("命令：/attach 文件… [文本]  /peers  /quit；其余输入按群消息发送（@peer、@all、/exec 语义与网页端一致）");
        rl.prompt(); return;
      }
      if (text.startsWith("/attach ") || text === "/attach") {
        const toks = text.slice(7).trim().split(/\s+/).filter(Boolean);
        const files = [], rest = [];
        for (const tk of toks) { if (fs.existsSync(tk) && fs.statSync(tk).isFile()) files.push(tk); else rest.push(tk); }
        if (!files.length) { console.log("错误：/attach 后面没有找到存在的文件"); rl.prompt(); return; }
        await ensureWs();
        const freshPeers = await getPeers();
        await sendWithAttach(room, freshPeers, rest.join(" "), files);
        rl.prompt(); return;
      }
      const out = await api("POST", "/api/messages", { sender: "user", text });
      if (out && out.message) seen.add(out.message.id);
      const tasks = (out && out.tasks) || [];
      if (tasks.length) console.log("  ↳ 派发 " + tasks.length + " 个任务" + (tasks.some((t) => t.status === "skipped") ? "（含离线跳过）" : ""));
    } catch (e) {
      console.log("错误：" + (e && e.message ? e.message : e));
    }
    rl.prompt();
  });
  rl.on("close", shutdown);
  // Keep the process alive on the readline; WS loss is retried lazily on send.
  await new Promise(() => {});
}

// ---------- ssh peer admin (local, Adapter host only) ----------
// Writes adapter/ssh-peers.json (the file the Adapter hot-loads). The
// credentials in it never leave this host: they are not sent to the
// mesh service, not stored in D1, and never printed. A password is
// NEVER accepted as a CLI argument (shell history); --auth password
// prompts with echo disabled, or edit the JSON afterwards by hand.
function sshPeersFilePath() {
  if (process.env.MESH_SSH_PEERS_FILE) return process.env.MESH_SSH_PEERS_FILE;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "..", "adapter", "ssh-peers.json");
}
function readPasswordHidden(promptText) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let buf = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (d) => { buf += d; });
      stdin.on("end", () => resolve(buf.split("\n")[0].trim()));
      return;
    }
    process.stdout.write(promptText);
    stdin.setRawMode(true);
    stdin.resume();
    let buf = "";
    const onData = (ch) => {
      const s = String(ch);
      if (s === "\n" || s === "\r" || s === "\u0004") {
        stdin.setRawMode(false); stdin.pause(); stdin.removeListener("data", onData);
        process.stdout.write("\n"); resolve(buf);
      } else if (s === "\u0003") { process.stdout.write("\n"); process.exit(130); }
      else if (s === "\u007f") buf = buf.slice(0, -1);
      else buf += s;
    };
    stdin.on("data", onData);
  });
}
async function cmdPeerAddSsh(args) {
  const opts = { port: 22 };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => { if (i + 1 >= args.length) fail("参数 " + a + " 缺少取值"); return args[++i]; };
    if (a === "--name") opts.name = next();
    else if (a === "--host") opts.host = next();
    else if (a === "--user") opts.user = next();
    else if (a === "--port") opts.port = parseInt(next(), 10);
    else if (a === "--key") opts.key = next();
    else if (a === "--known-hosts") opts.knownHosts = next();
    else if (a === "--sandbox") opts.sandbox = next();
    else if (a === "--auth") opts.auth = next();
    else if (a === "--password") fail("--password 不接受命令行传参（会进 shell 历史）：改用 --auth password 交互输入，或事后编辑 ssh-peers.json");
    else fail("未知参数：" + a);
  }
  if (!opts.name || !/^[a-z0-9][a-z0-9_-]*$/i.test(opts.name)) fail("--name 必填，只能是字母/数字/下划线/连字符（即 @ 名）");
  if (!opts.host) fail("--host 必填");
  if (!opts.user) fail("--user 必填");
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) fail("--port 必须是 1-65535");
  if (opts.auth && opts.auth !== "key" && opts.auth !== "password") fail("--auth 只能是 key 或 password");
  const name = opts.name.toLowerCase();
  let password = "";
  if (opts.auth === "password") {
    if (opts.key) fail("--key 与 --auth password 二选一");
    password = await readPasswordHidden("SSH 密码（输入不回显）: ");
    if (!password) fail("密码为空，已取消");
  }
  const file = sshPeersFilePath();
  let doc = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    doc = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.peers) ? parsed.peers : null);
    if (!doc) fail(file + " 现有内容不是 JSON 数组，已中止（未改动原文件）");
  } catch (e) {
    if (e && e.code === "ENOENT") doc = [];
    else if (e instanceof SyntaxError) fail(file + " 不是合法 JSON，已中止（未改动原文件）");
    else throw e;
  }
  if (doc.some((p) => p && typeof p.name === "string" && p.name.toLowerCase() === name)) {
    fail("已存在同名 ssh peer：@" + name + "（如需修改，先编辑 " + file + " 删除旧条目）");
  }
  const entry = { name, host: opts.host, port: opts.port, user: opts.user };
  if (opts.key) entry.identityFile = opts.key;
  if (opts.knownHosts) entry.knownHostsFile = opts.knownHosts;
  if (password) entry.password = password;
  if (opts.sandbox) entry.sandboxDir = opts.sandbox;
  doc.push(entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  console.log("已写入 " + file + "（0600）：@" + name + " → ssh " + opts.user + "@" + opts.host + ":" + opts.port + "（命令与文件通道）");
  console.log("Adapter 约 2 秒内热加载生效；运行 mesh peers 看它是否上线。");
}
function cmdPeer(args) {
  const [sub, ...rest] = args;
  if (sub === "add-ssh") return cmdPeerAddSsh(rest);
  fail("用法：mesh peer add-ssh --name x --host h --user u [--port 22] [--key 私钥路径 | --auth password] [--sandbox 目录]");
}

// ---------- arg parsing / main ----------
function parseN(args, dflt) {
  let n = dflt;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-n" && args[i + 1]) { n = Math.max(1, Math.min(200, parseInt(args[i + 1], 10) || dflt)); i++; }
  }
  return n;
}
function usage() {
  console.log([
    "mesh — paseoTerm 终端客户端",
    "",
    "用法：",
    "  mesh peers                       列出 peer（在线状态 / 通道）",
    "  mesh log [-n N]                  最近 N 条群消息（默认 20）",
    "  mesh tasks [-n N]                最近 N 个任务（默认 20）",
    "  mesh send \"文本\"                 发群消息（@、@all、/exec 语义同网页端）",
    "  mesh send \"文本\" --attach f…     带附件发送（文件先直达目标 peer）",
    "  mesh attach 文件… [@peer 文本]   发附件（文本可省略）",
    "  mesh repl                        交互模式（实时收发；/attach、/peers、/quit）",
    "  mesh peer add-ssh --name x --host h --user u [--port 22] [--key 私钥路径 | --auth password]",
    "                                   在 Adapter 宿主机上添加一个 SSH 型 peer（写 adapter/ssh-peers.json，热加载）",
    "",
    "环境变量：MESH_URL（默认现网 Worker）、MESH_TOKEN（或 ../.mesh-token 文件）、MESH_SSH_PEERS_FILE",
  ].join("\n"));
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") { usage(); return; }
  if (cmd === "peers") return cmdPeers();
  if (cmd === "peer") return cmdPeer(rest);
  if (cmd === "log") return cmdLog(parseN(rest, 20));
  if (cmd === "tasks") return cmdTasks(parseN(rest, 20));
  if (cmd === "repl") return cmdRepl();
  if (cmd === "send") {
    // First positional arg is the text; everything after --attach is a file.
    let text = "", files = [], inAttach = false;
    for (const a of rest) {
      if (a === "--attach") { inAttach = true; continue; }
      if (inAttach) files.push(a);
      else if (!text) text = a;
      else text += " " + a;
    }
    if (!text && !files.length) fail("用法：mesh send \"文本\" [--attach 文件…]");
    return cmdSend(text, files);
  }
  if (cmd === "attach") {
    const files = [], restToks = [];
    for (const a of rest) { if (fs.existsSync(a) && fs.statSync(a).isFile()) files.push(a); else restToks.push(a); }
    if (!files.length) fail("用法：mesh attach 文件… [@peer 文本]（至少一个存在的文件）");
    const peers = await getPeers();
    const room = new Room();
    if (!(await room.waitOpen())) fail("WebSocket 连接失败，附件未发送");
    try { await sendWithAttach(room, peers, restToks.join(" "), files); }
    finally { room.close(); }
    return;
  }
  fail("未知命令：" + cmd + "（mesh --help 看用法）");
}

// One-shot commands exit explicitly: a just-closed room WebSocket can
// otherwise keep the event loop alive on its close handshake. (repl
// never resolves, so it is unaffected.)
main()
  .then(() => { if (process.argv[2] !== "repl") process.exit(0); })
  .catch((e) => fail(e && e.message ? e.message : String(e)));
