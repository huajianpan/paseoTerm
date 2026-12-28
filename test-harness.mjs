// paseo-mesh local tests: in-memory D1 shim + fake Durable Object room.
// No real pairing URLs anywhere — dispatch is captured by the fake room.
// Phase 2 additionally runs the REAL MeshRoom DO and the REAL adapter core
// over fake WebSocket pairs (polyfilled below), so terminal routing and the
// file-transfer relay are tested through the production code paths.
import worker, {
  createMemoryDB, parseMentions, parseDispatch, routeMessageTargets, hasMentionSyntax, listPeers, markPeerOnline, noteAdapterPing,
  applyAdapterResult, maybeFanIn, cancelTask, sweepStaleTasks, sweepStaleTasksThrottled, TASK_TIMEOUT_MS, _resetInit, ensureInit, SEED_PEERS,
  MeshRoom, _setAdapterB64, extractAttachSrv, attachLinesFor, classifyCommand,
  agentGateDecision, agentNormMode, agentToolRisk, agentConfirmWord,
  _setCloudSshEngineForTests, _setPaseoEngineForTests, encryptCloudSshKey, decryptCloudSshKey, cloudUniqueRemoteName,
  createMessageWithTasks, startCloudAgentForTask, SESSION_SUMMARY_PROMPT, cloudAgentTakesPeer, cloudRolePeer, cloudRoleTargetDecision,
  getPeerSession, savePeerSession, recordCloudRoleSessionTurn,
  cloudRouteCandidates, resolveCollectiveCloudTargets, normalizePlatformToolArgs, cloudRoleSystemPrompt, cloudPeerRoster, buildCloudPeerRoster,
  assembleCloudSkillContext, resolveExplicitCloudInvocation, replaceExplicitInvocationInHistory,
  getTimeToolResult, calculateExpression, TEXT_TOOL_OPS,
  formatCollectiveResolutionContext, loadBatchCollectiveResolution,
  validatePlatformToolArgs, platformTextContainsCredential, buildPlatformSkillInstallPrompt, CLOUD_ROLE_TOOLS,
  sanitizePlatformData, loadPlatformSkill, CLOUD_ROLE_ID,
  normalizeLlmSettings, getLlmSettings, saveLlmSettings, llmSettingsView, agentFitResult, createAgentRun, loadAgentRun, saveAgentRun, settleAgentRun,
  parsePaseoOffer, StreamChunkQueue, STREAM_QUEUE_MAX_BYTES, paseoSplitAbsPath, paseoPathWithin,
  ONLINE_WINDOW_MS, CLOUD_ONLINE_WINDOW_MS, CLOUD_ALARM_MS, CLOUD_SSH_PROBE_MS,
  paseoShellFromProbe, PASEO_SHELL_PROBE_CMD,
  normalizeTermCfg, validateTermCfg,
  AGENT_TOOLS, agentPathBlocked, createSha256, agentPeerRoster, xcopyResultPackage, agentApprovalSummary, agentSystemPrompt,
  streamLimitBytes, attachLimitBytes, limitMbText,
  fileTooLargeError,
  _idemClaimForTests, _idemDoneForTests, _idemFailForTests,
  _svcForTests, _svcPortsForTests,
} from "./worker/worker.js";
import {
  createAdapterCore, resolveSandboxPath,
  MAX_FILE_BYTES as ADP_MAX_FILE_BYTES, FILE_CHUNK_BYTES as ADP_CHUNK,
} from "./adapter/adapter.mjs";
import { SFTP_WRITE_WINDOW_DEFAULT, SFTP_WRITE_WINDOW_MAX } from "./worker/ssh-engine.js";
import { createPaseoEngine } from "./worker/paseo-engine.js";
import { runBackupPins } from "./test-backupmod.mjs";
import { sqliteD1 } from "./test-cronmod.mjs";
import { memoryD1, runHeartbeatPins } from "./test-heartbeat.mjs";
import { runHotswapPins } from "./test-hotswap.mjs";
import { runScopePins } from "./test-scope.mjs";
import { runPageoptPins } from "./test-pageopt.mjs";
import { sweepIdleConversations } from "./worker/conversations.js";
import vm from "node:vm";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// --- WebSocket/Response polyfills so the real DO can run in Node ---
const _OrigResponse = globalThis.Response;
class PatchedResponse extends _OrigResponse {
  constructor(body, init = {}) {
    if (init && init.status === 101) {
      super(null, { status: 200 });
      this.webSocket = init.webSocket;
      this.is101 = true;
    } else super(body, init);
  }
}
globalThis.Response = PatchedResponse;
class FakeSocket {
  constructor() { this.listeners = {}; this.readyState = 1; this.peer = null; }
  accept() {}
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  _emit(t, ev) { for (const f of [...(this.listeners[t] || [])]) { try { f(ev); } catch (e) { console.error("fake socket listener error:", e); } } }
  send(data) { if (this.peer && this.peer.readyState === 1) this.peer._emit("message", { data }); }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3; this._emit("close", {});
    if (this.peer && this.peer.readyState !== 3) { this.peer.readyState = 3; this.peer._emit("close", {}); }
  }
}
globalThis.WebSocketPair = class FakeWebSocketPair {
  constructor() { const a = new FakeSocket(), b = new FakeSocket(); a.peer = b; b.peer = a; this[0] = a; this[1] = b; }
};
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
async function until(pred, timeoutMs = 6000, label = "") {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (pred()) return true; await new Promise((r) => setTimeout(r, 10)); }
  console.log("  (until timed out:", label + ")");
  return false;
}
function collectMessages(sock) {
  const arr = [];
  sock.addEventListener("message", (ev) => { try { arr.push(JSON.parse(ev.data)); } catch {} });
  return arr;
}
async function roomConnect(room, p) {
  const res = await room.fetch({
    url: "https://mesh-room" + p,
    headers: { get: (h) => (h === "Upgrade" ? "websocket" : null) },
    json: async () => ({}),
  });
  return res.webSocket;
}
function browserEndpoint(sock) {
  return { sock, inbox: collectMessages(sock), send: (obj) => sock.send(JSON.stringify(obj)) };
}
// Adapter endpoint backed by the REAL adapter core (dispatch/exec unused here).
function adapterEndpoint(sock, config) {
  const core = createAdapterCore({ send: (obj) => sock.send(JSON.stringify(obj)), config });
  sock.addEventListener("message", (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; } core.handleMessage(m); });
  return core;
}
// Browser-side upload driver: mirrors the page's window/ack logic.
async function browserUpload(browser, { name, data, targets, transferId, timeoutMs = 8000 }) {
  const sha = crypto.createHash("sha256").update(data).digest("hex");
  browser.send({ type: "file_begin", transferId, mode: "upload", name, size: data.length, targets });
  const readyOk = await until(
    () => browser.inbox.some((m) => m.type === "file_targets_ready" && m.transferId === transferId),
    timeoutMs, "targets_ready " + transferId);
  if (!readyOk) return { ok: false, reason: "no targets_ready", sha };
  const active = browser.inbox.find((m) => m.type === "file_targets_ready" && m.transferId === transferId).targets;
  if (!active.length) return { ok: true, active, sha };
  const acked = (pid) => { let a = -1; for (const m of browser.inbox) if (m.type === "file_ack" && m.transferId === transferId && m.peerId === pid) a = Math.max(a, m.seq); return a; };
  const terminal = (pid) => browser.inbox.some((m) => m.type === "file_target_status" && m.transferId === transferId && m.peerId === pid && ["done", "error", "skipped"].includes(m.status));
  const total = Math.ceil(data.length / ADP_CHUNK);
  let seq = 0;
  const t0 = Date.now();
  while (seq < total && Date.now() - t0 < timeoutMs) {
    const live = active.filter((p) => !terminal(p));
    if (!live.length) break;
    if (live.every((p) => seq <= acked(p) + 4)) {
      browser.send({ type: "file_chunk", transferId, seq, data: data.subarray(seq * ADP_CHUNK, Math.min(data.length, (seq + 1) * ADP_CHUNK)).toString("base64") });
      seq++;
    } else await new Promise((r) => setTimeout(r, 5));
  }
  browser.send({ type: "file_end", transferId, sha256: sha });
  return { ok: seq >= total, active, sha };
}
// Browser-side download driver: assembles chunks, acks cumulatively, verifies.
async function browserDownload(browser, transferId) {
  const parts = {};
  let meta = null, endSha = null, ended = false, ackSeq = -1, bytes = 0, seen = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    for (; seen < browser.inbox.length; seen++) {
      const m = browser.inbox[seen];
      if (m.transferId !== transferId) continue;
      if (m.type === "file_begin") meta = m;
      else if (m.type === "file_chunk") parts[m.seq] = Buffer.from(m.data, "base64");
      else if (m.type === "file_end") { ended = true; endSha = m.sha256 || null; }
      else if (m.type === "file_error") return { ok: false, error: m.error };
    }
    let advanced = false;
    while (parts[ackSeq + 1]) { ackSeq++; bytes += parts[ackSeq].length; advanced = true; }
    if (advanced) browser.send({ type: "file_ack", transferId, seq: ackSeq, bytes });
    if (ended) {
      const n = Object.keys(parts).length;
      const buf = Buffer.concat(Array.from({ length: n }, (_, i) => parts[i]));
      const sha = crypto.createHash("sha256").update(buf).digest("hex");
      // Streamed sources send no sha256: size + sequence are the gate.
      if (!meta || (endSha && sha !== endSha) || buf.length !== meta.size) return { ok: false, error: "verify failed" };
      browser.send({ type: "file_done", transferId });
      return { ok: true, buf, sha };
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return { ok: false, error: "timeout" };
}
async function browserDownloadSha(browser, transferId, timeoutMs = 120000) {
  const pending = new Map();
  const hash = crypto.createHash("sha256");
  let meta = null, endSha = null, ended = false, ackSeq = -1, bytes = 0, seen = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    for (; seen < browser.inbox.length; seen++) {
      const message = browser.inbox[seen];
      if (message.transferId !== transferId) continue;
      if (message.type === "file_begin") meta = message;
      else if (message.type === "file_chunk") pending.set(message.seq, Buffer.from(message.data, "base64"));
      else if (message.type === "file_end") { ended = true; endSha = message.sha256 || null; }
      else if (message.type === "file_error") return { ok: false, error: message.error };
    }
    let advanced = false;
    while (pending.has(ackSeq + 1)) {
      const chunk = pending.get(++ackSeq);
      pending.delete(ackSeq);
      hash.update(chunk);
      bytes += chunk.length;
      advanced = true;
    }
    if (advanced) browser.send({ type: "file_ack", transferId, seq: ackSeq, bytes });
    if (ended) {
      const sha = hash.digest("hex");
      if (!meta || (endSha && sha !== endSha) || bytes !== meta.size) return { ok: false, error: "stream verify failed", bytes, meta };
      browser.send({ type: "file_done", transferId });
      return { ok: true, sha, bytes, size: meta.size };
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return { ok: false, error: "timeout", bytes };
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("  ok -", name); }
  else { fail++; console.log("  FAIL -", name, extra === undefined ? "" : JSON.stringify(extra)); }
}

if (process.argv.includes("--chat-edits")) {
  await runRollbackPins();
  await runForkPins();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

if (process.argv.includes("--scope")) {
  await runScopePins(check);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

// fake room: records dispatches + broadcasts, reports adapters "delivered"
const dispatches = [];
const broadcasts = [];
const ROOMS = {
  idFromName: (n) => n,
  get: () => ({
    fetch: async (urlStr, init = {}) => {
      const url = new URL(urlStr);
      const body = init.body ? JSON.parse(init.body) : {};
      if (url.pathname === "/internal/dispatch") { dispatches.push(body); return Response.json({ delivered: true }); }
      if (url.pathname === "/internal/broadcast") { broadcasts.push(body); return Response.json({ ok: true }); }
      return Response.json({ error: "n/a" }, 404);
    },
  }),
};

_resetInit();
const env = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS };
const ctx = { waitUntil: (p) => { p && p.catch && p.catch(() => {}); } };
const call = (path, { method = "GET", token, body } = {}) => {
  const headers = { "content-type": "application/json" };
  if (token) headers["x-mesh-token"] = token;
  return worker.fetch(new Request("https://mesh.test" + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  }), env, ctx);
};
const getMsgs = async () => (await (await call("/api/messages?limit=100", { token: "test-token-123" })).json()).messages;
const getTasks = async () => (await (await call("/api/tasks?limit=100", { token: "test-token-123" })).json()).tasks;

// All three adapters start connected (presence tests take peers offline later).
await ensureInit(env); // seed rows must exist before presence updates can land
for (const p of SEED_PEERS) await markPeerOnline(env, p.server_id, true);

console.log("== auth ==");
{
  const r1 = await call("/api/peers");
  check("no token -> 401", r1.status === 401, r1.status);
  const r2 = await call("/api/peers", { token: "wrong" });
  check("wrong token -> 401", r2.status === 401, r2.status);
  const r3 = await call("/api/peers", { token: "test-token-123" });
  const d3 = await r3.json();
  check("token -> 200 + 3 seeded peers", r3.status === 200 && d3.peers.length === 3, d3);
  check("seed names are muse + A + B",
    ["muse", "A", "B"].every((n) => d3.peers.some((p) => p.name === n)));
  check("seed atNames are muse + a + b",
    ["muse", "a", "b"].every((n) => d3.peers.some((p) => p.atName === n)));
  const badLogin = await call("/api/login", { method: "POST", body: { token: "nope" } });
  check("login wrong token -> 401", badLogin.status === 401);
  const okLogin = await call("/api/login", { method: "POST", body: { token: "test-token-123" } });
  check("login right token -> 200 + cookie", okLogin.status === 200 && (okLogin.headers.get("set-cookie") || "").includes("mesh_token="));
}

console.log("== TERMCFG: parsing + validation ==");
{
  const ordered = normalizeTermCfg(JSON.stringify({ shellMode: "custom", shellCmd: "/bin/zsh -l", startupCmds: ["cd /tmp", "echo READY"] }));
  check("termcfg: valid JSON preserves shell mode and startup order",
    ordered.shellMode === "custom" && ordered.shellCmd === "/bin/zsh -l" && ordered.startupCmds.join("|") === "cd /tmp|echo READY", ordered);
  const badMode = normalizeTermCfg({ shellMode: "unknown", startupCmds: ["echo MUST_NOT_RUN"] });
  const badList = normalizeTermCfg({ shellMode: "native", startupCmds: "echo bad" });
  check("termcfg: invalid modes and non-array startup commands fall back to empty defaults",
    badMode.shellMode === "default" && badMode.startupCmds.length === 0 && badList.shellMode === "default" && badList.startupCmds.length === 0, { badMode, badList });
  check("termcfg: save validation rejects malformed values and accepts explicit clear",
    !validateTermCfg({ shellMode: "unknown" }).ok && !validateTermCfg({ shellMode: "native", startupCmds: "bad" }).ok && validateTermCfg(null).ok, "validation");
}

console.log("== @ parsing ==");
{
  const peers = await listPeers(env);
  const single = parseMentions("@b 帮忙看看", peers);
  check("single @b", single.targets.length === 1 && single.targets[0].serverId === "srv_iKia7rXG1fnD", single.mentions);
  const all = parseMentions("@all 跑测试", peers);
  check("@all -> 3 targets", all.targets.length === 3, all.targets.length);
  const grp = parseMentions("@group:core 巡检", peers);
  const grpIds = grp.targets.map((t) => t.serverId).sort();
  check("@group:core -> muse + b",
    JSON.stringify(grpIds) === JSON.stringify(["srv_iKia7rXG1fnD", "srv_yQkgP0HbFzXl"]), grpIds);
  const none = parseMentions("普通聊天没有@", peers);
  check("no mention -> 0 targets", none.targets.length === 0);
}

console.log("== CLOUDPEER route, platform validation and skill pins ==");
{
  const peers = await listPeers(env);
  const cloudPage = await (await worker.fetch(new Request("https://mesh.test/classic"), env, {})).text();
  check("CLOUDPEER: composer explains that unmentioned chat goes to cloud",
    cloudPage.includes('$("text").placeholder = "不 @ 默认交给云端；@name 派给 peer";'));

  const unmentioned = parseDispatch("列出平台状态", peers);
  const defaultTargets = routeMessageTargets(unmentioned.targets, "列出平台状态", unmentioned.isExec, "chat");
  check("CLOUDPEER: plain message defaults to the virtual platform role",
    defaultTargets.length === 1 && defaultTargets[0].serverId === CLOUD_ROLE_ID && cloudRolePeer().online === null);

  const explicitPeer = parseDispatch("@b 看磁盘", peers);
  const explicitTargets = routeMessageTargets(explicitPeer.targets, "@b 看磁盘", explicitPeer.isExec, "chat");
  check("CLOUDPEER: explicit @peer chat routes to the cloud role; the mention itself still parses to the peer",
    explicitTargets.length === 1 && explicitTargets[0].serverId === CLOUD_ROLE_ID
      && explicitPeer.targets.length === 1 && explicitPeer.targets[0].serverId === "srv_iKia7rXG1fnD");

  const explicitCloud = parseDispatch("@云端 列任务", peers);
  check("CLOUDPEER: @云端 resolves to the virtual platform role",
    explicitCloud.targets.length === 1 && explicitCloud.targets[0].serverId === CLOUD_ROLE_ID && hasMentionSyntax("@云端"));

  const strong = cloudRouteCandidates("查看 vps44 的磁盘", [{ serverId: "srv_vps44", name: "vps44", atName: "vps44" }]);
  const strongDecision = cloudRoleTargetDecision("查看 vps44 的磁盘", [], strong, "srv_vps44");
  check("CLOUDPEER: current machine name is strong unique routing evidence",
    strong.length === 1 && strongDecision.ok && strongDecision.source === "current");

  const cloudRoster = ["alpha", "beta", "gamma"].map((name, index) => ({
    serverId: "srv_cloud_" + name, name, atName: name, online: true, cloud: { enabled: true },
  }));
  const threeDispatch = routeMessageTargets([], "三台都跑 pwd", false, "chat", cloudRoster);
  const threeDecisions = cloudRoster.map((peer) => cloudRoleTargetDecision("三台都跑 pwd", [], cloudRoster, peer.serverId));
  check("CLOUDSMART: 三台都跑 pwd routes to the cloud role; collective resolution still yields three validated targets",
    threeDispatch.length === 1 && threeDispatch[0].serverId === CLOUD_ROLE_ID
      && threeDecisions.every((decision) => decision.ok && decision.targets.length === 3));
  check("CLOUDSMART: Arabic counts with spaces route to the cloud role the same way",
    routeMessageTargets([], "3 台都跑 pwd", false, "chat", cloudRoster).length === 1);

  const rosterWithOffline = [...cloudRoster,
    { serverId: "srv_cloud_offline", name: "offline", atName: "offline", online: false, cloud: { enabled: true } },
    { serverId: "srv_adapter_offline", name: "adapter-offline", atName: "adapter-offline", online: false, cloud: null }];
  const allDecision = resolveCollectiveCloudTargets("所有机器都跑 pwd", rosterWithOffline);
  check("CLOUDSMART: collective routing records only offline cloud peers for the batch summary",
    allDecision.ok && allDecision.targets.length === 3 && allDecision.skippedOffline.length === 1 && allDecision.skippedOffline[0].atName === "offline");
  const collectivePhrases = ["查看下每个机器的内存配置", "查看每个设备的内存", "所有客户机都查内存", "全部主机巡检", "每台电脑都跑 pwd"];
  check("CLOUDSMART2: machine/device/client/host/computer collective phrases all resolve the online roster",
    collectivePhrases.every((text) => {
      const resolved = resolveCollectiveCloudTargets(text, rosterWithOffline);
      return resolved.ok && resolved.targets.length === 3 && resolved.skippedOffline.length === 1;
    }) && routeMessageTargets([], collectivePhrases[0], false, "chat", rosterWithOffline).length === 1);

  const fiveDispatch = routeMessageTargets([], "五台都跑 pwd", false, "chat", cloudRoster);
  const fiveDecision = cloudRoleTargetDecision("五台都跑 pwd", [], cloudRoster, cloudRoster[0].serverId);
  check("CLOUDSMART: count mismatch falls back to cloud clarification instead of dispatch",
    fiveDispatch.length === 1 && fiveDispatch[0].serverId === CLOUD_ROLE_ID && !fiveDecision.ok && fiveDecision.reason === "count_mismatch");
  const storedMismatch = { matched: true, ok: false, reason: "count_mismatch", requestedCount: 5, actualCount: 3,
    targetIds: cloudRoster.map((peer) => peer.serverId), targetAtNames: cloudRoster.map((peer) => peer.atName), skippedOfflineIds: [], skippedOfflineAtNames: [] };
  const batchMismatch = cloudRoleTargetDecision("五台都跑 pwd", [], cloudRoster, cloudRoster[0].serverId, storedMismatch);
  check("CLOUDSMART2: stored count mismatch keeps its requested/actual counts for the clarification",
    !batchMismatch.ok && batchMismatch.reason === "count_mismatch" && batchMismatch.requestedCount === 5 && batchMismatch.actualCount === 3);
  const ambiguousRoster = [{ serverId: "srv_vps44", name: "vps44", atName: "vps44" }, { serverId: "srv_db02", name: "db02", atName: "db02" }];
  check("CLOUDSMART: singular follow-up with multiple recent candidates asks for clarification",
    cloudRoleTargetDecision("再看那台", ["检查 vps44 和 db02"], ambiguousRoster, "srv_vps44").reason === "ambiguous");
  check("CLOUDSMART: platform Cron list requests stay on the platform role",
    routeMessageTargets([], "列出所有定时任务", false, "chat", cloudRoster)[0].serverId === CLOUD_ROLE_ID);
  check("CLOUDSMART: peer roster queries stay on the platform role",
    routeMessageTargets([], "列出所有 peer", false, "chat", cloudRoster)[0].serverId === CLOUD_ROLE_ID);
  check("CLOUDSMART2: platform-object wording with 每个 still stays on the platform role",
    routeMessageTargets([], "每个任务都要检查设置", false, "chat", cloudRoster)[0].serverId === CLOUD_ROLE_ID);

  const candidates = [{ serverId: "srv_vps44", name: "vps44", atName: "vps44" }, { serverId: "srv_db02", name: "db02", atName: "db02" }];
  check("CLOUDPEER: multiple machine names refuse delegation",
    cloudRoleTargetDecision("比较 vps44 和 db02", [], candidates, "srv_vps44").reason === "ambiguous");
  check("CLOUDPEER: context is used only for an explicit follow-up and only from the latest turn",
    cloudRoleTargetDecision("继续看它", ["刚才检查 vps44", "旧消息提到 db02"], candidates, "srv_vps44").ok
      && cloudRoleTargetDecision("随便看看", ["旧消息提到 vps44"], candidates, "srv_vps44").reason === "unclear");

  const validCron = { action: "create", name: "disk-check", peerIds: ["srv_vps44"], kind: "agent", schedule: { type: "cron", expression: "0 9 * * 1", timezone: "UTC" }, prompt: "检查磁盘" };
  check("CLOUDPEER: platform Cron validates task parameters (empty peerIds = cloud-scope job, allowed)",
    validatePlatformToolArgs("platform_cron", validCron) === ""
      && validatePlatformToolArgs("platform_cron", { ...validCron, peerIds: [] }) === ""
      && !!validatePlatformToolArgs("platform_cron", { ...validCron, kind: "shell" })
      && !!validatePlatformToolArgs("platform_cron", { ...validCron, kind: "command" }));
  const cronDefault = normalizePlatformToolArgs("platform_cron", {
    action: "create", schedule: { type: "cron", expression: "*/10 * * * *" },
  });
  check("CLOUDSMART: cron create fills Asia/Shanghai when timezone is omitted",
    cronDefault.schedule.timezone === "Asia/Shanghai");

  const skill = await loadPlatformSkill(env);
  const installPrompt = buildPlatformSkillInstallPrompt(skill);
  check("CLOUDPEER: installed skill is embedded, complete and credential-free",
    !!skill && installPrompt.includes("BEGIN skills/mesh-platform/SKILL.md")
      && installPrompt.includes("END skills/mesh-platform/SKILL.md")
      && !platformTextContainsCredential(skill) && !platformTextContainsCredential(installPrompt)
      && buildPlatformSkillInstallPrompt("Bearer fake-token-value-123456789") === "");
  const cloudPrompt = cloudRoleSystemPrompt(skill, "@alpha（在线；云直连可用）", "auto", "周期随机 ping 测试");
  check("CLOUDSMART: prompt and platform skill define ping, random jitter, routing and concise receipts",
    [cloudPrompt, skill].every((text) => text.includes("ping -c 3 -W 2 1.1.1.1")
      && text.includes("RANDOM % 300") && text.includes("在线且云直连") && text.includes("error_kind")));
  const slashSkills = [{ name: "alpha-skill", body: "ALPHA BODY" }, { name: "beta-skill", body: "BETA BODY" }];
  const selectedSkillContext = assembleCloudSkillContext("BUILTIN BODY", slashSkills, "alpha-skill");
  check("SLASHUI explicit skill: the selected skill moves first and carries the exact annotation line",
    selectedSkillContext.startsWith("## Skill: alpha-skill\n\n用户显式调用了技能 alpha-skill，本轮以它为主指令\n\nALPHA BODY")
      && selectedSkillContext.indexOf("## Skill: alpha-skill") < selectedSkillContext.indexOf("BUILTIN BODY")
      && selectedSkillContext.indexOf("BUILTIN BODY") < selectedSkillContext.indexOf("## Skill: beta-skill")
      && !assembleCloudSkillContext("BUILTIN BODY", slashSkills).includes("用户显式调用了技能"), selectedSkillContext);
  const explicitTool = resolveExplicitCloudInvocation("/mcp__json-tools__lookup_item 处理下面的内容", slashSkills, ["mcp__json-tools__lookup_item"]);
  check("SLASHUI explicit MCP tool: a cached full name is recognized and adds the exact annotation line",
    explicitTool.kind === "tool" && explicitTool.name === "mcp__json-tools__lookup_item" && explicitTool.remainder === "处理下面的内容"
      && cloudRoleSystemPrompt("", "", "ask", "", "", "用户显式要求调用工具 mcp__json-tools__lookup_item 处理下面的内容")
        .includes("用户显式要求调用工具 mcp__json-tools__lookup_item 处理下面的内容"), explicitTool);
  const unmatchedSlash = resolveExplicitCloudInvocation("/not-a-skill 保持原文", slashSkills, ["mcp__json-tools__lookup_item"]);
  const slashHistory = [{ role: "user", content: "/alpha-skill 只改 LLM 历史" }, { role: "assistant", content: "旧回复" }];
  replaceExplicitInvocationInHistory(slashHistory, "/alpha-skill 只改 LLM 历史", "只改 LLM 历史");
  check("SLASHUI unmatched slash: no annotation or prefix stripping, while only the LLM history copy is shortened",
    unmatchedSlash.kind === "" && unmatchedSlash.remainder === "/not-a-skill 保持原文"
      && !assembleCloudSkillContext("BUILTIN BODY", slashSkills).includes("用户显式调用了技能")
      && !cloudRoleSystemPrompt("", "", "ask").includes("用户显式要求调用工具")
      && slashHistory[0].content === "只改 LLM 历史" && slashHistory[1].content === "旧回复", { unmatchedSlash, slashHistory });
  const skillFile = fs.readFileSync(new URL("./skills/mesh-platform/SKILL.md", import.meta.url), "utf8");
  check("CLOUDSMART2: cloud prompt and byte-identical platform skill forbid bouncing collective routing to the user",
    skill === skillFile && [cloudPrompt, skill].every((text) => text.includes("本条集体指代已由平台预解析")
      && text.includes("请写全机器名") && text.includes("ONECARD") && text.includes("每个")));
  const safe = sanitizePlatformData({ base_url: "https://user:pass@example.test/v1?token=fake-token", api_key: "fake-key", note: "Bearer fake-bearer-token" }, "fake-mesh-token-for-pin-only");
  check("CLOUDPEER: platform query sanitizes endpoint credentials and token-shaped output",
    safe.base_url === "https://example.test" && safe.api_key === "[已隐藏]" && !JSON.stringify(safe).includes("fake-bearer-token"));
}

console.log("== message -> task creation ==");
let batchAll;
{
  const before = dispatches.length;
  const tasksBefore = (await getTasks()).length;
  const r = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "@b 帮我跑一下测试" } });
  const d = await r.json();
  check("single chat dispatch: 1 cloud-role task (the cloud agent acts on @b itself)",
    r.status === 200 && d.tasks.length === 1 && d.tasks[0].peerId === CLOUD_ROLE_ID && d.tasks[0].kind === "agent", d);
  check("chat dispatch is not delivered via room", dispatches.length === before);

  const r2 = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "@all 把测试跑一遍" } });
  const d2 = await r2.json();
  batchAll = d2;
  check("@all chat: one cloud-role task carrying the batchId (fan-out happens inside the cloud agent)",
    d2.tasks.length === 1 && d2.tasks[0].peerId === CLOUD_ROLE_ID && !!d2.tasks[0].batchId, d2.tasks);
  const dt = await getTasks();
  check("task ledger lists created tasks", dt.length === tasksBefore + 2, dt.length);
}

console.log("== hop limit ==");
{
  const n0 = (await getTasks()).length;
  const r = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "a", text: "@b 继续", hop: 3 } });
  const d = await r.json();
  check("hop>=3 -> 403 hop_limit", r.status === 403 && d.error === "hop_limit", { status: r.status, d });
  check("hop>=3 -> no new tasks", (await getTasks()).length === n0);
  const r2 = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "a", text: "@b hop2 ok", hop: 2 } });
  check("hop=2 still dispatches", r2.status === 200);
}

console.log("== exec parsing (all forms) ==");
{
  const peers = await listPeers(env);
  const f1 = parseDispatch("@b /exec ls", peers);
  check("'@b /exec ls' -> exec, target b, command 'ls'",
    f1.isExec && f1.targets.length === 1 && f1.targets[0].serverId === "srv_iKia7rXG1fnD" && f1.prompt === "ls", f1);
  const f2 = parseDispatch("/exec @a ls", peers);
  check("'/exec @a ls' -> exec, target a, command 'ls'",
    f2.isExec && f2.targets.length === 1 && f2.targets[0].serverId === "srv_o8CtnstfictY" && f2.prompt === "ls", f2);
  const f3 = parseDispatch("@all /exec ls", peers);
  check("'@all /exec ls' -> exec, 3 targets, command 'ls'",
    f3.isExec && f3.targets.length === 3 && f3.prompt === "ls", f3);
  const f4 = parseDispatch("/exec ls", peers);
  check("'/exec ls' -> exec, 0 targets, command 'ls'",
    f4.isExec && f4.targets.length === 0 && f4.prompt === "ls", f4);
  const f5 = parseDispatch("@b 帮我跑测试", peers);
  check("plain @ message is not exec", !f5.isExec && f5.prompt === "帮我跑测试", f5);

  const r = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "/exec @a df -h" } });
  const d = await r.json();
  check("exec route: 1 exec task w/ command", d.tasks.length === 1 && d.tasks[0].kind === "exec", d.tasks);
  const disp = dispatches[dispatches.length - 1];
  check("exec payload carries command", disp.payload.type === "exec" && disp.payload.command.includes("df -h"), disp.payload);

  const r2 = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "@all /exec ls" } });
  const d2 = await r2.json();
  check("'@all /exec ls' route: 3 exec tasks (not agent tasks)",
    d2.tasks.length === 3 && d2.tasks.every((t) => t.kind === "exec"), d2.tasks);
  check("'@all /exec ls' payloads carry command 'ls'",
    dispatches.slice(-3).every((x) => x.payload.type === "exec" && x.payload.command === "ls"));

  const nT = (await getTasks()).length;
  const r3 = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "/exec ls" } });
  const d3 = await r3.json();
  check("'/exec ls' no target: 200, 0 tasks", r3.status === 200 && d3.tasks.length === 0, d3);
  check("'/exec ls' no target: no new tasks in ledger", (await getTasks()).length === nT);
  const msgs = await getMsgs();
  check("'/exec ls' no target: router notice posted",
    msgs.some((m) => m.kind === "notice" && m.sender === "mesh-router" && m.text.includes("/exec 需要指定目标")), msgs.map((m) => m.kind));
}

console.log("== adapter result -> one fan-in reply (NOCARD) ==");
{
  const rB = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "@all /exec summaryprobe" } });
  const tasks = (await rB.json()).tasks;
  check("exec batch for fan-in: 3 tasks, same batchId",
    tasks.length === 3 && new Set(tasks.map((t) => t.batchId)).size === 1, tasks);
  const fanInOf = (list) => list.find((m) => m.sender === "云端" && m.kind === "chat" && m.batchId === tasks[0].batchId);
  await applyAdapterResult(env, { taskId: tasks[0].id, status: "done", result: "tests passed", agentId: "a1" });
  let msgs = await getMsgs();
  const rt0 = msgs.find((m) => m.kind === "result" && m.batchId === tasks[0].batchId);
  const firstStoredTask = (await getTasks()).find((task) => task.id === tasks[0].id);
  check("peer result stays in the task ledger until the batch settles",
    !rt0 && !fanInOf(msgs) && firstStoredTask.result === "tests passed");
  await applyAdapterResult(env, { taskId: tasks[1].id, status: "done", result: "ok", agentId: "a2" });
  msgs = await getMsgs();
  check("no fan-in reply before all finish", !fanInOf(msgs));
  await applyAdapterResult(env, { taskId: tasks[2].id, status: "failed", error: "boom" });
  msgs = await getMsgs();
  const sum = fanInOf(msgs);
  check("fan-in reply posted after all finish/fail", !!sum, msgs.map((m) => m.kind));
  check("fan-in reply is cloud-authored and includes both raw successes and the failure",
    !!sum && sum.text.includes("tests passed") && sum.text.includes("✅ @b：ok") && sum.text.includes("❌ @muse：执行失败：boom"), sum);
  check("settled peer batch has no individual result messages",
    msgs.filter((m) => m.kind === "result" && m.batchId === tasks[0].batchId).length === 0);
  check("fan-in reply broadcast to room", broadcasts.some((b) => b.type === "message" && b.message && b.message.batchId === tasks[0].batchId && b.message.sender === "云端"));
  const t0 = (await getTasks()).find((t) => t.id === tasks[0].id);
  check("task status persisted (done + result)", t0.status === "done" && t0.result === "tests passed", t0);
  const bad = await applyAdapterResult(env, { taskId: "task_nope", status: "done" });
  check("unknown task -> 404", bad.status === 404, bad);
  const dup = await applyAdapterResult(env, { taskId: tasks[0].id, status: "failed", error: "late" });
  const t0b = (await getTasks()).find((t) => t.id === tasks[0].id);
  check("late result for terminal task is ignored", dup.task.status === "done" && t0b.status === "done" && t0b.result === "tests passed", t0b);
}

console.log("== fan-in race: concurrent fan-in triggers -> exactly one fan-in reply ==");
{
  const r = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "@all /exec raceprobe" } });
  const d = await r.json();
  const ts = d.tasks;
  check("race batch created (3 tasks)", ts.length === 3, ts);
  await applyAdapterResult(env, { taskId: ts[0].id, status: "done", result: "r0" });
  await applyAdapterResult(env, { taskId: ts[1].id, status: "done", result: "r1" });
  // The last task's result lands twice at the same instant (adapter
  // retry racing the cloud settle path): both settle calls pass the
  // not-yet-terminal read and both fan in. Production evidence:
  // batch_8x3rcrv2mwvip0ol got two identical summary rows this way.
  await Promise.all([
    applyAdapterResult(env, { taskId: ts[2].id, status: "done", result: "r2" }),
    applyAdapterResult(env, { taskId: ts[2].id, status: "done", result: "r2" }),
  ]);
  let msgs = await getMsgs();
  let sums = msgs.filter((m) => m.sender === "云端" && m.kind === "chat" && m.batchId === ts[0].batchId);
  check("concurrent duplicate settle posts exactly one fan-in reply", sums.length === 1, sums.map((s) => s.id));
  const sumB = broadcasts.filter((b) => b.type === "message" && b.message && b.message.sender === "云端" && b.message.batchId === ts[0].batchId);
  check("fan-in reply broadcast exactly once", sumB.length === 1, sumB.length);
  // Direct double-invoke of the fan-in itself (sweep racing a settle):
  const r2 = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "@all /exec raceprobe2" } });
  const d2 = await r2.json();
  const ts2 = d2.tasks;
  await applyAdapterResult(env, { taskId: ts2[0].id, status: "done", result: "x0" });
  await applyAdapterResult(env, { taskId: ts2[1].id, status: "done", result: "x1" });
  await applyAdapterResult(env, { taskId: ts2[2].id, status: "done", result: "x2" });
  msgs = await getMsgs();
  sums = msgs.filter((m) => m.sender === "云端" && m.kind === "chat" && m.batchId === ts2[0].batchId);
  check("settled batch keeps exactly one fan-in reply after extra fan-in calls", sums.length === 1, sums.map((s) => s.id));
  await Promise.all([maybeFanIn(env, ts2[0].batchId), maybeFanIn(env, ts2[0].batchId)]);
  msgs = await getMsgs();
  sums = msgs.filter((m) => m.sender === "云端" && m.kind === "chat" && m.batchId === ts2[0].batchId);
  check("concurrent maybeFanIn on a settled batch adds nothing", sums.length === 1, sums.map((s) => s.id));
}

console.log("== fan-in waits for active agent runs ==");
{
  const guardDispatch = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "@all /exec onecard-fanin-guard" } });
  const guardData = await guardDispatch.json();
  const guardBatch = guardData.tasks[0].batchId;
  const fakeRun = await createAgentRun(env, {
    taskId: null, peerId: guardData.tasks[0].peerId, batchId: guardBatch, instruction: "fan-in guard",
    endpoint: { id: "fan-in-guard-endpoint" }, model: "guard", mode: "ask",
    settings: { run_timeout_min: 0, budget_tokens: 1000, max_steps: 1 },
  });
  await Promise.all(guardData.tasks.map((task, index) => applyAdapterResult(env, {
    taskId: task.id, status: "done", result: "guard-" + index,
  })));
  let guardMessages = await getMsgs();
  check("ONECARD: terminal peer tasks do not fan in while their batch has an active role run",
    !guardMessages.some((message) => message.sender === "云端" && message.kind === "chat" && message.batchId === guardBatch));
  await settleAgentRun(env, fakeRun, "done", "role turn complete");
  guardMessages = await getMsgs();
  check("ONECARD: finishing the role run releases one cloud-authored fan-in reply",
    guardMessages.filter((message) => message.sender === "云端" && message.kind === "chat" && message.batchId === guardBatch).length === 1);
}

console.log("== phase2: model combobox + hover copy chip (page pins) ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("phase2 combo: both model inputs carry a dropdown list element",
    html.includes('id="agEpModelList"') && html.includes('id="agSetModelList"'), html.length);
  check("phase2 combo: combobox bound for the endpoint form and the global settings field",
    html.includes("function agModelFilter(") && html.includes('agComboBind("agEpModel", "agEpModelList"') && html.includes('agComboBind("agSetModel", "agSetModelList"'), html.length);
  check("phase2 combo: the comma-dump of model names is gone (short hint instead)",
    !html.includes("已存模型：") && html.includes("点「默认模型」框可选"), html.length);
  check("phase2 copychip: codeBlockHtml copy buttons hidden until hover/focus, with backing",
    html.includes(".mdPre>.mdCopy,.codeBlk>.mdCopy{opacity:0;pointer-events:none") && html.includes(".mdPre:hover>.mdCopy,.codeBlk:hover>.mdCopy"), html.length);
  const grabP = (name) => {
    const start = html.indexOf("function " + name);
    if (start < 0) return "";
    let i = html.indexOf("{", start), depth = 0;
    for (; i < html.length; i++) { if (html[i] === "{") depth++; else if (html[i] === "}") { depth--; if (!depth) break; } }
    return html.slice(start, i + 1);
  };
  const sb = { console };
  vm.createContext(sb);
  vm.runInContext(grabP("agModelFilter"), sb);
  const names = ["deepseek-chat", "DeepSeek-R1", "gpt-5.2", "claude-opus-4-5"];
  check("phase2 combo: filter is a case-insensitive substring match",
    JSON.stringify(sb.agModelFilter(names, "deepseek")) === JSON.stringify(["deepseek-chat", "DeepSeek-R1"]), sb.agModelFilter(names, "deepseek"));
  check("phase2 combo: empty query lists everything",
    sb.agModelFilter(names, "").length === 4);
  check("phase2 combo: an exact current value reopens the full list",
    sb.agModelFilter(names, "gpt-5.2").length === 4);
  check("phase2 combo: a query with no match yields an empty list (manual entry still possible)",
    sb.agModelFilter(names, "zzz").length === 0);
}

console.log("== offline peer -> cloud role only (skip moved into the agent layer) ==");
{
  await markPeerOnline(env, "srv_iKia7rXG1fnD", false);
  const before = dispatches.length;
  const r = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "@b 在吗" } });
  const d = await r.json();
  check("offline target: exactly one cloud-role task, no per-peer task is created at routing time",
    d.tasks.length === 1 && d.tasks[0].peerId === CLOUD_ROLE_ID && d.tasks[0].kind === "agent", d.tasks);
  check("offline target: no dispatch attempted", dispatches.length === before);
  const msgs = await getMsgs();
  check("offline routing posts no notice card; the only batch reply is the cloud run's own result",
    !msgs.some((m) => m.batchId === d.tasks[0].batchId && m.kind === "notice")
      && msgs.filter((m) => m.batchId === d.tasks[0].batchId && m.kind === "result" && m.sender === "云端").length === 1);
  await markPeerOnline(env, "srv_iKia7rXG1fnD", true);
}

console.log("== exec batch + stale sweep -> timeout fan-in ==");
let mixedBatch;
{
  // All peers online; their (fake) adapters never answer the exec batch.
  const r = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "@all /exec 巡检一轮" } });
  const d = await r.json();
  mixedBatch = d.tasks[0].batchId;
  check("exec batch: 3 tasks, all dispatched",
    d.tasks.length === 3 && d.tasks.every((t) => t.status === "dispatched"), d.tasks);
  let msgs = await getMsgs();
  check("exec batch: no fan-in reply while tasks pending",
    !msgs.some((m) => m.sender === "云端" && m.kind === "chat" && m.batchId === mixedBatch));
  const swept = await sweepStaleTasks(env, Date.now() + TASK_TIMEOUT_MS + 5000);
  check("sweep reaps stale tasks", swept >= 3, swept);
  const bt = (await getTasks()).filter((t) => t.batchId === mixedBatch);
  check("swept tasks are timeout (terminal)",
    bt.length === 3 && bt.every((t) => t.status === "timeout"), bt);
  msgs = await getMsgs();
  const sum = msgs.find((m) => m.sender === "云端" && m.kind === "chat" && m.batchId === mixedBatch);
  check("fan-in reply fires after sweep and mentions the timeouts",
    !!sum && sum.text.includes("⏰") && sum.text.includes("超时"), sum && sum.text);
  check("timeout batch has only the cloud fan-in reply and no per-task results",
    msgs.filter((m) => m.batchId === mixedBatch && m.kind === "result").length === 0
      && msgs.filter((m) => m.sender === "云端" && m.kind === "chat" && m.batchId === mixedBatch).length === 1);
}

console.log("== presence: ping refresh + effective-online window ==");
{
  const A = "srv_o8CtnstfictY";
  await markPeerOnline(env, A, true, Date.now() - 120000); // flag=1 but last_seen 120s ago
  let peers = await listPeers(env);
  check("stale last_seen -> effective offline despite flag=1",
    peers.find((p) => p.serverId === A).online === false, peers.find((p) => p.serverId === A));
  const wrote = await noteAdapterPing(env, A);
  check("adapter ping writes presence refresh", wrote === true);
  peers = await listPeers(env);
  check("after ping -> effective online again", peers.find((p) => p.serverId === A).online === true);
  const wrote2 = await noteAdapterPing(env, A);
  check("ping writes throttled (<20s apart)", wrote2 === false);
  await markPeerOnline(env, A, false);
  peers = await listPeers(env);
  check("flag=0 -> offline", peers.find((p) => p.serverId === A).online === false);
  await markPeerOnline(env, A, true);
}

console.log("== ssh stub ==");
{
  const r = await call("/api/ssh/hosts", { token: "test-token-123" });
  const d = await r.json();
  check("ssh hosts lists 3 peers, none configured yet", r.status === 200 && d.hosts.length === 3 && d.hosts.every((h) => h.configured === false), d);
}

console.log("== phase2: page (shadcn zinc + tabs + xterm) ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("page serves 200 with the shadcn dark zinc palette", r.status === 200 && html.includes("--background: 240 10% 3.9%") && html.includes("--foreground: 0 0% 98%"), r.status);
  const manifestResponse = await call("/manifest.webmanifest");
  const manifest = await manifestResponse.json();
  const platformSkill = await loadPlatformSkill(env);
  const workerSource = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  const generatedSkill = fs.readFileSync(new URL("./worker/platform-skill.js", import.meta.url), "utf8");
  const cliReadme = fs.readFileSync(new URL("./cli/README.md", import.meta.url), "utf8");
  check("SLASHUI rename: console, manifest and platform skill use paseoTerm while internal identifiers stay put",
    html.includes("<title>paseoTerm</title>") && html.includes('<div class="bname">paseoTerm</div>')
      && html.includes("paseoTerm 登录") && html.includes('name="apple-mobile-web-app-title" content="paseoTerm"')
      && manifestResponse.ok && manifest.name === "paseoTerm" && manifest.short_name === "paseoTerm"
      && platformSkill.includes("# paseoTerm 平台操作手册") && !platformSkill.includes("Paseo Mesh")
      && generatedSkill.includes("# paseoTerm 平台操作手册") && !generatedSkill.includes("Paseo Mesh")
      && workerSource.includes('CLOUD_ROLE_ID = "mesh-cloud-role"')
      && workerSource.includes('id: "mesh-platform", name: "mesh-platform"')
      && workerSource.includes("paseo-mesh-512.png")
      && cliReadme.includes("https://paseo-mesh.example.workers.dev") && cliReadme.includes(".mesh-token"),
    { title: html.match(/<title>([^<]*)<\/title>/)?.[1], manifest, skillTitle: platformSkill.split("\n").find((line) => line.startsWith("# ")) });
  check("CHATFLOW UI: virtual message window, history cursor and approval views are present",
    html.includes("function buildMsgMetrics(") && html.includes("function msgVirtualWindow(") && html.includes("before_ts=")
    && !html.includes('id="approvalBar"') && !html.includes('id="livebar"') && html.includes('id="approvalPanel"') && html.includes('id="approvalPendingList"')
    && html.includes("function scrollToMessage(") && html.includes("function renderApprovals("), html.length);
  check("CHATFLOW UI: the panel decides through the existing approval API",
    html.includes('fetch("/api/agent-runs/" + encodeURIComponent(runId) + "/approve"')
    && html.includes('event.target.closest(".approvalApprove")') && !html.includes("approvalStrip"), html.length);
  check("CHATFLOW UI: measured row-height changes preserve bottom follow and explicit message jumps release it",
    html.includes("function msgAtBottom(box)") && html.includes("var followBottom = msgFollowBottom;")
    && html.includes("if (followBottom) { box.scrollTop = box.scrollHeight; updateJumpBtn(); }")
    && html.includes("msgFollowBottom = false;"), html.length);
  check("CHATFLOW approval message actions resolve SVG and nested label clicks to their owning button",
    html.includes('t.closest(".apprOk,.apprNo,.apprNoCancel,.apprNoGo")')
    && html.includes('action.classList.contains("apprOk")') && html.includes("apprResolve(runId, body, action)"), html.length);
  check("CHATFLOW UI: approval panel is a mobile drawer and new controls keep 44px targets",
    html.includes("body.approvalDrawer #approvalPanel") && html.includes("body.approvalDrawer #approvalScrim")
    && html.includes("#approvalPanelClose{display:inline-flex") && html.includes(".approvalItemActions .btn{flex:1}")
    && html.includes(".btn,.tab-trigger,.menu-item,.select-trigger{min-height:44px}"), html.length);
  check("ONECARD PANELUI: bottom task and approval bars are removed; both live lists mount in the runs tab",
    !html.includes('id="livebar"') && !html.includes('id="approvalBar"') && !html.includes("approvalStrip")
      && html.includes('id="taskRunList"') && html.includes('id="runbar"')
      && html.includes('id="taskRunList"') && html.indexOf('id="taskRunList"') > html.indexOf('id="workPaneRuns"')
      && html.indexOf('id="runbar"') > html.indexOf('id="workPaneRuns"'), html.length);
  check("ONECARD PANELUI: persistent work panel has run/approval tabs and live count badges",
    html.includes('id="workTabRuns"') && html.includes('id="workPaneRuns"') && html.includes('id="runCountBadge"')
      && html.includes('id="workTabApprovals"') && html.includes('id="workPaneApprovals"') && html.includes('id="approvalTabCount"')
      && html.includes('sessionStorage.setItem("paseo-work-panel-tab", workPanelTab)')
      && html.includes('sessionStorage.getItem("paseo-work-panel-tab")') && html.includes('tabCount.classList.toggle("has", pending.length > 0)'), html.length);
  check("ONECARD PANELUI: left mobile drawer and scrim outrank chat overlays with an opaque panel",
    html.includes("z-index:100;background:var(--panel);transform:translateX(-106%)")
      && html.includes("#sideScrim{position:fixed;inset:0;background:var(--overlay);z-index:99")
      && html.includes("#jumpBtn{position:absolute;right:16px;bottom:calc(var(--composer-space) + 16px);z-index:60")
      && html.includes("#composerDock{position:absolute;left:var(--chat-gutter);right:var(--chat-gutter);bottom:12px;z-index:50")
      && html.includes("body.approvalDrawer #approvalPanel{display:flex;position:fixed;top:var(--tabs-height);right:0;bottom:0;z-index:72"), html.length);
  check("page uses the system font stack and the canonical surface tokens", html.includes('font-family:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif')
    && ["--card: 240 10% 3.9%", "--popover: 240 10% 3.9%", "--muted: 240 3.7% 15.9%", "--radius: 0.5rem"].every((token) => html.includes(token)));
  check("page defers terminal CSS/JS to versioned same-origin assets", html.includes("/assets/terminal.css?v=")
    && html.includes("/assets/terminal.js?v=") && html.includes("function termAssetsLoad()")
    && !html.includes("Default styles for xterm.js") && !html.includes("e.FitAddon=t()") && html.includes("new Terminal("));
  const termCssReply = await call("/assets/terminal.css?v=harness");
  const termCss = await termCssReply.text();
  check("terminal CSS route is immutable, same-origin and carries xterm defaults", termCssReply.status === 200
    && termCssReply.headers.get("content-type") === "text/css; charset=utf-8"
    && termCssReply.headers.get("cache-control") === "public, max-age=31536000, immutable"
    && termCss.includes(".xterm .xterm-viewport"));
  const termJsReply = await call("/assets/terminal.js?v=harness");
  const termJs = await termJsReply.text();
  check("terminal JS route is immutable, same-origin and carries xterm + FitAddon", termJsReply.status === 200
    && termJsReply.headers.get("content-type") === "text/javascript; charset=utf-8"
    && termJsReply.headers.get("cache-control") === "public, max-age=31536000, immutable"
    && termJs.includes("e.FitAddon=t()") && termJs.includes("e.Terminal="));
  check("page does not request external styles, fonts or scripts", !/<(?:script|link)\b[^>]+(?:src|href)=['"]https?:\/\//i.test(html) && !html.includes("sourceMappingURL="));
  check("page primary, destructive, focus and tabs use the shadcn roles",
    ["color:hsl(var(--primary-foreground));background:hsl(var(--primary))", ".btn-destructive{background:hsl(var(--destructive))",
      "0 0 0 4px hsl(var(--ring))", ".tab-trigger:is(.on,[data-state=active]", "border-radius:var(--radius-xl)"].every((rule) => html.includes(rule)));
  check("page settings switch and scoped service touch targets retain native controls",
    html.includes('id="agSetRedact" type="checkbox" role="switch"')
      && html.includes(":is(.chk,.svcPublicToggle,.cronCheck,#svcAdvanced summary,.mdDetails summary){min-height:44px}")
      && html.includes(".svcPublicToggle{display:flex;align-items:center;gap:8px;cursor:pointer;line-height:20px}"));
  check("shadcn review: login backdrop is opaque, the floating composer shares the history gutter and is a capsule",
    html.includes("#loginOverlay{align-items:safe center;z-index:120;padding:16px;background:var(--bg)")
    && /#msgs\{[^}]+padding:16px var\(--chat-gutter\)/.test(html)
    && /#composerDock\{[^}]+left:var\(--chat-gutter\);right:var\(--chat-gutter\)/.test(html)
    && /#bar\{[^}]+border-radius:999px/.test(html)
    && /#text\{[^}]+border:0;border-radius:0/.test(html)
    && /#text\{[^}]+outline:0;background:transparent;box-shadow:none/.test(html));
  check("shadcn review: settings tabs stay above the scroll body and save remains within reach",
    html.includes('class="agNav"') && html.indexOf('id="agTabSet"') > html.indexOf('class="agNav"')
      && html.indexOf('class="mbody"', html.indexOf('class="agNav"')) > html.indexOf('id="agTabSet"')
    && html.includes(".agSaveBar{position:sticky;bottom:0") && /class="agSaveBar"[^]*?id="agSetSave"/.test(html));
  check("page has 群聊/终端/文件 tabs", html.includes('data-tab="chat"') && html.includes('data-tab="term"') && html.includes('data-tab="files"'));
  check("page has terminal + transfer panels", html.includes("termPeer") && html.includes("transfers") && html.includes("fmTree"));
  check("SLASHUI runs: navigation, list endpoint, detail endpoint, polling and empty state are wired",
    html.includes('data-tab="runs"') && html.includes('id="tab-runs"') && html.includes('id="runHistoryList"')
      && html.includes('fetch("/api/agent-runs?limit=50"') && html.includes('fetch("/api/agent-runs/" + encodeURIComponent(id)')
      && html.includes("document.addEventListener(\"visibilitychange\"") && html.includes("setTimeout(function () { runHistoryTimer = null; runHistoryRefresh(); }, 60000)")
      && html.includes("暂无运行记录"));
  const extractRunFn = (name) => {
    const start = html.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = html.indexOf("{", start);
    for (; i < html.length; i++) { if (html[i] === "{") depth++; else if (html[i] === "}") { depth--; if (!depth) break; } }
    return html.slice(start, i + 1);
  };
  const runListEl = { innerHTML: "" }, runDetailEl = { innerHTML: "" };
  const runSandbox = {
    console,
    $: (id) => id === "runHistoryList" ? runListEl : id === "runHistoryDetail" ? runDetailEl : null,
    document: { hidden: false },
  };
  vm.createContext(runSandbox);
  vm.runInContext([
    extractRunFn("esc"), extractRunFn("runHistoryTime"), extractRunFn("runHistoryToken"), extractRunFn("runHistoryPeer"),
    extractRunFn("runHistoryStatus"), extractRunFn("runHistoryStatusClass"), extractRunFn("runHistoryStepStatus"),
    extractRunFn("runHistoryOneLine"), extractRunFn("runHistoryRowHtml"), extractRunFn("runHistoryDetailHtml"),
    extractRunFn("runHistoryRender"), "var runHistoryRows = [];", "var runHistoryExpanded = null;",
  ].join("\n"), runSandbox);
  const runRowHtml = vm.runInContext("runHistoryRowHtml({ id: 'run_ui_pin', created: 1700000000000, peerAt: 'alpha', instruction: '检查磁盘并回报结果', status: 'running', stepNo: 7, tokensIn: 1234567, tokensOut: 8901 }, false)", runSandbox);
  vm.runInContext("runHistoryRows = []; runHistoryRender(false)", runSandbox);
  const runDetailHtml = vm.runInContext("runHistoryDetailHtml({ run: { finalText: '全部完成' }, steps: [{ stepNo: 3, kind: 'tool', toolName: 'run_command', approval: 'auto', argsJson: '{\\\"command\\\":\\\"df -h\\\"}', resultJson: '{\\\"ok\\\":true}' }] })", runSandbox);
  check("SLASHUI runs: rows carry peer, status, step count and thousands-separated tokens; detail and empty state render",
    runRowHtml.includes("@alpha") && runRowHtml.includes("进行中") && runRowHtml.includes("检查磁盘并回报结果")
      && runRowHtml.includes("步数 <b>7</b>") && runRowHtml.includes("1,234,567") && runRowHtml.includes("8,901")
      && runDetailHtml.includes("#3") && runDetailHtml.includes("run_command") && runDetailHtml.includes("df -h")
      && runDetailHtml.includes("最终结果") && runDetailHtml.includes("全部完成")
      && runListEl.innerHTML.includes("暂无运行记录"), { runRowHtml, runDetailHtml, empty: runListEl.innerHTML });
}

console.log("== filemanager: page — full file manager ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("manager ids present (fmTree/fmPath/fmList/fmViewer/fmTabs/fmPeerBar)",
    html.includes('id="fmTree"') && html.includes('id="fmPath"') && html.includes('id="fmList"')
      && html.includes('id="fmViewer"') && html.includes('id="fmTabs"') && html.includes('id="fmPeerBar"'));
  check("manager modals present (fmNameModal + fmDelModal)",
    html.includes('id="fmNameModal"') && html.includes('id="fmDelModal"') && html.includes('id="fmDelConfirm"'));
  check("page JS uses fs_req RPC", html.includes("fs_req") && html.includes("fs_res"));
  check("drag-and-drop handlers present (dragover + drop + x-mesh-file)",
    html.includes("dragover") && html.includes('"drop"') && html.includes("application/x-mesh-file"));
  check("suggest usage present", html.includes('"suggest"') && html.includes('id="fmSuggest"'));
  // DEHARDCODE: the served page must carry NO per-peer fs table and none
  // of the three peers' path literals — home/sep/transferRoot now arrive
  // via /api/peers (fsHome/fsSep/fsRoot) and fmConst reads them there.
  check("dehardcode: served page has no PEER_FS table and no peer path literals",
    !html.includes("PEER_FS") && !html.includes("E:\\\\ubuntu\\\\app") && !html.includes("C:\\\\Users\\\\Administrator")
      && !html.includes("/data/data/com.termux/files/home") && !html.includes("/home/hatch/paseo-mesh-files"));
  check("dehardcode: fmConst reads the announced fs meta from peersCache",
    html.includes("function fmConst(") && html.includes("p.fsRoot") && html.includes("p.fsHome") && html.includes("function fmGuessSep("));
}

console.log("== FILEVIEW: content-based preview and hex states ==");
{
  const html = await (await call("/classic")).text();
  const extract = (name) => {
    const start = html.indexOf("function " + name + "(");
    if (start < 0) throw new Error("missing page function " + name);
    const open = html.indexOf("{", start);
    let depth = 0;
    for (let index = open; index < html.length; index++) {
      if (html[index] === "{") depth++;
      else if (html[index] === "}" && --depth === 0) return html.slice(start, index + 1);
    }
    throw new Error("unterminated page function " + name);
  };
  const preview = vm.createContext({
    URL,
    FM_INLINE_MAX: 1048576,
    FM_HEX_MAX: 1048576,
    MAXDOWNLOAD: 4 * 1048576,
    TextDecoder,
    b64decodeToBytes: (value) => new Uint8Array(Buffer.from(value, "base64")),
    esc: (value) => String(value),
    X_SVG: "x",
    document: { createElement: () => ({ className: "", innerHTML: "" }) },
    fmWirePane() {},
    fmHexPending: {},
    downloads: {},
    transfersMap: {},
    clearTimeout() {},
    fmTabById: (id) => preview.fileviewTabs?.[id] || null,
    fmRenderViewer() {},
  });
  vm.runInContext(["fmIsText", "fmReadApply", "fmReadFail", "fmHexFail", "fmSafeReadError", "fmMediaMime", "fmMediaLimitText", "fmPreviewLimitNote", "fmStartMedia", "fmErrorText", "fmHexHtml", "fmRenderPane"].map(extract).join("\n"), preview);
  const chineseB64 = Buffer.from("中文预览正常", "utf8").toString("base64");
  const utf8Accepted = vm.runInContext("fmIsText({mime:'application/octet-stream',contentB64:'" + chineseB64 + "'})", preview);
  const nulRejected = vm.runInContext("fmIsText({mime:'application/octet-stream',contentB64:'" + Buffer.from([0, 65]).toString("base64") + "'})", preview);
  const invalidUtf8Rejected = vm.runInContext("fmIsText({mime:'application/octet-stream',contentB64:'" + Buffer.from([255]).toString("base64") + "'})", preview);
  check("FILEVIEW: UTF-8 Chinese is text while NUL and invalid UTF-8 are binary", utf8Accepted && !nulRejected && !invalidUtf8Rejected);
  const binaryHtml = vm.runInContext("(() => { const tab = {name:'bytes',size:8,mime:'application/octet-stream',contentB64:'" + Buffer.from([0, 65]).toString("base64") + "'}; fmReadApply(tab,tab); fmRenderPane(tab); return tab.errorType + '|' + fmErrorText(tab) + '|' + tab.paneEl.innerHTML; })()", preview);
  check("FILEVIEW: binary error renders Chinese guidance with hex and download actions only",
    binaryHtml.includes("binary|这是二进制文件，无法按文本预览。") && binaryHtml.includes("8 B") && binaryHtml.includes("1,048,576 B") && binaryHtml.includes('data-tact="hex"')
      && binaryHtml.includes('data-tact="download"') && !binaryHtml.includes('data-tact="retry"')
      && !binaryHtml.includes("file is binary or too large to read inline"));
  const largeHtml = vm.runInContext("(() => { const tab = {name:'large',size:2097152,error:true,errorType:'large'}; fmRenderPane(tab); return fmErrorText(tab) + '|' + tab.paneEl.innerHTML; })()", preview);
  check("FILEVIEW: oversized error shows actual size and inline cap with download but no retry",
    largeHtml.includes("2,097,152 B") && largeHtml.includes("1,048,576 B")
      && largeHtml.includes('data-tact="download"') && !largeHtml.includes('data-tact="retry"'));
  const legacyLargeHtml = vm.runInContext("(() => { const tab = {name:'legacy-large',size:undefined,error:null,errorType:''}; fmReadFail(tab,new Error('File is too large to display')); fmRenderPane(tab); return tab.errorType + '|' + fmErrorText(tab) + '|' + tab.paneEl.innerHTML; })()", preview);
  check("FILEVIEW: legacy daemon size errors are localized and never offer retry",
    legacyLargeHtml.includes("large|文件大小 未知") && legacyLargeHtml.includes("1,048,576 B")
      && legacyLargeHtml.includes('data-tact="download"') && !legacyLargeHtml.includes('data-tact="retry"')
      && !legacyLargeHtml.includes("File is too large to display"));
  const mediaLargeHtml = vm.runInContext("(() => { const tab = {id:'mediaLarge',name:'large.jpg',size:5242880,mime:'image/jpeg',paneEl:null}; fmStartMedia(tab); return tab.errorType + '|' + fmErrorText(tab) + '|' + tab.paneEl.innerHTML; })()", preview);
  check("FILEVIEW E: media over its stream cap renders Chinese size/limit guidance and download only",
    mediaLargeHtml.includes("media-large|媒体文件大小 5,242,880 B") && mediaLargeHtml.includes("4,194,304 B")
      && mediaLargeHtml.includes('data-tact="download"') && !mediaLargeHtml.includes('data-tact="retry"'));
  const readHtml = vm.runInContext("(() => { const tab = {name:'read',size:8,error:true,errorType:'read',error:'网络失败'}; fmRenderPane(tab); return tab.paneEl.innerHTML; })()", preview);
  check("FILEVIEW: only an actual read failure gets a retry action", readHtml.includes('data-tact="retry"'));
  const mediaReadHtml = vm.runInContext("(() => { const tab = {name:'media.jpg',size:5242880,error:true,errorType:'media-read',error:'媒体读取失败'}; fmRenderPane(tab); return fmErrorText(tab) + '|' + tab.paneEl.innerHTML; })()", preview);
  check("FILEVIEW E: media read errors are Chinese and include actual size plus current media cap",
    mediaReadHtml.includes("媒体读取失败：媒体读取失败") && mediaReadHtml.includes("5,242,880 B") && mediaReadHtml.includes("4,194,304 B")
      && mediaReadHtml.includes('data-tact="media"'));
  preview.fileviewTabs = { binaryStream: { id: "binaryStream", name: "bytes", size: 8, loading: true, paneEl: null } };
  preview.fmHexPending.binaryStream = { tabId: "binaryStream", timer: 1 };
  const binaryStreamHtml = vm.runInContext("(() => { fmHexFail('binaryStream', Object.assign(new Error('file is binary or too large to read inline'), { code: 'file_binary', size: 8 }), false); return fmRenderText = fmTabById('binaryStream').paneEl.innerHTML; })()", preview);
  check("FILEVIEW: a binary stream refusal stays Chinese and never becomes a retry error",
    binaryStreamHtml.includes("这是二进制文件，无法按文本预览。")
      && binaryStreamHtml.includes('data-tact="hex"') && binaryStreamHtml.includes('data-tact="download"')
      && !binaryStreamHtml.includes('data-tact="retry"') && !binaryStreamHtml.includes("file is binary or too large to read inline"));
  const hexHtml = vm.runInContext("fmHexHtml(new Uint8Array([65,0,127]))", preview);
  check("FILEVIEW: hex view has offset, hex and ASCII columns", hexHtml.includes("偏移") && hexHtml.includes("十六进制") && hexHtml.includes("ASCII") && hexHtml.includes("00000000"));
}

console.log("== FILEVIEW: engine reports binary and size separately ==");
{
  const client = createPaseoEngine({ openSocket: async () => { throw new Error("unused"); } })
    .connectPeer({ serverId: "srv_fileview", relayEndpoint: "unused", useTls: false }, "fileview-harness");
  client.request = async () => ({ file: { encoding: "none", size: 8 } });
  const binary = await client.readFileBytes("/home/x", "passwd").catch((error) => error);
  client.request = async () => ({ file: { encoding: "none", size: 2097152 } });
  const large = await client.readFileBytes("/home/x", "large.bin", 1048576).catch((error) => error);
  check("FILEVIEW: engine tags small binary separately and preserves actual size / inline cap",
    binary.code === "file_binary" && binary.size === 8
      && large.code === "file_too_large" && large.size === 2097152 && large.maxBytes === 1048576);
}

console.log("== pathfix: page — canonical absolute current path ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("page has fmIsAbs canonical-path guard", html.includes("function fmIsAbs"));
  check("fmLoad + tree toggle adopt r.path only when absolute",
    (html.split("fmIsAbs(r.path").length - 1) >= 2);
  check("suggestions are prefix-filtered client-side (fragLow)",
    html.includes("fragLow") && html.includes("dirPart"));
  check("renaming an entry retargets its open tabs and refreshes the parent",
    html.includes("fmRetargetFiles(peerId, abs, result.path || fmJoin(parent, name, sep))") && html.includes("tab.path = newPath + tab.path.slice(oldPath.length)"));
  check("breadcrumb drive-root label is the bare drive (no doubled separator)",
    html.includes("segs.push({ label: parts[0], path: cur2 })") &&
    !html.includes("label: parts[0] + sep"));
}

console.log("== phase2: adapter sandbox (unit) ==");
{
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-sbx-"));
  check("sandbox resolves a nested relative path",
    resolveSandboxPath("a/b.txt", base) === path.join(base, "a", "b.txt"));
  let rejected = 0;
  for (const bad of ["../evil", "/etc/passwd", "a/../../evil", "..", ""]) {
    try { resolveSandboxPath(bad, base); } catch { rejected++; }
  }
  check("sandbox rejects escapes + absolute paths (5 cases)", rejected === 5, rejected);
  check("adapter delegates the configured cap instead of imposing a stale 64 MiB limit", ADP_MAX_FILE_BYTES === Number.MAX_SAFE_INTEGER, ADP_MAX_FILE_BYTES);
  check("adapter chunk size is 192 KiB", ADP_CHUNK === 196608, ADP_CHUNK);
}

const MUSE_ID = "srv_yQkgP0HbFzXl", A_ID = "srv_o8CtnstfictY", B_ID = "srv_iKia7rXG1fnD";
const room = new MeshRoom({ waitUntil: (p) => { if (p && p.catch) p.catch(() => {}); } }, env);

console.log("== CLOUDSMART: natural-language multi-peer task fan-out ==");
{
  const quietRooms = { idFromName: (name) => name, get: () => ({ fetch: async () => Response.json({ ok: true, delivered: true }) }) };
  const fanoutEnv = { DB: createMemoryDB(), ROOMS: quietRooms };
  await ensureInit(fanoutEnv);
  const peers = ["alpha", "beta", "gamma", "offline"];
  for (const name of peers) {
    const id = "srv_cloudsmart_" + name;
    await fanoutEnv.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(id, name, name, "relay.test", "[]", "CLOUDSMART harness peer", "paseo").run();
    await fanoutEnv.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, "", "", 1, "/home/test", "", "/home/test", "/home/test/files", "/", Date.now()).run();
    if (name !== "offline") await markPeerOnline(fanoutEnv, id, true);
  }
  const fanout = await createMessageWithTasks(fanoutEnv, { sender: "user", text: "三台都跑 pwd" });
  const messageRows = (await fanoutEnv.DB.prepare("SELECT * FROM messages ORDER BY ts DESC LIMIT ?").bind(20).all()).results;
  const expectedIds = peers.slice(0, 3).map((name) => "srv_cloudsmart_" + name).sort();
  check("CLOUDSMART: one collective batch creates exactly one cloud-role task (fan-out lives inside the run)",
    fanout.tasks.length === 1 && fanout.tasks[0].peerId === CLOUD_ROLE_ID
      && fanout.tasks[0].batchId === fanout.message.batchId, fanout.tasks);
  const storedResolution = await loadBatchCollectiveResolution(fanoutEnv, fanout.message.batchId);
  check("CLOUDSMART: the batch stores the online target set and the offline skip for the cloud run",
    !!storedResolution && storedResolution.ok
      && JSON.stringify([...(storedResolution.targetIds || [])].sort()) === JSON.stringify(expectedIds)
      && (storedResolution.skippedOfflineIds || []).length === 1 && storedResolution.skippedOfflineIds[0] === "srv_cloudsmart_offline"
      && messageRows.filter((message) => message.batch_id === fanout.message.batchId && (message.kind === "result" || message.kind === "notice")).length === 0, storedResolution);
}

console.log("== CLOUDSMART2: batch collective resolution reaches cloud-role fan-out ==");
{
  const quietRooms = { idFromName: (name) => name, get: () => ({ fetch: async () => Response.json({ ok: true, delivered: true }) }) };
  const cs2Env = { DB: createMemoryDB(), ROOMS: quietRooms };
  await ensureInit(cs2Env);
  const names = ["alpha", "beta", "gamma", "offline"];
  for (const name of names) {
    const id = "srv_cloudsmart2_" + name;
    await cs2Env.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(id, name, name, "relay.test", "[]", "CLOUDSMART2 harness peer", "paseo").run();
    await cs2Env.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, "", "", 1, "/home/test", "", "/home/test", "/home/test/files", "/", Date.now()).run();
    if (name !== "offline") await markPeerOnline(cs2Env, id, true);
  }
  const endpointId = "ep_cloudsmart2";
  await cs2Env.DB.prepare("INSERT INTO llm_endpoints (id, name, base_url, api_key_enc, api_key_iv, api_style, models_json, default_model, custom_headers_json, max_retries, is_default, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(endpointId, "CLOUDSMART2", "https://llm.test/v1", "", "", "openai", JSON.stringify([{ name: "fake-model" }]), "fake-model", "{}", 0, 1, Date.now(), Date.now()).run();
  await saveLlmSettings(cs2Env, {
    active_endpoint_id: endpointId, active_model: "fake-model", default_mode: "auto", max_steps: 8,
    run_timeout_min: 5, budget_tokens: 200000, approval_timeout_s: 300, redact_tool_results: 1,
    session_ctx_limit: 100000,
  });

  const sourceText = "查看下每个机器的内存配置";
  const inbound = await createMessageWithTasks(cs2Env, { sender: "user", text: sourceText, kind: "chat" });
  const stored = await loadBatchCollectiveResolution(cs2Env, inbound.message.batchId);
  const storedTargets = stored?.targetIds || [];
  const expectedTargets = ["alpha", "beta", "gamma"].map((name) => "srv_cloudsmart2_" + name).sort();
  check("CLOUDSMART2: ingress stores one online-only collective target set on the source batch",
    !!stored && stored.ok && JSON.stringify([...storedTargets].sort()) === JSON.stringify(expectedTargets)
      && stored.skippedOfflineIds.length === 1 && stored.skippedOfflineIds[0] === "srv_cloudsmart2_offline", stored);

  const context = formatCollectiveResolutionContext(stored);
  const skill = await loadPlatformSkill(cs2Env);
  const roster = await buildCloudPeerRoster(cs2Env, await listPeers(cs2Env), new Map());
  const prompt = cloudRoleSystemPrompt(skill, roster, "auto", sourceText, context);
  check("CLOUDSMART2: cloud-role context lists online targets for one fan-out and excluded offline names without bouncing to the user",
    context.includes("目标 = @alpha、@beta、@gamma（在线）") && context.includes("已排除的离线 = @offline")
      && context.includes("直接调用一次 run_on_peers") && !context.includes("请写全机器名")
      && prompt.includes(context) && prompt.includes("当前设备名册") && prompt.includes("@alpha"), context);
  const allOffline = resolveCollectiveCloudTargets("查看每个设备的内存", (await listPeers(cs2Env))
    .filter((peer) => peer.serverId.startsWith("srv_cloudsmart2_")).map((peer) => ({ ...peer, online: false })));
  const offlineContext = formatCollectiveResolutionContext(allOffline);
  check("CLOUDSMART2: an all-offline collective set asks for one ONECARD-style offline line, not a name request",
    !allOffline.ok && allOffline.reason === "no_online_targets" && offlineContext.includes("目标 = 无（全部离线）")
      && offlineContext.includes("ONECARD") && offlineContext.includes("@offline") && !offlineContext.includes("请写全机器名"), offlineContext);

  const taskRows = (await cs2Env.DB.prepare("SELECT * FROM tasks WHERE batch_id = ?").bind(inbound.message.batchId).all()).results;
  const fanoutTasks = taskRows.filter((task) => expectedTargets.includes(task.peer_id));
  const delegateTasks = taskRows.filter((task) => String(task.prompt || "").startsWith("CLOUDSMART2_BRIEF_"));
  check("CLOUDSMART2: pre-resolved collective targets create no per-peer or delegate task; one cloud task carries the batch and the context points to one run_on_peers fan-out",
    context.includes("run_on_peers") && context.includes("@alpha") && context.includes("@beta") && context.includes("@gamma")
      && fanoutTasks.length === 0 && taskRows.length === 1 && taskRows[0].peer_id === CLOUD_ROLE_ID
      && delegateTasks.length === 0
      && !CLOUD_ROLE_TOOLS.some((tool) => tool.function.name === "delegate_task"), { context, fanoutTasks, delegateTasks });

  const ambiguousText = "帮我看看那台机器";
  const ambiguousInbound = await createMessageWithTasks(cs2Env, { sender: "user", text: ambiguousText, kind: "chat" });
  const ambiguousPeers = await listPeers(cs2Env);
  const ambiguousResult = cloudRoleTargetDecision(ambiguousText, [], ambiguousPeers, "srv_cloudsmart2_alpha");
  const ambiguousTasks = (await cs2Env.DB.prepare("SELECT * FROM tasks WHERE batch_id = ?").bind(ambiguousInbound.message.batchId).all()).results
    .filter((task) => expectedTargets.includes(task.peer_id));
  check("CLOUDSMART2: ambiguous non-collective wording still resolves as unclear and creates no peer task",
    !ambiguousResult.ok && ambiguousTasks.length === 0, { ambiguousResult, ambiguousTasks });
}

console.log("== FANOUT: cloud role fan-out, roster injection and direct-execution discipline ==");
{
  const MASTER_F = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const envF = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", SSH_MASTER_KEY: MASTER_F };
  await ensureInit(envF);
  const nowF = Date.now();
  const fanoutPeers = [
    { id: "ssh-fanout-alpha", at: "alpha", host: "alpha.test", online: 1, providers: '["pi","claude"]', groups: '["core"]' },
    { id: "ssh-fanout-beta", at: "beta", host: "beta.test", online: 1, providers: '["codex"]', groups: "[]" },
    { id: "ssh-fanout-bad", at: "bad", host: "bad.test", online: 1, providers: "[]", groups: "[]" },
    { id: "ssh-fanout-offline", at: "offline", host: "offline.test", online: 0, providers: '["pi"]', groups: "[]" },
  ];
  for (const peer of fanoutPeers) {
    const enc = await encryptCloudSshKey(MASTER_F, "FAKE-FANOUT-KEY");
    await envF.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(peer.id, peer.at, peer.at, "", peer.providers, peer.groups, "FANOUT harness peer", "ssh").run();
    await markPeerOnline(envF, peer.id, !!peer.online, nowF);
    await envF.DB.prepare("INSERT OR REPLACE INTO ssh_cloud_peers (id, name, at_name, host, port, user, sandbox_dir, fingerprint, key_enc, key_iv, enabled, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(peer.id, peer.at, peer.at, peer.host, 22, "tester", "~/paseo-mesh-files", "SHA256:fanout", enc.keyEnc, enc.keyIv, 1, nowF).run();
  }
  const fanoutCalls = [];
  _setCloudSshEngineForTests({
    async exec(cfg, command) {
      fanoutCalls.push({ host: cfg.host, command });
      if (cfg.host === "offline.test") throw new Error("offline peer must not execute");
      if (cfg.host === "bad.test") return { exitCode: 2, stdout: "bad-out", stderr: "bad-err", error: "exit code 2", timedOut: false };
      return { exitCode: 0, stdout: "pwd:" + cfg.host, stderr: "", error: "", timedOut: false };
    },
  });
  const roomF = new MeshRoom({}, envF);
  const settingsF = { agent_exec_tool_timeout_max_s: 30, agent_result_cap_chars: 64000, redact_tool_results: true };
  const runF = { id: "run_fanout_pin", peer_id: CLOUD_ROLE_ID, batch_id: "batch_fanout_pin", instruction: "pwd", step_no: 0, mode: "auto" };
  try {
    const namesF = CLOUD_ROLE_TOOLS.map((tool) => tool.function.name);
    const srcF = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
    check("FANOUT: cloud tool table removes delegate_task and exposes run_on_peers",
      namesF.includes("run_on_peers") && !namesF.includes("delegate_task") && !srcF.includes("agentStartDelegate")
        && !srcF.includes('name: "delegate_task"')
        && !cloudRoleSystemPrompt("", "", "ask").includes("delegate_task")
        && cloudRoleSystemPrompt("", "", "ask").includes("run_on_peers"));

    const validFanout = { command: "pwd", targets: ["@alpha", "ssh-fanout-beta"], timeout_s: 10 };
    check("FANOUT: run_on_peers validates command, targets and timeout before execution",
      validatePlatformToolArgs("run_on_peers", validFanout) === ""
        && !!validatePlatformToolArgs("run_on_peers", { command: " " })
        && !!validatePlatformToolArgs("run_on_peers", { command: "pwd", targets: "all" })
        && !!validatePlatformToolArgs("run_on_peers", { command: "pwd", targets: [] })
        && !!validatePlatformToolArgs("run_on_peers", { command: "pwd", timeout_s: 0 }));

    const countF = async (sql) => (await envF.DB.prepare(sql).all()).results.length;
    const tasksBeforeFanout = await countF("SELECT * FROM tasks ORDER BY created DESC");
    const messagesBeforeFanout = await countF("SELECT * FROM messages ORDER BY ts DESC");
    const fanout = await roomF.agentExecTool(runF, "run_on_peers", {
      command: "pwd", targets: ["alpha", "@beta", "bad", "offline"],
    }, settingsF);
    const byPeer = Object.fromEntries(fanout.results.map((item) => [item.peer, item]));
    check("FANOUT: fake SSH engine aggregates multiple successes, isolates one failure and skips offline",
      fanout.results.length === 4 && fanout.succeeded === 2 && fanout.failed === 1 && fanout.skipped === 1
        && fanout.ok === false && byPeer["@alpha"].ok === true && byPeer["@alpha"].exitCode === 0
        && byPeer["@beta"].ok === true && byPeer["@beta"].stdout === "pwd:beta.test"
        && byPeer["@bad"].ok === false && byPeer["@bad"].exitCode === 2 && byPeer["@bad"].stderr === "bad-err"
        && byPeer["@offline"].skipped === "offline" && byPeer["@offline"].ok === false
        && fanoutCalls.length === 3 && !fanoutCalls.some((call) => call.host === "offline.test"), fanout);
    check("FANOUT: run_on_peers stays inside the run and creates no chat task or group message",
      await countF("SELECT * FROM tasks ORDER BY created DESC") === tasksBeforeFanout
        && await countF("SELECT * FROM messages ORDER BY ts DESC") === messagesBeforeFanout);

    const onlineOnly = await roomF.agentExecTool(runF, "run_on_peers", { command: "pwd" }, settingsF);
    check("FANOUT: omitted targets fan out to online peers only",
      onlineOnly.results.length === 3 && onlineOnly.results.every((item) => item.skipped !== "offline")
        && onlineOnly.succeeded === 2 && onlineOnly.failed === 1, onlineOnly);

    const lowRisk = agentToolRisk("run_on_peers", { command: "pwd" });
    const mediumRisk = agentToolRisk("run_on_peers", { command: "touch /tmp/fanout-pin" });
    const criticalRisk = agentToolRisk("run_on_peers", { command: "rm -rf /tmp/fanout-pin" });
    const blockedRisk = agentToolRisk("run_on_peers", { command: "rm -rf /" });
    check("FANOUT: risk follows the command and destructive commands stay hard-blocked",
      lowRisk.level === "low" && mediumRisk.level === "medium" && criticalRisk.level === "critical" && blockedRisk.level === "blocked"
        && agentGateDecision("plan", "medium", "run_on_peers", lowRisk.level) === "plan"
        && agentGateDecision("ask", "medium", "run_on_peers", lowRisk.level) === "approve"
        && agentGateDecision("ask", "medium", "run_on_peers", criticalRisk.level) === "confirm"
        && agentGateDecision("bypass", "medium", "run_on_peers", blockedRisk.level) === "block",
      { lowRisk, mediumRisk, criticalRisk, blockedRisk });
    check("FANOUT: approval card names the command and target set",
      agentApprovalSummary("run_on_peers", { command: "pwd", targets: ["@alpha", "@beta"] }).includes("$ pwd")
        && agentApprovalSummary("run_on_peers", { command: "pwd", targets: ["@alpha", "@beta"] }).includes("@alpha、@beta"));

    const rosterPeers = [
      { serverId: "srv_roster_alpha", atName: "alpha", online: true, kind: "paseo", cloud: { enabled: true, kind: "paseo", home: "/home/alpha" }, groups: ["core"], fsHome: "/home/alpha", fsSep: "/" },
      { serverId: "srv_roster_beta", atName: "beta", online: false, kind: "ssh", cloud: { enabled: true, kind: "ssh" }, groups: [], fsHome: "", fsSep: "/" },
      { serverId: "srv_roster_gamma", atName: "gamma", online: true, kind: "paseo", cloud: null, groups: ["lab"], fsHome: "", fsSep: "/" },
    ];
    const rosterMeta = new Map([
      ["srv_roster_alpha", { providers: ["pi", "claude"], shell: "/bin/bash" }],
      ["srv_roster_beta", { providers: [] }],
      ["srv_roster_gamma", { providers: ["codex"], shell: null }],
    ]);
    const rosterBlock = cloudPeerRoster(rosterPeers, rosterMeta);
    const rosterPrompt = cloudRoleSystemPrompt("", rosterBlock, "ask");
    check("FANOUT: live roster block is injected with channel/platform/home/shell/group and unknown markers",
      rosterPrompt.includes("当前设备名册") && rosterPrompt.includes("不要再调用 platform_query")
        && rosterPrompt.includes("@alpha · 在线 · Paseo · 平台 POSIX（分隔符 /） · home /home/alpha · shell bash · 分组 core")
        && rosterPrompt.includes("@beta · 离线 · SSH · 平台 POSIX（分隔符 /） · home 未知 · shell 未知 · 分组 -")
        && rosterPrompt.includes("@gamma · 在线 · 未知 · 平台 POSIX（分隔符 /） · home 未知 · shell - · 分组 lab"), rosterPrompt);
    const changedRoster = cloudPeerRoster([
      { ...rosterPeers[0], online: false, fsHome: "/srv/alpha" },
    ], rosterMeta);
    const changedPrompt = cloudRoleSystemPrompt("", changedRoster, "ask");
    check("FANOUT: roster changes with the peers passed at assembly time and is not cached",
      changedPrompt.includes("@alpha · 离线 · Paseo · 平台 POSIX（分隔符 /） · home /srv/alpha")
        && !changedPrompt.includes("@alpha · 在线 · Paseo · 平台 POSIX（分隔符 /） · home /home/alpha"), changedPrompt);

    const skillF = await loadPlatformSkill(envF);
    check("FANOUT: platform skill contains the four direct-execution disciplines",
      skillF.includes("简单命令（查状态、跑一条命令、看个输出）直接执行")
        && skillF.includes("禁止为了理解平台去读宿主机文件系统、仓库源码、CLI 工具或配置文件")
        && skillF.includes("禁止用发消息的方式替自己干活")
        && skillF.includes("集体指代（所有设备/每台/都）指名册中在线者，先在云端分解并按平台分组扇出"));
    check("FANOUT: platform skill removes delegation instructions and teaches run_on_peers",
      !skillF.includes("delegate_task") && !skillF.includes("辅 Agent") && skillF.includes("run_on_peers"));
    const fanoutTool = CLOUD_ROLE_TOOLS.find((tool) => tool.function.name === "run_on_peers");
    check("FANOUT+ADDENDUM: tool description, system prompt and skill make the model judge the target set",
      fanoutTool?.function.description.includes("目标集合由你根据用户指代和注入名册判断")
        && fanoutTool.function.description.includes("仅在确需全体时使用")
        && cloudRoleSystemPrompt("", "", "ask").includes("目标集合由你按用户指代和名册判断")
        && skillF.includes("目标集合由你判断")
        && skillF.includes("不设一律全部在线的死规则")
        && skillF.includes("实在判断不了才向用户问一句")
        && skillF.includes("没点名但上下文显然只有一台相关"));
    check("FANOUT: typed confirmation word follows the first command word",
      agentConfirmWord("run_on_peers", { command: "pwd -P" }) === "pwd");
  } finally {
    _setCloudSshEngineForTests(null);
  }
}

console.log("== CLOUDSMART: platform Cron list tool dispatch ==");
{
  const pinJobId = "cronjob_11111111-1111-4111-8111-111111111111";
  const originalListJobs = room.cron.listJobs.bind(room.cron);
  const originalCronFetch = room.cron.fetch.bind(room.cron);
  let cronListRequest = null;
  room.cron.listJobs = async () => [{ id: pinJobId, name: "cloudsmart-list-pin" }];
  room.cron.fetch = async (request, url) => {
    cronListRequest = { method: request.method, path: url.pathname };
    return originalCronFetch(request, url);
  };
  const listed = await room.agentPlatformTool({ mode: "auto" }, "platform_cron", { action: "list" });
  room.cron.listJobs = originalListJobs;
  room.cron.fetch = originalCronFetch;
  check("CLOUDSMART: platform_cron list reaches GET /internal/cron and returns stored jobs",
    cronListRequest?.method === "GET" && cronListRequest.path === "/internal/cron"
      && listed.ok && listed.jobs.some((job) => job.id === pinJobId && job.name === "cloudsmart-list-pin"));
}

console.log("== phase2: terminal — adapter ALLOW_EXEC gate (core level) ==");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-term-"));
  const sent = [];
  const core = createAdapterCore({ send: (o) => sent.push(o), config: { allowExec: false, filesDir: dir } });
  await core.handleMessage({ type: "term_open", sessionId: "s-off" });
  check("term_open refused when ALLOW_EXEC off, explicit error text",
    sent.some((m) => m.type === "term_error" && m.sessionId === "s-off" && m.error.includes("ALLOW_EXEC is not 1")), sent);
  core.shutdown();
}

console.log("== phase2: terminal — real shell through the adapter core ==");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-term-"));
  const sent = [];
  const core = createAdapterCore({ send: (o) => sent.push(o), config: { allowExec: true, filesDir: dir } });
  await core.handleMessage({ type: "term_open", sessionId: "real1" });
  check("real shell opens (term_opened)", sent.some((m) => m.type === "term_opened" && m.sessionId === "real1"), sent.map((m) => m.type));
  await core.handleMessage({ type: "term_input", sessionId: "real1", data: "echo MESH_$((40+2))_OK\n" });
  const echoed = await until(
    () => sent.some((m) => m.type === "term_output" && m.data.includes("MESH_42_OK")),
    6000, "shell output");
  check("shell actually executed input (computed marker in output)", echoed, sent.filter((m) => m.type === "term_output").map((m) => m.data));
  await core.handleMessage({ type: "term_close", sessionId: "real1" });
  core.shutdown();
}

console.log("== phase2: terminal — DO routing, offline, session cap ==");
{
  const aSock = await roomConnect(room, "/adapter?peer=" + MUSE_ID);
  const aGot = [];
  aSock.addEventListener("message", (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    aGot.push(m);
    if (m.type === "term_open") aSock.send(JSON.stringify({ type: "term_opened", sessionId: m.sessionId }));
    if (m.type === "term_input") aSock.send(JSON.stringify({ type: "term_output", sessionId: m.sessionId, data: "echo:" + m.data }));
  });
  const bSock = await roomConnect(room, "/ws");
  const browser = browserEndpoint(bSock);
  browser.send({ type: "term_open", sessionId: "t1", peerId: MUSE_ID });
  check("term_open routed browser -> adapter",
    await until(() => aGot.some((m) => m.type === "term_open" && m.sessionId === "t1"), 3000, "open fwd"));
  check("term_opened routed adapter -> browser",
    await until(() => browser.inbox.some((m) => m.type === "term_opened" && m.sessionId === "t1"), 3000, "opened back"));
  browser.send({ type: "term_input", sessionId: "t1", data: "ls\n" });
  check("term_input/term_output routed both ways",
    await until(() => browser.inbox.some((m) => m.type === "term_output" && m.sessionId === "t1" && m.data === "echo:ls\n"), 3000, "output back"));
  browser.send({ type: "term_open", sessionId: "t-off", peerId: B_ID });
  check("term_open to offline peer -> term_error (peer offline)",
    await until(() => browser.inbox.some((m) => m.type === "term_error" && m.sessionId === "t-off" && m.error.includes("peer offline")), 3000, "offline err"));
  for (const sid of ["t2", "t3", "t4"]) browser.send({ type: "term_open", sessionId: sid, peerId: MUSE_ID });
  await until(() => aGot.filter((m) => m.type === "term_open").length >= 4, 3000, "4 sessions open");
  // TERM-PERSIST (B): the per-peer cap is gone (it was a mesh-side
  // limit, not a daemon rule) — 5th and 6th sessions open fine.
  browser.send({ type: "term_open", sessionId: "t5", peerId: MUSE_ID });
  browser.send({ type: "term_open", sessionId: "t6", peerId: MUSE_ID });
  check("termpersist: 5th/6th concurrent sessions open (no per-peer cap)",
    await until(() => ["t5", "t6"].every((sid) => browser.inbox.some((m) => m.type === "term_opened" && m.sessionId === sid)), 3000, "t5/t6 opened")
    && !browser.inbox.some((m) => m.type === "term_error" && (m.sessionId === "t5" || m.sessionId === "t6")));
  for (const sid of ["t2", "t3", "t4", "t5", "t6"]) browser.send({ type: "term_close", sessionId: sid });
  await until(() => aGot.filter((m) => m.type === "term_close").length >= 5, 3000, "t2-t6 closed");
  // TERM-PERSIST (A): closing the browser socket DETACHES t1 — the
  // adapter must NOT get a term_close; output produced while
  // detached is buffered by the room; a fresh browser lists the
  // session, re-attaches with the buffered replay, and only an
  // explicit term_close kills it.
  bSock.close(); await tick();
  check("termpersist: browser disconnect does not kill the session (no term_close to adapter)",
    !aGot.some((m) => m.type === "term_close" && m.sessionId === "t1"));
  aSock.send(JSON.stringify({ type: "term_output", sessionId: "t1", data: "while-you-were-gone\n" }));
  await tick();
  const bSock2 = await roomConnect(room, "/ws");
  const browser2 = browserEndpoint(bSock2);
  browser2.send({ type: "term_list", peerId: MUSE_ID });
  check("termpersist: term_list after reconnect lists the detached session as unattached",
    await until(() => browser2.inbox.some((m) => m.type === "term_list" && m.peerId === MUSE_ID && (m.sessions || []).some((s) => s.sessionId === "t1" && s.attached === false)), 3000, "term_list t1"));
  browser2.send({ type: "term_attach", sessionId: "t1", sinceSeq: 0 });
  check("termpersist: attach replays buffered output and confirms with term_opened",
    await until(() => browser2.inbox.some((m) => m.type === "term_output" && m.sessionId === "t1" && String(m.data || "").includes("while-you-were-gone")), 3000, "attach replay")
    && browser2.inbox.some((m) => m.type === "term_opened" && m.sessionId === "t1" && m.attached === true));
  browser2.send({ type: "term_input", sessionId: "t1", data: "pwd\n" });
  check("termpersist: input flows again after attach",
    await until(() => browser2.inbox.some((m) => m.type === "term_output" && m.sessionId === "t1" && m.data === "echo:pwd\n"), 3000, "post-attach io"));
  browser2.send({ type: "term_close", sessionId: "t1" });
  check("termpersist: explicit term_close is the kill path (adapter receives it)",
    await until(() => aGot.some((m) => m.type === "term_close" && m.sessionId === "t1"), 3000, "t1 killed"));
  browser2.send({ type: "term_list", peerId: MUSE_ID });
  const lists2 = () => browser2.inbox.filter((m) => m.type === "term_list");
  check("termpersist: killed session leaves the registry",
    await until(() => lists2().length >= 2 && !(lists2()[lists2().length - 1].sessions || []).some((s) => s.sessionId === "t1"), 3000, "t1 forgotten"));
  await tick();
  aSock.close(); bSock2.close(); await tick();
}

console.log("== TERMCFG: local Worker-to-Adapter terminal route ==");
{
  const originalShell = process.env.SHELL;
  const originalHistoryFile = process.env.HISTFILE;
  const originalUserInfo = os.userInfo;
  process.env.SHELL = "/bin/bash";
  process.env.HISTFILE = "/dev/null";
  os.userInfo = () => ({ ...originalUserInfo(), shell: "/bin/sh" });
  const adapterSock = await roomConnect(room, "/adapter?peer=" + MUSE_ID);
  const adapterMessages = [];
  const adapterOutput = [];
  const adapterCore = createAdapterCore({
    send: (message) => { adapterOutput.push(message); adapterSock.send(JSON.stringify(message)); },
    config: { allowExec: true, filesDir: process.cwd() },
  });
  adapterSock.addEventListener("message", (event) => {
    let message; try { message = JSON.parse(event.data); } catch { return; }
    adapterMessages.push(message);
    adapterCore.handleMessage(message).catch(() => {});
  });
  const browserSock = await roomConnect(room, "/ws");
  const browser = browserEndpoint(browserSock);
  const sessionId = "termcfg-local-route";
  const config = { shellMode: "native", startupCmds: ["cd /tmp", "echo TERMCFG-READY"] };
  await env.DB.prepare("UPDATE peers SET term_cfg = ? WHERE server_id = ?").bind(JSON.stringify(config), MUSE_ID).run();
  browser.send({ type: "term_open", sessionId, peerId: MUSE_ID });
  const opened = await until(() => browser.inbox.some((message) => message.type === "term_opened" && message.sessionId === sessionId), 8000, "termcfg local opened");
  check("termcfg: Worker loads saved term_cfg and forwards it to the local Adapter",
    opened && adapterMessages.some((message) => message.type === "term_open" && message.sessionId === sessionId && JSON.stringify(message.termCfg) === JSON.stringify(config)), adapterMessages);
  const readOutput = () => adapterOutput.filter((message) => message.type === "term_output" && message.sessionId === sessionId).map((message) => message.data).join("");
  const startupReady = await until(() => readOutput().includes("TERMCFG-READY"), 5000, "termcfg local startup marker");
  browser.send({ type: "term_input", sessionId, data: "printf 'TERMCFG-NATIVE:%s\\n' \"$0\"; pwd\r" });
  const shellEvidence = await until(() => readOutput().includes("TERMCFG-NATIVE:/bin/sh") && readOutput().includes("/tmp"), 5000, "termcfg local native evidence");
  const lines = readOutput().replaceAll("\r", "").split("\n").map((line) => line.trim()).filter(Boolean);
  const cdIndex = lines.findIndex((line) => line.includes("cd /tmp"));
  const readyCommandIndex = lines.findIndex((line) => line.includes("echo TERMCFG-READY"));
  const readyOutputIndex = lines.indexOf("TERMCFG-READY");
  const shellIndex = lines.findIndex((line) => line.includes("TERMCFG-NATIVE:/bin/sh"));
  const pwdIndex = lines.indexOf("/tmp");
  check("termcfg: startup commands run visibly in order and pwd is /tmp on the native shell",
    startupReady && shellEvidence && cdIndex >= 0 && cdIndex < readyCommandIndex && readyCommandIndex < readyOutputIndex && readyOutputIndex < shellIndex && shellIndex < pwdIndex, lines);

  const adapterOutputCount = adapterOutput.filter((message) => message.type === "term_output" && message.sessionId === sessionId).length;
  browserSock.close(); await tick();
  const restoredSock = await roomConnect(room, "/ws");
  const restored = browserEndpoint(restoredSock);
  restored.send({ type: "term_attach", sessionId, sinceSeq: 0 });
  const attached = await until(() => restored.inbox.some((message) => message.type === "term_opened" && message.sessionId === sessionId && message.attached === true), 5000, "termcfg local attach");
  const replay = await until(() => restored.inbox.some((message) => message.type === "term_output" && message.sessionId === sessionId && String(message.data).includes("TERMCFG-READY")), 5000, "termcfg local replay");
  await new Promise((resolve) => setTimeout(resolve, 450));
  check("termcfg: attach replays buffered output without reopening or reinjecting commands",
    attached && replay && adapterMessages.filter((message) => message.type === "term_open" && message.sessionId === sessionId).length === 1
      && adapterOutput.filter((message) => message.type === "term_output" && message.sessionId === sessionId).length === adapterOutputCount);
  restored.send({ type: "term_close", sessionId });
  await until(() => adapterMessages.some((message) => message.type === "term_close" && message.sessionId === sessionId), 3000, "termcfg local close");
  restoredSock.close(); adapterSock.close(); adapterCore.shutdown();
  await env.DB.prepare("UPDATE peers SET term_cfg = ? WHERE server_id = ?").bind(null, MUSE_ID).run();
  if (originalShell === undefined) delete process.env.SHELL;
  else process.env.SHELL = originalShell;
  if (originalHistoryFile === undefined) delete process.env.HISTFILE;
  else process.env.HISTFILE = originalHistoryFile;
  os.userInfo = originalUserInfo;
}

console.log("== PREVIEW-TERM-FIX: term_close from a second page kills a session attached to the first ==");
{
  const aSock = await roomConnect(room, "/adapter?peer=" + MUSE_ID);
  const aGot = [];
  aSock.addEventListener("message", (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    aGot.push(m);
    if (m.type === "term_open") aSock.send(JSON.stringify({ type: "term_opened", sessionId: m.sessionId }));
  });
  const bSock1 = await roomConnect(room, "/ws");
  const browser1 = browserEndpoint(bSock1);
  browser1.send({ type: "term_open", sessionId: "tx1", peerId: MUSE_ID });
  check("previewtermfix: session opens attached to the first page",
    await until(() => browser1.inbox.some((m) => m.type === "term_opened" && m.sessionId === "tx1"), 3000, "tx1 opened"));
  // The session stays attached to browser1; a close from browser2
  // (a dormant tab's page, or the user's second device) used to be
  // silently refused, resurrecting the tab on the next list.
  const bSock2 = await roomConnect(room, "/ws");
  const browser2 = browserEndpoint(bSock2);
  browser2.send({ type: "term_close", sessionId: "tx1" });
  check("previewtermfix: a close from a non-attached page still kills the session (adapter receives term_close)",
    await until(() => aGot.some((m) => m.type === "term_close" && m.sessionId === "tx1"), 3000, "tx1 killed cross-page"));
  check("previewtermfix: the attached page is told the session ended (term_closed, no zombie tab)",
    await until(() => browser1.inbox.some((m) => m.type === "term_closed" && m.sessionId === "tx1"), 3000, "tx1 closed notice"));
  browser2.send({ type: "term_list", peerId: MUSE_ID });
  check("previewtermfix: the killed session is gone from the registry list",
    await until(() => browser2.inbox.some((m) => m.type === "term_list" && !(m.sessions || []).some((s) => s.sessionId === "tx1")), 3000, "tx1 unlisted"));
  await tick();
  aSock.close(); bSock1.close(); bSock2.close(); await tick();
}

console.log("== phase2: files — browser -> peer through the real DO ==");
{
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-up-a-"));
  const aSock = await roomConnect(room, "/adapter?peer=" + A_ID);
  adapterEndpoint(aSock, { allowExec: false, filesDir: dirA });
  const bSock = await roomConnect(room, "/ws");
  const browser = browserEndpoint(bSock);
  const data = crypto.randomBytes(5000);
  const up = await browserUpload(browser, { name: "hello.bin", data, targets: [A_ID], transferId: "tr_up1" });
  check("upload: dest reported ready (targets_ready)", up.ok && up.active.includes(A_ID), up);
  check("upload: receiver reports done to the browser",
    await until(() => browser.inbox.some((m) => m.type === "file_target_status" && m.transferId === "tr_up1" && m.peerId === A_ID && m.status === "done"), 3000, "upload done"));
  const landed = path.join(dirA, "hello.bin");
  check("upload: file landed inside the sandbox", fs.existsSync(landed));
  if (fs.existsSync(landed)) {
    const h = crypto.createHash("sha256").update(fs.readFileSync(landed)).digest("hex");
    check("upload: reassembled sha256 identical", h === up.sha, h);
  }
  aSock.close(); bSock.close(); await tick();
}

console.log("== phase2: files — fan-out to 2 online peers + 1 offline (skipped) ==");
{
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-fan-a-"));
  const dirM = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-fan-m-"));
  const aSock = await roomConnect(room, "/adapter?peer=" + A_ID);
  adapterEndpoint(aSock, { allowExec: false, filesDir: dirA });
  const mSock = await roomConnect(room, "/adapter?peer=" + MUSE_ID);
  adapterEndpoint(mSock, { allowExec: false, filesDir: dirM });
  const bSock = await roomConnect(room, "/ws");
  const browser = browserEndpoint(bSock);
  const data = crypto.randomBytes(500000); // 3 chunks — exercises the ack window
  const up = await browserUpload(browser, { name: "fan.bin", data, targets: [A_ID, B_ID, MUSE_ID], transferId: "tr_fan1" });
  check("fan-out: ready set excludes the offline peer",
    up.ok && up.active.includes(A_ID) && up.active.includes(MUSE_ID) && !up.active.includes(B_ID), up.active);
  check("fan-out: offline peer reported skipped immediately",
    browser.inbox.some((m) => m.type === "file_target_status" && m.transferId === "tr_fan1" && m.peerId === B_ID && m.status === "skipped"),
    browser.inbox.filter((m) => m.type === "file_target_status"));
  const both = await until(() =>
    fs.existsSync(path.join(dirA, "fan.bin")) && fs.existsSync(path.join(dirM, "fan.bin")) &&
    crypto.createHash("sha256").update(fs.readFileSync(path.join(dirA, "fan.bin"))).digest("hex") === up.sha &&
    crypto.createHash("sha256").update(fs.readFileSync(path.join(dirM, "fan.bin"))).digest("hex") === up.sha,
    6000, "fan-out files");
  check("fan-out: both online peers received byte-identical files", both);
  aSock.close(); mSock.close(); bSock.close(); await tick();
}

console.log("== phase2: files — size cap at file_begin ==");
{
  const bSock = await roomConnect(room, "/ws");
  const browser = browserEndpoint(bSock);
  await saveLlmSettings(env, { attach_max_mb: 10 });
  browser.send({ type: "file_begin", transferId: "tr_big", mode: "upload", name: "big.bin", size: 20 * 1048576, targets: [A_ID] });
  check("ATTACH512 cap pin: file_begin over configured 10 MiB reports file size and current setting",
    await until(() => browser.inbox.some((m) => m.type === "file_error" && m.transferId === "tr_big" && m.error.includes("文件大小 20 MiB") && m.error.includes("当前群聊附件/粘贴上限 10 MiB")), 3000, "cap err"),
    browser.inbox);
  console.log("  ATTACH512 cap evidence:", browser.inbox.find((message) => message.type === "file_error" && message.transferId === "tr_big")?.error || "missing");
  await saveLlmSettings(env, { attach_max_mb: 512 });
  bSock.close(); await tick();
}

console.log("== ATTACH512: 100 MiB and 300 MiB local streamed attachment round trips ==");
{
  const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-attach512-"));
  const adapterSock = await roomConnect(room, "/adapter?peer=" + A_ID);
  const adapterMessages = [];
  const adapterCore = createAdapterCore({
    send: (message) => { adapterMessages.push(message); adapterSock.send(JSON.stringify(message)); },
    config: { allowExec: true, filesDir, execTimeoutMs: 30000 },
  });
  adapterSock.addEventListener("message", (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    adapterCore.handleMessage(message);
  });
  const browserSock = await roomConnect(room, "/ws");
  const browser = browserEndpoint(browserSock);
  const roundTrips = [];
  let starvation = null;
  let adapterWriteHighWater = 0;
  const monitor = setInterval(() => {
    for (const state of adapterCore.receiver.states.values()) {
      adapterWriteHighWater = Math.max(adapterWriteHighWater, (state.ws.writableLength || 0) + state.buffered.size * ADP_CHUNK);
    }
  }, 2);
  for (const sizeMiB of [100, 300]) {
    const data = crypto.randomBytes(sizeMiB * 1048576);
    const name = "attach512-" + sizeMiB + "MiB.bin";
    const transferId = "attach512-up-" + sizeMiB;
    const sendStartedAt = Date.now();
    const uploadPromise = browserUpload(browser, { name, data, targets: [A_ID], transferId, timeoutMs: 240000 });
    if (sizeMiB === 300) {
      const ackReady = await until(
        () => browser.inbox.filter((message) => message.type === "file_ack" && message.transferId === transferId).length >= 8,
        30000, "300 MiB transfer active before terminal/exec probe");
      browser.send({ type: "term_open", sessionId: "attach512-term", peerId: A_ID, cols: 80, rows: 24 });
      const termStartedAt = Date.now();
      const termOpened = await until(() => browser.inbox.some((message) => message.type === "term_opened" && message.sessionId === "attach512-term"), 5000, "ATTACH512 terminal open");
      browser.send({ type: "term_input", sessionId: "attach512-term", data: "printf ATTACH512_TERM_OK\\n\n" });
      const termOutput = await until(() => browser.inbox.some((message) => message.type === "term_output" && message.sessionId === "attach512-term" && String(message.data).includes("ATTACH512_TERM_OK")), 5000, "ATTACH512 terminal command");
      const execStartedAt = Date.now();
      await room.dispatchTask(A_ID, { type: "exec", taskId: "attach512-exec", command: "printf ATTACH512_EXEC_OK" });
      const execDone = await until(() => adapterMessages.some((message) => message.type === "result" && message.taskId === "attach512-exec" && message.status === "done"), 5000, "ATTACH512 /exec result");
      const execMessage = adapterMessages.find((message) => message.type === "result" && message.taskId === "attach512-exec");
      starvation = {
        uploadBytesAcked: Math.max(0, ...browser.inbox.filter((message) => message.type === "file_ack" && message.transferId === transferId).map((message) => message.bytes || 0)),
        execMs: Date.now() - execStartedAt,
        execOk: !!execDone && String(execMessage && execMessage.result || "").includes("ATTACH512_EXEC_OK"),
        terminalMs: Date.now() - termStartedAt,
        terminalOk: !!termOpened && !!termOutput,
        transferStillActive: Date.now() - sendStartedAt < 240000 && !browser.inbox.some((message) => message.type === "file_target_status" && message.transferId === transferId && message.status === "done"),
        uploadAckObserved: ackReady,
      };
      browser.send({ type: "term_close", sessionId: "attach512-term" });
    }
    const upload = await uploadPromise;
    const uploadDone = await until(() => browser.inbox.some((message) => message.type === "file_target_status" && message.transferId === transferId && message.peerId === A_ID && message.status === "done"), 240000, name + " upload finalize");
    const uploadFinishedAt = Date.now();
    const landedPath = path.join(filesDir, name);
    const sourceSha = crypto.createHash("sha256").update(data).digest("hex");
    const landedHash = crypto.createHash("sha256");
    if (fs.existsSync(landedPath)) for await (const chunk of fs.createReadStream(landedPath)) landedHash.update(chunk);
    const landedSha = fs.existsSync(landedPath) ? landedHash.digest("hex") : "";
    const downloadId = "attach512-down-" + sizeMiB;
    const downloadStartedAt = Date.now();
    const downloadPromise = browserDownloadSha(browser, downloadId, 240000);
    browser.send({ type: "file_begin", transferId: downloadId, mode: "download", sourcePeerId: A_ID, path: name });
    const download = await downloadPromise;
    const downloadDone = await until(() => browser.inbox.some((message) => message.type === "file_target_status" && message.transferId === downloadId && message.peerId === "browser" && message.status === "done"), 30000, name + " download finalize");
    const downloadFinishedAt = Date.now();
    const row = {
      sizeMiB,
      uploadSentAllChunks: upload.ok,
      uploadLanded: uploadDone,
      sourceSha256: sourceSha,
      peerSha256: landedSha,
      peerShaMatches: !!landedSha && landedSha === sourceSha,
      downloadLanded: download.ok && downloadDone,
      downloadSha256: download.sha || "",
      downloadShaMatches: download.ok && download.sha === sourceSha,
      uploadSeconds: Math.round((uploadFinishedAt - sendStartedAt) / 1000),
      downloadSeconds: Math.round((downloadFinishedAt - downloadStartedAt) / 1000),
      peerBytes: fs.existsSync(landedPath) ? fs.statSync(landedPath).size : 0,
      downloadBytes: download.bytes || 0,
    };
    roundTrips.push(row);
    console.log("  ATTACH512 round-trip evidence:", JSON.stringify(row));
    check("ATTACH512 " + sizeMiB + " MiB upload/download SHA-256 round trip", row.uploadSentAllChunks && row.uploadLanded && row.peerShaMatches && row.downloadLanded && row.downloadShaMatches, row);
    if (data.fill) data.fill(0);
  }
  clearInterval(monitor);
  const noParts = fs.readdirSync(filesDir).every((entry) => !entry.includes(".meshpart-"));
  check("ATTACH512 cancellation/error cleanup leaves no partial adapter files", noParts, fs.readdirSync(filesDir));
  check("ATTACH512 transfer buffer remains bounded by the 4-chunk 192 KiB window", adapterWriteHighWater <= 4 * ADP_CHUNK, { adapterWriteHighWater, windowBytes: 4 * ADP_CHUNK });
  check("ATTACH512 terminal and /exec remain responsive during 300 MiB upload", !!starvation && starvation.uploadAckObserved && starvation.transferStillActive && starvation.terminalOk && starvation.execOk && starvation.execMs < 5000, starvation);
  console.log("  ATTACH512 runtime evidence:", JSON.stringify({ adapterWriteHighWater, adapterWindowBytes: 4 * ADP_CHUNK, roomStreamQueueLimitBytes: STREAM_QUEUE_MAX_BYTES, starvation, roundTrips }));
  fs.rmSync(filesDir, { recursive: true, force: true });
  adapterCore.shutdown(); adapterSock.close(); browserSock.close(); await tick();
}

console.log("== phase2: files — peer -> peer relay ==");
{
  const dirSrc = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-pp-src-"));
  const dirDst = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-pp-dst-"));
  const payload = crypto.randomBytes(300000);
  fs.writeFileSync(path.join(dirSrc, "note.bin"), payload);
  const srcHash = crypto.createHash("sha256").update(payload).digest("hex");
  const sSock = await roomConnect(room, "/adapter?peer=" + A_ID);
  adapterEndpoint(sSock, { allowExec: false, filesDir: dirSrc });
  const dSock = await roomConnect(room, "/adapter?peer=" + B_ID);
  adapterEndpoint(dSock, { allowExec: false, filesDir: dirDst });
  const bSock = await roomConnect(room, "/ws");
  const browser = browserEndpoint(bSock);
  browser.send({ type: "file_begin", transferId: "tr_pp1", mode: "peer", sourcePeerId: A_ID, path: "note.bin", targets: [B_ID] });
  const done = await until(() => {
    const f = path.join(dirDst, "note.bin");
    return fs.existsSync(f) && crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex") === srcHash;
  }, 8000, "peer-to-peer file");
  check("peer->peer: file arrived at dest with identical sha256", done);
  check("peer->peer: browser saw a transfer summary with dest done",
    await until(() => browser.inbox.some((m) => m.type === "transfer" && m.transfer.id === "tr_pp1" &&
      m.transfer.targets.some((t) => t.peerId === B_ID && t.status === "done")), 3000, "pp summary"),
    browser.inbox.filter((m) => m.type === "transfer"));
  sSock.close(); dSock.close(); bSock.close(); await tick();
}

console.log("== phase2: files — peer -> browser download ==");
{
  const dirSrc = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-dl-src-"));
  const payload = crypto.randomBytes(250000);
  fs.writeFileSync(path.join(dirSrc, "dl.bin"), payload);
  const srcHash = crypto.createHash("sha256").update(payload).digest("hex");
  const sSock = await roomConnect(room, "/adapter?peer=" + A_ID);
  adapterEndpoint(sSock, { allowExec: false, filesDir: dirSrc });
  const bSock = await roomConnect(room, "/ws");
  const browser = browserEndpoint(bSock);
  browser.send({ type: "file_begin", transferId: "tr_dl1", mode: "download", sourcePeerId: A_ID, path: "dl.bin" });
  const dl = await browserDownload(browser, "tr_dl1");
  check("download: browser assembled the stream, sha256 identical", dl.ok && dl.sha === srcHash, dl);
  check("download: final transfer summary marks the browser receiver done",
    await until(() => browser.inbox.some((m) => m.type === "transfer" && m.transfer.id === "tr_dl1" &&
      m.transfer.targets.some((t) => t.peerId === "browser" && t.status === "done")), 3000, "dl summary"),
    browser.inbox.filter((m) => m.type === "transfer"));
  sSock.close(); bSock.close(); await tick();
}

console.log("== phase2: files — source sandbox escape via peer pull ==");
{
  const dirSrc = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-esc-src-"));
  const sSock = await roomConnect(room, "/adapter?peer=" + A_ID);
  adapterEndpoint(sSock, { allowExec: false, filesDir: dirSrc });
  const bSock = await roomConnect(room, "/ws");
  const browser = browserEndpoint(bSock);
  browser.send({ type: "file_begin", transferId: "tr_esc1", mode: "download", sourcePeerId: A_ID, path: "../secret.txt" });
  check("pull of '../secret.txt' refused by the source adapter sandbox",
    await until(() => browser.inbox.some((m) => m.type === "file_error" && m.transferId === "tr_esc1" && m.error.includes("escapes sandbox")), 3000, "escape err"),
    browser.inbox.filter((m) => m.type === "file_error"));
  sSock.close(); bSock.close(); await tick();
}

console.log("== phase2b: peers API — add / delete ==");
{
  const body = { name: "C", atName: "Cee", serverId: "srv_TestPeer01", relay: "relay.paseo.sh:443", providers: ["pi", "claude"], groups: ["core"], note: "harness-added" };
  const r = await call("/api/peers", { method: "POST", token: "test-token-123", body });
  const d = await r.json();
  check("POST /api/peers -> 201 + created peer (atName lowercased, offline)",
    r.status === 201 && d.peer && d.peer.serverId === "srv_TestPeer01" && d.peer.atName === "cee" &&
    d.peer.name === "C" && d.peer.online === false && !Object.hasOwn(d.peer, "providers") && !Object.hasOwn(d.peer, "provider") && !Object.hasOwn(d.peer, "effProvider"),
    { status: r.status, d });
  const list = await (await call("/api/peers", { token: "test-token-123" })).json();
  check("GET /api/peers lists the new peer", list.peers.some((p) => p.serverId === "srv_TestPeer01"));
  const dupAt = await call("/api/peers", { method: "POST", token: "test-token-123", body: { ...body, serverId: "srv_Other999", atName: "CEE" } });
  check("duplicate atName -> 409", dupAt.status === 409, dupAt.status);
  const dupSid = await call("/api/peers", { method: "POST", token: "test-token-123", body: { ...body, atName: "other" } });
  check("duplicate serverId -> 409", dupSid.status === 409, dupSid.status);
  const badSid = await call("/api/peers", { method: "POST", token: "test-token-123", body: { ...body, serverId: "nope", atName: "zz1" } });
  check("bad serverId -> 400", badSid.status === 400, badSid.status);
  const badAt = await call("/api/peers", { method: "POST", token: "test-token-123", body: { ...body, serverId: "srv_Ok12345", atName: "!!bad" } });
  check("bad atName -> 400", badAt.status === 400, badAt.status);
  const unauth = await call("/api/peers", { method: "POST", body });
  check("unauthenticated POST -> 401", unauth.status === 401, unauth.status);
  const del = await call("/api/peers/srv_TestPeer01", { method: "DELETE", token: "test-token-123" });
  check("DELETE existing -> 200", del.status === 200, del.status);
  const list2 = await (await call("/api/peers", { token: "test-token-123" })).json();
  check("GET no longer lists the deleted peer", !list2.peers.some((p) => p.serverId === "srv_TestPeer01"));
  const del2 = await call("/api/peers/srv_TestPeer01", { method: "DELETE", token: "test-token-123" });
  check("DELETE missing -> 404", del2.status === 404, del2.status);
}

console.log("== peer API: legacy provider fields ignored ==");
{
  const body = { name: "P", atName: "prov", serverId: "srv_ProvPeer1", relay: "", providers: ["pi", "claude"], groups: [], note: "" };
  await call("/api/peers", { method: "POST", token: "test-token-123", body });
  const p1 = await call("/api/peers/srv_ProvPeer1", { method: "PATCH", token: "test-token-123", body: { provider: "pi" } });
  const d1 = await p1.json();
  check("PATCH with a legacy provider field is accepted but does not expose provider selection", p1.status === 200 && d1.peer && !Object.hasOwn(d1.peer, "provider"), { status: p1.status, d1 });
  const list = await (await call("/api/peers", { token: "test-token-123" })).json();
  const listed = list.peers.find((p) => p.serverId === "srv_ProvPeer1") || {};
  check("GET /api/peers does not expose provider-selection fields", !Object.hasOwn(listed, "providers") && !Object.hasOwn(listed, "provider") && !Object.hasOwn(listed, "effProvider"), listed);
  const termCfg = { shellMode: "native", startupCmds: ["cd /tmp", "echo READY"] };
  const termCfgSave = await call("/api/peers/srv_ProvPeer1", { method: "PATCH", token: "test-token-123", body: { termCfg } });
  const termCfgSaved = await termCfgSave.json();
  const termCfgList = await (await call("/api/peers", { token: "test-token-123" })).json();
  const listedTermCfg = (termCfgList.peers.find((p) => p.serverId === "srv_ProvPeer1") || {}).termCfg;
  check("termcfg: PATCH saves term_cfg and GET echoes the ordered values",
    termCfgSave.status === 200 && JSON.stringify(termCfgSaved.peer.termCfg) === JSON.stringify(termCfg) && JSON.stringify(listedTermCfg) === JSON.stringify(termCfg), { termCfgSaved, listedTermCfg });
  const badTermCfg = await call("/api/peers/srv_ProvPeer1", { method: "PATCH", token: "test-token-123", body: { termCfg: { shellMode: "future", startupCmds: [] } } });
  check("termcfg: PATCH rejects invalid shell modes without replacing saved config", badTermCfg.status === 400, badTermCfg.status);
  const customTermCfg = { shellMode: "custom", shellCmd: "/bin/zsh -l", startupCmds: [] };
  const customSaved = await call("/api/peers/srv_ProvPeer1", { method: "PATCH", token: "test-token-123", body: { termCfg: customTermCfg } });
  const customBody = await customSaved.json();
  check("termcfg: custom shell command round-trips", customSaved.status === 200 && customBody.peer.termCfg.shellCmd === "/bin/zsh -l", customBody);
  const clearTermCfg = await call("/api/peers/srv_ProvPeer1", { method: "PATCH", token: "test-token-123", body: { termCfg: null } });
  const clearTermBody = await clearTermCfg.json();
  check("termcfg: null clears stored config and resolves to default behavior", clearTermCfg.status === 200 && clearTermBody.peer.termCfg.shellMode === "default" && clearTermBody.peer.termCfg.startupCmds.length === 0, clearTermBody);
  const bad = await call("/api/peers/srv_ProvPeer1", { method: "PATCH", token: "test-token-123", body: { provider: "nope" } });
  check("PATCH with an unknown legacy provider does not mutate peer configuration", bad.status === 200 && !("bad_provider" in (await bad.json())), bad.status);
  const ren = await call("/api/peers/srv_ProvPeer1", { method: "PATCH", token: "test-token-123", body: { atName: "provx", name: "P2" } });
  const dren = await ren.json();
  check("PATCH renames atName/name (edit flow)", ren.status === 200 && dren.peer.atName === "provx" && dren.peer.name === "P2", { status: ren.status, dren });
  const msg = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "@provx hello there" } });
  const dmsg = await msg.json();
  const tasksList = await (await call("/api/tasks", { token: "test-token-123" })).json();
  const t0 = (tasksList.tasks || []).find((t) => dmsg.tasks && dmsg.tasks[0] && t.id === dmsg.tasks[0].id);
  check("new peer task keeps its provider field empty", !!t0 && t0.provider == null, { dmsg: dmsg.tasks, t0 });
  const clear = await call("/api/peers/srv_ProvPeer1", { method: "PATCH", token: "test-token-123", body: { provider: "" } });
  const dclear = await clear.json();
  check("PATCH with an empty legacy provider does not expose a selection", clear.status === 200 && !Object.hasOwn(dclear.peer, "provider"), { status: clear.status });
  const missing = await call("/api/peers/srv_Nope404", { method: "PATCH", token: "test-token-123", body: { provider: "pi" } });
  check("PATCH missing peer -> 404", missing.status === 404, missing.status);
  await call("/api/peers/srv_ProvPeer1", { method: "DELETE", token: "test-token-123" });
}
{
  const r = await call("/classic");
  const html = await r.text();
  check("page: peer cards keep service/edit controls and remove provider selection", html.includes('data-services="') && html.includes('data-edit="') && !html.includes('data-agents="') && !html.includes("provPopOpen"), html.length);
  check("page: peer provider popup, install flow and delegate controls are absent", !html.includes("provPopItems") && !html.includes('id="provPop"') && !html.includes('id="subInstallModal"') && !html.includes("SUB_AGENT_CATALOG_PAGE") && !html.includes("sub-recheck") && !html.includes("安装辅") && !html.includes(" · 次") && !html.includes("委派") && !html.includes("辅权限"), html.length);
  check("page: renderPeers builds peerHtml in a declared variable before appending the cloud role card (merge regression: undeclared peerHtml threw and starved renderPeerControls)", html.includes("var peerHtml = peersCache.map") && html.includes('peerHtml += \'<div class="cloudRoleCard ui-card" id="cloudRoleCard">') && html.includes("renderPeerControls();"), html.length);
  const workerSrcFs = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("fs edit: editor cap 4 MiB, room read uses the streamed-fallback reader, big writes go through the streamed staging path", html.includes("var FM_EDIT_MAX = 4194304") && html.includes("tab.size <= FM_EDIT_MAX") && workerSrcFs.includes("this.paseoReadBytesBuffered(client, row, parent, base, msg.maxBytes || 1048576)") && workerSrcFs.includes("bytes.length > 512 * 1024") && workerSrcFs.includes("beforePromote: parkExisting") && workerSrcFs.includes(".meshbak"), html.length);
  check("page: peer edit still saves through PATCH /api/peers/:id (per-peer agent fields retired with the cloud-only architecture)", html.includes('method: "PATCH"') && html.includes('body.termCfg') && html.includes('body.paseoCwd') && html.includes('body.paseoFilesDir') && !html.includes('body.agentEndpointId') && !html.includes('body.agentModel'), html.length);
  check("page: delete goes through the confirm modal (delPeer -> delModal, DELETE only in doDelPeer)",
    html.includes("delPeer(this.getAttribute") && html.includes('id="delModal"') && html.includes("doDelPeer"), html.length);
  const badgeCss = (html.match(/\.badge\{([^}]*)\}/) || [])[1] || "";
  check("SIDEBAR: status pill is a fixed, single-line flex item (never squeezed or wrapped)",
    badgeCss.includes("white-space:nowrap") && badgeCss.includes("flex:none") && badgeCss.includes("line-height:16px") && !badgeCss.includes("max-width") && html.includes('<span class="pstatus">'), badgeCss);
  check("SIDEBAR: compact card is name/status/icons + serverId/main-route tag + one action row",
    html.includes(".peer{--peer-row-gap:2px;display:flex;gap:8px;padding:5px 6px;margin-bottom:2px") && html.includes(".phead{display:flex;align-items:center;gap:4px;min-width:0;min-height:26px}") && html.includes(".pmeta{display:flex;align-items:center;gap:6px;min-width:0}") && html.includes(".pactions{margin-top:0;display:flex;flex-wrap:nowrap;align-items:center;justify-content:flex-start") && html.includes('<div class="pmeta"><span class="psid"') && html.includes('data-fmtree-add="') && html.includes('data-del="'), html.length);
  check("SIDEBAR: desktop icon group and action row share the platform icon scale",
    html.includes(".picons{display:flex;align-items:center;gap:2px;flex:0 0 auto}") && html.includes(".btn-icon{width:var(--ui-icon-size);min-width:var(--ui-icon-size)") && html.includes("--ui-icon-size:36px") && html.includes(".pactions .btn{flex:none}"), html.length);
  check("SIDEBAR: touch icon scale is 44px and the peer scrollbar is a 6px thumb",
    html.includes("--ui-icon-size:44px") && html.includes("#peers::-webkit-scrollbar{width:6px;height:6px}") && html.includes("scrollbar-color:var(--scroll-thumb) transparent"), html.length);
  const iFiles = html.indexOf('id="tab-files"');
  const iFilesEnd = html.indexOf("</section>", iFiles);
  check("page: peer picker is absent while toast, cron modals and file lightbox remain body-level",
    iFiles > 0 && html.indexOf('id="provPop"') < 0 && html.indexOf('id="toast"') > iFilesEnd && html.indexOf('id="lightbox"') > iFilesEnd && html.includes("${cronModals}") === false,
    { iFiles, iFilesEnd, iPop: html.indexOf('id="provPop"'), iToast: html.indexOf('id="toast"'), iLightbox: html.indexOf('id="lightbox"') });
  check("page: peer card shows its main route, with the old provider chip row gone",
    html.includes('class="ptag badge') && html.includes("function cloudTakes(p)") && html.includes("主 Agent") && html.includes("终端/文件") && !html.includes("none（仅终端与文件）") && !html.includes('class="chips"') && !html.includes('class="chip') && !html.includes(".chips{"), html.length);
  // FAILURE 3 regression: openTerm dropped its second argument — the
  // files 'open terminal here' cwd never reached termSendOpen.
  check("page: openTerm takes the explicit cwd end-to-end",
    html.includes("function openTerm(peerId, cwdOpt)") && html.includes("openTerm(peerId, dir)") && html.includes("if (s.cwd) msg.cwd = s.cwd;"), html.length);
  // MINOR (a): terminal panes are viewport-fitting flex columns, the
  // fallback input row is pinned (flex:none), output scrolls internally.
  check("page: terminal pane fits the viewport (flex column, input pinned)",
    html.includes(".tpane{flex:1;min-height:0") && html.includes(".fpre{flex:1;min-height:0") && html.includes('on ? "flex" : "none"'), html.length);
  // FIX ROUND 3 (FAIL 1/2): the terminal height chain must hold from CSS
  // alone — .tpane used to get its flex display ONLY from a JS inline
  // style — and the tab x is a real button with a delegated close path;
  // fitting is deferred post-layout via termRefit. (Layout/close are
  // DOM behaviours the vm harness cannot execute; these are wiring
  // checks — final acceptance is the real-browser round.)
  check("page: terminal height chain is complete in CSS (tpane flex in stylesheet, containers overflow hidden, input row pinned)",
    html.includes(".tpane{flex:1;min-height:0;display:flex") && /#termpanes\{flex:1;min-height:0;[^}]*display:flex;flex-direction:column;overflow:hidden/.test(html) && html.includes("#main{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0;height:100%;overflow:hidden") && html.includes("margin-top:auto"), html.length);
  check("page: terminal tab close is a real button + delegated handler + post-layout refit",
    html.includes('setAttribute("data-tclose", sid)') && html.includes('closest("[data-tclose]")') && html.includes("function termRefit(sid)") && html.includes("function closeTerm(sid)"), html.length);
  // FIX ROUND 4 (FAIL 2): terminal layout must be structural, not a
  // fragile ancestor-flex chain + one-shot fit. Structural facts:
  // the terminal section carries its own deterministic height (the
  // LAST #tab-term rule wins and is the dvh one), the fallback .frow
  // is a direct flex child of .tpane next to .fpre and is sticky-
  // pinned, #termpanes sits inside #tab-term, and a ResizeObserver
  // keeps the xterm fit married to the pane's real box.
  {
    const tabTermRules = [...html.matchAll(/#tab-term\{([^}]*)\}/g)].map((m) => m[1]);
    const lastTabTerm = tabTermRules[tabTermRules.length - 1] || "";
    check("terminal structure: #tab-term has a deterministic dvh height (last rule, not overridden later)",
      tabTermRules.length >= 1 && lastTabTerm.includes("flex:0 0 auto") && lastTabTerm.includes("height:calc(100dvh - var(--tabs-height))") && lastTabTerm.includes("max-height:calc(100dvh - var(--tabs-height))"), tabTermRules);
    const iTermSec = html.indexOf('id="tab-term"');
    const iTermSecEnd = html.indexOf("</section>", iTermSec);
    const iPanes = html.indexOf('id="termpanes"');
    check("terminal structure: #termpanes is inside the #tab-term section, before #termEmpty",
      iTermSec > 0 && iPanes > iTermSec && iPanes < iTermSecEnd && html.indexOf('id="termEmpty"') > iPanes && html.indexOf('id="termEmpty"') < iTermSecEnd, { iTermSec, iPanes, iTermSecEnd });
    check("terminal structure: fallback .frow is a direct .tpane flex child (created beside .fpre) and sticky-pinned; pane ResizeObserver refits on size change",
      html.includes('<pre class="fpre"></pre><div class="frow">') && html.includes("position:sticky;bottom:0") && html.includes("function termObservePane(sid)") && html.includes("new ResizeObserver") && html.includes("termObservePane(sid);") && html.includes("s.ro.disconnect()"), html.length);
    const resizeStart = html.indexOf("function termSendResize(sid) {");
    const resizeEnd = html.indexOf("\nfunction termSendOpen(sid)", resizeStart);
    const resizeSource = resizeStart >= 0 && resizeEnd > resizeStart ? html.slice(resizeStart, resizeEnd) : "";
    const resizeMessages = [];
    let resizeSocketReady = false;
    const resizeSessions = { restored: { term: { cols: 132, rows: 42 }, cols: 132, rows: 42, openedOnce: true, resizeRequired: true } };
    const resizeFunction = resizeSource ? new Function("termSessions", "wsSend", resizeSource + "\nreturn termSendResize;")(resizeSessions, (message) => {
      if (!resizeSocketReady) return false;
      resizeMessages.push(message);
      return true;
    }) : null;
    if (resizeFunction) {
      resizeFunction("restored");
      resizeSocketReady = true;
      resizeFunction("restored");
    }
    check("terminal: restored narrow-session attach forces the wide xterm resize and retries if the first send fails",
      html.includes("restored: true, resizeRequired: true") && !!resizeFunction && resizeMessages.length === 1
      && resizeMessages[0].resize.cols === 132 && resizeMessages[0].resize.rows === 42
      && resizeSessions.restored.resizeRequired === false, { resizeMessages, resizeRequired: resizeSessions.restored.resizeRequired });
  }
  // XPEER-PASTE C (supersedes MINOR (b)): a tree ROW click ONLY
  // navigates; expansion is the twisty's job alone. The old
  // toggle+navigate+close combo is what made double-taps slam the
  // mobile drawer shut.
  check("page: tree row click navigates only (twisty toggles, no toggle/close in the row path)",
    html.includes('if (event.target.closest("[data-twisty]")) { fmTreeToggle(path, peerId); return; }') && html.includes("fmOpenTreeEntry(peerId, path, kind);"), html.length);
  // Follow-up: files open at the peer's HOME, resolved by the adapter.
  check("page: files first load resolves home via the adapter fs 'home' op",
    html.includes("function fmLoadInitial(peerId)") && html.includes('fsCall(peerId, "home"') && html.includes("st.home || c.home"), html.length);
}

console.log("== fix5: mobile responsive layout (drawer + stacking + clamps) ==");
{
  const r = await call("/classic");
  const html = await r.text();
  const mi = html.indexOf("@media (max-width:860px)");
  const mob = mi > 0 ? html.slice(mi) : "";
  check("mobile: single <=860px breakpoint block exists", mi > 0, mi);
  check("FV-1: panel-left ghost toggle is available on desktop and mobile",
    html.includes('id="navBtn" class="btn btn-ghost btn-icon" title="客户机列表"') && html.includes('d="M9 3v18"') && html.includes("body.navcollapsed #side{width:0"), html.length);
  check("mobile: sidebar becomes a fixed off-canvas drawer (translated out, body.navopen slides it in)",
    mob.includes("#side{position:fixed") && mob.includes("translateX(-106%)") && mob.includes("body.navopen #side{transform:translateX(0)}"), mob.length);
  check("mobile: scrim element + rule (shown only while the drawer is open)",
    html.includes('id="sideScrim"') && mob.includes("body.navopen #sideScrim{opacity:1;visibility:visible") && html.includes('$("sideScrim").onclick'), html.length);
  check("mobile: drawer JS wiring (navSet/navClose, panel toggle, peer-row + terminal actions close it)",
    html.includes("function navSet(") && html.includes("function navClose()") && html.includes('$("navBtn").onclick') && html.includes('openTerm(this.getAttribute("data-term")); navClose();') && html.includes('switchTab("chat"); navClose();'), html.length);
  check("mobile: chat fits (bubbles widen to 94%, safe-area send bar, autocomplete capped)",
    mob.includes(".bubble,.card{max-width:94%}") && mob.includes("env(safe-area-inset-bottom)") && mob.includes("#acPop{max-height:44vh}"), mob.length);
  check("mobile: terminal fits (tab strip scrolls sideways instead of wrapping, hint yields space)",
    /#termtabs\{[^}]+overflow-x:auto;/.test(html) && !/#termtabs\{[^}]+flex-wrap:wrap/.test(html)
    && mob.includes("#termPeer{flex:1 1 0;min-width:0}") && mob.includes("#termbar .hint{display:none}"), mob.length);
  check("mobile: files round 6 — list is the only main view, tree a drawer, viewer a sheet (supersedes the round 5 stack)",
    mob.includes("#fmMain{flex-direction:column;overflow:hidden") && mob.includes("#fmTree{display:none;position:fixed") && mob.includes("body.fmnav #fmTree{display:flex;transform:translateX(0)}") && mob.includes("#fmViewer{position:fixed;inset:0") && mob.includes("#fmViewer.fmShow{display:flex}") && mob.includes("#tab-files{overflow:hidden"), mob.length);
  check("mobile: breadcrumb is one horizontally scrolling row and modals stay viewport-clamped",
    mob.includes("#fmCrumb{order:2;flex:1 1 auto;min-width:0;flex-wrap:nowrap;overflow-x:auto}") && mob.includes(".modalWrap{padding:3vh 10px"), mob.length);
  check("mobile: provider picker and its positioning code are absent", !html.includes('id="provPop"') && !html.includes("pop.offsetHeight") && !html.includes("provPopOpen"), html.length);
  // Desktop invariance: the breakpoint must not have eaten the
  // verified desktop rules — fixed-width sidebar, the <=980px rule
  // retained for the 861-980 range, and the deterministic dvh
  // terminal height still the LAST #tab-term rule in the sheet.
  const tabTermRules5 = [...html.matchAll(/#tab-term\{([^}]*)\}/g)].map((x) => x[1]);
  const lastTT5 = tabTermRules5[tabTermRules5.length - 1] || "";
  check("desktop intact: sidebar 272px, <=980px rule kept, #tab-term dvh rule still last",
    html.includes("#side{width:272px;flex:0 0 272px") && html.includes("@media (max-width:980px)") && lastTT5.includes("height:calc(100dvh - var(--tabs-height))"), { n: tabTermRules5.length });
}

console.log("== fix6: mobile files — drawer tree, sheet viewer, de-tabled list ==");
{
  const r = await call("/classic");
  const html = await r.text();
  const mi = html.indexOf("@media (max-width:860px)");
  const mob = mi > 0 ? html.slice(mi) : "";
  check("fix6: tree drawer runs on its own body class + scrim (never fights the peer drawer)",
    html.includes('id="fmTreeScrim"') && html.includes('id="fmTreeBtn"') && mob.includes("body.fmnav #fmTreeScrim{display:block}") && html.includes("function fmTreeSet(") && html.includes("function fmTreeClose()") && html.includes('$("fmTreeBtn").onclick') && html.includes('$("fmTreeScrim").onclick'), html.length);
  check("fix6/xpeer-c: tree row taps never close the drawer (close lives on scrim/button/Esc only)",
    !html.includes("fmTreeToggle(path); fmTreeClose();") && html.includes('$("fmTreeScrim").onclick') && html.includes('$("fmTreeBtn").onclick'), html.length);
  check("fix6: viewer sheet markup + show/hide wiring (tab model untouched)",
    html.includes('id="fmSheetBar"') && html.includes('id="fmSheetClose"') && html.includes("function fmViewerShow()") && html.includes("function fmViewerHide()") && html.includes('$("fmSheetClose").onclick'), html.length);
  check("fix6: activating a tab shows the sheet; emptying the viewer hides it (back to the list)",
    html.includes("fmRenderViewer();\n  fmViewerShow();") && html.includes("if (tab.peerId === fmPeer && !st.activeTabId) fmViewerHide();"), html.length);
  check("fix6: list rows de-tabled on mobile (block rows, thead gone, meta separator, flat actions hidden)",
    mob.includes(".fmTable{display:block;min-width:0}") && mob.includes(".fmTable thead{display:none}") && mob.includes(".fmActs .btn-icon:not(.fmMore){display:none}") && mob.includes(".fmMore{display:inline-flex}") && html.includes('.fmRowMeta .fmSize::before{content:" · "}'), mob.length);
  check("fix6: more button exists in row markup (desktop-hidden) and opens the row context menu",
    html.includes('data-more="1"') && html.includes("fmShowCtx(br.left, br.bottom + 2, fmRowCtxItems(abs, kind))") && html.includes(".fmMore{display:none}"), html.length);
  check("fix6: mobile directory rows navigate on tap (touch has no dblclick)",
    html.includes('window.matchMedia("(max-width: 860px)")'), html.length);
  check("fix6: top bar slimmed (peer chips + toolbar single scrolling rows, upload note hidden, path input keeps its own row)",
    mob.includes("#fmPeerBar{flex-wrap:nowrap;overflow-x:auto") && mob.includes(".fmToolbar{flex-wrap:nowrap;overflow-x:auto") && mob.includes("#fmUpNote{display:none !important}") && mob.includes(".fmPathWrap{order:4;flex:1 1 100%"), mob.length);
  check("shadcn: mobile file rows keep the 44px touch minimum", mob.includes(".fmTreeRow{padding:0 4px;font-size:13.5px;min-height:44px}"));
  check("FV-2: drawer transition respects reduced motion and hidden contents are inert",
    html.includes("@media (prefers-reduced-motion:reduce){#side,#sideScrim{transition:none}") && html.includes("side.inert = !open") && html.includes('button.setAttribute("aria-expanded", String(open))'), html.length);
  check("fix6: desktop files intact (224px tree column, table styles, viewer flex share)",
    html.includes("#fmTree{flex:0 0 224px") && html.includes(".fmTable td{padding-block:6px}") && html.includes(".fmTable th{cursor:pointer;white-space:nowrap}") && html.includes("#fmViewer{flex:1 1 54%"), html.length);
  check("fmsplit: panes flush in one frame (gap 0, container owns the border)",
    html.includes("#fmMain{display:flex;gap:0") && html.includes("#fmTree{flex:0 0 224px;background:var(--panel);padding:8px") && !html.includes("#fmMain{display:flex;gap:14px"), html.length);
  check("fmsplit: divider elements + 1px hairline inside a 7px grab zone",
    html.includes('id="fmSplitL"') && html.includes('id="fmSplitR"') && html.includes(".fmSplit{flex:0 0 7px") && html.includes('.fmSplit::after{content:"";position:absolute;top:0;bottom:0;left:3px;width:1px'), html.length);
  check("fmsplit: drag wiring + localStorage persistence + dblclick reset + stacked layouts hide dividers",
    html.includes("function fmSplitBind(") && html.includes("function fmApplySplit()") && html.includes("meshFmSplit") && html.includes('addEventListener("dblclick"') && html.includes(".fmSplit{display:none}"), html.length);
  check("fmsplit: crumb segments wrap anywhere instead of pushing the layout out",
    html.includes("padding:2px 3px;min-width:0;overflow-wrap:anywhere"), html.length);
  check("fmeyes: eye group wraps the peer bar (bar row + three eye buttons, peer bar flexes inside)",
    html.includes('id="fmBarRow"') && html.includes('id="fmEyes"') && html.includes('id="fmEyeTree"') && html.includes('id="fmEyeCenter"') && html.includes('id="fmEyeViewer"') && html.includes("#fmBarRow{display:flex;align-items:flex-start;gap:8px;margin-bottom:10px") && html.includes("#fmPeerBar{gap:4px;flex-wrap:wrap;flex:1 1 auto;"), html.length);
  check("FV-3: narrow panes keep the switches, remember the selected pane, and make the other panes inert",
    html.includes("meshFmEyes") && html.includes("meshFmPane") && html.includes("pane.inert = narrow ? fmMobilePane !== which")
      && html.includes('class="fmPaneToggle"') && !html.includes("#fmEyes{display:none}"), html.length);
  check("FV-4: split bounds reserve the visible neighbors and opening preview revives the viewer",
    html.includes("function fmSplitWidths(") && html.includes("space - centerMin - viewerMin") && html.includes("space - treeWidth - centerMin")
      && html.includes("if (!eyes0.viewer) { eyes0.viewer = true; fmEyesSave(eyes0); fmLayout(); }"), html.length);
}

console.log("== fmops: row-action closest dispatch, batch-copy menu, shared tree fetch + prefetch + invalidation, picker tree form, back/forward ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("fmops: row clicks resolve actions via closest (icon taps no longer fall through) + svg pointer-events backstop",
    html.includes('closest("[data-act],[data-more],[data-chk]")') && html.includes(".fmActs .btn-icon svg{pointer-events:none}"), html.length);
  check("fmops: batch cross-peer copy button stops propagation before opening the peer menu",
    html.includes('$("fmBatchCopy").onclick = function (ev) {') && html.includes("if (ev && ev.stopPropagation) ev.stopPropagation();"), html.length);
  check("fmops: shared fetch fmTreeLoadKids + listCache + one-level fmPrefetch present",
    html.includes("function fmTreeLoadKids(") && html.includes("st.listCache[path]") && html.includes("function fmPrefetch(") && html.includes("Math.min(3, dirs.length)") && html.includes("slice(0, 64)"), html.length);
  check("fmops: tree and list mutations invalidate and reload the affected directories through the shared cache",
    html.includes("async function fmRefreshDirs(peerId, directories)") && html.includes("fmInvalidateDir(peerId, dir);")
      && html.includes("if (st.cwd === dir) st.entries = result.entries;") && (html.match(/fmRefreshDirs\(/g) || []).length >= 8);
  check("fmops: fmLoad is cache-first with a force path for refresh",
    html.includes("async function fmLoad(peerId, path, force)") && html.includes("if (!force && st.listCache[path])"), html.length);
  check("fmops: picker renders through the tree component (fmTreeRow/fmTreeIco rows, no emoji folder, no private kids map)",
    html.includes("function fmPickHtml(") && html.includes('data-pickrow="') && html.includes("fmTreeIco") && !html.includes("📁") && !html.includes("fmPick.kids"), html.length);
  check("fmops: back/forward buttons in the top bar + fmNavigate history bookkeeping + fmHistGo pointer moves",
    html.includes('id="fmBack"') && html.includes('id="fmFwd"') && html.includes("st.hist = st.hist.slice(0, st.histIdx + 1)") && html.includes("function fmHistGo(") && html.includes("function fmRenderHistBtns("), html.length);
}

console.log("== sg: terminal command suggestions (Motty-style) ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("sg: suggestion engine present (buffer line reader + candidates + builtin tables)",
    html.includes("function sgReadLine(") && html.includes("function sgCandidates(") && html.includes("var SG_CMDS =") && html.includes("var SG_SPEC ="), html.length);
  check("sg: history learned locally + persisted (localStorage meshSgHist)",
    html.includes("meshSgHist") && html.includes("function sgNoteHist("), html.length);
  check("sg: alternate screen + password prompts excluded, input hook wired",
    html.includes('buf.type !== "normal"') && html.includes("function sgOnInput(") && html.includes("sgOnInput(sess, data)"), html.length);
  check("sg: keys wired (custom key handler: Tab accepts, Esc mutes the line, arrows select)",
    html.includes("attachCustomKeyEventHandler") && html.includes("function sgKeyHandler(") && html.includes("sess.sgMute = sess.sgLine"), html.length);
  check("sg: swallowed keys preventDefault themselves (xterm 5.5.0 drops the handler return value; Tab would blur the terminal)",
    html.includes("ev.preventDefault(); sgAccept(sess, sess.sgItems"), html.length);
  check("sg: full-screen detection also rides DECCKM (terminfo without smcup redraws in the normal buffer)",
    html.includes("term.modes.applicationCursorKeysMode"), html.length);
  check("sg: ghost element + dropdown styles present",
    html.includes('box.className = "sgbox menu-content"') && html.includes(".sgitem{") && html.includes(".sghost{") && html.includes('classList.toggle("sel"'), html.length);
  check("sg: candidates carry usage descriptions from the unified spec (SG_SPEC: desc per command/sub/option, desc rendered muted in the row)",
    html.includes("var SG_SPEC =") && html.includes('"lsblk":{"d":"列出块设备"}') && html.includes('"lsb_release":{"d":"发行版信息"}') && html.includes('"lsof":{"d":"查看打开的文件与端口"}') && html.includes('"commit":{"d":"提交已暂存变更","o":') && html.includes('className = "sgdesc"') && html.includes("SG_SPEC[first]"), html.length);
  check("sg: input refresh coalesced (single pending timer) + unchanged candidate set skips the DOM rebuild",
    html.includes("function sgSchedule(") && html.includes("sess.sgSig") && html.includes("sess.sgBoxW"), html.length);
  check("sg: spec positions — subs only in the first slot, chosen sub switches candidates to its own options, never repeat the previous word (docker images images bug)",
    html.includes("headToks.length === 1") && html.includes("function pushOpt(") && html.includes("spec.s[headToks[1]]") && html.includes("ok === prevTok"), html.length);
}

console.log("== termsugfix: accept idempotency + suppression, reconnect cursor repair, stale hint ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("termsugfix: accept records an idempotency signature + suppression window, timed self-refresh gone",
    html.includes("sess.sgAcceptedSig") && html.includes("sess.sgSuppress") && !html.includes("sgRefresh(sess); }, 120)"), html.length);
  check("termsugfix: refresh suppresses candidates anywhere on the accept path (from / in-flight prefix / to)",
    html.includes("c.line === sup.to") && html.includes("sup.to.indexOf(c.line) === 0"), html.length);
  check("termsugfix: reconnect cursor repair armed at term_opened and re-armed per output chunk",
    html.includes("function termReconFixApply(") && html.includes("function termReconFixSchedule(") && html.includes("s.reconFixAt = Date.now()") && html.includes("if (s.reconFixAt) termReconFixSchedule(s);"), html.length);
  check("termsugfix: stale adapter-era terminal hint removed from the terminal bar",
    !html.includes("终端就是对方机器上的 shell") && !html.includes("需要对方 Adapter 开 ALLOW_EXEC=1"), html.length);
  const script = html.slice(html.indexOf("function esc"));
  const grab = (name) => {
    const start = script.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = script.indexOf("{", start);
    for (; i < script.length; i++) { if (script[i] === "{") depth++; else if (script[i] === "}") { depth--; if (!depth) break; } }
    return script.slice(start, i + 1);
  };
  const sent = [];
  const sess = { term: {}, sidRef: "ts_fix", sgLine: "du -", sgTyped: "du -", sgBox: null, sgGhost: null, sgItems: [], sgSel: -1, sgWanted: true };
  const sandbox = { console, setTimeout: function () { return 1; }, clearTimeout: function () {}, wsSend: function (o) { sent.push(o); return true; }, sessRef: sess };
  vm.createContext(sandbox);
  vm.runInContext(grab("sgHide") + "\n" + grab("sgSchedule") + "\n" + grab("sgAccept") + "\n" + grab("sgOnInput"), sandbox);
  vm.runInContext('sgAccept(sessRef, { text: "--help", insert: "-help" })', sandbox);
  check("termsugfix: accept sends once, advances the typed stream to the accepted line, parks suppression",
    sent.length === 1 && sent[0].data === "-help" && sess.sgTyped === "du --help" && !!sess.sgSuppress && sess.sgSuppress.from === "du -" && sess.sgSuppress.to === "du --help",
    JSON.stringify({ sent: sent.length, typed: sess.sgTyped }));
  vm.runInContext('sgAccept(sessRef, { text: "--help", insert: "-help" })', sandbox);
  check("termsugfix: the same candidate on the same line cannot be accepted twice (double-click guard)",
    sent.length === 1, sent.length);
  vm.runInContext('sgOnInput(sessRef, "x")', sandbox);
  check("termsugfix: a real keystroke clears the suppression and extends the typed line",
    sess.sgSuppress === null && sess.sgTyped === "du --helpx", JSON.stringify(sess.sgTyped));
}

console.log("== chatfix: send idempotency (clientId) + alignment pins ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("chatfix page: one clientId per draft (minted at send, dropped on edit, kept across a failed send)",
    html.includes("var draftClientId = null") && html.includes('draftClientId = newTid("cm")') && html.includes("draftClientId = null; textGrow(); acCompute()") && html.includes("draftClientId = null; /* completion edits"), html.length);
  check("chatfix page: send captures + clears the box before any await; failure restores only into an empty box",
    html.includes("function restoreDraft(") && html.includes('if (await postChatText(text, cid)) { draftClientId = null; refresh(); }') && html.includes("else restoreDraft(text);"), html.length);
  check("chatfix page: postChatText carries the clientId; attachment path mints + forwards it",
    html.includes("clientId: clientId || undefined") && html.includes("async function sendWithAttach(text, clientId)") && html.includes("await postChatText(fullText, clientId)"), html.length);
  check("chatfix css: execution rows render in the work panel without chat bubble styles",
    !html.includes(".liveBubble") && !html.includes(".liveTxt") && html.includes("#taskRunList .taskRunRow{display:flex;gap:7px;align-items:center") && !html.includes("<span class=\"liveRow\">") && html.includes("<span class=\"taskRunTxt\">"), html.length);
  check("chatfix css: hand-tuned vertical-align patches on the cancel button are gone",
    !html.includes("vertical-align:-8px") && !html.includes("vertical-align:-7px"), html.length);
  check("chatfix css: summary card styles are gone with NOCARD; clipboard bar stays single-line",
    !html.includes(".sumWrap") && !html.includes("summaryCardHtml") && html.includes("#fmClipText{flex:none}") && html.includes("flex-wrap:nowrap;background:var(--panel2)"), html.length);

  _resetInit();
  const envF = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS };
  await envF.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind("srv_fix", "fix", "fix", "", "[]", "[]", "", "paseo").run();
  const userMsgsF = async () => {
    const all = await envF.DB.prepare("SELECT * FROM messages ORDER BY ts DESC, id DESC LIMIT ?").bind(500).all();
    return all.results.filter((m) => m.sender === "user");
  };
  const a1 = await createMessageWithTasks(envF, { sender: "user", text: "@fix /exec echo CHATFIX_HARNESS", hop: 0, kind: "chat", clientId: "cm_fix_1" });
  const a2 = await createMessageWithTasks(envF, { sender: "user", text: "@fix /exec echo CHATFIX_HARNESS", hop: 0, kind: "chat", clientId: "cm_fix_1" });
  check("chatfix: duplicate submit with the same clientId returns the original message, flagged deduped",
    !!a1.message && a2.deduped === true && a2.message.id === a1.message.id, { a1: a1.message && a1.message.id, a2: a2.message && a2.message.id });
  check("chatfix: the duplicate created no second message and no second task",
    (await userMsgsF()).filter((m) => m.text.includes("CHATFIX_HARNESS")).length === 1 &&
    a2.tasks.length === a1.tasks.length && a2.tasks[0] && a1.tasks[0] && a2.tasks[0].id === a1.tasks[0].id,
    { msgs: (await userMsgsF()).length, a1t: a1.tasks.length, a2t: a2.tasks.length });
  const b1 = await createMessageWithTasks(envF, { sender: "user", text: "@fix /exec echo CHATFIX_OTHER", hop: 0, kind: "chat", clientId: "cm_fix_2" });
  check("chatfix: a different clientId lands as its own message + task",
    !b1.deduped && b1.message.id !== a1.message.id && b1.tasks.length === 1, { b1: b1.message && b1.message.id });
  const c1 = await createMessageWithTasks(envF, { sender: "user", text: "@fix /exec echo CHATFIX_LEGACY", hop: 0, kind: "chat" });
  const c2 = await createMessageWithTasks(envF, { sender: "user", text: "@fix /exec echo CHATFIX_LEGACY", hop: 0, kind: "chat" });
  check("chatfix: no clientId keeps legacy behavior (both submits land)",
    !c1.deduped && !c2.deduped && c1.message.id !== c2.message.id, { c1: c1.message.id, c2: c2.message.id });
  _resetInit();
}

console.log("== partE: chat markdown + cards + autocomplete ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("page: composer has autocomplete popup, hint and help button",
    html.includes('id="acPop"') && html.includes('id="acHint"') && html.includes('id="helpBtn"'), html.length);
  check("page: IME composition guard wired (compositionstart/end + isComposing)",
    html.includes("compositionstart") && html.includes("compositionend") && html.includes("e.isComposing"), html.length);
  check("page: /help is intercepted client-side (never POSTed)",
    html.includes('text === "/help"') && html.includes("showHelp()"), html.length);
  check("fix7: help is a body-level modal (helpModal + modalWrap + close btn + sectioned body)",
    html.includes('id="helpModal" class="modalWrap"') && html.includes('id="helpClose"') && html.includes('class="mbody helpBody"') && html.includes("<span>操作说明</span>"), html.length);
  check("fix7: showHelp opens the modal, closeHelp closes it (no message-flow insertion)",
    html.includes('function showHelp() { $("helpModal").style.display = "flex"; }') && html.includes('function closeHelp() { $("helpModal").style.display = "none"; }'), html.length);
  check("fix7: help modal close paths wired (x button + overlay self-click + Escape)",
    html.includes('$("helpClose").onclick = function () { closeHelp(); };') && html.includes('$("helpModal").addEventListener("click"') && html.includes('if (ev.key === "Escape") closeHelp();'), html.length);
  check("fix7: legacy in-flow help card fully removed (helpCard gone from page)",
    !html.includes("helpCard"), html.length);
  check("fix7b: Enter on a fully-typed no-arg command falls through to send (acEnterToSend wired into keydown)",
    html.includes("function acEnterToSend()") && html.includes('e.key === "Enter" && acEnterToSend()') && html.includes("acSelect(acState.sel)"), html.length);
  check("fix11: help button moved to the top bar (after tokenBtn, before the chat pane) and out of the composer bar",
    html.indexOf('id="helpBtn"') > html.indexOf('id="tokenBtn"') && html.indexOf('id="helpBtn"') < html.indexOf('id="tab-chat"') && !html.slice(html.indexOf('<div id="bar">'), html.indexOf('id="attachInput"')).includes("helpBtn"), html.length);
  check("fix11: help button is a ghost icon button (36px platform icon scale) still wired to showHelp",
    html.includes('class="btn btn-ghost btn-icon" id="helpBtn"') && html.includes("--ui-icon-size:36px") && html.includes('$("helpBtn").onclick = function () { showHelp(); };'), html.length);
  check("fix11: help button only shows on the chat tab (switchTab toggles its display)",
    html.includes('hb.style.display = name === "chat" ? "" : "none"'), html.length);
  check("page: command list matches the implemented set (/exec + /help only)",
    html.includes("MESH_COMMANDS") && html.includes('cmd: "/exec"') && html.includes('cmd: "/help"') && !html.includes('cmd: "/execx"'), html.length);
  // Extract the pure chat functions from the served page and run them.
  const script = html.slice(html.indexOf("function esc"));
  const grab = (name) => {
    const start = script.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = script.indexOf("{", start);
    const from = i;
    for (; i < script.length; i++) { if (script[i] === "{") depth++; else if (script[i] === "}") { depth--; if (!depth) break; } }
    return script.slice(start, i + 1);
  };
  const grabVar = (name) => {
    const start = script.indexOf("var " + name + " =");
    if (start < 0) throw new Error("var not found: " + name);
    const semi = script.indexOf(";", start);
    return script.slice(start, semi + 1);
  };
  const fakeTextEl = { value: "" };
  const sandbox = { console, peersCache: [{ atName: "muse", online: true }, { atName: "a", online: true }, { atName: "b", online: false }], tasksCache: [], $: function () { return fakeTextEl; } };
  vm.createContext(sandbox);
  vm.runInContext(
    grab("esc") + "\n" + "var FM_BT = String.fromCharCode(96);\n" +
    grabVar("MD_IMG_RE") + "\n" + grabVar("COPY_SVG") + "\n" + grabVar("STATUS_SVG_PATHS") + "\n" + grabVar("STATUS_SVG_LABELS") + "\n" + grabVar("WARNING_ICON_SVG") + "\n" + grab("statusIcon") + "\n" + grab("cbDisplay") + "\n" + grab("codeBlockHtml") + "\n" + grab("mdIsImgUrl") + "\n" + grab("mdInline") + "\n" + grab("mdRender") + "\n" +
    grab("mdWrapLong") + "\n" + grab("findJsonSpan") + "\n" + grab("parseJsonBlob") + "\n" + grab("errFromObj") + "\n" + grab("extractErrObj") + "\n" + grab("errDetailsHtml") + "\n" + grab("errCardHtml") + "\n" + grab("resultIcon") + "\n" + grab("execTaskForResult") + "\n" + grab("execCardHtml") + "\n" + grab("resultCardHtml") + "\n" +
    grabVar("MESH_COMMANDS") + "\n" + grabVar("slashData") + "\n" + grab("slashInsertText") + "\n" + grab("slashCandidateItems") + "\n" + grab("acPeerItems") + "\n" + grab("acCmdItems") + "\n" + grabVar("acState") + "\n" + grab("acEnterToSend"),
    sandbox);
  vm.runInContext("slashData = { skills: [{ name: 'mesh-platform', builtin: true }, { name: 'lookup-skill', description: '查找技能' }], tools: ['mcp__json-tools__lookup_item'], snippets: [{ id: 'snip_1', title: 'deploy-notes', lang: 'bash' }] };", sandbox);
  const slashAll = JSON.parse(vm.runInContext("JSON.stringify(slashCandidateItems(''))", sandbox));
  const slashLook = JSON.parse(vm.runInContext("JSON.stringify(slashCandidateItems('LOOK'))", sandbox));
  check("SLASHUI slash: candidate categories assemble from commands, skills, cached MCP tools and snippets (content-insert picks)",
    JSON.stringify(Array.from(new Set(slashAll.map((item) => item.cat)))) === JSON.stringify(["命令", "技能", "MCP", "片段"])
      && slashAll.some((item) => item.kind === "cmd" && item.name === "/clear" && item.cat === "命令")
      && slashAll.some((item) => item.kind === "skill" && item.name === "mesh-platform" && item.cat === "技能")
      && slashAll.some((item) => item.kind === "mcp" && item.name === "mcp__json-tools__lookup_item" && item.cat === "MCP")
      && slashAll.some((item) => item.kind === "snippet" && item.name === "deploy-notes" && item.id === "snip_1" && item.cat === "片段"), slashAll);
  check("SLASHUI slash: filtering is case-insensitive substring matching and inserts /identifier plus one space",
    slashLook.map((item) => item.kind).join(",") === "skill,mcp"
      && vm.runInContext("slashCandidateItems('cle').map((item) => item.name).join(',')", sandbox) === "/clear"
      && vm.runInContext("slashInsertText({ kind: 'cmd', name: '/exec' })", sandbox) === "/exec "
      && vm.runInContext("slashInsertText({ kind: 'skill', name: 'mesh-platform' })", sandbox) === "/mesh-platform "
      && vm.runInContext("slashInsertText({ kind: 'mcp', name: 'mcp__json-tools__lookup_item' })", sandbox) === "/mcp__json-tools__lookup_item ", slashLook);
  check("SLASHUI slash: the shared popup marks categories and keeps a 44px touch target",
    html.includes('it.cat ? \'<span class="acKind acKind-\' + esc(it.kind) + \'">\' + esc(it.cat)') && html.includes("#acPop .acItem{min-height:44px}"));
  const md = (t) => vm.runInContext("mdRender(" + JSON.stringify(t) + ")", sandbox);
  check("md: heading + bold + italic + inline code + list + quote",
    md("# Title\n\nsome **bold** and *ital* and `code`\n- one\n- two\n> quoted").includes("<h3>Title</h3>") &&
    md("x").length >= 0 &&
    md("some **bold** and *ital* and `code`").includes("<strong>bold</strong>") &&
    md("some **bold** and *ital* and `code`").includes("<em>ital</em>") &&
    md("some **bold** and *ital* and `code`").includes("<code>code</code>") &&
    md("- one\n- two").includes("<ul><li>one</li><li>two</li></ul>") &&
    md("> quoted").includes("<blockquote>quoted</blockquote>"), md("# Title\n\nsome **bold** and *ital* and `code`\n- one\n- two\n> quoted"));
  const fence = md("```\nif (a < b) { go(); }\n```");
  check("md: fenced code block escaped + copy button carries the raw code",
    fence.includes('class="mdPre"') && fence.includes("if (a &lt; b)") && fence.includes('data-code="if (a &lt; b) { go(); }"'), fence);
  const fxOl = md("1. first item:\n   ```\n   ls ~\n   ```\n\n2. second");
  check("mdfix: indented fence inside ordered item renders as code block inside the same single list",
    fxOl.includes('class="mdPre"') && !fxOl.includes("<code></code>") &&
    (fxOl.match(/<ol[ >]/g) || []).length === 1 && fxOl.indexOf("mdPre") > fxOl.indexOf("<li>first") && fxOl.indexOf("mdPre") < fxOl.indexOf("<li>second"), fxOl);
  const fxUl = md("- one\n  ```\n  ls\n  ```\n- two");
  check("mdfix: indented fence inside bullet item stays in the same list",
    (fxUl.match(/<ul>/g) || []).length === 1 && fxUl.includes('class="mdPre"') && !fxUl.includes("<code></code>"), fxUl);
  check("mdfix: ordered list interrupted by a paragraph continues numbering via start",
    md("1. a\n\nmid\n\n2. b").includes('<ol start="2">'), md("1. a\n\nmid\n\n2. b"));
  check("mdfix: deliberate restart after a blank line is not merged into the previous list",
    md("1. a\n\n1. b").includes("</ol><ol>"), md("1. a\n\n1. b"));
  const fxTicks = md("```\na `b` c\n\n``\n```");
  check("mdfix: fence content with backticks and blank lines is not cut early",
    fxTicks.includes("a `b` c") && fxTicks.includes('class="mdPre"') && !fxTicks.includes("<p>"), fxTicks);
  const cbD = (t) => vm.runInContext("cbDisplay(" + JSON.stringify(t) + ")", sandbox);
  const cbH = (t, c) => vm.runInContext("codeBlockHtml(" + JSON.stringify(t) + ", " + JSON.stringify(c || "mdPre") + ")", sandbox);
  check("codeblock: JSON pretty-printed with numbered lines, copy carries the raw text verbatim",
    cbH('{"command":"df -h"}').includes('class="mdPre"') && cbH('{"command":"df -h"}').includes('class="cbL"') &&
    cbH('{"command":"df -h"}').includes('"command": "df -h"') && cbH('{"command":"df -h"}').includes('data-code="{&quot;command&quot;:&quot;df -h&quot;}"'),
    cbH('{"command":"df -h"}'));
  check("codeblock: multiline string values display with real newlines, not escape sequences",
    cbD('{"ok":true,"stdout":"l1\\nl2"}').includes('"stdout": "l1\nl2"') && !cbD('{"ok":true,"stdout":"l1\\nl2"}').includes("l1\\nl2"),
    cbD('{"ok":true,"stdout":"l1\\nl2"}'));
  check("codeblock: non-JSON text passes through untouched",
    cbD("plain { not json") === "plain { not json" && cbH("a < b", "codeBlk").includes("a &lt; b") && cbH("a < b", "codeBlk").includes('class="codeBlk"'),
    cbH("a < b", "codeBlk"));
  const xss1 = md("<script>alert(1)</script>");
  check("md: <script> payload stays inert text", !xss1.includes("<script>") && xss1.includes("&lt;script&gt;"), xss1);
  const xss2 = md('<img src=x onerror=alert(1)>');
  check("md: <img onerror> payload stays inert text", !xss2.includes("<img") && xss2.includes("&lt;img"), xss2);
  const xss3 = md('[click](javascript:alert(1))');
  check("md: javascript: link is not turned into an anchor", !xss3.includes("<a href"), xss3);
  const img1 = md("![cat](https://x.test/cat.png)");
  const img2 = md("look https://x.test/pic.jpg here");
  const lnk = md("[site](https://example.com/page)");
  check("md: ![alt](img url) and bare image URL render as inline images; normal link as anchor",
    img1.includes('<img class="mdImg" src="https://x.test/cat.png"') && img2.includes('<img class="mdImg" src="https://x.test/pic.jpg"') &&
    lnk.includes('<a href="https://example.com/page"'), { img1, img2, lnk });
  const men = md("hi @muse please");
  check("md: @mention highlighted", men.includes('<span class="mention">@muse</span>'), men);
  // PREVIEW-TERM-FIX: CRLF text (any Windows-authored file or agent
  // output) used to defeat the end-anchored heading/list patterns —
  // the markers leaked into chat and the file preview as raw text.
  const crlfSample = "# 标题\r\n\r\n- 甲\r\n- 乙\r\n\r\n1. 一\r\n2. 二\r\n\r\n> 引\r\n\r\n```\r\nx\r\n```";
  check("mdcrlf: CRLF renders byte-identical to LF (headings, lists, quote, fence)",
    md(crlfSample) === md(crlfSample.replace(/\r\n/g, "\n")), md(crlfSample));
  check("mdcrlf: no stray CR leaks into the rendered HTML", !md(crlfSample).includes("\r"), md(crlfSample));
  check("mdhr: a thematic break renders as <hr>, not literal dashes",
    md("a\n\n---\n\nb").includes("<hr>") && !md("a\n\n---\n\nb").includes("<p>---</p>"), md("a\n\n---\n\nb"));
  // DEHARDCODE: fmConst behavior — announced values win; an unannounced
  // peer is UNKNOWN (empty home/transferRoot), never a "/" fallback.
  {
    const sbF = { console, peersCache: [
      { serverId: "srv_KnownPeer", fsHome: "/home/k", fsSep: "/", fsRoot: "/home/k/files" },
      { serverId: "srv_WinPeer", fsHome: "C:\\Users\\W", fsSep: "\\", fsRoot: "E:\\work" },
      { serverId: "srv_NewPeer" },
    ], fmStates: {} };
    vm.createContext(sbF);
    vm.runInContext(grab("fmPeerRec") + "\n" + grab("fmGuessSep") + "\n" + grab("fmConst"), sbF);
    const kKnown = vm.runInContext('fmConst("srv_KnownPeer")', sbF);
    const kWin = vm.runInContext('fmConst("srv_WinPeer")', sbF);
    const kNew = vm.runInContext('fmConst("srv_NewPeer")', sbF);
    check("dehardcode: fmConst returns the announced meta (posix peer)",
      kKnown.home === "/home/k" && kKnown.sep === "/" && kKnown.transferRoot === "/home/k/files" && kKnown.known === true, kKnown);
    check("dehardcode: fmConst returns the announced meta (win peer, backslash sep)",
      kWin.home === "C:\\Users\\W" && kWin.sep === "\\" && kWin.transferRoot === "E:\\work" && kWin.known === true, kWin);
    check("dehardcode: fmConst for an unannounced peer is UNKNOWN — no '/' fallback",
      kNew.home === "" && kNew.transferRoot === "" && kNew.known === false, kNew);
    check("dehardcode: fmGuessSep infers the separator from the path shape alone",
      vm.runInContext("fmGuessSep(" + JSON.stringify("D:\\data") + ")", sbF) === "\\" &&
      vm.runInContext("fmGuessSep(" + JSON.stringify("/home/x") + ")", sbF) === "/" &&
      vm.runInContext("fmGuessSep(" + JSON.stringify("") + ")", sbF) === "");
  }
  const err = vm.runInContext("resultCardHtml(" + JSON.stringify({ text: '执行失败：{"code":"MISSING_PROVIDER","message":"provider not available","detail":{"x":1}}' }) + ")", sandbox);
  check("cards: JSON error renders with the SVG warning icon, code + message + collapsible details (no raw dump in the head)",
    err.includes("errCard") && err.includes("uiWarningIcon") && err.includes("MISSING_PROVIDER") && err.includes("provider not available") && err.includes("<details") && err.indexOf("ecHead") < err.indexOf("provider not available"), err);
  // (NOCARD: the classic page's batch summary card renderer was removed;
  // batch results now arrive as ordinary cloud chat messages — the fan-in
  // format is pinned at the router level in the fan-in sections above.)
  // FAILURE 2 regression — the LEGACY stored shapes, verbatim. What the
  // adapter actually stores in task.error is the daemon's raw error JSON,
  // which is NESTED under .error; the first card renderer only matched a
  // flat {"code":...}, so all history rendered as raw JSON text.
  const legacyNested = vm.runInContext("resultCardHtml(" + JSON.stringify({ text: '执行失败：{"error":{"code":"MISSING_PROVIDER","message":"Provider is required","details":"Pass --provider <provider> to create the agent, or set a default provider for the host."}}' }) + ")", sandbox);
  check("cards: LEGACY nested error (执行失败： + {error:{...}}) renders with the SVG warning icon, not raw JSON",
    legacyNested.includes("errCard") && legacyNested.includes("uiWarningIcon") && legacyNested.includes("MISSING_PROVIDER") && legacyNested.includes("Provider is required") &&
    legacyNested.includes("<details") && !legacyNested.includes("⚠ 执行失败"), legacyNested.slice(0, 240));
  const wsFail = vm.runInContext("resultCardHtml(" + JSON.stringify({ text: '执行失败：{"error":{"code":"WORKSPACE_CREATE_FAILED","message":"could not create workspace"}}' }) + ")", sandbox);
  check("cards: LEGACY WORKSPACE_CREATE_FAILED nested shape renders as a card",
    wsFail.includes("errCard") && wsFail.includes("uiWarningIcon") && wsFail.includes("WORKSPACE_CREATE_FAILED") && wsFail.includes("could not create workspace"), wsFail.slice(0, 200));
  const bareJson = vm.runInContext("resultCardHtml(" + JSON.stringify({ text: '{"error":{"code":"AGENT_CREATE_FAILED","message":"agent spawn failed"}}' }) + ")", sandbox);
  check("cards: bare JSON error object (whole text) renders as a card",
    bareJson.includes("errCard") && bareJson.includes("uiWarningIcon") && bareJson.includes("AGENT_CREATE_FAILED") && bareJson.includes("agent spawn failed"), bareJson.slice(0, 200));
  // FIX ROUND 2 regression — the user-screenshot shape, verbatim: a batch
  // summary failure entry whose error is a MULTI-LINE pretty JSON. The old
  // renderer split the summary on "\n" first, shredding the JSON so no
  // per-line parse could ever match; it rendered as a raw blob.
  const prettySumText = "批次 batch_sjpxb74kmxrq6g 汇总 (0/1 成功)\n"
    + "❌ @b: 失败: {\n"
    + "  \"error\": {\n"
    + "    \"code\": \"MISSING_PROVIDER\",\n"
    + "    \"message\": \"Provider is required\",\n"
    + "    \"details\": \"Pass --provider <provider> or --provider <provider>/<model>. Use paseo provider ls to see providers and paseo provider models <provider> to see models.\"\n"
    + "  }\n"
    + "}";
  const prettyResult = vm.runInContext("resultCardHtml(" + JSON.stringify({ text: "执行失败：{\n  \"error\": {\n    \"code\": \"MISSING_PROVIDER\",\n    \"message\": \"Provider is required\"\n  }\n}" }) + ")", sandbox);
  check("cards: multi-line pretty JSON after 执行失败： renders as a compact SVG warning card (raw JSON only in details)",
    prettyResult.includes("errCard") && prettyResult.includes("uiWarningIcon") && prettyResult.includes("MISSING_PROVIDER") && prettyResult.includes("Provider is required") &&
    prettyResult.includes("<details") && !prettyResult.includes("<details open") &&
    prettyResult.indexOf('"error"') > prettyResult.indexOf("<details"), prettyResult.slice(0, 300));
  const plainJsonResult = vm.runInContext("resultCardHtml(" + JSON.stringify({ text: "{\n  \"name\": \"report\",\n  \"items\": [1, 2]\n}" }) + ")", sandbox);
  check("cards: ordinary multi-line JSON as a whole result is NOT mistaken for an error card",
    !plainJsonResult.includes("errCard") && plainJsonResult.includes("report"), plainJsonResult.slice(0, 240));
  const xssJson = vm.runInContext("resultCardHtml(" + JSON.stringify({ text: '执行失败：{"error":{"code":"MISSING_PROVIDER","message":"<script>alert(1)</script>"}}' }) + ")", sandbox);
  check("cards: error-card fields stay escaped (the JSON is data, never HTML)",
    !xssJson.includes("<script>alert") && xssJson.includes("&lt;script&gt;"), xssJson.slice(0, 240));
  const peers = vm.runInContext('JSON.stringify(acPeerItems(""))', sandbox);
  const peersF = vm.runInContext('JSON.stringify(acPeerItems("m"))', sandbox);
  check("ac: peer items list @all + peers + @group:, prefix-filtered",
    peers.includes('"@all"') && peers.includes('"@muse"') && peers.includes('"@b"') && peers.includes('"@group:"') &&
    peersF.includes('"@muse"') && !peersF.includes('"@all"'), { peers, peersF });
  const cmds = vm.runInContext('JSON.stringify(acCmdItems("/"))', sandbox);
  const cmdsE = vm.runInContext('JSON.stringify(acCmdItems("/e"))', sandbox);
  check("ac: command items are exactly /exec + /help with usage + desc, prefix-filtered",
    cmds.includes('"/exec"') && cmds.includes('"/help"') && cmds.includes("/exec <命令>") && cmdsE.includes('"/exec"') && !cmdsE.includes('"/help"'), { cmds, cmdsE });
  // FIX ROUND 7b — Enter must not be swallowed by a no-op accept: when
  // the typed token already IS the whole suggestion and the command is
  // complete as typed (/help), Enter falls through to the send path.
  const ets = (expr) => vm.runInContext(expr, sandbox);
  fakeTextEl.value = "/help";
  check("fix7b: fully-typed /help -> Enter falls through to the send path (acEnterToSend true)",
    ets('acState.items=acCmdItems("/help"),acState.sel=0,acState.start=0,acState.end=5,acEnterToSend()') === true);
  fakeTextEl.value = "/e";
  check("fix7b: prefix /e -> Enter still accepts the suggestion (acEnterToSend false)",
    ets('acState.items=acCmdItems("/e"),acState.sel=0,acState.start=0,acState.end=2,acEnterToSend()') === false);
  fakeTextEl.value = "/exec";
  check("fix7b: fully-typed /exec -> Enter still accepts (command still needs an argument)",
    ets('acState.items=acCmdItems("/exec"),acState.sel=0,acState.start=0,acState.end=5,acEnterToSend()') === false);
  fakeTextEl.value = "/h";
  check("fix7b: prefix /h -> Enter still accepts (completes to /help first)",
    ets('acState.items=acCmdItems("/h"),acState.sel=0,acState.start=0,acState.end=2,acEnterToSend()') === false);
  fakeTextEl.value = "@mu";
  check("fix7b: @ mention completion untouched by the fall-through rule",
    ets('acState.items=acPeerItems("mu"),acState.sel=0,acState.start=0,acState.end=3,acEnterToSend()') === false);
  const long = vm.runInContext("resultCardHtml(" + JSON.stringify({ text: "x".repeat(1500) }) + ")", sandbox);
  check("cards: very long output is collapsible (mdLong + toggle)", long.includes("mdLong") && long.includes("mdToggle"), long.slice(0, 120));
}

console.log("== phase2b: page — add-peer UI + theme ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("page has theme bootstrap (prefers-color-scheme + mesh_theme)",
    html.includes("prefers-color-scheme") && html.includes("mesh_theme"));
  check("page defines light palette under data-theme",
    html.includes('data-theme="light"') && html.includes("--background: 220 25% 97.5%") && html.includes("--card: 0 0% 100%"));
  check("page has 添加 Paseo button + modal fields",
    html.includes("addPeerBtn") && html.includes("apLink") && html.includes("apSid") && html.includes("apRelay") && html.includes("apDone"));
  check("page has pairing-link local parser (parsePairingLink)", html.includes("parsePairingLink"));
  check("page has theme toggle (themeBtn + 自动/浅色/深色 labels)",
    html.includes("themeBtn") && html.includes("自动") && html.includes("浅色") && html.includes("深色"));
}

console.log("== loginfix: page — login overlay + ?token= + deferred init ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("page has login overlay markup (loginOverlay/loginToken/loginBtn/loginErr)",
    html.includes('id="loginOverlay"') && html.includes('id="loginToken"') && html.includes('id="loginBtn"') && html.includes('id="loginErr"'));
  check("login token input is a password field", html.includes('id="loginToken" type="password"'));
  check("page has no prompt() fallback", !html.includes("prompt("));
  check("page handles ?token= (URLSearchParams + replaceState + get token)",
    html.includes("URLSearchParams") && html.includes("replaceState") && html.includes('get("token")'));
  check("page has 切换令牌 button (tokenBtn)", html.includes('id="tokenBtn"') && html.includes("切换令牌"));
  check("app init is deferred behind startApp/showLogin",
    html.includes("function startApp") && html.includes("function showLogin") && html.includes("if (tok) { ensureCookie(); startApp(); }"));
  check("401 routes to login overlay with inline error",
    html.includes("function unauthorized() { showLogin(") && html.includes("令牌不正确，请重试"));
}

console.log("== regression: served page scripts parse (template-literal cooking) ==");
{
  // The page lives inside a template literal in worker.js, so a single
  // backslash in the source (\n, \s, \") is COOKED before serving: "\n"
  // becomes a raw newline inside a served string literal (SyntaxError —
  // the whole page JS dies, every button unclickable), \s in a regex
  // becomes a bare "s", \" ends the served string early. Parse the SERVED
  // scripts with a real parser so this class of bug can never pass again.
  const r = await call("/classic");
  const html = await r.text();
  const bodies = [];
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) bodies.push(m[1]);
  check("served page has inline scripts to parse", bodies.length >= 2, bodies.length);
  bodies.forEach((code, i) => {
    let err = null;
    try { new vm.Script(code, { filename: "served-inline-" + i + ".js" }); } catch (e) { err = e; }
    check("served page scripts parse [script " + i + "]", err === null, err ? String(err.message).split("\n")[0] : undefined);
  });
  const main = bodies.reduce((a, b) => (b.length > a.length ? b : a), "");
  check("served escapes survive cooking (\\n, \\r\\n, regex \\s, \\\\)",
    main.includes('data: v + "\\n"')
      && main.includes('"\\r\\n[终端错误] "')
      && main.includes('"\\r\\n[会话已结束]\\r\\n"')
      && main.includes("/offer=([^&#\\s]+)/")
      && main.includes('indexOf("\\\\")'));
}

console.log("== deletefix: seed peers must NOT resurrect after deletion ==");
{
  // _resetInit() simulates a fresh Worker isolate: ensureInit re-runs
  // against the same DB, exactly like a cold start in production.
  const callEnv = (e, p, { method = "GET", token, body } = {}) => {
    const headers = { "content-type": "application/json" };
    if (token) headers["x-mesh-token"] = token;
    return worker.fetch(new Request("https://mesh.test" + p, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    }), e, ctx);
  };
  const freshEnv = () => ({ DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS });

  // pristine install -> seeds appear
  const env2 = freshEnv();
  _resetInit();
  await ensureInit(env2);
  check("pristine install (no peers, no history) seeds 3 peers",
    (await listPeers(env2)).length === 3, (await listPeers(env2)).length);
  const del = await callEnv(env2, "/api/peers/srv_iKia7rXG1fnD", { method: "DELETE", token: "test-token-123" });
  check("seed peer @b deleted via API", del.status === 200, del.status);
  _resetInit(); // cold start
  await ensureInit(env2);
  const peers2 = await listPeers(env2);
  check("after cold start the deleted seed peer stays deleted",
    peers2.length === 2 && !peers2.some((p) => p.serverId === "srv_iKia7rXG1fnD"),
    peers2.map((p) => p.serverId));

  // non-pristine: history exists, peers table empty -> no re-seed
  const env3 = freshEnv();
  _resetInit();
  await ensureInit(env3);
  for (const p of SEED_PEERS) {
    await callEnv(env3, "/api/peers/" + p.server_id, { method: "DELETE", token: "test-token-123" });
  }
  check("setup: all seed peers deleted", (await listPeers(env3)).length === 0);
  const post = await callEnv(env3, "/api/messages", {
    method: "POST", token: "test-token-123", body: { sender: "user", text: "一条历史消息" },
  });
  check("setup: history message posted", post.status === 200, post.status);
  _resetInit(); // cold start
  await ensureInit(env3);
  check("messages exist + peers empty -> no re-seed", (await listPeers(env3)).length === 0);

  // non-pristine: only a custom peer remains -> seeds stay gone
  const env4 = freshEnv();
  _resetInit();
  await ensureInit(env4);
  for (const p of SEED_PEERS) {
    await callEnv(env4, "/api/peers/" + p.server_id, { method: "DELETE", token: "test-token-123" });
  }
  const add = await callEnv(env4, "/api/peers", {
    method: "POST", token: "test-token-123",
    body: { name: "Solo", atName: "solo", serverId: "srv_SoloPeer01", relay: "relay.paseo.sh:443" },
  });
  check("setup: custom peer added", add.status === 201, add.status);
  _resetInit(); // cold start
  await ensureInit(env4);
  const peers4 = await listPeers(env4);
  check("custom peer exists -> seeds do not come back",
    peers4.length === 1 && peers4[0].serverId === "srv_SoloPeer01", peers4.map((p) => p.serverId));
  _resetInit(); // leave the module flag consistent for anything after
}

console.log("== deletefix: GET /adapter.mjs download route ==");
{
  const noTok = await call("/adapter.mjs");
  check("adapter.mjs without token -> 401", noTok.status === 401, noTok.status);
  const empty = await call("/adapter.mjs", { token: "test-token-123" });
  check("adapter.mjs with token but no embedded payload -> 404", empty.status === 404, empty.status);
  const adapterPath = path.join(path.dirname(new URL(import.meta.url).pathname), "adapter", "adapter.mjs");
  const srcBytes = fs.readFileSync(adapterPath);
  _setAdapterB64(Buffer.from(srcBytes).toString("base64"));
  const ok = await call("/adapter.mjs", { token: "test-token-123" });
  check("adapter.mjs with token -> 200", ok.status === 200, ok.status);
  check("adapter.mjs Content-Disposition is attachment adapter.mjs",
    (ok.headers.get("content-disposition") || "").includes('filename="adapter.mjs"'),
    ok.headers.get("content-disposition"));
  check("adapter.mjs Content-Type is javascript",
    (ok.headers.get("content-type") || "").includes("javascript"), ok.headers.get("content-type"));
  const got = Buffer.from(await ok.arrayBuffer());
  check("adapter.mjs body byte-identical to adapter/adapter.mjs",
    got.equals(srcBytes), { got: got.length, want: srcBytes.length });
  const viaQuery = await call("/adapter.mjs?token=test-token-123");
  check("adapter.mjs accepts ?token= query auth", viaQuery.status === 200, viaQuery.status);
  _setAdapterB64(""); // restore the committed (empty) placeholder state
}

console.log("== addclient: add-peer panel is the unified cloud entry ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("add panel: button + dialog titled add-client with a Paseo/SSH type choice",
    html.includes('id="addPeerBtn" class="btn"><svg') && html.includes("添加客户端") && html.includes('id="apTypePaseo"') && html.includes('id="apTypeSsh"')
      && html.includes('id="apSshHost"') && html.includes('id="apSshKey"') && html.includes('id="apSshPassword"'));
  check("add panel: submits to the two cloud add endpoints; no adapter-command panel remains",
    html.includes("/api/clients/paseo") && html.includes("/api/clients/ssh")
      && !html.includes("apCmdBash") && !html.includes("apCmdPs"));
}

console.log("== confirmfix: delete uses an in-page modal; no native dialogs anywhere ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("page has delete-confirm modal markup (delModal/delText/delErr/delCancel/delConfirm/delClose)",
    html.includes('id="delModal"') && html.includes('id="delText"') && html.includes('id="delErr"')
      && html.includes('id="delCancel"') && html.includes('id="delConfirm"') && html.includes('id="delClose"'));
  check("delete modal titled 确认删除 with danger 删除 button",
    html.includes("确认删除") && html.includes('class="btn btn-destructive" id="delConfirm"'));
  const start = html.indexOf("function delPeer");
  const end = html.indexOf("var peerCtlSig");
  const delPath = start >= 0 && end > start ? html.slice(start, end) : "";
  check("delete path located in served page", delPath.length > 0);
  check("delete path has no native confirm()/alert()",
    delPath.length > 0 && !delPath.includes("confirm(") && !delPath.includes("alert("));
  check("delete wiring: delConfirm onclick runs the DELETE fetch",
    delPath.includes('$("delConfirm").onclick') && delPath.includes('method: "DELETE"'));
  check("delete failure is an inline modal error (delErr + 删除失败，请重试)",
    delPath.includes('$("delErr").textContent') && delPath.includes("删除失败，请重试"));
  check("delete modal cancel/close/backdrop all wired to closeDelPeer",
    delPath.includes('$("delCancel").onclick') && delPath.includes('$("delClose").onclick') && delPath.includes('$("delModal").addEventListener'));
  check("other flows use inline errors (sendErr/termErr/upErr/ppErr/dlErr)",
    html.includes('id="sendErr"') && html.includes('id="termErr"') && html.includes('id="upErr"')
      && html.includes('id="ppErr"') && html.includes('id="dlErr"'));
  check("served page has no native dialogs at all (confirm/alert/prompt)",
    !html.includes("confirm(") && !html.includes("alert(") && !html.includes("prompt("));
  check("terminal links use the in-page confirmation with a safe protocol and isolated opener",
    html.includes('id="termLinkModal"') && html.includes("linkHandler: { activate: termLinkActivate }")
    && html.includes('target.protocol !== "https:" && target.protocol !== "http:"') && html.includes('"noopener,noreferrer"'));
}

console.log("== bridge: hello + presence + dispatch + terminal via bridge ==");
const roomPost = async (p, body) => {
  const res = await room.fetch({
    url: "https://mesh-room" + p,
    headers: { get: (h) => (h === "Upgrade" ? "websocket" : null) },
    json: async () => body,
  });
  return res.json ? await res.json().catch(() => null) : null;
};
const peerOnline = async (id) => {
  const ps = await listPeers(env);
  const p = ps.find((x) => x.serverId === id);
  return p ? p.online : undefined;
};
const untilPeer = async (id, want, label) => {
  const t0 = Date.now();
  while (Date.now() - t0 < 4000) {
    if ((await peerOnline(id)) === want) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  console.log("  (untilPeer timed out:", label + ")");
  return false;
};
let bridgeSock, bridge;
{
  await markPeerOnline(env, A_ID, false);
  await markPeerOnline(env, B_ID, false);
  check("bridge setup: A + B start offline",
    (await peerOnline(A_ID)) === false && (await peerOnline(B_ID)) === false);
  bridgeSock = await roomConnect(room, "/adapter?peer=" + MUSE_ID);
  bridge = browserEndpoint(bridgeSock);
  bridge.send({ type: "hello", bridgeFor: [A_ID, B_ID] });
  await tick();
  check("hello alone does not change D1 presence (A still offline)",
    (await peerOnline(A_ID)) === false);
  // Legacy adapter provider announcements remain ignored by the peer API.
  bridge.send({ type: "hello", bridgeFor: [A_ID, B_ID], providers: { [MUSE_ID]: "pi", [A_ID]: "claude", [B_ID]: "pi" } });
  {
    const t0 = Date.now();
    let eff = {};
    while (Date.now() - t0 < 4000) {
      const ps = await listPeers(env);
      eff = Object.fromEntries(ps.map((p) => [p.serverId, [Object.hasOwn(p, "providers"), Object.hasOwn(p, "provider"), Object.hasOwn(p, "effProvider")]]));
      if (eff[A_ID] && eff[MUSE_ID] && eff[B_ID] && !eff[A_ID].some(Boolean) && !eff[MUSE_ID].some(Boolean) && !eff[B_ID].some(Boolean)) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    check("DO: legacy hello providers are not exposed for own or bridged peers",
      eff[A_ID] && eff[MUSE_ID] && eff[B_ID] && !eff[A_ID].some(Boolean) && !eff[MUSE_ID].some(Boolean) && !eff[B_ID].some(Boolean), eff);
    bridge.send({ type: "hello", bridgeFor: [A_ID, B_ID], providers: { srv_UnservedPeer: "codex" } });
    await tick(15);
    const ps2 = await listPeers(env);
    check("DO: legacy hello providers for unserved peers are not exposed",
      !ps2.some((p) => Object.hasOwn(p, "provider") || Object.hasOwn(p, "effProvider")), ps2.map((p) => p.serverId));
  }
  // DEHARDCODE: hello.fsMeta mirrors each served peer's machine-resolved
  // {home, sep, transferRoot} into peers.fs_* → listPeers fsHome/fsSep/
  // fsRoot, so the page never needs a hardcoded per-peer table again.
  bridge.send({ type: "hello", bridgeFor: [A_ID, B_ID], fsMeta: {
    [MUSE_ID]: { home: "/home/hatch", sep: "/", transferRoot: "/home/hatch/paseo-mesh-files" },
    [A_ID]: { home: "C:\\Users\\Administrator", sep: "\\", transferRoot: "E:\\ubuntu\\app" },
    [B_ID]: { home: "/data/data/com.termux/files/home", sep: "/", transferRoot: "/" },
  } });
  {
    const t0 = Date.now();
    let fsBy = {};
    while (Date.now() - t0 < 4000) {
      const ps = await listPeers(env);
      fsBy = Object.fromEntries(ps.map((p) => [p.serverId, [p.fsHome, p.fsSep, p.fsRoot]]));
      if ((fsBy[A_ID] || [])[2] === "E:\\ubuntu\\app" && (fsBy[MUSE_ID] || [])[2] === "/home/hatch/paseo-mesh-files" && (fsBy[B_ID] || [])[2] === "/") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    check("DO: hello fsMeta lands as fsHome/fsSep/fsRoot (own + bridged peers)",
      (fsBy[MUSE_ID] || []).join("|") === "/home/hatch|/|/home/hatch/paseo-mesh-files"
        && (fsBy[A_ID] || []).join("|") === "C:\\Users\\Administrator|\\|E:\\ubuntu\\app"
        && (fsBy[B_ID] || []).join("|") === "/data/data/com.termux/files/home|/|/", fsBy);
    bridge.send({ type: "hello", bridgeFor: [A_ID, B_ID], fsMeta: { srv_UnservedPeer: { home: "/x", sep: "/", transferRoot: "/x" } } });
    await tick(15);
    const ps3 = await listPeers(env);
    check("DO: hello fsMeta for peers the socket does not serve are ignored",
      !ps3.some((p) => p.fsRoot === "/x" || p.fsHome === "/x"), ps3.map((p) => [p.serverId, p.fsRoot]));
    // Monotonic merge: a fresh hello whose home is not resolved yet
    // (empty fields) must not erase the values already learned.
    bridge.send({ type: "hello", bridgeFor: [A_ID, B_ID], fsMeta: { [A_ID]: { home: "", sep: "", transferRoot: "" } } });
    await tick(15);
    const ps4 = await listPeers(env);
    const a4 = ps4.find((p) => p.serverId === A_ID);
    check("DO: empty fsMeta re-announcement does not erase learned values",
      !!a4 && a4.fsHome === "C:\\Users\\Administrator" && a4.fsRoot === "E:\\ubuntu\\app", a4);
  }
  bridge.send({ type: "presence", serverId: A_ID, online: true });
  check("bridge presence: A online honored", await untilPeer(A_ID, true, "A online"));
  bridge.send({ type: "presence", serverId: A_ID, online: false });
  check("bridge presence: A offline honored", await untilPeer(A_ID, false, "A offline"));
  bridge.send({ type: "presence", serverId: B_ID, online: true });
  check("bridge presence: B online honored", await untilPeer(B_ID, true, "B online"));

  const d1 = await roomPost("/internal/dispatch", { peerId: A_ID, payload: { type: "dispatch", taskId: "bridge_task1", prompt: "hi" } });
  check("dispatch to bridged A is refused: device-side agent tasks are retired",
    !!d1 && d1.delivered === false && d1.reason === "device_agent_retired", d1);
  check("retired dispatch never reaches the bridge socket",
    !bridge.inbox.some((m) => m.taskId === "bridge_task1"),
    bridge.inbox.filter((m) => m.taskId === "bridge_task1"));

  const tbSock = await roomConnect(room, "/ws");
  const tbrowser = browserEndpoint(tbSock);
  tbrowser.send({ type: "term_open", sessionId: "bt1", peerId: B_ID });
  check("term_open for B reaches bridge with forPeer=B",
    await until(() => bridge.inbox.some((m) => m.type === "term_open" && m.sessionId === "bt1" && m.forPeer === B_ID), 3000, "term_open bridge"));
  bridge.send({ type: "term_opened", sessionId: "bt1", forPeer: B_ID });
  check("term_opened stamped forPeer=B returns to browser",
    await until(() => tbrowser.inbox.some((m) => m.type === "term_opened" && m.sessionId === "bt1"), 3000, "term_opened browser"));
  tbrowser.send({ type: "term_close", sessionId: "bt1" });
  await tick();
  tbSock.close(); await tick();
}

console.log("== bridge: direct precedence + fallback + non-claimant presence ==");
{
  const directSock = await roomConnect(room, "/adapter?peer=" + A_ID);
  const direct = browserEndpoint(directSock);
  await tick();
  check("precedence: direct connect marks A online", await untilPeer(A_ID, true, "A online direct"));
  const pd = await roomPost("/internal/dispatch", { peerId: A_ID, payload: { type: "dispatch", taskId: "prec_task1", prompt: "x" } });
  check("precedence: dispatch is refused as retired regardless of ownership", !!pd && pd.delivered === false && pd.reason === "device_agent_retired", pd);
  await tick();
  check("precedence: neither socket receives the retired dispatch",
    !direct.inbox.some((m) => m.taskId === "prec_task1") && !bridge.inbox.some((m) => m.taskId === "prec_task1"));
  bridge.send({ type: "presence", serverId: A_ID, online: false });
  await tick(12);
  check("precedence: bridge presence offline for A ignored while direct owns it",
    (await peerOnline(A_ID)) === true);
  direct.send({ type: "presence", serverId: B_ID, online: false });
  await tick(12);
  check("non-claimant presence for B ignored (B stays online)",
    (await peerOnline(B_ID)) === true);
  directSock.close(); await tick();
  const pd2 = await roomPost("/internal/dispatch", { peerId: A_ID, payload: { type: "dispatch", taskId: "prec_task2", prompt: "y" } });
  check("fallback: dispatch after direct close is still refused as retired", !!pd2 && pd2.delivered === false && pd2.reason === "device_agent_retired", pd2);
  check("fallback: bridge receives nothing for the retired dispatch after direct close",
    !bridge.inbox.some((m) => m.taskId === "prec_task2"),
    bridge.inbox.filter((m) => m.taskId === "prec_task2"));
}

console.log("== bridge: file upload via bridge to a real adapter core ==");
{
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-bridge-a-"));
  const dirM = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-bridge-m-"));
  const coreA = createAdapterCore({ send: (o) => bridgeSock.send(JSON.stringify({ ...o, forPeer: A_ID })), config: { allowExec: false, filesDir: dirA } });
  const coreM = createAdapterCore({ send: (o) => bridgeSock.send(JSON.stringify({ ...o, forPeer: MUSE_ID })), config: { allowExec: false, filesDir: dirM } });
  bridgeSock.addEventListener("message", (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (typeof m.type !== "string" || !m.type.startsWith("file_")) return;
    const core = m.forPeer === A_ID ? coreA : m.forPeer === MUSE_ID ? coreM : null;
    if (core) core.handleMessage(m);
  });
  const fbSock = await roomConnect(room, "/ws");
  const fbrowser = browserEndpoint(fbSock);
  const data = crypto.randomBytes(7000);
  const up = await browserUpload(fbrowser, { name: "bridge.bin", data, targets: [A_ID], transferId: "tr_bridge1" });
  check("bridge file upload: A reported ready via bridge", up.ok && up.active.includes(A_ID), up);
  check("bridge file upload: receiver done reported to browser",
    await until(() => fbrowser.inbox.some((m) => m.type === "file_target_status" && m.transferId === "tr_bridge1" && m.peerId === A_ID && m.status === "done"), 3000, "bridge upload done"));
  const landedA = path.join(dirA, "bridge.bin");
  check("bridge file upload: byte-identical in A's dir",
    fs.existsSync(landedA) && crypto.createHash("sha256").update(fs.readFileSync(landedA)).digest("hex") === up.sha);
  check("bridge file upload: nothing landed in muse-own dir", !fs.existsSync(path.join(dirM, "bridge.bin")));
  fbSock.close(); await tick();
  coreA.shutdown(); coreM.shutdown();
}

console.log("== fs RPC: bridged round-trip, offline peer, disconnect failure ==");
{
  // Scripted bridge adapter: echo an fs_res for every fs_req, stamped with
  // the same forPeer the request arrived for.
  bridgeSock.addEventListener("message", (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === "fs_req") {
      bridgeSock.send(JSON.stringify({ type: "fs_res", reqId: m.reqId, ok: true, op: m.op, forPeer: m.forPeer }));
    }
  });
  const fsSock = await roomConnect(room, "/ws");
  const fsBrowser = browserEndpoint(fsSock);
  const fsSock2 = await roomConnect(room, "/ws");
  const fsOther = browserEndpoint(fsSock2);
  fsBrowser.send({ type: "fs_req", reqId: "fs1", peerId: B_ID, op: "list", path: "/data" });
  check("fs: bridged fs_req reaches bridge socket with forPeer=B",
    await until(() => bridge.inbox.some((m) => m.type === "fs_req" && m.reqId === "fs1" && m.forPeer === B_ID), 3000, "fs_req bridge"));
  check("fs: fs_res returns to the requesting browser",
    await until(() => fsBrowser.inbox.some((m) => m.type === "fs_res" && m.reqId === "fs1" && m.ok === true), 3000, "fs_res back"));
  check("fs: fs_res does not leak to another browser",
    !fsOther.inbox.some((m) => m.type === "fs_res" && m.reqId === "fs1"));

  const bridgeFsBefore = bridge.inbox.filter((m) => m.type === "fs_req").length;
  fsBrowser.send({ type: "fs_req", reqId: "fs2", peerId: "srv_NoRouteFs1", op: "list", path: "/data" });
  check("fs: offline peer -> fs_res ok:false 'peer offline'",
    await until(() => fsBrowser.inbox.some((m) => m.type === "fs_res" && m.reqId === "fs2" && m.ok === false && m.error.includes("peer offline")), 3000, "fs offline"));
  await tick();
  check("fs: offline fs_req never touched any adapter",
    bridge.inbox.filter((m) => m.type === "fs_req").length === bridgeFsBefore && !bridge.inbox.some((m) => m.reqId === "fs2"));

  const bdSock = await roomConnect(room, "/adapter?peer=" + B_ID);
  const bd = browserEndpoint(bdSock);
  await tick();
  fsBrowser.send({ type: "fs_req", reqId: "fs3", peerId: B_ID, op: "read", path: "/x" });
  check("fs: pending fs_req routed to direct B socket with forPeer=B",
    await until(() => bd.inbox.some((m) => m.type === "fs_req" && m.reqId === "fs3" && m.forPeer === B_ID), 3000, "fs3 routed"));
  await tick();
  check("fs: no fs_res yet for the pending req",
    !fsBrowser.inbox.some((m) => m.type === "fs_res" && m.reqId === "fs3"));
  bdSock.close(); await tick();
  check("fs: adapter disconnect fails pending req with 'adapter disconnected'",
    await until(() => fsBrowser.inbox.some((m) => m.type === "fs_res" && m.reqId === "fs3" && m.ok === false && m.error === "adapter disconnected"), 3000, "fs3 disconnect"));
  fsSock.close(); fsSock2.close(); await tick();
  bridgeSock.close(); await tick();
}

console.log("== termfix: page — terminal auto-reconnect + presence-flap tolerance ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("page terminal shows reconnecting status + reconnected separator",
    html.includes("连接中断，正在重连") && html.includes("— 已重新连接 —"));
  check("page has backoff table + reconnect scheduler",
    html.includes("TERM_BACKOFF") && html.includes("function termScheduleReconnect"));
  check("terminal open tolerates fresh-offline presence (peerStaleOffline)",
    html.includes("function peerStaleOffline") && html.includes("仍尝试打开终端"));
  check("shell exit (term_closed) never auto-reconnects (exited flag)",
    html.includes("s.exited = true; s.wantOpen = false"));
  check("peer card terminal button is not disabled by the online flag",
    !html.includes('" disabled") + \'>终端</button>\''));
}

console.log("== termfix: DO — presence grace + terminal parking across an adapter blip ==");
{
  const mkAdapter = async () => {
    const sock = await roomConnect(room, "/adapter?peer=" + MUSE_ID);
    const got = [];
    sock.addEventListener("message", (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      got.push(m);
      if (m.type === "term_open") sock.send(JSON.stringify({ type: "term_opened", sessionId: m.sessionId }));
      if (m.type === "term_input") sock.send(JSON.stringify({ type: "term_output", sessionId: m.sessionId, data: "echo:" + m.data }));
    });
    return { sock, got };
  };
  const a1 = await mkAdapter();
  const bSock = await roomConnect(room, "/ws");
  const browser = browserEndpoint(bSock);
  browser.send({ type: "term_open", sessionId: "g1", peerId: MUSE_ID });
  check("grace: session opens before the blip",
    await until(() => browser.inbox.some((m) => m.type === "term_opened" && m.sessionId === "g1"), 3000, "g1 opened"));
  // Adapter socket drops (restart / network blip).
  a1.sock.close();
  await tick(10);
  check("grace: NO term_error right after the adapter drop (session parked)",
    !browser.inbox.some((m) => m.type === "term_error" && m.sessionId === "g1"),
    browser.inbox.filter((m) => m.type === "term_error"));
  const peersDuring = await listPeers(env);
  check("grace: peer still online during the grace window (no presence flap)",
    peersDuring.find((p) => p.serverId === MUSE_ID)?.online === true,
    peersDuring.find((p) => p.serverId === MUSE_ID));
  // Adapter reconnects: the parked session must resume on the new socket.
  const a2 = await mkAdapter();
  browser.send({ type: "term_input", sessionId: "g1", data: "after-blip\n" });
  check("grace: parked session resumes — input routed to the new adapter socket",
    await until(() => browser.inbox.some((m) => m.type === "term_output" && m.sessionId === "g1" && m.data === "echo:after-blip\n"), 3000, "g1 resumed"),
    browser.inbox.filter((m) => m.sessionId === "g1"));
  browser.send({ type: "term_close", sessionId: "g1" });
  await tick();
  a2.sock.close(); bSock.close(); await tick();
}

console.log("== partc: file tabs / clipboard / picker / open-terminal-here (page) ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("partc ids present (fmClipBar/fmBatchResult/fmPickModal/fmTermHere/fmCtx/fmSearch/fmDropOverlay)",
    html.includes('id="fmClipBar"') && html.includes('id="fmBatchResult"') && html.includes('id="fmPickModal"')
      && html.includes('id="fmTermHere"') && html.includes('id="fmCtx"') && html.includes('id="fmSearch"')
      && html.includes('id="fmDropOverlay"') && html.includes('id="fmViewBody"'));
  check("partc: batch bar has copy/cut/move/copy-to/download/delete",
    html.includes('id="fmBatchCopyClip"') && html.includes('id="fmBatchCut"') && html.includes('id="fmBatchMove"')
      && html.includes('id="fmBatchCopyTo"') && html.includes('id="fmBatchDl"') && html.includes('id="fmBatchDel"'));
  check("partc: page uses fs copyto/moveto ops + clipboard state + picker",
    html.includes('"copyto"') && html.includes('"moveto"') && html.includes("var fmClip") && html.includes("function fmPickOpen") && html.includes("function fmPaste"));
  check("partc: open-terminal-here wired (fmOpenTermHere + session cwd + ctx item)",
    html.includes("function fmOpenTermHere") && html.includes("if (s.cwd) msg.cwd = s.cwd") && html.includes("在此目录打开终端"));
  check("partc: file tabs model present (fmTabs/fmOpenFile/fmCloseTab/dirty)",
    html.includes("var fmTabs") && html.includes("function fmOpenFile") && html.includes("function fmCloseTab") && html.includes("fmDirty"));
  check("partc: reconnect view anchors to bottom after the separator",
    html.includes("reconnectedAt") && html.includes("scrollToBottom"));
  // Highlighter behavior: extract esc + the FM highlight block and run it.
  const escSrc = html.match(/function esc\(s\) \{[^}]*\}/)?.[0] || "";
  const hlStart = html.indexOf("var FM_BT");
  const hlEnd = html.indexOf("/* name modal (new / rename) */");
  check("partc: highlighter block extractable from the served page", !!escSrc && hlStart > 0 && hlEnd > hlStart);
  if (escSrc && hlStart > 0 && hlEnd > hlStart) {
    const hl = new Function(escSrc + "\n" + html.slice(hlStart, hlEnd) + "\nreturn { fmHighlightLines, fmCodeHtml };")();
    const js = hl.fmHighlightLines('const s = "hi"; // note', "a.js")[0];
    check("hl: js line gets keyword/string/comment roles",
      js.includes("tk-kw") && js.includes("tk-str") && js.includes("tk-com"), js);
    const json = hl.fmHighlightLines('{"a": 1, "b": true}', "a.json")[0];
    check("hl: json keys are properties, numbers/literals roled",
      json.includes("tk-prop") && json.includes("tk-num") && json.includes("tk-lit"), json);
    const xss = hl.fmHighlightLines("<script>alert(1)</script>", "a.js")[0];
    check("hl: raw HTML in code is escaped (no <script> in output)",
      !xss.includes("<script>") && xss.includes("&lt;script&gt;"), xss);
    const md = hl.fmHighlightLines("# Title", "a.md")[0];
    check("hl: markdown heading roled", md.includes("tk-hd"), md);
    const py = hl.fmHighlightLines("def f(x):  # go", "a.py")[0];
    check("hl: python def + comment roled", py.includes("tk-kw") && py.includes("tk-com"), py);
    const code = hl.fmCodeHtml("one\ntwo", "a.txt");
    check("hl: code view renders per-line rows with gutter numbers",
      code.includes('class="fmCode"') && code.includes(">1</span>") && code.includes(">2</span>"), code.slice(0, 200));
  }
}

console.log("== partc/termfix: DO — term_open cwd forward + adapter instance restart ==");
{
  const mkA = async (inst) => {
    const sock = await roomConnect(room, "/adapter?peer=" + MUSE_ID);
    const got = [];
    sock.addEventListener("message", (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      got.push(m);
      if (m.type === "term_open") sock.send(JSON.stringify({ type: "term_opened", sessionId: m.sessionId }));
    });
    if (inst) sock.send(JSON.stringify({ type: "hello", bridgeFor: [], instance: inst }));
    return { sock, got };
  };
  const a1 = await mkA("inst-1");
  const bSock = await roomConnect(room, "/ws");
  const browser = browserEndpoint(bSock);
  browser.send({ type: "term_open", sessionId: "cw1", peerId: MUSE_ID, cwd: "/tmp/some dir" });
  check("DO: term_open forwards the explicit cwd to the adapter",
    await until(() => a1.got.some((m) => m.type === "term_open" && m.sessionId === "cw1" && m.cwd === "/tmp/some dir"), 3000, "cwd fwd"),
    a1.got);
  check("DO: session opened (cwd case)",
    await until(() => browser.inbox.some((m) => m.type === "term_opened" && m.sessionId === "cw1"), 3000, "cw1 opened"));
  // Adapter process dies and a NEW process (new instance) reconnects:
  // the old session must be failed at once, not left parked.
  a1.sock.close();
  await tick(10);
  const a2 = await mkA("inst-2");
  check("DO: adapter process restart (new instance) fails its sessions immediately",
    await until(() => browser.inbox.some((m) => m.type === "term_error" && m.sessionId === "cw1" && /restarted/.test(m.error || "")), 3000, "restart err"),
    browser.inbox.filter((m) => m.type === "term_error"));
  a2.sock.close(); bSock.close(); await tick();
}

console.log("== fix8: botark borrowings — textarea, jump/unread, grouping/days, msg copy, GFM tables, live placeholders ==");
{
  const r = await call("/classic");
  const html = await r.text();
  check("fix8: composer is an autosizing textarea (no single-line input left)",
    html.includes('<textarea id="text"') && !html.includes('<input id="text"') && html.includes("function textGrow()"), html.length);
  check("fix8: Enter sends / Shift+Enter newline / round-7b fall-through kept (enterFellThrough + shiftKey + matchMedia gate)",
    html.includes("enterFellThrough") && html.includes("e.shiftKey") && html.includes('matchMedia("(max-width: 860px)")'), html.length);
  check("fix8: jump-to-bottom button + wrap + anchor machinery present",
    html.includes('id="msgsWrap"') && html.includes('id="jumpBtn"') && html.includes("function updateJumpBtn()") && html.includes("function msgsAnchor(") && html.includes("data-mid"), html.length);
  check("chatui: shared 8px by 12px message padding covers bubbles and cards (summary cards retired with NOCARD)",
    html.includes("--message-pad-y:8px;--message-pad-x:12px") &&
    [".bubble{", ".card{", ".apprCard{"].every((selector) => html.includes(selector)) && !html.includes(".sumCard{") &&
    (html.match(/padding:var\(--message-pad-y\) var\(--message-pad-x\)/g) || []).length >= 3, html.length);
  check("chatui: split-copy menu closes on outside pointer and Escape",
    html.includes('document.addEventListener("pointerdown", function (event)') &&
    html.includes('if (event.key === "Escape") closeCopyMenu()'));
  check("CARDUI: external header keeps its slim margin with the inline-flex copy control",
    html.includes('.msgHeader{margin-right:2px}') &&
    html.includes('.copySplit{display:inline-flex;align-items:center;flex:none') &&
    html.includes('.copySplit svg{pointer-events:none}'), html.length);
  check("fix8: grouping/day-separator/copy renderers remain and chat placeholders are retired",
    html.includes("function annotateMsgs(") && html.includes("function fmtDayLabel(") && html.includes('class="daySep"') &&
    html.includes("msgCopy") && !html.includes("function livePlaceholdersHtml(") && !html.includes("liveRow"), html.length);
  check("fix8: mobile keeps message actions visible (no hover on touch) + GFM table styles",
    html.includes(".msgActs{opacity:.55}") && html.includes(".mdTbl") && html.includes(".tbox"), html.length);
  const script = html.slice(html.indexOf("function esc"));
  const grab = (name) => {
    const start = script.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = script.indexOf("{", start);
    for (; i < script.length; i++) { if (script[i] === "{") depth++; else if (script[i] === "}") { depth--; if (!depth) break; } }
    return script.slice(start, i + 1);
  };
  const grabVar = (name) => {
    const start = script.indexOf("var " + name + " =");
    if (start < 0) throw new Error("var not found: " + name);
    const semi = script.indexOf(";", start);
    return script.slice(start, semi + 1);
  };
  const msgsBox = { innerHTML: "", scrollTop: 0, scrollHeight: 2000, clientHeight: 500, children: [], style: {}, querySelector: function () { return null; }, querySelectorAll: function () { return []; } };
  const jumpBtnFake = { style: {}, className: "", textContent: "" };
  const sandbox = {
    console, ME: "user", msgsBox,
    peersCache: [{ serverId: "srv_muse", atName: "muse", online: true }],
    msgsRendered: [], msgsCacheRaw: [], tasksCache: [], chatUnseen: 0, prevLiveKey: "",
    msgsAnnotations: [], msgHeightCache: Object.create(null), msgExpandedState: Object.create(null), msgMetrics: { indexById: Object.create(null), prefix: [0] },
    msgMetricWidth: 0, msgMetricCount: -1, msgHeightVersion: 0, msgMetricsHeightVersion: -1,
    msgRangeState: { start: -1, end: -1 }, msgResizeObserver: null, MSG_OVERSCAN: 8,
    renderedMessageText: (message) => "visible:" + message.text,
    $: function (id) { return id === "msgs" ? msgsBox : (id === "jumpBtn" ? jumpBtnFake : { style: {} }); },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    grab("esc") + "\n" + "var FM_BT = String.fromCharCode(96);\n" +
    grabVar("MD_IMG_RE") + "\n" + grabVar("COPY_SVG") + "\n" + grabVar("STATUS_SVG_PATHS") + "\n" + grabVar("STATUS_SVG_LABELS") + "\n" + grabVar("WARNING_ICON_SVG") + "\n" + grab("statusIcon") + "\n" + grab("cbDisplay") + "\n" + grab("codeBlockHtml") + "\n" + grab("mdIsImgUrl") + "\n" + grab("mdInline") + "\n" + grab("mdSplitRow") + "\n" + grab("mdIsTableDiv") + "\n" + grab("mdRender") + "\n" +
    grab("mdWrapLong") + "\n" + grab("findJsonSpan") + "\n" + grab("parseJsonBlob") + "\n" + grab("errFromObj") + "\n" + grab("extractErrObj") + "\n" + grab("errDetailsHtml") + "\n" + grab("errCardHtml") + "\n" + grab("resultIcon") + "\n" + grab("execTaskForResult") + "\n" + grab("execCardHtml") + "\n" + grab("resultCardHtml") + "\n" +
    grab("avatar") + "\n" + grab("atOf") + "\n" + grab("fmtTime") + "\n" +
    grab("dayKey") + "\n" + grab("fmtDayLabel") + "\n" + grab("fmtElapsed") + "\n" + grab("resultIsErr") + "\n" + grab("msgGroupable") + "\n" + grab("msgHasAttach") + "\n" + grab("annotateMsgs") + "\n" +
    grabVar("ATTACH_SVG") + "\n" + grab("fmtSize") + "\n" + grab("attachFromObj") + "\n" + grab("extractAttach") + "\n" + grab("attachCardsHtml") + "\n" + grab("platformActionFromMessage") + "\n" + grab("bubbleBodyHtml") + "\n" +
    grab("estimateMsgHeight") + "\n" + grab("buildMsgMetrics") + "\n" + grab("refreshMsgMetrics") + "\n" + grab("msgVirtualWindow") + "\n" + grab("msgAtBottom") + "\n" + grab("msgAnchorScrollTop") + "\n" + grab("msgPadTop") + "\n" + grab("msgFindRow") + "\n" + grab("msgsAnchor") + "\n" + grab("msgRestoreAnchor") + "\n" + grab("msgRememberRowState") + "\n" + grab("msgRestoreRowState") + "\n" +
    grab("messageHeaderHtml") + "\n" + grab("msgItemHtml") + "\n" + grab("msgVirtualRow") + "\n" + grab("renderVirtualWindow") + "\n" + grab("updateJumpBtn") + "\n" + grabVar("COPY_SPLIT_ID") + "\n" + grab("copySplitHtml") + "\n" + grab("messageMarkdownSource") + "\n" + grab("copySplitPayload") + "\n" + grab("renderMsgs") + "\n" + grab("mergeMessagesDesc"),
    sandbox);
  sandbox.approvalCardHtml = () => '<div class="apprCard">审批正文</div>';
  const md8 = (t) => vm.runInContext("mdRender(" + JSON.stringify(t) + ")", sandbox);
  const run8 = (expr) => vm.runInContext(expr, sandbox);
  // --- item 5: GFM tables / task lists / strikethrough ---
  const tbl = md8("| 名称 | 值 |\n| --- | ---: |\n| a | 1 |\n| b | 2 |");
  check("fix8 md: GFM table renders (mdTbl + th + alignment + cells)",
    tbl.includes('class="mdTbl"') && tbl.includes("<th>名称</th>") && tbl.includes("text-align:right") && tbl.includes("<td>a</td>") && tbl.includes(">1</td>") && tbl.includes(">2</td>"), tbl);
  const tblStop = md8("| a | b |\n| --- | --- |\n| 1 | 2 |\n后文一行");
  check("fix8 md: table stops at the first non-pipe line (rest renders as a paragraph)",
    tblStop.includes('class="mdTbl"') && tblStop.includes("<p>后文一行</p>"), tblStop);
  check("fix8 md: pipe prose without a divider line is NOT a table (no misfire)",
    !md8("ls | grep foo\n普通一行").includes("mdTbl") && !md8("a | b\n--- | x").includes("mdTbl"), md8("ls | grep foo\n普通一行"));
  const tblFence = md8("```\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```");
  check("fix8 md: a table inside a fenced block stays code (no mdTbl)",
    tblFence.includes("mdPre") && !tblFence.includes("mdTbl"), tblFence);
  const tblXss = md8("| <script>alert(1)</script> | b |\n| --- | --- |\n| 1 | 2 |");
  check("fix8 md: table cells stay escaped",
    !tblXss.includes("<script>") && tblXss.includes("&lt;script&gt;"), tblXss);
  const tasks8 = md8("- [ ] 待办\n- [x] 已办\n- 普通项");
  check("fix8 md: task list renders span checkboxes (done struck), plain items untouched",
    (tasks8.match(/class="task/g) || []).length === 2 && tasks8.includes("tbox on") && tasks8.includes("已办") && tasks8.includes("<li>普通项</li>"), tasks8);
  check("fix8 md: strikethrough renders as <del>",
    md8("结论 ~~旧方案~~ 作废").includes("<del>旧方案</del>"), md8("结论 ~~旧方案~~ 作废"));
  // --- item 3: day labels / elapsed / grouping annotation ---
  check("fix8: fmtDayLabel gives 今天/昨天/full date",
    run8("fmtDayLabel(Date.now())") === "今天" && run8("fmtDayLabel(Date.now() - 86400000)") === "昨天" &&
    run8("fmtDayLabel(" + new Date(2020, 0, 15).getTime() + ")").includes("2020年"), run8("fmtDayLabel(" + new Date(2020, 0, 15).getTime() + ")"));
  check("fix8: fmtElapsed formats s / m+ss / h+mm",
    run8("fmtElapsed(5000)") === "5s" && run8("fmtElapsed(65000)") === "1m05s" && run8("fmtElapsed(3661000)") === "1h01m" && run8("fmtElapsed(0)") === "0s");
  const T0 = new Date(2026, 10, 20, 10, 0, 0).getTime();
  const ann = (msgs) => JSON.parse(run8("JSON.stringify(annotateMsgs(" + JSON.stringify(msgs) + "))"));
  const virtualMetrics = JSON.parse(run8("JSON.stringify((function(){var a=[];for(var i=0;i<2000;i++)a.push({id:'v'+i,ts:i,sender:'user',kind:i%17===0?'approval':'chat',text:i%3===0?'一段较长的代码内容 '.repeat(18):i%5===0?'mesh_attach 附件记录':'短消息'});var m=buildMsgMetrics(a,{},880);var w=msgVirtualWindow(m.prefix,50000,900,16,8);return {count:m.prefix.length-1,last:m.indexById.v1999,total:m.prefix[2000],window:w,anchor:msgAnchorScrollTop(m,'v50',24,16),expected:16+m.prefix[50]-24};})())"));
  check("CHATFLOW virtual metrics: 2,000 mixed rows build an id map and variable-height prefix table",
    virtualMetrics.count === 2000 && virtualMetrics.last === 1999 && virtualMetrics.total > 140000, virtualMetrics);
  check("CHATFLOW virtual window: overscan bounds mounted rows and spacers cover the rest",
    virtualMetrics.window.end - virtualMetrics.window.start <= 30 && virtualMetrics.window.start < 50000 / 80 && virtualMetrics.window.top + virtualMetrics.window.bottom <= virtualMetrics.total, virtualMetrics.window);
  check("CHATFLOW anchor retention: prepending height keeps the same message viewport offset",
    virtualMetrics.anchor === virtualMetrics.expected, virtualMetrics);
  check("CARDUI CHATFLOW: header and body stay inside the recycled row measured by ResizeObserver",
    grab("msgVirtualRow").includes("row.innerHTML = msgItemHtml") &&
    grab("renderVirtualWindow").includes("row.getBoundingClientRect().height") &&
    grab("renderVirtualWindow").includes("msgResizeObserver.observe(renderedRows[r])"), html.length);
  msgsBox.scrollTop = 1361;
  const justWithinBottomThreshold = run8("msgAtBottom(msgsBox)");
  msgsBox.scrollTop = 1360;
  const atBottomThreshold = run8("msgAtBottom(msgsBox)");
  check("CHATFLOW bottom follow: the 140px threshold has a stable boundary",
    justWithinBottomThreshold === true && atBottomThreshold === false, { justWithinBottomThreshold, atBottomThreshold });
  const virtualStateRow = (longOpen, errorOpen, detailOpen) => {
    const block = (selector, open, label) => {
      let expanded = open;
      const button = { textContent: open ? "收起" : label };
      return {
        classList: { contains: () => expanded, toggle: (name, value) => { expanded = value; } },
        querySelector: (name) => name === ".mdToggle" || name === ".errToggle" ? button : null,
        get expanded() { return expanded; }, button,
      };
    };
    const long = block(".mdLong", longOpen, "展开全部");
    const error = block(".errCard", errorOpen, "展开全文");
    const detail = { open: detailOpen };
    const message = { getAttribute: () => "state-message" };
    return {
      message, long, error, detail,
      querySelector: (selector) => selector === "[data-mid]" ? message : null,
      querySelectorAll: (selector) => selector === ".mdLong" ? [long] : selector === ".errCard" ? [error] : selector === ".mdDetails" ? [detail] : [],
    };
  };
  sandbox.msgRememberRowState(virtualStateRow(true, true, true));
  const restoredVirtualState = virtualStateRow(false, false, false);
  sandbox.msgRestoreRowState(restoredVirtualState);
  check("CHATFLOW virtual recycling: expanded text, error, and detail cards retain their state by message id",
    restoredVirtualState.long.expanded && restoredVirtualState.error.expanded && restoredVirtualState.detail.open
      && restoredVirtualState.long.button.textContent === "收起" && restoredVirtualState.error.button.textContent === "收起");
  const a1 = ann([{ sender: "muse", ts: T0, text: "a" }, { sender: "muse", ts: T0 + 120000, text: "b" }]);
  check("fix8: same peer within 5min groups (second is grouped, first opens a day)",
    a1[0].sep === true && a1[0].grouped === false && a1[1].sep === false && a1[1].grouped === true, a1);
  const a2 = ann([{ sender: "muse", ts: T0, text: "a" }, { sender: "muse", ts: T0 + 360000, text: "b" }]);
  check("fix8: a 6-minute gap breaks the run", a2[1].grouped === false, a2);
  const a3 = ann([{ sender: "muse", ts: T0, text: "a" }, { sender: "muse", ts: T0 + 86400000, text: "b" }]);
  check("fix8: crossing midnight inserts a separator and breaks the run",
    a3[1].sep === true && a3[1].grouped === false, a3);
  const a4 = ann([{ sender: "muse", ts: T0, text: "a" }, { sender: "mesh-router", ts: T0 + 60000, kind: "summary", text: "批次 x 汇总" }, { sender: "muse", ts: T0 + 120000, text: "b" }]);
  check("fix8: a summary card breaks the run", a4[2].grouped === false, a4);
  const a5 = ann([
    { sender: "muse", ts: T0, kind: "result", text: "plain result" },
    { sender: "muse", ts: T0 + 60000, kind: "result", text: "执行失败：{\"error\":{\"code\":\"MISSING_PROVIDER\",\"message\":\"x\"}}" },
    { sender: "muse", ts: T0 + 120000, kind: "result", text: "another result" },
  ]);
  check("fix8: an error-card result is not groupable and breaks the run on both sides",
    a5[1].grouped === false && a5[2].grouped === false, a5);
  const a6 = ann([
    { sender: "muse", ts: T0, kind: "result", text: "result one" },
    { sender: "muse", ts: T0 + 60000, kind: "result", text: "result two" },
  ]);
  check("fix8: consecutive plain results from one peer DO group", a6[1].grouped === true, a6);
  // --- item 6: execution state belongs in the work panel, not chat ---
  const apiMsgs = [
    { id: "m2", ts: T0 + 120000, sender: "muse", text: "second", kind: "chat" },
    { id: "m1", ts: T0, sender: "muse", text: "first", kind: "chat" },
  ];
  check("fix8: live task rows are rendered by the work panel list",
    html.includes('id="taskRunList"') && html.includes("function renderTasks(tasks)") && html.includes('$("taskRunList").innerHTML = live.map(function (t)'), html.length);
  run8("tasksCache = [{ id: 't2', peerId: 'srv_muse', kind: 'agent', prompt: 'private task prompt', status: 'done', created: 1 }]; renderMsgs(" + JSON.stringify(apiMsgs) + ")");
  check("fix8: terminal task data never creates a chat-flow placeholder",
    !msgsBox.innerHTML.includes("liveRow") && !msgsBox.innerHTML.includes("private task prompt"), msgsBox.innerHTML.slice(-240));
  run8("tasksCache = [{ id: 't3', peerId: 'srv_muse', kind: 'agent', prompt: 'queued private task', status: 'queued', created: " + Date.now() + " }]; renderMsgs(" + JSON.stringify(apiMsgs) + ")");
  check("fix8: queued task data stays outside the chat message list",
    !msgsBox.innerHTML.includes("liveRow") && !msgsBox.innerHTML.includes("queued private task"), msgsBox.innerHTML.slice(-240));
  // --- items 2+3+4+6 through the real renderMsgs (fake DOM) ---
  run8("renderMsgs(" + JSON.stringify(apiMsgs) + ")");
  check("fix8 renderMsgs: one day separator, grouped continuation, split-copy buttons carry stable message ids",
    (msgsBox.innerHTML.match(/class="daySep"/g) || []).length === 1 && msgsBox.innerHTML.includes("row grp") &&
    msgsBox.innerHTML.includes('data-copy-mix="0" data-copy-message="m1"') && msgsBox.innerHTML.includes('data-copy-mix="1" data-copy-message="m2"') && msgsBox.innerHTML.includes('copyMain" data-copy-mode="plain"') && msgsBox.innerHTML.includes('copyMore"') && msgsBox.innerHTML.includes('data-mid="m1"'), msgsBox.innerHTML.slice(0, 300));
  sandbox.copyTarget = { getAttribute: (name) => name === "data-copy-mix" ? "1" : name === "data-copy-message" ? "m2" : null };
  check("fix8 copy split: markdown uses the original message and plain mode uses rendered text",
    run8("copySplitPayload(copyTarget, 'markdown')") === "second" && run8("copySplitPayload(copyTarget, 'plain')") === "visible:second");
  const attachmentSource = { text: "note **here**\n" + JSON.stringify({ mesh_attach: { files: [{ name: "a.txt", size: 1 }] } }) };
  check("fix8 copy split: Markdown source omits the hidden attachment manifest",
    run8("messageMarkdownSource(" + JSON.stringify(attachmentSource) + ")") === "note **here**");
  check("fix8 copy split: menu exposes both requested choices",
    html.includes('data-copy-pick="markdown" role="menuitem">复制为Markdown</button>') && html.includes('data-copy-pick="plain" role="menuitem">复制</button>'), html.length);
  check("fix8 renderMsgs: away from bottom -> jump button shows",
    jumpBtnFake.style.display === "flex", jumpBtnFake);
  run8("tasksCache = [{ id: 't9', peerId: 'srv_muse', kind: 'agent', prompt: 'do it', status: 'running', created: " + (Date.now() - 5000) + " }]; renderMsgs(" + JSON.stringify([{ id: "m3", ts: T0 + 180000, sender: "muse", text: "third", kind: "chat" }].concat(apiMsgs)) + ")");
  check("fix8 renderMsgs: live task state stays out of chat while the new message counts as 1 unseen",
    !msgsBox.innerHTML.includes("liveRow") && !msgsBox.innerHTML.includes("do it") && jumpBtnFake.className === "btn has" && jumpBtnFake.textContent.includes("1 条新消息"), msgsBox.innerHTML.slice(-260));
  run8("tasksCache = []; renderMsgs(" + JSON.stringify([{ id: "m3", ts: T0 + 180000, sender: "muse", text: "third", kind: "chat" }].concat(apiMsgs)) + ")");
  check("fix8 renderMsgs: clearing task state leaves chat messages unchanged",
    !msgsBox.innerHTML.includes("liveRow") && !msgsBox.innerHTML.includes("do it"), msgsBox.innerHTML.slice(-200));
  // --- round 8b: grouping against the production message shape ---
  const b1 = ann([
    { sender: "muse", ts: T0, kind: "result", batchId: "B1", text: "r1" },
    { sender: "mesh-router", ts: T0 + 300, kind: "summary", batchId: "B1", text: "批次 B1 汇总" },
    { sender: "muse", ts: T0 + 60000, kind: "result", batchId: "B2", text: "r2" },
  ]);
  check("fix8b: a legacy batch summary is an ordinary interjection and breaks the run (NOCARD: no transparency)",
    b1[1].grouped === false && b1[2].grouped === false, b1);
  const b2 = ann([
    { sender: "muse", ts: T0, kind: "result", batchId: "B1", text: "r1" },
    { sender: "mesh-router", ts: T0 + 300, kind: "summary", batchId: "B9", text: "批次 B9 汇总" },
    { sender: "muse", ts: T0 + 60000, kind: "result", batchId: "B2", text: "r2" },
  ]);
  check("fix8b: a summary from a DIFFERENT batch breaks the run", b2[2].grouped === false, b2);
  const b3 = ann([
    { sender: "user", ts: T0, kind: "chat", text: "one" },
    { sender: "user", ts: T0 + 60000, kind: "chat", text: "two" },
    { sender: "user", ts: T0 + 120000, kind: "exec", text: "/exec ls" },
  ]);
  check("fix8b: own consecutive messages group (chat and exec alike)",
    b3[1].grouped === true && b3[2].grouped === true, b3);
  const b4 = ann([
    { sender: "muse", ts: T0, kind: "result", batchId: "B1", text: "r1" },
    { sender: "mesh-router", ts: T0 + 300, kind: "summary", batchId: "B1", text: "s" },
    { sender: "muse", ts: T0 + 360000, kind: "result", batchId: "B2", text: "r2 late" },
  ]);
  check("fix8b: a >5min gap breaks the run even across a transparent summary", b4[2].grouped === false, b4);
  const b5 = ann([
    { sender: "muse", ts: T0, kind: "result", batchId: "B1", text: "r1" },
    { sender: "mesh-router", ts: T0 + 300, kind: "summary", batchId: "B1", text: "s" },
    { sender: "termux", ts: T0 + 60000, kind: "result", batchId: "B2", text: "other peer" },
  ]);
  check("fix8b: a different peer after the summary does not group", b5[2].grouped === false, b5);
  const prod = [
    { id: "u3", ts: T0 + 150000, sender: "user", kind: "chat", text: "mine two" },
    { id: "u2", ts: T0 + 120000, sender: "user", kind: "chat", text: "mine one" },
    { id: "s2", ts: T0 + 90300, sender: "mesh-router", kind: "summary", batchId: "B2", text: "批次 B2 汇总 (1/1 成功)" },
    { id: "r2", ts: T0 + 90000, sender: "muse", kind: "result", batchId: "B2", text: "reply two" },
    { id: "s1", ts: T0 + 30300, sender: "mesh-router", kind: "summary", batchId: "B1", text: "批次 B1 汇总 (1/1 成功)" },
    { id: "r1", ts: T0 + 30000, sender: "muse", kind: "result", batchId: "B1", text: "reply one" },
    { id: "u1", ts: T0, sender: "user", kind: "chat", text: "kick off" },
  ];
  run8("renderMsgs(" + JSON.stringify(prod) + ")");
  const ph2 = msgsBox.innerHTML;
  check("fix8b renderMsgs: every peer, user, and summary message gets an external header; avatar grouping stays",
    (ph2.match(/class="msgHeader"/g) || []).length === 7 &&
    (ph2.match(/avSpacer/g) || []).length === 0 &&
    (ph2.match(/class="daySep"/g) || []).length === 1, ph2.slice(0, 400));
  check("fix8b renderMsgs: grouped spacing stays and each message keeps its own time and copy menu",
    (ph2.match(/ grp"/g) || []).length === 1 && (ph2.match(/<span class="tm">/g) || []).length === 7 &&
    (ph2.match(/class="copySplit"/g) || []).length === 7, JSON.stringify({ grp: (ph2.match(/ grp"/g) || []).length, tm: (ph2.match(/<span class="tm">/g) || []).length, copy: (ph2.match(/class="copySplit"/g) || []).length }));
  const carduiFixtures = [
    { id: "cu-user", ts: T0, sender: "user", kind: "chat", text: "用户正文" },
    { id: "cu-peer", ts: T0, sender: "muse", kind: "chat", text: "peer 正文" },
    { id: "cu-cloud", ts: T0, sender: "云端", kind: "chat", text: "云端正文" },
    { id: "cu-done", ts: T0, sender: "muse", kind: "result", text: "执行成功" },
    { id: "cu-failed", ts: T0, sender: "muse", kind: "result", text: '执行失败：{"code":"FAIL","message":"failed"}' },
    { id: "cu-approval", ts: T0, sender: "云端", kind: "approval", text: "审批请求" },
    { id: "cu-summary", ts: T0, sender: "mesh-router", kind: "summary", text: "批次汇总" },
    { id: "cu-notice", ts: T0, sender: "mesh-router", kind: "notice", text: "系统通知" },
  ];
  const divForMarker = (markup, marker) => {
    const markerAt = markup.indexOf(marker);
    if (markerAt < 0) return "";
    const start = markup.lastIndexOf("<div", markerAt);
    let cursor = markup.indexOf(">", markerAt) + 1, depth = 1;
    while (depth > 0) {
      const nextOpen = markup.indexOf("<div", cursor);
      const nextClose = markup.indexOf("</div>", cursor);
      if (nextClose < 0) return "";
      if (nextOpen >= 0 && nextOpen < nextClose) {
        depth++;
        cursor = markup.indexOf(">", nextOpen) + 1;
      } else {
        depth--;
        cursor = nextClose + 6;
      }
    }
    return markup.slice(start, cursor);
  };
  const carduiMarkup = carduiFixtures.map((message, index) => run8("msgItemHtml(" + JSON.stringify(message) + "," + index + ",{sep:false,grouped:false})"));
  const carduiStructures = carduiMarkup.map((markup) => {
    const header = divForMarker(markup, 'data-message-header="1"');
    const body = divForMarker(markup, 'data-message-body="1"');
    return {
      ordered: !!header && !!body && markup.indexOf(header) < markup.indexOf(body),
      headerParts: header.includes('class="msgSender"') && header.includes('class="tm"') && header.includes('class="copySplit"'),
      bodyClean: !!body && !body.includes("msgHeader") && !body.includes('class="tm"') && !body.includes('copySplit'),
    };
  });
  check("CARDUI DOM pin: user, peer, cloud, result, approval, summary, and notice have an external header and clean body",
    carduiStructures.every((structure) => structure.ordered && structure.headerParts && structure.bodyClean), carduiStructures);
  check("CARDUI DOM pin: sender names and result status icons stay in the header",
    carduiMarkup[0].includes('class="msgSender">用户</span>') &&
    carduiMarkup[1].includes('class="msgSender">@muse</span>') &&
    carduiMarkup[2].includes('class="msgSender">云端</span>') &&
    divForMarker(carduiMarkup[3], 'data-message-header="1"').includes('data-status="done"') &&
    divForMarker(carduiMarkup[4], 'data-message-header="1"').includes('data-status="failed"') &&
    !divForMarker(carduiMarkup[3], 'data-message-body="1"').includes("taskResultIcon"), carduiMarkup.map((markup) => markup.slice(0, 220)));
  check("fix8b: Shift+Enter is never swallowed by the autocomplete (popup hides, newline falls through)",
    html.includes('if (e.key === "Enter" && e.shiftKey) { acHide(); }'), html.length);
  check("fix8b: textGrow measures an empty box with the placeholder stripped (no post-send tall box)",
    html.includes("function textGrow()") && html.includes("if (!el.value)") &&
    html.includes('el.setAttribute("placeholder", "")') && html.includes("el.removeAttribute(\"placeholder\")"), html.length);
  // --- round 9: icon / textlink forms for chat secondary actions ---
  check("fix9: copy glyph vars defined (COPY_SVG + CHECK_SVG, stroke currentColor)",
    html.includes("var COPY_SVG = '<svg width=\"16\"") && html.includes("var CHECK_SVG = '<svg width=\"16\"") && html.includes('stroke="currentColor"'), html.length);
  check("fix9: message split-copy and code/JSON buttons keep accessible labels (old boxed text markup gone)",
    html.includes('copyMain" data-copy-mode="plain" title="复制纯文本" aria-label="复制纯文本"') && html.includes('copyMore"') && html.includes('data-copy-menu=') && html.includes('mdCopy icBtn"') && html.includes('aria-label="复制"') &&
    !html.includes('class="msgCopy" data-mix') && !html.includes('class="mdCopy" data-code'), html.length);
  check("fix9: split-copy CSS keeps a compact grouped control and the platform touch icon scale",
    html.includes(".copySplit{display:inline-flex") && html.includes(".copySplit svg{pointer-events:none}") && html.includes("--ui-icon-size:44px"), html.length);
  const jb9 = html.slice(html.indexOf("#jumpBtn{"), html.indexOf("}", html.indexOf("#jumpBtn{")));
  check("fix9: jump-to-bottom is a minimal floating button (no pill radius, no shadow in the base rule)",
    !jb9.includes("999px") && !jb9.includes("box-shadow") && jb9.includes("position:absolute") && jb9.includes("z-index:60"), jb9);
  check("fix9: click delegation resolves copy buttons via closest; copyText has the icon feedback branch",
    html.includes('t.closest(".msgCopy,.mdCopy")') && html.includes('btn.classList.contains("icBtn")') && html.includes("btn.innerHTML = CHECK_SVG"), html.length);
  const fence9 = md8("```\nvar x = 1;\n```");
  check("fix9 md: fenced code copy button renders the svg glyph, no text label",
    fence9.includes('mdCopy icBtn"') && fence9.includes("<svg") && !fence9.includes(">复制</button>"), fence9);
  const det9 = run8("errDetailsHtml({ code: 'X_CODE', message: 'm', details: '', raw: { a: 1 } })");
  check("fix9 md: error-details JSON copy button renders the svg glyph too",
    det9.includes('mdCopy icBtn"') && det9.includes("<svg") && !det9.includes(">复制</button>"), det9);
  check("fix9 renderMsgs: production shape carries seven split-copy controls without duplicate header actions",
    (ph2.match(/class="copySplit"/g) || []).length === 7 && (ph2.match(/copyMain/g) || []).length === 7 && (ph2.match(/copyMore/g) || []).length === 7 && (ph2.match(/<svg/g) || []).length >= 14 && !ph2.includes(">复制</button>"),
    JSON.stringify({ split: (ph2.match(/class="copySplit"/g) || []).length, main: (ph2.match(/copyMain/g) || []).length, more: (ph2.match(/copyMore/g) || []).length, svg: (ph2.match(/<svg/g) || []).length }));
  // --- round 9b: ok-green must beat :hover; jump bar goes lighter ---
  check("fix9b: ok-green uses three-part selectors that outrank the hover color rules (bare .icBtn.ok rule gone)",
    html.includes(".msgCopy.icBtn.ok{color:var(--green)}") && html.includes(".mdCopy.icBtn.ok{color:var(--green)}") &&
    !html.includes("\n.icBtn.ok{color:var(--green)}"), html.length);
  const jb9b = html.slice(html.indexOf("#jumpBtn{"), html.indexOf("}", html.indexOf("#jumpBtn{")));
  check("fix9b: jump bar base rule stays free of shadow and pill radius (visuals come from the shared button classes)",
    !jb9b.includes("box-shadow") && !jb9b.includes("999px") && html.includes('b.className = chatUnseen > 0 ? "btn has" : "btn btn-secondary"'), jb9b);
}


console.log("== d1opt: incremental polling + sweep throttle ==");
{
  const envD = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS };
  const callD = (p, { method = "GET", token, body } = {}) => {
    const headers = { "content-type": "application/json" };
    if (token) headers["x-mesh-token"] = token;
    return worker.fetch(new Request("https://mesh.test" + p, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    }), envD, ctx);
  };
  const tok = { token: "test-token-123" };
  await ensureInit(envD);
  await callD("/api/messages", { method: "POST", ...tok, body: { sender: "user", text: "d1opt one" } });
  await new Promise((r) => setTimeout(r, 5));
  await callD("/api/messages", { method: "POST", ...tok, body: { sender: "user", text: "d1opt two" } });
  const full = (await (await callD("/api/messages?limit=100", tok)).json()).messages;
  check("d1opt: full messages fetch returns both posts", full.length >= 2, full.length);
  const cursor = full[1].ts;
  const inc = (await (await callD("/api/messages?limit=100&since=" + cursor, tok)).json()).messages;
  const expected = full.filter((m) => m.ts >= cursor).length;
  check("d1opt: messages ?since returns exactly the ts>=cursor subset",
    inc.length === expected && inc.every((m) => m.ts >= cursor), JSON.stringify({ inc: inc.length, expected }));
  const none = (await (await callD("/api/messages?limit=100&since=9999999999999", tok)).json()).messages;
  check("d1opt: messages ?since in the far future returns 0 rows", none.length === 0, none.length);

  // Tasks are inserted directly (mention dispatch needs live adapters and
  // is covered elsewhere); this section tests the endpoint filters.
  const nowT = Date.now();
  const insT = async (id, status, created, updated) => {
    await envD.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, "batch_" + id, SEED_PEERS[0].server_id, "agent", "filter probe", null, status, created, updated).run();
  };
  await insT("task_d1opt_live", "running", nowT - 10000, nowT);
  await insT("task_d1opt_done", "done", nowT - 60000, nowT - 50000);
  const fullT = (await (await callD("/api/tasks?limit=100", tok)).json()).tasks;
  check("d1opt: full tasks fetch returns both probes", fullT.length >= 2, fullT.length);
  const tCursor = Math.max(...fullT.map((t) => t.updated));
  const incT = (await (await callD("/api/tasks?limit=100&since_updated=" + (tCursor + 100000), tok)).json()).tasks;
  check("d1opt: tasks ?since_updated beyond all updates returns only live tasks",
    incT.every((t) => ["queued", "dispatched", "running"].includes(t.status)), JSON.stringify(incT.map((t) => t.status)));
  const incT2 = (await (await callD("/api/tasks?limit=100&since_updated=1", tok)).json()).tasks;
  check("d1opt: tasks ?since_updated=1 returns everything the full fetch has",
    incT2.length === fullT.length, JSON.stringify({ inc: incT2.length, full: fullT.length }));

  const nowMs = Date.now();
  const ins = async (id, batch) => {
    await envD.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, batch, SEED_PEERS[0].server_id, "agent", "stale probe", null, "queued", nowMs - 400000, nowMs - 400000).run();
  };
  await ins("task_d1opt_a", "batch_d1opt_a");
  const base = nowMs + 400000;
  const r1 = await sweepStaleTasksThrottled(envD, base);
  check("d1opt: first throttled sweep runs and reaps stale tasks", r1 >= 1, r1);
  await ins("task_d1opt_b", "batch_d1opt_b");
  const r2 = await sweepStaleTasksThrottled(envD, base + 60000);
  check("d1opt: second throttled sweep inside 5 min is skipped", r2 === 0, r2);
  const tB = (await (await callD("/api/tasks?limit=100", tok)).json()).tasks.find((t) => t.id === "task_d1opt_b");
  check("d1opt: task inserted inside the window is still queued (not reaped)", tB && tB.status === "queued", tB && tB.status);
  const r3 = await sweepStaleTasksThrottled(envD, base + 301000);
  check("d1opt: throttled sweep runs again after 5 min and reaps", r3 >= 1, r3);
  const tB2 = (await (await callD("/api/tasks?limit=100", tok)).json()).tasks.find((t) => t.id === "task_d1opt_b");
  check("d1opt: window-expired sweep reaped the second stale task", tB2 && tB2.status === "timeout", tB2 && tB2.status);

  const htmlD = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("d1opt: page refresh uses incremental cursors + merge",
    htmlD.includes("&since_ts=") && htmlD.includes("&since_updated=") && htmlD.includes("function mergeDesc"), htmlD.length);
  check("d1opt: no fixed-interval poll remains (D1OPT2 scheduler owns the cadence)",
    !htmlD.includes("setInterval(refresh, 60000)") && !htmlD.includes("setInterval(refresh, 8000)"), htmlD.length);
  check("d1opt: the run-panel heartbeat ticker remains and chat placeholder timers are retired",
    htmlD.includes("function tickRunHeartbeat()") && htmlD.includes("setInterval(tickRunHeartbeat, 1000)")
      && !htmlD.includes("function tickLive()") && !htmlD.includes('querySelectorAll(".liveRow .liveEl")'), htmlD.length);
}

console.log("== d1opt2: indexed poll queries, (ts,id) cursor, poll backoff, cloud alarm/window ==");
{
  // --- constants: the alarm/window/probe relationship is pinned ---
  check("d1opt2: cloud alarm tick is 120s", CLOUD_ALARM_MS === 120000, CLOUD_ALARM_MS);
  check("d1opt2: cloud online window is 300s = 2.5x the alarm tick",
    CLOUD_ONLINE_WINDOW_MS === 300000 && CLOUD_ONLINE_WINDOW_MS >= 2 * CLOUD_ALARM_MS, CLOUD_ONLINE_WINDOW_MS);
  check("d1opt2: cloud window exceeds probe interval + alarm tick (one missed tick cannot flap a cloud peer)",
    CLOUD_ONLINE_WINDOW_MS > CLOUD_SSH_PROBE_MS + CLOUD_ALARM_MS,
    JSON.stringify({ win: CLOUD_ONLINE_WINDOW_MS, probe: CLOUD_SSH_PROBE_MS, tick: CLOUD_ALARM_MS }));
  check("d1opt2: adapter online window unchanged at 90s", ONLINE_WINDOW_MS === 90000, ONLINE_WINDOW_MS);

  const mkEnv = () => ({ DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS });
  const mkCall = (env) => (p, { method = "GET", body } = {}) => worker.fetch(new Request("https://mesh.test" + p, {
    method, headers: { "content-type": "application/json", "x-mesh-token": "test-token-123" },
    body: body ? JSON.stringify(body) : undefined,
  }), env, ctx);
  const insTask = async (env, id, status, created, updated) => {
    await env.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, "batch_" + id, SEED_PEERS[0].server_id, "agent", "d1opt2 probe", null, status, created, updated).run();
  };
  const insMsg = async (env, id, ts) => {
    await env.DB.prepare("INSERT INTO messages (id, ts, sender, text, mentions, batch_id, hop, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, ts, "user", "probe " + id, "[]", null, 0, "chat").run();
  };

  // --- tasks: two-query merge == legacy OR semantics ---
  const envT2 = mkEnv(); const callT2 = mkCall(envT2);
  await ensureInit(envT2);
  const nowB = Date.now();
  const T2DEF = {
    t_old_done:    { status: "done",    created: nowB - 60000, updated: nowB - 50000 },
    t_old_live:    { status: "running", created: nowB - 55000, updated: nowB - 45000 },
    t_recent_done: { status: "done",    created: nowB - 30000, updated: nowB - 5000 },
    t_tie_a:       { status: "done",    created: nowB - 25000, updated: nowB - 20000 },
    t_tie_b:       { status: "done",    created: nowB - 25000, updated: nowB - 10000 },
    t_recent_live: { status: "queued",  created: nowB - 20000, updated: nowB - 1000 },
  };
  for (const [id, d] of Object.entries(T2DEF)) await insTask(envT2, id, d.status, d.created, d.updated);
  const oracle = (since) => Object.entries(T2DEF)
    .map(([id, d]) => ({ id, ...d, live: ["queued", "dispatched", "running"].includes(d.status) }))
    .filter((t) => t.updated >= since || t.live)
    .sort((a, b) => b.created - a.created).map((t) => t.id);
  const getTasks = async (q) => ((await (await callT2("/api/tasks?limit=100" + q)).json()).tasks || []).map((t) => t.id);
  const m1 = await getTasks("&since_updated=" + (nowB - 5000));
  check("d1opt2: tasks merge at the newest update equals the OR set, created DESC",
    JSON.stringify(m1) === JSON.stringify(oracle(nowB - 5000)), JSON.stringify(m1));
  const m2 = await getTasks("&since_updated=" + (nowB + 100000));
  check("d1opt2: tasks merge beyond all updates returns only live tasks",
    JSON.stringify(m2) === JSON.stringify(oracle(nowB + 100000)), JSON.stringify(m2));
  const fullT2 = await getTasks("");
  const m3 = await getTasks("&since_updated=1");
  check("d1opt2: tasks merge at since=1 equals the full fetch (set + order)",
    JSON.stringify(m3) === JSON.stringify(fullT2), JSON.stringify({ m3, fullT2 }));
  const m4 = await getTasks("&since_updated=" + (nowB - 15000));
  check("d1opt2: tasks merge mid-range (one tie-group member in by updated, the other out) equals the OR set",
    JSON.stringify([...m4].sort()) === JSON.stringify([...oracle(nowB - 15000)].sort()), JSON.stringify(m4));

  // --- messages: (ts, id) composite cursor, no dup / no skip at equal ts ---
  const envM2 = mkEnv(); const callM2 = mkCall(envM2);
  await ensureInit(envM2);
  await insMsg(envM2, "msg_m40", 4000);
  await insMsg(envM2, "msg_a", 5000);
  await insMsg(envM2, "msg_b", 5000);
  await insMsg(envM2, "msg_c", 5000);
  await insMsg(envM2, "msg_z", 6000);
  const getMsgs = async (q) => ((await (await callM2("/api/messages?limit=100" + q)).json()).messages || []).map((m) => m.id);
  const fullM = await getMsgs("");
  check("d1opt2: messages full fetch is ordered by (ts, id) DESC",
    JSON.stringify(fullM) === JSON.stringify(["msg_z", "msg_c", "msg_b", "msg_a", "msg_m40"]), JSON.stringify(fullM));
  const cur1 = await getMsgs("&since_ts=5000&since_id=msg_b");
  check("d1opt2: cursor (5000,msg_b) returns exactly the rows after it — same-ms msg_c not skipped, msg_a/msg_b not duplicated",
    JSON.stringify(cur1) === JSON.stringify(["msg_z", "msg_c"]), JSON.stringify(cur1));
  const cur2 = await getMsgs("&since_ts=5000&since_id=msg_c");
  check("d1opt2: cursor (5000,msg_c) returns only the strictly newer row",
    JSON.stringify(cur2) === JSON.stringify(["msg_z"]), JSON.stringify(cur2));
  const cur3 = await getMsgs("&since_ts=6000&since_id=msg_z");
  check("d1opt2: cursor at the newest row returns 0 rows", cur3.length === 0, JSON.stringify(cur3));
  const olderCur = await getMsgs("&before_ts=5000&before_id=msg_b");
  check("CHATFLOW history: before cursor returns strict older rows with a stable same-ms tie breaker",
    JSON.stringify(olderCur) === JSON.stringify(["msg_a", "msg_m40"]), JSON.stringify(olderCur));
  const legacy = await getMsgs("&since=5000");
  check("d1opt2: legacy ?since keeps its exact ts>= semantics",
    JSON.stringify(legacy) === JSON.stringify(["msg_z", "msg_c", "msg_b", "msg_a"]), JSON.stringify(legacy));

  // --- presence windows: cloud peers get 300s, adapter peers keep 90s ---
  const envW2 = mkEnv();
  await ensureInit(envW2);
  const encW = await encryptCloudSshKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", "k");
  await envW2.DB.prepare("INSERT OR REPLACE INTO ssh_cloud_peers (id, name, at_name, host, port, user, sandbox_dir, fingerprint, key_enc, key_iv, enabled, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind("srv_cloudw", "cloudw", "cloudw", "203.0.113.9", 22, "ubuntu", "~/paseo-mesh-files", "", encW.keyEnc, encW.keyIv, 1, Date.now()).run();
  await envW2.DB.prepare("INSERT INTO peers (server_id, name, at_name, relay, providers, groups_json, note) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind("srv_cloudw", "cloudw", "cloudw", "", "[]", "[]", "").run();
  await envW2.DB.prepare("INSERT INTO peers (server_id, name, at_name, relay, providers, groups_json, note) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind("srv_plainw", "plainw", "plainw", "", "[]", "[]", "").run();
  const stale200 = Date.now() - 200000; // beyond the 90s adapter window, inside the 300s cloud window
  await markPeerOnline(envW2, "srv_cloudw", true, stale200);
  await markPeerOnline(envW2, "srv_plainw", true, stale200);
  const peersW2 = await listPeers(envW2);
  const cw = peersW2.find((p) => p.serverId === "srv_cloudw");
  const pw = peersW2.find((p) => p.serverId === "srv_plainw");
  check("d1opt2: cloud peer with 200s-old last_seen is still online (300s window)",
    !!cw && cw.online === true && cw.onlineWindowMs === 300000, cw);
  check("d1opt2: adapter peer with 200s-old last_seen is offline (90s window unchanged)",
    !!pw && pw.online === false && pw.onlineWindowMs === 90000, pw);

  // --- page source pins: scheduler, visibility, cursor params ---
  const html2 = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("d1opt2: page poll scheduler backs off 60s -> 180s cap and resets via schedulePoll",
    html2.includes("var POLL_MIN_MS = 60000, POLL_MAX_MS = 180000") && html2.includes("function schedulePoll()") &&
    html2.includes("Math.min(POLL_MAX_MS, pollDelay + 30000)"), html2.length);
  check("d1opt2: page pauses polling while hidden and refreshes on visible",
    html2.includes('addEventListener("visibilitychange"') && html2.includes("document.hidden"), html2.length);
  check("d1opt2: page sends the (ts,id) cursor pair",
    html2.includes("&since_ts=") && html2.includes("&since_id=") && html2.includes("msgCursorId"), html2.length);
  check("d1opt2: page stale check uses the server-reported per-peer window",
    html2.includes("p.onlineWindowMs || 90000"), html2.length);
  check("d1opt2: server SQL is the indexed shapes (no OR poll query outside the capped fallback)",
    html2.includes("WHERE (ts, id) > (?, ?)") && html2.includes("idx_messages_ts_id") && html2.includes("idx_tasks_status_created") &&
    html2.includes("INDEXED BY idx_tasks_updated"), html2.length);
}

console.log("== fix10: chat attachments (manifest strip, per-peer prompt paths, landed-path relay) ==");
{
  const env10 = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS };
  const call10 = (p, { method = "GET", token, body } = {}) => {
    const headers = { "content-type": "application/json" };
    if (token) headers["x-mesh-token"] = token;
    return worker.fetch(new Request("https://mesh.test" + p, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    }), env10, ctx);
  };
  const tok10 = { token: "test-token-123" };
  _resetInit(); // ensureInit is gated by a module flag: reseed for env10
  await ensureInit(env10);
  for (const p of SEED_PEERS) await markPeerOnline(env10, p.server_id, true);
  const post10 = async (text) => (await (await call10("/api/messages", { method: "POST", ...tok10, body: { sender: "user", text } })).json());
  const msgs10 = async () => (await (await call10("/api/messages?limit=100", tok10)).json()).messages;
  // The POST response trims tasks to id/peer/kind/status; prompts live
  // in the tasks ledger (taskView), keyed here by batch.
  const batchTasks10 = async (batchId) => (await (await call10("/api/tasks?limit=100", tok10)).json()).tasks.filter((t) => t.batchId === batchId);
  const MAN = (to) => JSON.stringify({ mesh_attach: { v: 1, files: [{ name: "cat.png", size: 123, to, failed: [] }] } });
  const TO_B = [{ peer: B_ID, name: "b", path: "/data/data/com.termux/files/home/cat.png" }];
  const LINE_B = "附件文件在本机：/data/data/com.termux/files/home/cat.png";

  const before1 = dispatches.length;
  const d1 = await post10("@b 看一下这个图\n" + MAN(TO_B));
  check("fix10: @b + manifest -> 1 cloud-role task (the mention stays as the target hint)", d1.tasks && d1.tasks.length === 1 && d1.tasks[0].peerId === CLOUD_ROLE_ID, d1);
  const lt1 = await batchTasks10(d1.message.batchId);
  check("fix10: task prompt strips the manifest, keeps prose with its @b hint, appends the landed-path line",
    lt1.length === 1 && lt1[0].prompt.startsWith("@b 看一下这个图") && lt1[0].prompt.includes("@b " + LINE_B) && !lt1[0].prompt.includes("mesh_attach"), lt1.map((t) => t.prompt));
  check("fix10: chat with attachments is not dispatched to any device agent",
    dispatches.length === before1, dispatches.length);
  const stored1 = (await msgs10()).find((m) => m.batchId === d1.message.batchId && m.sender === "user");
  check("fix10: stored message keeps the manifest (history renders cards from it)",
    !!stored1 && stored1.text.includes("mesh_attach"), stored1 && stored1.text);

  const d2 = await post10("@b\n" + MAN(TO_B));
  const lt2 = await batchTasks10(d2.message.batchId);
  check("fix10: attach-only message -> mention line + path line",
    lt2.length === 1 && lt2[0].prompt === "@b\n@b " + LINE_B, lt2.map((t) => t.prompt));

  const d3 = await post10("@all 看图\n" + MAN(TO_B));
  const lt3 = await batchTasks10(d3.message.batchId);
  check("fix10: @all -> one cloud task whose prompt carries only the receiving peer's path line",
    lt3.length === 1 && lt3[0].peerId === CLOUD_ROLE_ID && lt3[0].prompt === "@all 看图\n@b " + LINE_B,
    lt3.map((t) => t.prompt));

  const d4 = await post10("@b /exec ls\n" + MAN(TO_B));
  const lt4 = await batchTasks10(d4.message.batchId);
  check("fix10: exec command stays pristine (no manifest, no path line)",
    lt4.length === 1 && lt4[0].kind === "exec" && lt4[0].prompt === "ls", lt4);

  const attU = extractAttachSrv("前文 " + MAN(TO_B) + " 后文");
  check("fix10 srv: extractAttachSrv validates + normalizes the manifest",
    !!attU && attU.files.length === 1 && attU.files[0].name === "cat.png" && attU.files[0].to[0].path.endsWith("cat.png"), attU);
  check("fix10 srv: non-manifest JSON is not an attachment",
    extractAttachSrv('{"code":"FOO"}') === null && extractAttachSrv('{"mesh_attach":{"files":[]}}') === null &&
    extractAttachSrv('{"mesh_attach":{"files":[{"name":123}]}}') === null && extractAttachSrv("no json at all") === null);
  check("fix10 srv: attachLinesFor is per-peer",
    JSON.stringify(attachLinesFor(attU, B_ID)) === JSON.stringify([LINE_B]) && attachLinesFor(attU, MUSE_ID).length === 0);

  // Landed-path relay through the REAL DO + REAL adapter core.
  const dir10 = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-att10-"));
  const aSock10 = await roomConnect(room, "/adapter?peer=" + A_ID);
  adapterEndpoint(aSock10, { allowExec: false, filesDir: dir10 });
  const bSock10 = await roomConnect(room, "/ws");
  const browser10 = browserEndpoint(bSock10);
  const up10 = await browserUpload(browser10, { name: "att.txt", data: crypto.randomBytes(3000), targets: [A_ID], transferId: "tr_att10" });
  check("fix10 DO: chat-style upload completes through the relay", up10.ok, up10);
  check("fix10 DO: file_target_status carries the landed absolute path",
    await until(() => {
      const s = browser10.inbox.find((m) => m.type === "file_target_status" && m.transferId === "tr_att10" && m.peerId === A_ID && m.status === "done");
      return !!s && s.path === path.join(dir10, "att.txt");
    }, 3000, "att10 status path"),
    browser10.inbox.filter((m) => m.type === "file_target_status"));
  check("fix10 DO: transfer summary targets carry the landed path too",
    await until(() => browser10.inbox.some((m) => m.type === "transfer" && m.transfer && m.transfer.id === "tr_att10" &&
      (m.transfer.targets || []).some((t) => t.peerId === A_ID && t.path === path.join(dir10, "att.txt"))), 3000, "summary path"),
    browser10.inbox.filter((m) => m.type === "transfer").slice(-1));
  aSock10.close(); bSock10.close(); await tick();

  // Page side: markup/wiring strings + grabbed render functions.
  const html10 = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("fix10 page: attach button + hidden input + chips bar in the markup",
    html10.includes('id="attachBtn"') && html10.includes('id="attachInput"') && html10.includes('id="attachBar"') && html10.includes('id="dropHint"'), html10.length);
  check("fix10 page: paste/drop handlers + upload driver + target resolver wired",
    html10.includes('addEventListener("paste"') && html10.includes('addEventListener("drop"') &&
    html10.includes("function stageFiles") && html10.includes("function chatUploadOne") && html10.includes("function sendWithAttach") &&
    html10.includes("function attTargetsFor") && html10.includes("up3.chatResults") && html10.includes("function msgHasAttach"), html10.length);
  // Grabbed functions must come from the SERVED page (the source file
  // holds the page inside a template literal, backslashes doubled).
  const page10 = await (await call10("/classic")).text();
  const script10 = page10.slice(page10.indexOf("function esc"));
  const grab10 = (name) => {
    const start = script10.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = script10.indexOf("{", start);
    for (; i < script10.length; i++) { if (script10[i] === "{") depth++; else if (script10[i] === "}") { depth--; if (!depth) break; } }
    return script10.slice(start, i + 1);
  };
  const grabVar10 = (name) => {
    const start = script10.indexOf("var " + name + " =");
    if (start < 0) throw new Error("var not found: " + name);
    const semi = script10.indexOf(";", start);
    return script10.slice(start, semi + 1);
  };
  const sb10 = { console, peersCache: [{ serverId: "srv_b", atName: "b", fsSep: "/", fsRoot: "/x" }] };
  vm.createContext(sb10);
  vm.runInContext(
    grab10("esc") + "\n" + "var FM_BT = String.fromCharCode(96);\n" +
    grabVar10("MD_IMG_RE") + "\n" + grabVar10("COPY_SVG") + "\n" + grabVar10("ATTACH_SVG") + "\n" +
    grab10("cbDisplay") + "\n" + grab10("codeBlockHtml") + "\n" + grab10("mdIsImgUrl") + "\n" + grab10("mdInline") + "\n" + grab10("mdSplitRow") + "\n" + grab10("mdIsTableDiv") + "\n" + grab10("mdRender") + "\n" +
    grab10("mdWrapLong") + "\n" + grab10("findJsonSpan") + "\n" + grab10("fmtSize") + "\n" +
    grab10("peerById") + "\n" + grab10("fmQ") + "\n" + grab10("fmJoin") + "\n" +
    grab10("attachFromObj") + "\n" + grab10("extractAttach") + "\n" + grab10("attachCardsHtml") + "\n" + grab10("platformActionFromMessage") + "\n" + grab10("bubbleBodyHtml"),
    sb10);
  const run10 = (expr) => vm.runInContext(expr, sb10);
  const manText = "看图\n" + JSON.stringify({ mesh_attach: { v: 1, files: [{ name: "a<b>.png", size: 2048, to: [{ peer: "srv_b", name: "b", path: "/x/a.png" }], failed: ["c"] }] } });
  const ex10 = JSON.parse(run10("JSON.stringify(extractAttach(" + JSON.stringify(manText) + "))"));
  check("fix10 page: extractAttach finds the manifest + span (prose preserved before it)",
    !!ex10 && ex10.files[0].name === "a<b>.png" && manText.slice(0, ex10.start).trim() === "看图", ex10);
  check("fix10 page: non-manifest JSON is not an attachment",
    run10("extractAttach(" + JSON.stringify('{"code":"FOO_BAR"}') + ")") === null);
  const card10 = run10("attachCardsHtml(extractAttach(" + JSON.stringify(manText) + "))");
  check("fix10 page: file card escapes the name, shows size + delivery + failed + download path",
    card10.includes("attCard") && card10.includes("a&lt;b&gt;.png") && !card10.includes("a<b>.png") &&
    card10.includes("2.0 KiB") && card10.includes("@b") && card10.includes("未送达") && card10.includes("@c"), card10);
  check("attach512 page: delivered attachment card is a stream-download button with saved peer path",
    card10.includes('data-attdownload="1"') && card10.includes('data-attpath="/x/a.png"') && card10.includes('data-attname="a&lt;b&gt;.png"'), card10);
  const body10 = run10("bubbleBodyHtml({ text: " + JSON.stringify(manText) + " })");
  check("fix10 page: bubble body = prose markdown + file card, manifest JSON hidden",
    body10.includes("attCard") && body10.includes("看图") && !body10.includes("mesh_attach"), body10);
  const nm10b = html10.slice(html10.indexOf(".attCard .attNm2{"), html10.indexOf("}", html10.indexOf(".attCard .attNm2{")));
  check("fix10b: attachment filename is body-level color var(--text), not the bubble-inherited on-accent (readable on the inset card in both themes)",
    nm10b.includes("color:var(--text)"), nm10b);
}

console.log("== ssh peers: hello announce + presence + dispatch via the claiming socket ==");
{
  const SSH_ID = "ssh-testbox";
  const sockS = await roomConnect(room, "/adapter?peer=" + MUSE_ID);
  const adS = browserEndpoint(sockS);
  adS.send({ type: "hello", bridgeFor: [SSH_ID], providers: { [SSH_ID]: "pi" }, sshPeers: [{ id: SSH_ID, name: "testbox", atName: "testbox", label: "pi" }] });
  await tick();
  let psS = await listPeers(env);
  const spS = psS.find((p) => p.serverId === SSH_ID);
  check("ssh: hello sshPeers creates the registry row as kind=ssh", !!spS && spS.kind === "ssh" && spS.atName === "testbox", spS);
  check("ssh: legacy hello provider and label are not exposed for the ssh peer",
    !!spS && !Object.hasOwn(spS, "providers") && !Object.hasOwn(spS, "provider") && !Object.hasOwn(spS, "effProvider"), spS);
  check("ssh: paseo seed peers keep kind=paseo", psS.filter((p) => p.serverId.startsWith("srv_")).every((p) => p.kind === "paseo"));
  adS.send({ type: "hello", bridgeFor: [SSH_ID], sshPeers: [{ id: SSH_ID, name: "renamed", atName: "renamed", label: "pi" }] });
  await tick();
  psS = await listPeers(env);
  const spS2 = psS.find((p) => p.serverId === SSH_ID);
  check("ssh: re-announce never overwrites an existing row (rename-safe)", !!spS2 && spS2.atName === "testbox", spS2);
  const sockX = await roomConnect(room, "/adapter?peer=" + A_ID);
  const adX = browserEndpoint(sockX);
  adX.send({ type: "hello", bridgeFor: [], sshPeers: [{ id: "ssh-sneak", name: "sneak", atName: "sneak" }] });
  await tick();
  psS = await listPeers(env);
  check("ssh: sshPeers from a socket that does not claim the id are ignored", !psS.some((p) => p.serverId === "ssh-sneak"));
  sockX.close(); await tick();
  // DEHARDCODE: an ssh peer's fs meta rides the same hello.fsMeta map
  // (its sandbox, expanded against the probe-learned home by the adapter).
  adS.send({ type: "hello", bridgeFor: [SSH_ID], sshPeers: [{ id: SSH_ID, name: "testbox", atName: "testbox", label: "pi" }],
    fsMeta: { [SSH_ID]: { home: "/home/tester", sep: "/", transferRoot: "/home/tester/paseo-mesh-files" } } });
  await tick(15);
  psS = await listPeers(env);
  const spFs = psS.find((p) => p.serverId === SSH_ID);
  check("ssh: hello fsMeta lands on the ssh peer row (fsHome/fsSep/fsRoot)",
    !!spFs && spFs.fsHome === "/home/tester" && spFs.fsSep === "/" && spFs.fsRoot === "/home/tester/paseo-mesh-files", spFs);
  adS.send({ type: "presence", serverId: SSH_ID, online: true });
  check("ssh: presence honored for the claimed ssh peer", await untilPeer(SSH_ID, true, "ssh online"));
  const msgS = await call("/api/messages", { method: "POST", token: "test-token-123", body: { sender: "user", text: "@testbox 只回复：好" } });
  const dmsgS = await msgS.json();
  check("ssh: @mention creates ONE cloud-role task (the ssh peer is served by the cloud agent, never dispatched)",
    Array.isArray(dmsgS.tasks) && dmsgS.tasks.length === 1 && dmsgS.tasks[0].peerId === CLOUD_ROLE_ID, dmsgS.tasks);
  const taskIdS = dmsgS.tasks[0].id;
  check("ssh: no dispatch is addressed to the ssh peer id",
    !dispatches.some((d) => d.peerId === SSH_ID && d.payload && d.payload.taskId === taskIdS),
    dispatches.slice(-2));
  adS.send({ type: "result", taskId: taskIdS, status: "done", result: "好", forPeer: SSH_ID });
  await tick();
  const tasksS = await (await call("/api/tasks", { token: "test-token-123" })).json();
  const tS = (tasksS.tasks || []).find((t) => t.id === taskIdS);
  check("ssh: a stray adapter result does NOT settle the cloud task (it fails on its own: no LLM endpoint in this env)",
    !!tS && tS.status === "failed" && String(tS.error || "").includes("未配置 LLM 端点"), tS);
  const msgsS = await (await call("/api/messages?limit=10", { token: "test-token-123" })).json();
  check("ssh: the batch's only outcome message is the cloud result (no summary card, no peer-authored result)",
    (msgsS.messages || []).some((m) => m.batchId === dmsgS.message.batchId && m.sender === "云端" && m.kind === "result")
      && !(msgsS.messages || []).some((m) => m.batchId === dmsgS.message.batchId && (m.kind === "summary" || m.sender === "testbox")), (msgsS.messages || []).slice(-3));
  adS.send({ type: "presence", serverId: SSH_ID, online: false });
  check("ssh: presence offline honored", await untilPeer(SSH_ID, false, "ssh offline"));
  sockS.close(); await tick();
}
{
  const rS2 = await call("/classic");
  const htmlS = await rS2.text();
  check("ssh page: peer card renders an SSH badge for kind=ssh peers",
    htmlS.includes('p.kind === "ssh"') && htmlS.includes('<span class="badge badge-secondary">SSH</span>'), htmlS.length);
}

console.log("== cloud ssh: config crypto + DO engine (dispatch precedence, presence, files) ==");
{
  const MASTER = Buffer.from(crypto.randomBytes(32)).toString("base64");
  // --- config crypto: the D1 copy of a key is AES-GCM ciphertext only ---
  const encK = await encryptCloudSshKey(MASTER, "FAKE-PRIVATE-KEY-CONTENT");
  check("cloud: key encrypt/decrypt roundtrip", (await decryptCloudSshKey(MASTER, encK.keyEnc, encK.keyIv)) === "FAKE-PRIVATE-KEY-CONTENT");
  check("cloud: stored ciphertext carries no plaintext", !encK.keyEnc.includes("FAKE") && !encK.keyIv.includes("FAKE"));
  let wrongKeyFailed = false;
  try { await decryptCloudSshKey(Buffer.from(crypto.randomBytes(32)).toString("base64"), encK.keyEnc, encK.keyIv); } catch { wrongKeyFailed = true; }
  check("cloud: decrypt under a wrong master key fails (GCM auth)", wrongKeyFailed);
  // --- adapter-mirrored helpers ---
  check("cloud: remote-name dedup mirrors the -N rule",
    cloudUniqueRemoteName(["a.txt", "a-1.txt"], "a.txt") === "a-2.txt" && cloudUniqueRemoteName([], "b.bin") === "b.bin");
  check("cloud: SSH tool path contains no configured CLI command", !fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8").includes("cloudAgentRemoteCommand"));

  // --- a dedicated room + env so the cloud paths run the REAL DO code ---
  const envC = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS, SSH_MASTER_KEY: MASTER };
  const stateC = {
    waitUntil: (p) => { if (p && p.catch) p.catch(() => {}); },
    storage: { _alarm: null, async getAlarm() { return this._alarm; }, async setAlarm(t) { this._alarm = t; } },
  };
  const roomC = new MeshRoom(stateC, envC);
  const CID = "ssh-cloud1";
  const encCfg = await encryptCloudSshKey(MASTER, "FAKE-PRIVATE-KEY-CONTENT");
  await envC.DB.prepare("INSERT OR REPLACE INTO ssh_cloud_peers (id, name, at_name, host, port, user, sandbox_dir, fingerprint, key_enc, key_iv, enabled, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(CID, "cloud1", "cloud1", "203.0.113.7", 22, "ubuntu", "~/paseo-mesh-files", "SHA256:fakefp", encCfg.keyEnc, encCfg.keyIv, 1, Date.now()).run();
  await envC.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(CID, "cloud1", "cloud1", "", "[]", "[]", "test cloud peer", "ssh").run();

  let engineDown = false;
  const engineCalls = [];
  const fakeFsC = new Map();
  const fsSeed = (p, type, text) => fakeFsC.set(p, { type, bytes: text === undefined ? new Uint8Array(0) : new TextEncoder().encode(text), mtime: 1700000000 });
  fsSeed("/home/ubuntu", "directory");
  fsSeed("/home/ubuntu/paseo-mesh-files", "directory");
  fsSeed("/home/ubuntu/paseo-mesh-files/existing.txt", "file", "hello-cloud");
  _setCloudSshEngineForTests({
    async exec(cfg, command) {
      engineCalls.push({ kind: "exec", command, host: cfg.host, key: cfg.privateKey });
      if (engineDown) return { exitCode: 255, stdout: "", stderr: "ssh: connect failed", error: "", timedOut: false };
      if (command.includes("__MESH_HOME__")) return { exitCode: 0, stdout: "__MESH_HOME__/home/ubuntu\n", stderr: "", error: "", timedOut: false };
      if (command.includes("__MESH_DIR__")) return { exitCode: 0, stdout: "__MESH_DIR__/home/ubuntu/paseo-mesh-files\nexisting.txt\n", stderr: "", error: "", timedOut: false };
      if (command.includes("hostname")) return { exitCode: 0, stdout: "cloud-host\n", stderr: "", error: "", timedOut: false };
      return { exitCode: 0, stdout: "agent-reply", stderr: "", error: "", timedOut: false };
    },
    async upload(cfg, remotePath, data) {
      engineCalls.push({ kind: "upload", path: remotePath, size: data.length, sha: crypto.createHash("sha256").update(data).digest("hex") });
    },
    async openTerminal(cfg, opts) {
      engineCalls.push({ kind: "openTerminal", host: cfg.host, key: cfg.privateKey, password: cfg.password, cols: opts.cols, rows: opts.rows });
      if (engineDown) throw new Error("ssh connect failed");
      const h = {
        fingerprint: "SHA256:fakefp", inputs: [], resizes: [], closed: false,
        input(d) { this.inputs.push(d); },
        resize(c, r) { this.resizes.push([c, r]); },
        close() { this.closed = true; },
        emit(text) { opts.onData(new TextEncoder().encode(text)); },
        exit(err) { opts.onClose({ error: err || null }); },
      };
      termHandles.push(h);
      return h;
    },
    async fsHome(cfg) {
      engineCalls.push({ kind: "fsHome", key: cfg.privateKey });
      if (engineDown) throw new Error("ssh connect failed");
      return { home: "/home/ubuntu", hostFingerprint: "SHA256:fakefp" };
    },
    async fsList(cfg, path) {
      engineCalls.push({ kind: "fsList", path });
      if (engineDown) throw new Error("ssh connect failed");
      const dir = fakeFsC.get(path);
      if (!dir || dir.type !== "directory") throw new Error("ssh sftp sftp_list: No such file");
      const prefix = path.endsWith("/") ? path : path + "/";
      const entries = [];
      for (const [p, e] of fakeFsC) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (!rest || rest.includes("/")) continue;
        entries.push({ name: rest, type: e.type, size: e.bytes.length, mtime: e.mtime });
      }
      return { path, entries, isTruncated: false, hostFingerprint: "SHA256:fakefp" };
    },
    async fsRead(cfg, path, maxBytes) {
      engineCalls.push({ kind: "fsRead", path, maxBytes });
      if (engineDown) throw new Error("ssh connect failed");
      const e = fakeFsC.get(path);
      if (!e) throw new Error("ssh sftp download: No such file");
      if (e.type === "directory") throw new Error("ssh sftp download: Is a directory");
      const bytes = e.bytes.subarray(0, maxBytes);
      return { bytes, size: e.bytes.length, truncated: e.bytes.length > bytes.length, hostFingerprint: "SHA256:fakefp" };
    },
    async fsReadStream(cfg, path, onChunk) {
      engineCalls.push({ kind: "fsReadStream", path });
      if (engineDown) throw new Error("ssh connect failed");
      const e = fakeFsC.get(path);
      if (!e) throw new Error("ssh sftp download: No such file");
      if (e.type === "directory") throw new Error("ssh sftp download: Is a directory");
      let off = 0;
      while (off < e.bytes.length) {
        const slice = e.bytes.subarray(off, off + 65536);
        onChunk(new Uint8Array(slice));
        off += slice.length;
      }
      return { size: e.bytes.length, received: e.bytes.length, truncated: false, hostFingerprint: "SHA256:fakefp" };
    },
    async fsWriteStream(cfg, path, size, producer, overwrite) {
      engineCalls.push({ kind: "fsWriteStream", path, size });
      if (engineDown) throw new Error("ssh connect failed");
      if (!overwrite && fakeFsC.has(path)) throw new Error("ssh sftp upload: start failed: Failure");
      const parts = [];
      let total = 0;
      for (;;) { const c = await producer(); if (c === null) break; parts.push(Buffer.from(c)); total += c.length; }
      fakeFsC.set(path, { type: "file", bytes: new Uint8Array(Buffer.concat(parts)), mtime: 1700000001 });
      return { size: total, hostFingerprint: "SHA256:fakefp" };
    },
    async fsWrite(cfg, path, data, overwrite) {
      engineCalls.push({ kind: "fsWrite", path, size: data.length, overwrite });
      if (engineDown) throw new Error("ssh connect failed");
      if (!overwrite && fakeFsC.has(path)) throw new Error("ssh sftp upload: start failed: Failure");
      fakeFsC.set(path, { type: "file", bytes: data, mtime: 1700000001 });
      return { size: data.length, hostFingerprint: "SHA256:fakefp" };
    },
    async fsMkdir(cfg, path) {
      engineCalls.push({ kind: "fsMkdir", path });
      if (engineDown) throw new Error("ssh connect failed");
      if (fakeFsC.has(path)) throw new Error("ssh sftp sftp_mkdir: Failure");
      fakeFsC.set(path, { type: "directory", bytes: new Uint8Array(0), mtime: 1700000001 });
      return { hostFingerprint: "SHA256:fakefp" };
    },
    async fsRemove(cfg, path, directory) {
      engineCalls.push({ kind: "fsRemove", path, directory });
      if (engineDown) throw new Error("ssh connect failed");
      const e = fakeFsC.get(path);
      if (!e) throw new Error("ssh sftp: No such file");
      if (directory) {
        const prefix = path + "/";
        for (const p of fakeFsC.keys()) if (p.startsWith(prefix)) throw new Error("ssh sftp sftp_rmdir: Directory not empty");
        if (e.type !== "directory") throw new Error("ssh sftp sftp_rmdir: Not a directory");
      }
      fakeFsC.delete(path);
      return { hostFingerprint: "SHA256:fakefp" };
    },
    async fsRename(cfg, oldPath, newPath) {
      engineCalls.push({ kind: "fsRename", oldPath, newPath });
      if (engineDown) throw new Error("ssh connect failed");
      const e = fakeFsC.get(oldPath);
      if (!e) throw new Error("ssh sftp sftp_rename: No such file");
      fakeFsC.delete(oldPath);
      fakeFsC.set(newPath, e);
      return { hostFingerprint: "SHA256:fakefp" };
    },
  });
  const termHandles = [];
  const taskRowC = async (id) => (await envC.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).all()).results[0];
  const untilAsync = async (fn, timeoutMs = 6000, label = "") => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 10)); }
    console.log("  (untilAsync timed out:", label + ")");
    return false;
  };
  const seedTaskC = async (id, kind, prompt) => {
    await envC.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, "batch-cloud", CID, kind, prompt, null, "dispatched", Date.now(), Date.now()).run();
  };
  const doDispatch = async (peerId, payload) => {
    const res = await roomC.fetch({
      url: "https://mesh-room/internal/dispatch",
      headers: { get: () => null },
      json: async () => ({ peerId, payload }),
    });
    return res.json();
  };

  // --- presence: the DO alarm probes over SSH and marks the peer online ---
  await roomC.alarm();
  check("d1opt2: alarm re-arms at CLOUD_ALARM_MS (120s), not the old 30s",
    stateC.storage._alarm - Date.now() > 110000 && stateC.storage._alarm - Date.now() <= 120500, stateC.storage._alarm);
  const peersC = await listPeers(envC);
  const pc = peersC.find((p) => p.serverId === CID);
  check("cloud: alarm probe marks the peer online in the registry", !!pc && pc.online === true, pc);
  check("cloud: probe decrypted the stored key inside the DO", engineCalls.some((c) => c.kind === "exec" && c.key === "FAKE-PRIVATE-KEY-CONTENT"));
  // DEHARDCODE: the DO computes the cloud peer's fs meta itself — the
  // configured sandbox_dir expanded against the probe-learned $HOME.
  check("cloud: fs meta lands from sandbox config + probe-learned home",
    !!pc && pc.fsHome === "/home/ubuntu" && pc.fsSep === "/" && pc.fsRoot === "/home/ubuntu/paseo-mesh-files", pc);

  // --- dispatch precedence: an adapter claiming the same peer must NOT
  // receive the task (no double dispatch); the cloud engine runs it. ---
  const adSockC = await roomConnect(roomC, "/adapter?peer=" + CID);
  const adInboxC = collectMessages(adSockC);
  adSockC.send(JSON.stringify({ type: "hello", peer: CID, bridgeFor: [CID] }));
  await tick();
  await seedTaskC("task-cloud-exec", "exec", "hostname");
  const dj = await doDispatch(CID, { type: "exec", taskId: "task-cloud-exec", command: "hostname" });
  check("cloud: dispatch answered delivered via cloud", dj.delivered === true && dj.via === "cloud", dj);
  const settledExec = await untilAsync(async () => { const t = await taskRowC("task-cloud-exec"); return t && t.status === "done"; }, 6000, "cloud exec settle");
  const tExec = await taskRowC("task-cloud-exec");
  check("cloud: exec task settled done through the adapter result path", !!settledExec && !!tExec && (tExec.result || "").includes("cloud-host"), tExec);
  check("cloud: claiming adapter socket received NO dispatch (anti double-dispatch)",
    !adInboxC.some((m) => m.type === "exec" || m.type === "dispatch"), adInboxC.map((m) => m.type));

  // --- adapter socket drop must not arm the offline grace for cloud peers ---
  adSockC.close();
  await tick();
  check("cloud: adapter drop does not arm presence grace for a cloud peer", !roomC.peerGrace.has(CID));

  // --- cloud SSH fs: the full op set served in-room over (fake) SFTP ---
  const brSockC = await roomConnect(roomC, "/ws");
  const brC = browserEndpoint(brSockC);
  let fsSeq = 0;
  const fsC = async (fields) => {
    const reqId = "fs-cloud-" + (++fsSeq);
    brC.send({ type: "fs_req", reqId, peerId: CID, ...fields });
    const got = await until(() => brC.inbox.some((m) => m.type === "fs_res" && m.reqId === reqId), 6000, "cloud fs_res " + reqId);
    return got ? brC.inbox.find((m) => m.type === "fs_res" && m.reqId === reqId) : null;
  };
  const SB = "/home/ubuntu/paseo-mesh-files";
  const home = await fsC({ op: "home" });
  check("sshfs: home op returns the SFTP home", !!home && home.ok === true && home.path === "/home/ubuntu", home);
  const listHome = await fsC({ op: "list", path: "/home/ubuntu" });
  const sbEntry = listHome && (listHome.entries || []).find((e) => e.name === "paseo-mesh-files");
  check("sshfs: list maps SFTP entries to kind/size/modifiedAt(ms)",
    !!listHome && listHome.ok === true && !!sbEntry && sbEntry.kind === "directory" && sbEntry.modifiedAt === 1700000000000, listHome && listHome.entries);
  const listSb = await fsC({ op: "list", path: SB });
  const exEntry = listSb && (listSb.entries || []).find((e) => e.name === "existing.txt");
  check("sshfs: sandbox listing shows the seeded file as a file",
    !!listSb && !!exEntry && exEntry.kind === "file" && exEntry.size === 11, listSb && listSb.entries);
  const rd = await fsC({ op: "read", path: SB + "/existing.txt" });
  check("sshfs: read round-trips content with text kind + mime",
    !!rd && rd.ok === true && Buffer.from(rd.contentB64 || "", "base64").toString() === "hello-cloud" &&
    rd.truncated === false && rd.size === 11 && rd.kind === "text" && rd.mime === "text/plain", rd && { size: rd.size, kind: rd.kind, mime: rd.mime });
  const rdCap = await fsC({ op: "read", path: SB + "/existing.txt", maxBytes: 4 });
  check("sshfs: capped read returns the prefix + truncated + true size",
    !!rdCap && rdCap.ok === true && Buffer.from(rdCap.contentB64 || "", "base64").toString() === "hell" && rdCap.truncated === true && rdCap.size === 11,
    rdCap && { size: rdCap.size, truncated: rdCap.truncated });
  const wr = await fsC({ op: "write", path: SB + "/w.txt", content: "written-by-test" });
  const rdW = await fsC({ op: "read", path: SB + "/w.txt" });
  check("sshfs: write then read back",
    !!wr && wr.ok === true && !!rdW && Buffer.from(rdW.contentB64 || "", "base64").toString() === "written-by-test");
  const cr = await fsC({ op: "create", parentPath: SB, name: "c.txt", kind: "file" });
  const crDup = await fsC({ op: "create", parentPath: SB, name: "c.txt", kind: "file" });
  check("sshfs: create file ok; create again refuses (exclusive, no truncate)",
    !!cr && cr.ok === true && cr.path === SB + "/c.txt" && !!crDup && crDup.ok === false, { cr, crDup });
  const mk = await fsC({ op: "create", parentPath: SB, name: "d1", kind: "directory" });
  check("sshfs: create directory", !!mk && mk.ok === true && mk.path === SB + "/d1", mk);
  const rn = await fsC({ op: "rename", path: SB + "/w.txt", name: "w2.txt" });
  const listAfterRn = await fsC({ op: "list", path: SB });
  check("sshfs: rename moves the entry",
    !!rn && rn.ok === true && rn.path === SB + "/w2.txt" && !!listAfterRn &&
    (listAfterRn.entries || []).some((e) => e.name === "w2.txt") && !(listAfterRn.entries || []).some((e) => e.name === "w.txt"));
  const dup1 = await fsC({ op: "duplicate", path: SB + "/existing.txt" });
  const dup2 = await fsC({ op: "duplicate", path: SB + "/existing.txt" });
  check("sshfs: duplicate uses the ' copy' / ' copy 2' free-name rule",
    !!dup1 && dup1.path === SB + "/existing copy.txt" && !!dup2 && dup2.path === SB + "/existing copy 2.txt", { dup1, dup2 });
  const cp = await fsC({ op: "copyto", path: SB + "/w2.txt", destDir: SB + "/d1" });
  const listD1 = await fsC({ op: "list", path: SB + "/d1" });
  check("sshfs: copyto lands a copy in the destination dir",
    !!cp && cp.ok === true && cp.path === SB + "/d1/w2.txt" && !!listD1 && (listD1.entries || []).some((e) => e.name === "w2.txt"), { cp });
  const mv = await fsC({ op: "moveto", path: SB + "/w2.txt", destDir: SB + "/d1" });
  const listSb2 = await fsC({ op: "list", path: SB });
  const listD1b = await fsC({ op: "list", path: SB + "/d1" });
  check("sshfs: moveto dedups against the existing copy and removes the source",
    !!mv && mv.ok === true && mv.path === SB + "/d1/w2 copy.txt" && !!listSb2 && !(listSb2.entries || []).some((e) => e.name === "w2.txt") &&
    !!listD1b && (listD1b.entries || []).some((e) => e.name === "w2 copy.txt"), { mv });
  const del = await fsC({ op: "delete", path: SB + "/d1" });
  const listSb3 = await fsC({ op: "list", path: SB });
  check("sshfs: delete removes a directory recursively",
    !!del && del.ok === true && !!listSb3 && !(listSb3.entries || []).some((e) => e.name === "d1"), { del });
  const rdMissing = await fsC({ op: "read", path: SB + "/nope.txt" });
  check("sshfs: reading a missing file is an explicit error", !!rdMissing && rdMissing.ok === false && !!rdMissing.error, rdMissing);
  // download: the room serves the file as a transfer source over SFTP
  brC.send({ type: "file_begin", transferId: "tf-ssh-dl", mode: "download", sourcePeerId: CID, path: SB + "/existing.txt" });
  const dlS = await browserDownload(brC, "tf-ssh-dl");
  check("sshfs: download from an ssh source assembles byte-identical content",
    dlS.ok === true && !!dlS.buf && dlS.buf.toString() === "hello-cloud", dlS.ok ? "" : dlS);
  // --- cloud SSH terminal: a real in-room shell over the engine's PTY
  // channel (replaces the old "unsupported" placeholder). The claiming
  // adapter socket from the dispatch test is still attached — the open
  // must be served cloud-first, NOT forwarded to it. ---
  brC.send({ type: "term_open", sessionId: "term-cloud-1", peerId: CID, cols: 100, rows: 30 });
  const termOpened = await until(() => brC.inbox.some((m) => m.type === "term_opened" && m.sessionId === "term-cloud-1"), 6000, "cloud term_opened");
  check("cloud: term_open served in-room (term_opened)", !!termOpened, brC.inbox.filter((m) => m.type.startsWith("term")));
  const otCall = engineCalls.find((c) => c.kind === "openTerminal");
  check("cloud: engine openTerminal got the decrypted key + requested size",
    !!otCall && otCall.key === "FAKE-PRIVATE-KEY-CONTENT" && otCall.cols === 100 && otCall.rows === 30, otCall);
  termHandles[0].emit("hello-from-shell\r\n");
  const termOut = await until(() => brC.inbox.some((m) => m.type === "term_output" && m.sessionId === "term-cloud-1" && String(m.data || "").includes("hello-from-shell")), 6000, "cloud term_output");
  check("cloud: shell output bytes reach the browser as term_output", !!termOut);
  brC.send({ type: "term_input", sessionId: "term-cloud-1", data: "echo hi\n" });
  const inOk = await until(() => termHandles[0].inputs.join("") === "echo hi\n", 6000, "cloud term input");
  check("cloud: browser input forwarded verbatim to the shell", !!inOk, termHandles[0].inputs);
  brC.send({ type: "term_input", sessionId: "term-cloud-1", data: "", resize: { cols: 120, rows: 40 } });
  const rsOk = await until(() => termHandles[0].resizes.length === 1 && termHandles[0].resizes[0][0] === 120 && termHandles[0].resizes[0][1] === 40, 6000, "cloud term resize");
  check("cloud: resize forwarded to the shell channel", !!rsOk, termHandles[0].resizes);
  termHandles[0].exit(null);
  const termClosed = await until(() => brC.inbox.some((m) => m.type === "term_closed" && m.sessionId === "term-cloud-1"), 6000, "cloud term_closed");
  check("cloud: clean shell exit surfaces as term_closed", !!termClosed);
  // browser-initiated close tears the engine handle down
  brC.send({ type: "term_open", sessionId: "term-cloud-2", peerId: CID, cols: 80, rows: 24 });
  await until(() => brC.inbox.some((m) => m.type === "term_opened" && m.sessionId === "term-cloud-2"), 6000, "cloud term_opened 2");
  brC.send({ type: "term_close", sessionId: "term-cloud-2" });
  const hClosed = await until(() => termHandles.length >= 2 && termHandles[1].closed === true, 6000, "cloud term handle close");
  check("cloud: browser term_close closes the engine handle (no remote leak)", !!hClosed);
  // TERM-PERSIST (B): no per-peer cap on cloud shells either — six
  // concurrent sessions open without a "too many" refusal.
  for (const sid of ["term-cap-1", "term-cap-2", "term-cap-3", "term-cap-4", "term-cap-5", "term-cap-6"]) {
    brC.send({ type: "term_open", sessionId: sid, peerId: CID, cols: 80, rows: 24 });
  }
  const capOpened = await until(() => ["term-cap-1", "term-cap-2", "term-cap-3", "term-cap-4", "term-cap-5", "term-cap-6"].every((sid) => brC.inbox.some((m) => m.type === "term_opened" && m.sessionId === sid)), 6000, "cloud term 6 opens");
  check("termpersist: 6 concurrent cloud shells open (no per-peer cap)", !!capOpened
    && !brC.inbox.some((m) => m.type === "term_error" && String(m.error || "").includes("too many")));
  for (const sid of ["term-cap-1", "term-cap-2", "term-cap-3", "term-cap-4", "term-cap-5", "term-cap-6"]) brC.send({ type: "term_close", sessionId: sid });

  // --- file delivery: browser -> cloud peer through a bounded streamed writer ---
  const dataC = Buffer.from("cloud attach payload ".repeat(40));
  const up1 = await browserUpload(brC, { name: "hello.txt", data: dataC, targets: [CID], transferId: "tf-cloud-1" });
  const doneStatus = await until(
    () => brC.inbox.some((m) => m.type === "file_target_status" && m.transferId === "tf-cloud-1" && m.status === "done"),
    6000, "cloud upload done");
  const upCall = engineCalls.find((c) => c.kind === "fsWriteStream");
  const statusMsg = brC.inbox.find((m) => m.type === "file_target_status" && m.transferId === "tf-cloud-1" && m.status === "done");
  check("cloud: browser upload streamed + finished", up1.ok === true && !!doneStatus, up1);
  const cloudLanded1 = fakeFsC.get("/home/ubuntu/paseo-mesh-files/hello.txt");
  check("cloud: SFTP writes a temporary path then atomically promotes to the prepped destination",
    !!upCall && upCall.path.startsWith("/home/ubuntu/paseo-mesh-files/hello.txt.") && upCall.path.endsWith(".meshpart")
    && !!statusMsg && statusMsg.path === "/home/ubuntu/paseo-mesh-files/hello.txt"
    && !!cloudLanded1 && ![...fakeFsC.keys()].some((p) => p.includes(".meshpart")), { upCall, statusMsg });
  check("cloud: streamed bytes sha256 matches the browser's file_end sha",
    !!cloudLanded1 && crypto.createHash("sha256").update(cloudLanded1.bytes).digest("hex") === up1.sha, upCall);
  const up2 = await browserUpload(brC, { name: "existing.txt", data: dataC, targets: [CID], transferId: "tf-cloud-2" });
  await until(() => brC.inbox.some((m) => m.type === "file_target_status" && m.transferId === "tf-cloud-2" && m.status === "done"), 6000, "cloud upload 2 done");
  const upCall2 = engineCalls.filter((c) => c.kind === "fsWriteStream")[1];
  check("cloud: same-name upload dedups to the -1 suffix from the real listing",
    up2.ok === true && !!upCall2 && upCall2.path.startsWith("/home/ubuntu/paseo-mesh-files/existing-1.txt.")
    && upCall2.path.endsWith(".meshpart") && fakeFsC.has("/home/ubuntu/paseo-mesh-files/existing-1.txt"), upCall2);

  // --- presence: a recent success is sticky (no probe is spent), and
  // once it ages out a failed probe marks the peer offline ---
  engineDown = true;
  await roomC.alarm();
  const peersC1 = await listPeers(envC);
  const pc1 = peersC1.find((p) => p.serverId === CID);
  check("cloud: fresh success keeps the peer online without probing", !!pc1 && pc1.online === true, pc1);
  roomC.cloudSeen.set(CID, 0); // age the success out of the freshness window
  roomC.cloudProbeAt.set(CID, 0); // and the last probe verdict with it
  await roomC.alarm();
  const peersC2 = await listPeers(envC);
  const pc2 = peersC2.find((p) => p.serverId === CID);
  check("cloud: failed probe marks the peer offline", !!pc2 && pc2.online === false, pc2);
  _setCloudSshEngineForTests(null);
  brSockC.close();
}

// =====================================================================
// == paseo-direct: the real MeshRoom serving a Paseo peer over a fake
// == engine client (in-memory daemon fs + terminals). Mirrors the cloud
// == SSH block: dispatch precedence, fs/term in-room, transfers both
// == ways, presence from the held connection.
// =====================================================================
{
  console.log("== paseo-direct: room-served paseo peer (fake engine) ==");
  const MASTER_P = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const envP = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS, SSH_MASTER_KEY: MASTER_P };
  const stateP = {
    waitUntil: (p) => { if (p && p.catch) p.catch(() => {}); },
    storage: { _alarm: null, async getAlarm() { return this._alarm; }, async setAlarm(t) { this._alarm = t; } },
  };
  const roomP = new MeshRoom(stateP, envP);
  const PID = "srv_paseo_fake";
  const offer = { serverId: PID, daemonPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relay: { endpoint: "relay.paseo.sh:443", useTls: true } };
  const encOffer = await encryptCloudSshKey(MASTER_P, JSON.stringify(offer));
  await envP.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(PID, encOffer.keyEnc, encOffer.keyIv, 1, "/home/fake", "pi", "/home/fake", "/home/fake/paseo-mesh-files", "/", Date.now()).run();
  await envP.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(PID, "pfake", "pfake", "relay.paseo.sh:443", "[\"pi\"]", "[]", "test paseo-direct peer", "paseo").run();

  // --- fake daemon: in-memory fs + scripted terminals ---
  const fakeFs = new Map();
  let versionSeq = 0;
  const putFile = (abs, content) => fakeFs.set(abs, { content: Buffer.from(content), modifiedAt: "v" + (++versionSeq) });
  putFile("/home/fake/a.txt", "hello paseo");
  putFile("/home/fake/paseo-mesh-files/existing.txt", "old");
  const dlBytes = Buffer.from("downloadable paseo bytes ".repeat(30));
  putFile("/home/fake/docs/dl.bin", dlBytes);
  let paseoDown = false;
  const paseoCalls = [];
  let paseoSecurityMode = "protected";
  let paseoDirectWriteCount = 0;
  let paseoStreamUploadCount = 0;
  const terminals = new Map();
  let termSeq = 0;
  const joinP = (cwd, p) => (cwd.endsWith("/") ? cwd + p : cwd + "/" + p);
  const fakeClient = {
    connected: false,
    async connect() { if (paseoDown) throw new Error("daemon unreachable"); this.connected = true; },
    isConnected() { return this.connected && !paseoDown; },
    securityMode() { return "protected"; },
    securityMode() { return paseoSecurityMode; },
    onClose(cb) { this._onClose = cb; },
    close() { this.connected = false; },
    async fetchAgents() { return []; },
    async runAgentTurn(input) {
      paseoCalls.push({ kind: "runAgentTurn", input });
      if (paseoDown) throw new Error("daemon unreachable");
      return { status: "done", result: "paseo reply: " + input.prompt, agentId: "agent-fake-1" };
    },
    async createTerminal({ cwd, command }) { const id = "term-" + (++termSeq); const term = { cwd, buf: "", inputs: [], onData: null, killed: false }; if (command !== undefined) term.command = command; terminals.set(id, term); return { terminalId: id }; },
    async subscribeTerminal(id, onData) { const t = terminals.get(id); if (t) t.onData = onData; },
    terminalInput(id, message) {
      const t = terminals.get(id); if (!t || message.type !== "input") return;
      t.inputs.push(message.data);
      t.buf += message.data;
      if (t.onData) t.onData(new TextEncoder().encode(message.data));
    },
    async captureTerminal(id) {
      const t = terminals.get(id); if (!t) return "";
      const out = [];
      for (const l of t.buf.split("\n")) {
        out.push(l);
        const mv = /^mv -f -- '(.+)' '(.+)'(?:; echo __MESH_EXEC_DONE_\S+_\$\?)?$/.exec(l.trim());
        if (mv) {
          const file = fakeFs.get(mv[1]);
          if (file) { fakeFs.set(mv[2], file); fakeFs.delete(mv[1]); }
        }
        const m = /^echo __MESH_EXEC_DONE_(\S+?)_\$\?$/.exec(l.trim());
        if (m) out.push(`__MESH_EXEC_DONE_${m[1]}_0`);
        else if (l.trim() === "hostname") out.push("paseo-host");
      }
      return out.join("\n");
    },
    async killTerminal(id) { const t = terminals.get(id); if (t) t.killed = true; terminals.delete(id); },
    async listDirectory(cwd) {
      const prefix = cwd.endsWith("/") ? cwd : cwd + "/";
      const seen = new Map();
      for (const [abs, f] of fakeFs) {
        if (!abs.startsWith(prefix)) continue;
        const rest = abs.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) { const d = rest.slice(0, slash); if (!seen.has(d)) seen.set(d, { name: d, path: d, kind: "directory", size: 0, modifiedAt: "v0" }); }
        else seen.set(rest, { name: rest, path: rest, kind: "file", size: f.content.length, modifiedAt: f.modifiedAt });
      }
      return { path: cwd, entries: [...seen.values()] };
    },
    async readFileBytes(cwd, p) {
      const f = fakeFs.get(joinP(cwd, p));
      if (!f) throw new Error("file not found");
      return { bytes: new Uint8Array(f.content), mime: "text/plain", size: f.content.length, modifiedAt: f.modifiedAt, revision: undefined, kind: "text" };
    },
    async readFileStream(cwd, p, onChunk) {
      const f = fakeFs.get(joinP(cwd, p));
      if (!f) throw new Error("file not found");
      let off = 0;
      while (off < f.content.length) {
        const slice = f.content.subarray(off, off + 65536);
        onChunk(new Uint8Array(slice));
        off += slice.length;
      }
      return { size: f.content.length };
    },
    async uploadFileStream({ fileName, size, producer }) {
      paseoStreamUploadCount++;
      const parts = [];
      let total = 0;
      for (;;) { const c = await producer(); if (c === null) break; parts.push(Buffer.from(c)); total += c.length; }
      if (total !== size) throw new Error("upload size mismatch: declared " + size + ", got " + total);
      const staged = "/home/fake/.paseo/uploads/upload_fake/" + fileName;
      putFile(staged, Buffer.concat(parts));
      return { path: staged, size: total };
    },
    async writeFile({ cwd, path: p, contentB64, expectedModifiedAt }) {
      paseoDirectWriteCount++;
      const abs = joinP(cwd, p);
      const cur = fakeFs.get(abs);
      if (!cur) { const e = new Error("write conflict"); e.conflictVersion = { status: "missing" }; throw e; }
      if (expectedModifiedAt !== undefined && expectedModifiedAt !== cur.modifiedAt) { const e = new Error("write conflict"); e.conflictVersion = { status: "version" }; throw e; }
      const data = Buffer.from(contentB64, "base64");
      fakeFs.set(abs, { content: data, modifiedAt: "v" + (++versionSeq) });
      return { status: "written", modifiedAt: fakeFs.get(abs).modifiedAt, size: data.length };
    },
    async createFileEntry({ cwd, name, kind }) {
      const abs = joinP(cwd, name);
      if (fakeFs.has(abs)) throw new Error(`"${name}" already exists`);
      if (kind === "file") putFile(abs, "");
      return { success: true, path: abs };
    },
    async deleteFileEntry({ cwd, path: p }) {
      const abs = joinP(cwd, p);
      if (!fakeFs.delete(abs)) throw new Error("not found");
      return { success: true };
    },
    async renameFileEntry({ cwd, path: p, name }) {
      const from = joinP(cwd, p); const f = fakeFs.get(from);
      if (!f) throw new Error("not found");
      fakeFs.set(joinP(cwd, name), f); fakeFs.delete(from);
      return { success: true };
    },
    async duplicateFileEntry({ cwd, path: p }) {
      const from = joinP(cwd, p); const f = fakeFs.get(from);
      if (!f) throw new Error("not found");
      const to = from + " copy";
      fakeFs.set(to, { content: f.content, modifiedAt: "v" + (++versionSeq) });
      return { success: true, path: to };
    },
    async directorySuggestions() { return { suggestions: [] }; },
  };
  _setPaseoEngineForTests({
    connectPeer(o, clientId) { paseoCalls.push({ kind: "connectPeer", serverId: o.serverId, clientId }); return fakeClient; },
  });
  const taskRowP = async (id) => (await envP.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).all()).results[0];
  const untilAsyncP = async (fn, timeoutMs = 8000, label = "") => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 10)); }
    console.log("  (untilAsyncP timed out:", label + ")");
    return false;
  };
  const seedTaskP = async (id, kind, prompt) => {
    await envP.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, "batch-paseo", PID, kind, prompt, null, "dispatched", Date.now(), Date.now()).run();
  };
  const doDispatchP = async (peerId, payload) => {
    const res = await roomP.fetch({
      url: "https://mesh-room/internal/dispatch",
      headers: { get: () => null },
      json: async () => ({ peerId, payload }),
    });
    return res.json();
  };

  // --- presence: the alarm connects the room's client and marks online;
  // fs meta comes straight from the config row. The sweep connects
  // fire-and-forget (an offline peer must not stall the alarm), so poll.
  await roomP.alarm();
  const onlineP = await untilAsyncP(async () => {
    const rows = await listPeers(envP);
    const p = rows.find((x) => x.serverId === PID);
    return p && p.online === true;
  }, 8000, "paseo online verdict");
  const peersP0 = await listPeers(envP);
  const pp0 = peersP0.find((p) => p.serverId === PID);
  check("paseo: alarm connects + marks the peer online", !!onlineP && !!pp0 && pp0.online === true, pp0);
  check("paseo: offer decrypted in-room and dialed for the right serverId",
    paseoCalls.some((c) => c.kind === "connectPeer" && c.serverId === PID));
  check("paseo: fs meta lands from the config row (home/sep/files_dir)",
    !!pp0 && pp0.fsHome === "/home/fake" && pp0.fsSep === "/" && pp0.fsRoot === "/home/fake/paseo-mesh-files", pp0);

  // --- dispatch precedence + anti double-dispatch + settle-once ---
  const adSockP = await roomConnect(roomP, "/adapter?peer=" + PID);
  const adInboxP = collectMessages(adSockP);
  adSockP.send(JSON.stringify({ type: "hello", peer: PID, bridgeFor: [PID] }));
  await tick();
  await seedTaskP("task-paseo-agent", "agent", "say hi");
  const djP = await doDispatchP(PID, { type: "dispatch", taskId: "task-paseo-agent", prompt: "say hi" });
  check("paseo: agent dispatch is refused — device-side agent tasks are retired (the engine serves channels, not tasks)",
    djP.delivered === false && djP.reason === "device_agent_retired", djP);
  const tAgentP = await taskRowP("task-paseo-agent");
  check("paseo: the seeded task is left untouched by the refused dispatch",
    !!tAgentP && tAgentP.status === "dispatched" && !tAgentP.result, tAgentP);
  check("paseo: claiming adapter socket received NO dispatch (anti double-dispatch)",
    !adInboxP.some((m) => m.type === "exec" || m.type === "dispatch"), adInboxP.map((m) => m.type));
  const dupP = await applyAdapterResult(envP, { taskId: "task-paseo-agent", status: "failed", error: "late adapter result" });
  const tAgentP2 = await taskRowP("task-paseo-agent");
  check("paseo: an adapter result still settles a never-dispatched task (first result wins)",
    !!dupP && !!dupP.task && dupP.task.status === "failed" && !!tAgentP2 && tAgentP2.status === "failed" && tAgentP2.error === "late adapter result", { dupP, tAgentP2 });

  // --- exec dispatch: terminal marker protocol over the engine ---
  await seedTaskP("task-paseo-exec", "exec", "hostname");
  await doDispatchP(PID, { type: "exec", taskId: "task-paseo-exec", command: "hostname" });
  const settledExecP = await untilAsyncP(async () => { const t = await taskRowP("task-paseo-exec"); return t && t.status === "done"; }, 8000, "paseo exec settle");
  const tExecP = await taskRowP("task-paseo-exec");
  check("paseo: exec task settled done with marker-extracted output",
    !!settledExecP && !!tExecP && (tExecP.result || "").includes("paseo-host"), tExecP);

  // --- fs_req served in-room with adapter-identical shapes ---
  const brSockP = await roomConnect(roomP, "/ws");
  const brP = browserEndpoint(brSockP);
  brP.send({ type: "fs_req", reqId: "fs-paseo-list", peerId: PID, op: "list", path: "/home/fake" });
  const fsListOk = await until(() => brP.inbox.some((m) => m.type === "fs_res" && m.reqId === "fs-paseo-list"), 6000, "paseo fs list");
  const fsList = brP.inbox.find((m) => m.type === "fs_res" && m.reqId === "fs-paseo-list");
  check("paseo: fs list served in-room (absolute path anchor + daemon entries)",
    !!fsListOk && !!fsList && fsList.ok === true && fsList.path === "/home/fake" && (fsList.entries || []).some((e) => e.name === "a.txt"), fsList);
  brP.send({ type: "fs_req", reqId: "fs-paseo-read", peerId: PID, op: "read", path: "/home/fake/a.txt" });
  await until(() => brP.inbox.some((m) => m.type === "fs_res" && m.reqId === "fs-paseo-read"), 6000, "paseo fs read");
  const fsRead = brP.inbox.find((m) => m.type === "fs_res" && m.reqId === "fs-paseo-read");
  check("paseo: fs read returns base64 content + version fields",
    !!fsRead && fsRead.ok === true && Buffer.from(fsRead.contentB64 || "", "base64").toString() === "hello paseo" && !!fsRead.modifiedAt, fsRead);
  const wB64 = Buffer.from("written in-room").toString("base64");
  brP.send({ type: "fs_req", reqId: "fs-paseo-write", peerId: PID, op: "write", path: "/home/fake/new.txt", contentB64: wB64 });
  await until(() => brP.inbox.some((m) => m.type === "fs_res" && m.reqId === "fs-paseo-write"), 6000, "paseo fs write");
  const fsWrite = brP.inbox.find((m) => m.type === "fs_res" && m.reqId === "fs-paseo-write");
  check("paseo: fs write (probe-create-write) succeeds and lands the bytes",
    !!fsWrite && fsWrite.ok === true && (fakeFs.get("/home/fake/new.txt") || {}).content?.toString() === "written in-room", fsWrite);
  const editPath = "/home/fake/edit.txt";
  putFile(editPath, "before editing");
  for (const { mode, directWrites, streamUploads } of [
    { mode: "legacy", directWrites: 0, streamUploads: 1 },
    { mode: "protected", directWrites: 1, streamUploads: 0 },
  ]) {
    paseoSecurityMode = mode;
    const reqId = "fs-paseo-edit-" + mode;
    const content = "编辑保存 " + mode;
    const directBefore = paseoDirectWriteCount;
    const streamBefore = paseoStreamUploadCount;
    brP.send({
      type: "fs_req", reqId, peerId: PID, op: "write", path: editPath,
      content, expectedModifiedAt: fakeFs.get(editPath).modifiedAt,
    });
    await until(() => brP.inbox.some((msg) => msg.type === "fs_res" && msg.reqId === reqId), 6000, reqId);
    const response = brP.inbox.find((msg) => msg.type === "fs_res" && msg.reqId === reqId);
    const writes = paseoDirectWriteCount - directBefore;
    const uploads = paseoStreamUploadCount - streamBefore;
    check("HOMESTREAM: " + mode + " small edit uses " + (streamUploads ? "streamed write" : "direct write"),
      response?.ok === true && response.size === Buffer.byteLength(content)
        && fakeFs.get(editPath)?.content.toString() === content
        && writes === directWrites && uploads === streamUploads,
      { response, writes, uploads });
  }
  brP.send({ type: "fs_req", reqId: "fs-paseo-home", peerId: PID, op: "home" });
  await until(() => brP.inbox.some((m) => m.type === "fs_res" && m.reqId === "fs-paseo-home"), 6000, "paseo fs home");
  const fsHome = brP.inbox.find((m) => m.type === "fs_res" && m.reqId === "fs-paseo-home");
  check("paseo: fs home answers the configured home", !!fsHome && fsHome.ok === true && fsHome.path === "/home/fake", fsHome);

  // --- web terminal in-room: open/input/output/close over the engine ---
  brP.send({ type: "term_open", sessionId: "term-paseo-1", peerId: PID, cols: 80, rows: 24 });
  const termOpened = await until(() => brP.inbox.some((m) => m.type === "term_opened" && m.sessionId === "term-paseo-1"), 6000, "paseo term_opened");
  check("paseo: term_open answered term_opened from the room", !!termOpened);
  brP.send({ type: "term_input", sessionId: "term-paseo-1", data: "echo hi\n" });
  const termOut = await until(() => brP.inbox.some((m) => m.type === "term_output" && m.sessionId === "term-paseo-1" && String(m.data).includes("echo hi")), 6000, "paseo term_output");
  check("paseo: terminal input reaches the daemon terminal and output streams back", !!termOut);
  brP.send({ type: "term_close", sessionId: "term-paseo-1" });
  await tick();
  check("paseo: term_close kills the daemon terminal", ![...terminals.values()].length && !roomP.termSessions.has("term-paseo-1"));


  // TERMCFG selects the shell only in the new-session path; attach reuses
  // the existing daemon terminal and must never inject startup lines again.
  const originalShellResolver = roomP.resolvePaseoShell.bind(roomP);
  roomP.resolvePaseoShell = async () => "/bin/bash";
  const setPeerTermCfg = async (cfg) => envP.DB.prepare("UPDATE peers SET term_cfg = ? WHERE server_id = ?").bind(cfg === null ? null : JSON.stringify(cfg), PID).run();
  await setPeerTermCfg({ shellMode: "custom", shellCmd: "/bin/zsh -l", startupCmds: ["echo TERMCFG-ONE", "echo TERMCFG-TWO"] });
  brP.send({ type: "term_open", sessionId: "termcfg-custom", peerId: PID, cols: 80, rows: 24 });
  await until(() => brP.inbox.some((m) => m.type === "term_opened" && m.sessionId === "termcfg-custom"), 6000, "termcfg custom opened");
  const customTerm = [...terminals.values()][0];
  check("termcfg: custom mode passes its command when creating a Paseo terminal", customTerm?.command === "/bin/zsh -l", customTerm);
  check("termcfg: startup commands reach the new terminal in order",
    customTerm?.inputs.join("") === "echo TERMCFG-ONE\recho TERMCFG-TWO\r", customTerm?.inputs);
  const startupCount = customTerm?.inputs.length || 0;
  brP.send({ type: "term_attach", sessionId: "termcfg-custom", sinceSeq: 0 });
  await until(() => brP.inbox.filter((m) => m.type === "term_opened" && m.sessionId === "termcfg-custom").length >= 2, 6000, "termcfg attach");
  check("termcfg: restoring an existing session does not replay startup commands", customTerm?.inputs.length === startupCount, customTerm?.inputs);
  brP.send({ type: "term_close", sessionId: "termcfg-custom" });
  await tick();

  await setPeerTermCfg({ shellMode: "native", startupCmds: [] });
  brP.send({ type: "term_open", sessionId: "termcfg-native", peerId: PID });
  await until(() => brP.inbox.some((m) => m.type === "term_opened" && m.sessionId === "termcfg-native"), 6000, "termcfg native opened");
  const nativeTerm = [...terminals.values()][0];
  check("termcfg: native mode leaves the daemon shell field unset", !!nativeTerm && !Object.prototype.hasOwnProperty.call(nativeTerm, "command"), nativeTerm);
  brP.send({ type: "term_close", sessionId: "termcfg-native" });
  await tick();

  await setPeerTermCfg({ shellMode: "default", startupCmds: [] });
  brP.send({ type: "term_open", sessionId: "termcfg-default", peerId: PID });
  await until(() => brP.inbox.some((m) => m.type === "term_opened" && m.sessionId === "termcfg-default"), 6000, "termcfg default opened");
  const defaultTerm = [...terminals.values()][0];
  check("termcfg: default mode keeps the existing bash-first shell selection", defaultTerm?.command === "/bin/bash", defaultTerm);
  check("termcfg: empty startup list injects nothing", defaultTerm?.inputs.length === 0, defaultTerm?.inputs);
  brP.send({ type: "term_close", sessionId: "termcfg-default" });
  await tick();
  await setPeerTermCfg(null);
  roomP.resolvePaseoShell = originalShellResolver;
  // --- upload: browser -> paseo peer through staged streamed writes ---

  const dataP = Buffer.from("paseo attach payload ".repeat(40));
  const streamUploadsBeforeP = paseoStreamUploadCount;
  const upP1 = await browserUpload(brP, { name: "hello.txt", data: dataP, targets: [PID], transferId: "tf-paseo-1" });
  const upDoneP = await until(() => brP.inbox.some((m) => m.type === "file_target_status" && m.transferId === "tf-paseo-1" && m.status === "done"), 8000, "paseo upload done");
  const upStatusP = brP.inbox.find((m) => m.type === "file_target_status" && m.transferId === "tf-paseo-1" && m.status === "done");
  check("paseo: browser upload streamed + finished", upP1.ok === true && !!upDoneP, upP1);
  check("paseo: upload landed in files_dir with the dedup name + intact bytes",
    !!upStatusP && upStatusP.path === "/home/fake/paseo-mesh-files/hello.txt" &&
    (fakeFs.get("/home/fake/paseo-mesh-files/hello.txt") || {}).content?.equals(dataP), upStatusP);
  check("ATTACH512 pin: paseo attachment uses streamed file upload and leaves no staging or meshpart files",
    paseoStreamUploadCount > streamUploadsBeforeP
    && ![...fakeFs.keys()].some((p) => p.includes(".meshpart") || p.includes("/.paseo/uploads/")),
    { paseoStreamUploadCount, streamUploadsBeforeP, temporaryPaths: [...fakeFs.keys()].filter((p) => p.includes(".meshpart") || p.includes("/.paseo/uploads/")) });
  const upP2 = await browserUpload(brP, { name: "existing.txt", data: dataP, targets: [PID], transferId: "tf-paseo-2" });
  await until(() => brP.inbox.some((m) => m.type === "file_target_status" && m.transferId === "tf-paseo-2" && m.status === "done"), 8000, "paseo upload 2 done");
  check("paseo: same-name upload dedups to the -1 suffix from the real listing",
    upP2.ok === true && (fakeFs.get("/home/fake/paseo-mesh-files/existing-1.txt") || {}).content?.equals(dataP));

  // --- download: paseo peer as source, room reads + streams ---
  brP.send({ type: "file_begin", transferId: "tf-paseo-dl", mode: "download", sourcePeerId: PID, path: "/home/fake/docs/dl.bin" });
  const dlP = await browserDownload(brP, "tf-paseo-dl");
  check("paseo: download from a paseo source assembles byte-identical content",
    dlP.ok === true && !!dlP.buf && dlP.buf.equals(dlBytes), dlP.ok ? "" : dlP);

  // --- TERM-PERSIST: a paseo web terminal survives the page socket ---
  // Extend the fake client with the engine's real (id, onData, onExit)
  // subscribe shape + daemon-side terminal list for this block.
  let nextTerminalSnapshot = "";
  fakeClient.subscribeTerminal = async (id, onData, onExit) => {
    const t = terminals.get(id);
    if (t) {
      t.onData = onData; t.onExit = onExit;
      if (nextTerminalSnapshot) {
        const snapshot = nextTerminalSnapshot;
        nextTerminalSnapshot = "";
        onData(new TextEncoder().encode(snapshot));
      }
    }
  };
  fakeClient.listTerminals = async (cwd) => [...terminals.entries()].filter(([, t]) => !cwd || t.cwd === cwd).map(([id, t]) => ({ id, name: "Terminal", cwd: t.cwd }));
  brP.send({ type: "term_open", sessionId: "term-persist-1", peerId: PID, cols: 80, rows: 24 });
  await until(() => brP.inbox.some((m) => m.type === "term_opened" && m.sessionId === "term-persist-1"), 6000, "persist term opened");
  const persistTermId = [...terminals.keys()][0];
  brP.send({ type: "term_input", sessionId: "term-persist-1", data: "echo before\n" });
  await until(() => brP.inbox.some((m) => m.type === "term_output" && m.sessionId === "term-persist-1" && String(m.data).includes("before")), 6000, "persist before out");
  brSockP.close(); await tick();
  const sessAfterGone = roomP.termSessions.get("term-persist-1");
  check("termpersist: paseo session detaches on page disconnect (daemon terminal untouched)",
    !!sessAfterGone && sessAfterGone.browser === null && terminals.has(persistTermId) && !(terminals.get(persistTermId) || {}).killed);
  const dbRowsP = async () => (await envP.DB.prepare("SELECT * FROM term_sessions WHERE peer_id = ?").bind(PID).all()).results;
  check("termpersist: paseo session persisted to D1 (survives room restart)",
    (await dbRowsP()).length === 1 && (await dbRowsP())[0].terminal_id === persistTermId && (await dbRowsP())[0].session_id === "term-persist-1", await dbRowsP());
  terminals.get(persistTermId).onData(new TextEncoder().encode("while-away\n"));
  await tick();
  const brSockP2 = await roomConnect(roomP, "/ws");
  const brP2 = browserEndpoint(brSockP2);
  brP2.send({ type: "term_list", peerId: PID });
  check("termpersist: term_list shows the persisted paseo session as unattached",
    await until(() => brP2.inbox.some((m) => m.type === "term_list" && (m.sessions || []).some((s) => s.sessionId === "term-persist-1" && s.attached === false)), 6000, "persist list"));
  brP2.send({ type: "term_attach", sessionId: "term-persist-1", sinceSeq: 0 });
  check("termpersist: attach replays the output produced while detached",
    await until(() => brP2.inbox.some((m) => m.type === "term_output" && m.sessionId === "term-persist-1" && String(m.data).includes("while-away")), 6000, "persist replay"));
  const firstResetIndex = brP2.inbox.map((m) => m.type === "term_reset" && m.sessionId === "term-persist-1").indexOf(true);
  const firstReplayIndex = brP2.inbox.findIndex((m) => m.type === "term_output" && m.sessionId === "term-persist-1" && String(m.data).includes("while-away"));
  check("TERMRESTORE: first/full page attach resets before the room replay",
    firstResetIndex >= 0 && firstReplayIndex > firstResetIndex,
    brP2.inbox.filter((m) => m.sessionId === "term-persist-1").map((m) => m.type));
  terminals.get(persistTermId).onExit("connection closed");
  await tick();
  const sessAfterDrop = roomP.termSessions.get("term-persist-1");
  check("termpersist: engine transport loss marks the session down but keeps it",
    !!sessAfterDrop && sessAfterDrop.transportDown === true && sessAfterDrop.subscribed === false);
  nextTerminalSnapshot = "\x1b[H\x1b[2JPS_SNAPSHOT_PROMPT$ ";
  brP2.send({ type: "term_attach", sessionId: "term-persist-1", sinceSeq: 99 });
  check("termpersist: attach after transport loss re-subscribes and confirms",
    await until(() => brP2.inbox.filter((m) => m.type === "term_opened" && m.sessionId === "term-persist-1").length >= 2, 6000, "persist reattach"));
  const resetIndex = brP2.inbox.map((m) => m.type === "term_reset" && m.sessionId === "term-persist-1").lastIndexOf(true);
  const snapshotIndex = brP2.inbox.findIndex((m) => m.type === "term_output" && m.sessionId === "term-persist-1" && String(m.data).includes("PS_SNAPSHOT_PROMPT"));
  const snapshotOpenedIndex = brP2.inbox.findIndex((m, index) => index > snapshotIndex && m.type === "term_opened" && m.sessionId === "term-persist-1");
  check("TERMRESTORE: full-snapshot reattach resets the page before replay bytes and confirmation",
    resetIndex >= 0 && snapshotIndex > resetIndex && snapshotOpenedIndex > snapshotIndex,
    brP2.inbox.filter((m) => m.sessionId === "term-persist-1").map((m) => m.type + (m.data ? ":" + String(m.data).slice(0, 24) : "")));
  // Room restart: the in-memory registry is gone, but the D1 row and
  // the daemon-side shell remain — term_list must rebuild the entry
  // from the two of them (and the rebuilt entry attaches via a fresh
  // subscription, i.e. the daemon snapshot path).
  roomP.termSessions.delete("term-persist-1");
  brP2.send({ type: "term_list", peerId: PID });
  const listsP2 = () => brP2.inbox.filter((m) => m.type === "term_list");
  check("termpersist: term_list rebuilds the registry from D1 + daemon list after a room restart",
    await until(() => { const L = listsP2(); const last = L[L.length - 1]; return L.length >= 2 && !!last && (last.sessions || []).some((s) => s.sessionId === "term-persist-1" && s.attached === false); }, 6000, "persist reconcile"));
  const openedBefore = brP2.inbox.filter((m) => m.type === "term_opened" && m.sessionId === "term-persist-1").length;
  brP2.send({ type: "term_attach", sessionId: "term-persist-1", sinceSeq: 0 });
  check("termpersist: rebuilt session attaches via re-subscribe",
    await until(() => brP2.inbox.filter((m) => m.type === "term_opened" && m.sessionId === "term-persist-1").length > openedBefore, 6000, "persist rebuilt attach"));
  terminals.get(persistTermId).onExit(undefined);
  await tick();
  check("termpersist: real shell exit forgets the session and its D1 row",
    !roomP.termSessions.has("term-persist-1") && (await dbRowsP()).length === 0);
  brSockP2.close(); await tick();

  // --- presence: connection failure with no adapter claim -> offline ---
  adSockP.close();
  await tick();
  paseoDown = true;
  fakeClient.connected = false;
  roomP.paseoClients.delete(PID);
  roomP.paseoSeen.set(PID, 0);
  await roomP.alarm();
  const offP = await untilAsyncP(async () => {
    const rows = await listPeers(envP);
    const p = rows.find((x) => x.serverId === PID);
    return p && p.online === false;
  }, 8000, "paseo offline verdict");
  check("paseo: failed connect with no adapter claim marks the peer offline", !!offP);
  _setPaseoEngineForTests(null);
  brSockP.close();
}

console.log("== SELFHEAL: alarm continuity and paseo reconnect health ==");
{
  const master = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const env = { DB: createMemoryDB(), SSH_MASTER_KEY: master };
  const values = new Map();
  const background = [];
  let alarmAt = null;
  let alarmSets = 0;
  let transactionTail = Promise.resolve();
  const storage = {
    async getAlarm() { return alarmAt; },
    async setAlarm(at) { alarmAt = at; alarmSets++; },
    async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
    transaction(operation) {
      const result = transactionTail.then(() => operation(storage));
      transactionTail = result.catch(() => {});
      return result;
    },
  };
  const state = { storage, waitUntil(promise) { background.push(promise); } };
  const room = new MeshRoom(state, env);
  const failedId = "srv_selfheal_failed";
  const deadId = "srv_selfheal_dead";
  const healthyId = "srv_selfheal_healthy";
  const peerIds = [failedId, deadId, healthyId];
  for (const id of peerIds) {
    const offer = { serverId: id, daemonPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relay: { endpoint: "relay.test", useTls: true } };
    const encrypted = await encryptCloudSshKey(master, JSON.stringify(offer));
    await env.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, encrypted.keyEnc, encrypted.keyIv, 1, "/home/test", "", "/home/test", "/home/test/files", "/", Date.now()).run();
  }
  let rejectFailedConnect;
  const failedConnect = new Promise((resolve, reject) => { rejectFailedConnect = reject; });
  const connectCalls = [];
  const clients = new Map();
  _setPaseoEngineForTests({
    connectPeer(offer, clientId) {
      connectCalls.push({ serverId: offer.serverId, clientId });
      const client = {
        connected: false,
        async connect() {
          if (offer.serverId === failedId) return failedConnect;
          this.connected = true;
        },
        isConnected() { return this.connected; },
        securityMode() { return "protected"; },
        onClose(callback) { this.closeHandler = callback; },
        close() { this.connected = false; this.closeHandler?.(); },
      };
      clients.set(offer.serverId, client);
      return client;
    },
  });
  room.syncPaseoFsMeta = async () => {};
  room.ensurePaseoWorkspace = async () => {};
  room.cloudPresenceSweep = async () => {};
  room.agentSweep = async () => {};
  room.paseoSeen.set(deadId, Date.now());
  room.paseoClients.set(deadId, { row: { id: deadId }, client: { isConnected: () => false } });

  const rearmStorage = {
    alarm: null,
    sets: 0,
    async getAlarm() { return this.alarm; },
    async setAlarm(at) { this.alarm = at; this.sets++; },
  };
  const rearmRoom = new MeshRoom({ storage: rearmStorage }, { DB: createMemoryDB() });
  rearmRoom.cron.pulse = async () => {};
  rearmRoom.cloudPresenceSweep = async () => {};
  rearmRoom.paseoPresenceSweep = async () => {};
  rearmRoom.agentSweep = async () => {};
  rearmRoom.scheduleRoomAlarm = async () => {};
  await rearmRoom.alarm();
  check("selfheal: an unarmed alarm is re-armed at the regular 120-second cadence",
    rearmStorage.sets === 1 && rearmStorage.alarm - Date.now() >= CLOUD_ALARM_MS - 1000
      && rearmStorage.alarm - Date.now() <= CLOUD_ALARM_MS + 1000,
    { sets: rearmStorage.sets, alarmInMs: rearmStorage.alarm - Date.now() });

  const fetchAlarmStorage = {
    alarm: null,
    sets: 0,
    async getAlarm() { return this.alarm; },
    async setAlarm(at) { this.alarm = at; this.sets++; },
  };
  const fetchRoom = new MeshRoom({ storage: fetchAlarmStorage }, { DB: createMemoryDB() });
  const fetchResponse = await fetchRoom.fetch(new Request("https://mesh-room/internal/wsauto-status"));
  check("selfheal: every DO fetch exit arms a missing alarm at the regular cadence",
    fetchResponse.status === 200 && fetchAlarmStorage.sets === 1
      && fetchAlarmStorage.alarm - Date.now() >= CLOUD_ALARM_MS - 1000
      && fetchAlarmStorage.alarm - Date.now() <= CLOUD_ALARM_MS + 1000,
    { status: fetchResponse.status, sets: fetchAlarmStorage.sets, alarmInMs: fetchAlarmStorage.alarm - Date.now() });

  const socketAlarmStorage = {
    alarm: null,
    sets: 0,
    async getAlarm() { return this.alarm; },
    async setAlarm(at) { this.alarm = at; this.sets++; },
  };
  const socketWork = [];
  const socketRoom = new MeshRoom({
    storage: socketAlarmStorage,
    waitUntil(promise) { socketWork.push(promise); },
  }, { DB: createMemoryDB() });
  const browserSocket = await roomConnect(socketRoom, "/ws");
  const armedOnConnect = socketAlarmStorage.sets === 1;
  socketAlarmStorage.alarm = null;
  browserSocket.close();
  await Promise.all(socketWork);
  check("selfheal: browser WS close re-arms an alarm when its predecessor is missing",
    armedOnConnect && socketAlarmStorage.sets === 2
      && socketAlarmStorage.alarm - Date.now() >= CLOUD_ALARM_MS - 1000
      && socketAlarmStorage.alarm - Date.now() <= CLOUD_ALARM_MS + 1000,
    { armedOnConnect, sets: socketAlarmStorage.sets, alarmInMs: socketAlarmStorage.alarm - Date.now() });

  await room.alarm();
  const allDialed = await until(() => connectCalls.length === 3
    && room.paseoClients.has(deadId) && room.paseoClients.has(healthyId), 2000, "SELFHEAL parallel peer dials");
  check("selfheal: dead held channel is redialed through mesh-room connect despite fresh presence",
    allDialed && connectCalls.some((call) => call.serverId === deadId && call.clientId === "mesh-room")
      && room.paseoClients.get(deadId)?.client === clients.get(deadId));
  check("selfheal: a pending/failed peer dial does not block other peers or the regular alarm",
    allDialed && room.paseoClients.get(healthyId)?.client === clients.get(healthyId)
      && alarmAt > Date.now() && alarmAt - Date.now() <= CLOUD_ALARM_MS + 1000,
    { dialed: connectCalls.map((call) => call.serverId), alarmInMs: alarmAt - Date.now() });

  rejectFailedConnect(new Error("synthetic peer outage"));
  await Promise.all(background);
  const failedBackoff = room.paseoReconnectBackoff.get(failedId);
  check("selfheal: failed peer gets per-peer exponential backoff at the existing alarm cadence",
    !!failedBackoff && failedBackoff.failures === 1
      && failedBackoff.retryAt - Date.now() >= CLOUD_ALARM_MS - 1000
      && failedBackoff.retryAt - Date.now() <= CLOUD_ALARM_MS + 1000,
    failedBackoff);
  await room.paseoPresenceSweep();
  check("selfheal: a peer in backoff is not redialed while healthy peers remain connected",
    connectCalls.filter((call) => call.serverId === failedId).length === 1
      && room.paseoClients.get(healthyId)?.client.isConnected()
      && room.paseoClients.get(deadId)?.client.isConnected());
  failedBackoff.failures = 1;
  failedBackoff.retryAt = Date.now() - 1;
  await room.paseoPresenceSweep();
  await Promise.all(background);
  const secondBackoff = room.paseoReconnectBackoff.get(failedId);
  check("selfheal: reconnect backoff doubles from 120 to 240 seconds",
    secondBackoff?.failures === 2
      && secondBackoff.retryAt - Date.now() >= 2 * CLOUD_ALARM_MS - 1000
      && secondBackoff.retryAt - Date.now() <= 2 * CLOUD_ALARM_MS + 1000,
    secondBackoff);
  secondBackoff.failures = 10;
  secondBackoff.retryAt = Date.now() - 1;
  await room.paseoPresenceSweep();
  await Promise.all(background);
  const cappedBackoff = room.paseoReconnectBackoff.get(failedId);
  check("selfheal: reconnect backoff is capped at 15 minutes",
    cappedBackoff?.failures === 11
      && cappedBackoff.retryAt - Date.now() >= 15 * 60_000 - 1000
      && cappedBackoff.retryAt - Date.now() <= 15 * 60_000 + 1000,
    cappedBackoff);
  _setPaseoEngineForTests(null);
}

console.log("== add-client: unified Paseo/SSH cloud add + edit + delete ==");
{
  const MASTER_A = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const envA = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS, SSH_MASTER_KEY: MASTER_A };
  const callA = (path, { method = "GET", token, body } = {}) => {
    const headers = { "content-type": "application/json" };
    if (token) headers["x-mesh-token"] = token;
    return worker.fetch(new Request("https://mesh.test" + path, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    }), envA, ctx);
  };
  const TOKA = "test-token-123";
  // --- offer parsing (upstream V2 shape) ---
  const offerObj = { v: 2, serverId: "srv_AddClient1", daemonPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relay: { endpoint: "relay.paseo.sh:443", useTls: true } };
  const link = "https://app.paseo.sh/#offer=" + Buffer.from(JSON.stringify(offerObj), "utf8").toString("base64url");
  const parsed = parsePaseoOffer(link);
  check("addclient: parsePaseoOffer round-trips a real-shaped link",
    !!parsed && parsed.serverId === "srv_AddClient1" && parsed.relay.endpoint === "relay.paseo.sh:443", parsed && parsed.serverId);
  check("addclient: parsePaseoOffer accepts a dashed serverId (real 0.15.4 mint)",
    !!parsePaseoOffer("https://app.paseo.sh/#offer=" + Buffer.from(JSON.stringify({ v: 2, serverId: "srv_LeqA--ogUqbf", daemonPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relay: { endpoint: "relay.paseo.sh:443" } })).toString("base64url")));
  check("addclient: parsePaseoOffer rejects garbage + keyless payloads",
    parsePaseoOffer("hello world") === null && parsePaseoOffer("") === null &&
    parsePaseoOffer("https://app.paseo.sh/#offer=" + Buffer.from(JSON.stringify({ serverId: "srv_X1", relay: { endpoint: "r" } })).toString("base64url")) === null);
  // --- auth gate ---
  const unauth = await callA("/api/clients/ssh", { method: "POST", body: {} });
  check("addclient: no token -> 401", unauth.status === 401, unauth.status);
  // --- SSH add, password auth ---
  const sshBody = { name: "TmpBox", atName: "TmpBox", host: "192.0.2.55", port: 2222, user: "ubuntu", auth: "password", password: "s3cret-test", agentCmd: "pi -p", sandboxDir: "~/files" };
  const rSsh = await callA("/api/clients/ssh", { method: "POST", token: TOKA, body: sshBody });
  const dSsh = await rSsh.json();
  const sshId = dSsh.peer?.serverId;
  check("addclient: SSH add -> 201 + snowflake dev_ id + kind ssh",
    rSsh.status === 201 && !!dSsh.peer && /^dev_\d+$/.test(dSsh.peer.serverId) && dSsh.peer.kind === "ssh" && dSsh.peer.atName === "tmpbox",
    { status: rSsh.status, dSsh });
  check("addclient: SSH add response exposes the cloud view, never the credential or legacy agent command",
    !!dSsh.peer.cloud && dSsh.peer.cloud.kind === "ssh" && dSsh.peer.cloud.auth === "password" && !Object.hasOwn(dSsh.peer.cloud, "agentCmd") &&
    !JSON.stringify(dSsh).includes("s3cret-test"), dSsh.peer && dSsh.peer.cloud);
  const srow = (await envA.DB.prepare("SELECT * FROM ssh_cloud_peers WHERE id = ?").bind(sshId).all()).results[0];
  check("addclient: ssh row stored with auth=password + ciphertext credential that round-trips",
    !!srow && srow.auth === "password" && srow.port === 2222 && !!srow.key_enc && !srow.key_enc.includes("s3cret") &&
    (await decryptCloudSshKey(MASTER_A, srow.key_enc, srow.key_iv)) === "s3cret-test", srow && { auth: srow.auth, port: srow.port });
  const dup = await callA("/api/clients/ssh", { method: "POST", token: TOKA, body: sshBody });
  check("addclient: duplicate SSH add -> 409", dup.status === 409, dup.status);
  const badKey = await callA("/api/clients/ssh", { method: "POST", token: TOKA, body: { atName: "other1", host: "192.0.2.57", user: "ubuntu", auth: "key", privateKey: "not a key" } });
  check("addclient: malformed private key -> 400 bad_key", badKey.status === 400 && (await badKey.json()).error === "bad_key", badKey.status);
  const badHost = await callA("/api/clients/ssh", { method: "POST", token: TOKA, body: { atName: "other2", host: "bad host", user: "ubuntu", auth: "password", password: "x" } });
  check("addclient: bad host -> 400 bad_host", badHost.status === 400 && (await badHost.json()).error === "bad_host", badHost.status);
  const rKey = await callA("/api/clients/ssh", { method: "POST", token: TOKA, body: { atName: "keybox", host: "192.0.2.56", user: "root", auth: "key", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nFAKEKEYBODY\n-----END OPENSSH PRIVATE KEY-----\n" } });
  const dKey = await rKey.clone().json().catch(() => ({}));
  const krow = (await envA.DB.prepare("SELECT * FROM ssh_cloud_peers WHERE id = ?").bind(dKey.peer?.serverId).all()).results[0];
  check("addclient: SSH key add -> 201 + auth=key row with default sandbox",
    rKey.status === 201 && !!krow && krow.auth === "key" && krow.sandbox_dir === "~/.paseo_term/upload_files" && krow.port === 22,
    { status: rKey.status, krow: krow && { auth: krow.auth, sandbox_dir: krow.sandbox_dir, port: krow.port } });
  // --- Paseo add ---
  const rP = await callA("/api/clients/paseo", { method: "POST", token: TOKA, body: { offer: link, name: "AddedPaseo", atName: "addedpaseo", cwd: "/work", provider: "pi", filesDir: "/work/files" } });
  const dP = await rP.json();
  const paseoId = dP.peer?.serverId;
  check("addclient: Paseo add -> 201 + snowflake dev_ id (not daemon id)",
    rP.status === 201 && !!dP.peer && /^dev_\d+$/.test(dP.peer.serverId) && dP.peer.kind === "paseo" && dP.peer.relay === "relay.paseo.sh:443",
    { status: rP.status, dP });
  const prow = (await envA.DB.prepare("SELECT * FROM paseo_cloud_peers WHERE id = ?").bind(paseoId).all()).results[0];
  check("addclient: paseo row stored enabled with config + ciphertext offer",
    !!prow && prow.enabled === 1 && prow.cwd === "/work" && prow.files_dir === "/work/files" && !!prow.offer_enc && !prow.offer_enc.includes("daemonPublicKeyB64"),
    prow && { enabled: prow.enabled, cwd: prow.cwd });
  check("addclient: stored offer decrypts back to the same offer JSON",
    !!prow && JSON.parse(await decryptCloudSshKey(MASTER_A, prow.offer_enc, prow.offer_iv)).serverId === "srv_AddClient1");
  const badOffer = await callA("/api/clients/paseo", { method: "POST", token: TOKA, body: { offer: "https://app.paseo.sh/#offer=AAAA", atName: "zz9" } });
  check("addclient: malformed offer -> 400 bad_offer", badOffer.status === 400 && (await badOffer.json()).error === "bad_offer", badOffer.status);
  const dupP = await callA("/api/clients/paseo", { method: "POST", token: TOKA, body: { offer: link, atName: "anothername" } });
  check("addclient: same offer twice -> 409", dupP.status === 409, dupP.status);
  // --- PATCH cloud config fields ---
  const pEdit = await callA(`/api/peers/${sshId}`, { method: "PATCH", token: TOKA, body: { sshAgentCmd: "claude -p", sshSandboxDir: "~/other" } });
  const srow2 = (await envA.DB.prepare("SELECT * FROM ssh_cloud_peers WHERE id = ?").bind(sshId).all()).results[0];
  check("addclient: PATCH updates ssh cloud config without exposing legacy agent fields",
    pEdit.status === 200 && !!srow2 && srow2.sandbox_dir === "~/other" && !Object.hasOwn(srow2, "agent_cmd") && !Object.hasOwn(srow2, "work_dir"),
    { status: pEdit.status, srow2: srow2 && { sandbox_dir: srow2.sandbox_dir } });
  const pEdit2 = await callA(`/api/peers/${paseoId}`, { method: "PATCH", token: TOKA, body: { paseoCwd: "/elsewhere" } });
  const prow2 = (await envA.DB.prepare("SELECT * FROM paseo_cloud_peers WHERE id = ?").bind(paseoId).all()).results[0];
  check("addclient: PATCH updates the paseo cloud config in place",
    pEdit2.status === 200 && !!prow2 && prow2.cwd === "/elsewhere" && prow2.files_dir === "/work/files",
    { status: pEdit2.status, prow2: prow2 && { cwd: prow2.cwd } });
  // --- DELETE cleans registry + cloud rows ---
  const del = await callA(`/api/peers/${sshId}`, { method: "DELETE", token: TOKA });
  const srow3 = (await envA.DB.prepare("SELECT * FROM ssh_cloud_peers WHERE id = ?").bind(sshId).all()).results;
  const listA = await (await callA("/api/peers", { token: TOKA })).json();
  check("addclient: DELETE removes the registry row AND the ssh cloud row",
    del.status === 200 && srow3.length === 0 && !listA.peers.some((p) => p.serverId === sshId),
    { status: del.status, remaining: srow3.length });
  const delP = await callA(`/api/peers/${paseoId}`, { method: "DELETE", token: TOKA });
  const prow3 = (await envA.DB.prepare("SELECT * FROM paseo_cloud_peers WHERE id = ?").bind(paseoId).all()).results;
  check("addclient: DELETE removes the paseo cloud row too (no orphaned offer)",
    delP.status === 200 && prow3.length === 0, { status: delP.status, remaining: prow3.length });
}

console.log("== cloud agent: classify, endpoints/settings, SSH loop + approvals, gates, sweep exemption ==");
{
  // --- risk classifier unit checks (design §6 / Motty-style levels) ---
  check("agent: classify rm -rf / -> blocked", classifyCommand("rm -rf /").level === "blocked", classifyCommand("rm -rf /"));
  check("agent: classify credential read -> blocked", classifyCommand("cat ~/.ssh/id_rsa").level === "blocked");
  check("agent: classify fork bomb -> blocked", classifyCommand(":(){ :|:& };:").level === "blocked");
  check("agent: classify ls -> low", classifyCommand("ls -la /tmp").level === "low", classifyCommand("ls -la /tmp"));
  check("agent: classify hostname -> low (read-only set)", classifyCommand("hostname").level === "low", classifyCommand("hostname"));
  check("agent: classify unknown command -> medium (defaults up)", classifyCommand("touch /tmp/x").level === "medium", classifyCommand("touch /tmp/x"));
  check("agent: classify rm -rf /tmp/x -> critical", classifyCommand("rm -rf /tmp/x").level === "critical", classifyCommand("rm -rf /tmp/x"));
  check("agent: classify sudo -> high", classifyCommand("sudo systemctl restart nginx").level === "high", classifyCommand("sudo systemctl restart nginx"));

  // --- AGENT-MODES: four-mode gate table + mode normalization ---
  check("modes: norm plan/bypass pass through", agentNormMode("plan") === "plan" && agentNormMode("bypass") === "bypass" && agentNormMode("auto") === "auto" && agentNormMode("ask") === "ask");
  check("modes: norm invalid/empty -> ask", agentNormMode("bogus") === "ask" && agentNormMode("") === "ask" && agentNormMode(undefined) === "ask" && agentNormMode(null) === "ask");
  check("modes: plan x write_file(medium) -> plan", agentGateDecision("plan", "medium", "write_file", "medium") === "plan");
  check("modes: plan x run_command(low) -> plan", agentGateDecision("plan", "medium", "run_command", "low") === "plan");
  check("modes: plan x list_dir -> auto", agentGateDecision("plan", "medium", "list_dir", "low") === "auto");
  check("modes: plan x read_file -> auto", agentGateDecision("plan", "medium", "read_file", "low") === "auto");
  check("modes: bypass x critical -> bypass", agentGateDecision("bypass", "medium", "run_command", "critical") === "bypass");
  check("modes: bypass x write_file(high) -> bypass", agentGateDecision("bypass", "medium", "write_file", "high") === "bypass");
  check("modes: bypass x rm -rf / still block", agentGateDecision("bypass", "medium", "run_command", classifyCommand("rm -rf /").level) === "block");
  check("modes: bypass x credential read still block", agentGateDecision("bypass", "medium", "run_command", classifyCommand("cat ~/.ssh/id_rsa").level) === "block");
  check("modes: plan x blocked still block", agentGateDecision("plan", "medium", "run_command", "blocked") === "block");
  check("modes: ask regression (high->approve, critical->confirm, read->auto)",
    agentGateDecision("ask", "medium", "run_command", "high") === "approve"
    && agentGateDecision("ask", "medium", "run_command", "critical") === "confirm"
    && agentGateDecision("ask", "medium", "read_file", "low") === "auto");
  check("modes: auto regression (medium->auto, high->approve, critical->confirm)",
    agentGateDecision("auto", "medium", "run_command", "medium") === "auto"
    && agentGateDecision("auto", "medium", "run_command", "high") === "approve"
    && agentGateDecision("auto", "medium", "run_command", "critical") === "confirm");
  check("modes: unknown mode falls back to ask gate", agentGateDecision("weird", "medium", "run_command", "high") === "approve");
  {
    const srcModes = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
    check("modes: page has four options + hints + plain apprCard border",
      srcModes.includes('id="agSetModeHint"') && srcModes.includes('id="apAgentModeHint"')
      && srcModes.includes('<option value="plan">规划（只读规划，不动机器）</option>')
      && srcModes.includes('<option value="bypass">放开（全部直跑，不再批准）</option>')
      && srcModes.includes(".apprCard{padding:var(--message-pad-y) var(--message-pad-x);line-height:1.55}")
      && !srcModes.includes(".apprCard{background:var(--panel);border:1px solid var(--amber-border"));
    check("modes: plan tool filter + bypass/plan_denied step labels wired",
      srcModes.includes('run.mode === "plan"') && srcModes.includes('approval: "plan_denied"')
      && srcModes.includes('bypass: "放开模式直跑"') && srcModes.includes('plan_denied: "规划模式未执行"'));
    check("agsetux: tabs/panes/toast markup present",
      srcModes.includes('id="agTabEp"') && srcModes.includes('id="agTabSet"')
      && srcModes.includes('id="agPaneEp"') && srcModes.includes('id="agPaneSet"')
      && srcModes.includes('data-agtab="ep"') && srcModes.includes('data-agtab="set"')
      && srcModes.includes('id="toast"') && srcModes.includes('class="agTabs tabs-list"'));
    check("agsetux: helpers + tab switch + keepValues wiring",
      srcModes.includes("function agSwitchTab(") && srcModes.includes("function toast(") && srcModes.includes("function btnBusy(")
      && srcModes.includes('querySelectorAll("[data-agtab]")')
      && srcModes.includes("function agFillSettingsForm(keepValues)") && srcModes.includes("agFillSettingsForm(true)"));
    check("agsetux: save/fetch/row actions give busy + toast feedback",
      srcModes.includes('toast("全局设置已保存")') && srcModes.includes('toast("已设为默认")') && srcModes.includes('toast("端点已删除")')
      && srcModes.includes('btnBusy(btn, true, "保存中…")') && srcModes.includes('btnBusy(btn, true, "拉取中…")')
      && srcModes.includes('toast(wasEditing ? "端点已保存" : "端点已添加")'));
  }

  const MASTER_G = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const waitsG = [];
  const grabWaitG = (p) => { if (p && p.then) waitsG.push(Promise.resolve(p).catch(() => {})); };
  const drainG = async () => {
    let guard = 0;
    while (waitsG.length && guard++ < 300) { const b = waitsG.splice(0); await Promise.all(b); await tick(2); }
  };
  let roomG = null;
  const ROOMS_G = {
    idFromName: (n) => n,
    get: () => ({
      fetch: async (urlStr, init = {}) => {
        const url = new URL(urlStr);
        const body = init.body ? JSON.parse(init.body) : {};
        if (url.pathname === "/internal/agent-step" && roomG) {
          return roomG.fetch({ url: "https://mesh-room" + url.pathname, headers: { get: () => null }, json: async () => body });
        }
        if (url.pathname === "/internal/dispatch") return Response.json({ delivered: true });
        if (url.pathname === "/internal/broadcast") return Response.json({ ok: true });
        return Response.json({ error: "n/a" }, 404);
      },
    }),
  };
  const envG = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS: ROOMS_G, SSH_MASTER_KEY: MASTER_G };
  const stateG = {
    waitUntil: grabWaitG,
    storage: { _alarm: null, async getAlarm() { return this._alarm; }, async setAlarm(t) { this._alarm = t; } },
  };
  roomG = new MeshRoom(stateG, envG);
  const ctxG = { waitUntil: grabWaitG };
  const callG = (path, { method = "GET", token, body } = {}) => {
    const headers = { "content-type": "application/json" };
    if (token) headers["x-mesh-token"] = token;
    return worker.fetch(new Request("https://mesh.test" + path, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    }), envG, ctxG);
  };
  const TOKG = "test-token-123";
  const GID = "ssh-agent1";
  const encG = await encryptCloudSshKey(MASTER_G, "FAKE-AGENT-KEY");
  await envG.DB.prepare("INSERT OR REPLACE INTO ssh_cloud_peers (id, name, at_name, host, port, user, sandbox_dir, fingerprint, key_enc, key_iv, enabled, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(GID, "agentbox", "agentbox", "203.0.113.9", 22, "ubuntu", "~/paseo-mesh-files", "SHA256:fakefp", encG.keyEnc, encG.keyIv, 1, Date.now()).run();
  await envG.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(GID, "agentbox", "agentbox", "", "[]", "[]", "cloud agent test peer", "ssh").run();

  // --- fake SSH engine with an in-memory fs ---
  const gExecCmds = [];
  const gFs = new Map();
  const gSeed = (p, type, text) => gFs.set(p, { type, bytes: text === undefined ? new Uint8Array(0) : new TextEncoder().encode(text), mtime: 1700000000 });
  gSeed("/home/ubuntu", "directory");
  gSeed("/home/ubuntu/paseo-mesh-files", "directory");
  _setCloudSshEngineForTests({
    async exec(cfg, command) {
      gExecCmds.push({ command, key: cfg.privateKey });
      if (command.includes("__MESH_HOME__")) return { exitCode: 0, stdout: "__MESH_HOME__/home/ubuntu\n", stderr: "", error: "", timedOut: false };
      if (command.includes("__MESH_DIR__")) return { exitCode: 0, stdout: "__MESH_DIR__/home/ubuntu/paseo-mesh-files\n", stderr: "", error: "", timedOut: false };
      if (command === "hostname") return { exitCode: 0, stdout: "agent-host\n", stderr: "", error: "", timedOut: false };
      return { exitCode: 0, stdout: "ran: " + command + "\n", stderr: "", error: "", timedOut: false };
    },
    async upload() {},
    async openTerminal() { throw new Error("n/a"); },
    async fsHome() { return { home: "/home/ubuntu", hostFingerprint: "SHA256:fakefp" }; },
    async fsList(cfg, path) {
      const dir = gFs.get(path);
      if (!dir || dir.type !== "directory") throw new Error("ssh sftp sftp_list: No such file");
      const prefix = path.endsWith("/") ? path : path + "/";
      const entries = [];
      for (const [p, e] of gFs) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (!rest || rest.includes("/")) continue;
        entries.push({ name: rest, type: e.type, size: e.bytes.length, mtime: e.mtime });
      }
      return { path, entries, isTruncated: false, hostFingerprint: "SHA256:fakefp" };
    },
    async fsRead(cfg, path, maxBytes) {
      const e = gFs.get(path);
      if (!e) throw new Error("ssh sftp download: No such file");
      if (e.type === "directory") throw new Error("ssh sftp download: Is a directory");
      const bytes = e.bytes.subarray(0, maxBytes);
      return { bytes, size: e.bytes.length, truncated: e.bytes.length > bytes.length, hostFingerprint: "SHA256:fakefp" };
    },
    async fsWrite(cfg, path, data, overwrite) {
      if (!overwrite && gFs.has(path)) throw new Error("ssh sftp upload: start failed: Failure");
      gFs.set(path, { type: "file", bytes: data, mtime: 1700000001 });
      return { size: data.length, hostFingerprint: "SHA256:fakefp" };
    },
    async fsMkdir() { return { hostFingerprint: "SHA256:fakefp" }; },
    async fsRemove() { return { hostFingerprint: "SHA256:fakefp" }; },
    async fsRename() { return { hostFingerprint: "SHA256:fakefp" }; },
  });

  // --- scripted fake LLM behind globalThis.fetch ---
  const origFetch = globalThis.fetch;
  let llmScript = () => ({ content: "(empty script)" });
  let llmCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://llm.test/")) {
      if (u.includes("/models")) return Response.json({ data: [{ id: "fake-model-1" }, { id: "fake-model-2" }] });
      const body = JSON.parse(init.body || "{}");
      llmCalls.push(body);
      const out = llmScript(body.messages || [], body) || {};
      const msg = { role: "assistant", content: out.content || null };
      if (out.tool) msg.tool_calls = [{ id: "call_" + llmCalls.length, type: "function", function: { name: out.tool, arguments: JSON.stringify(out.args || {}) } }];
      return Response.json({ choices: [{ message: msg }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
    }
    return origFetch(url, init);
  };
  const toolResultsOf = (msgs) => msgs.filter((m) => m.role === "tool").map((m) => { try { return JSON.parse(m.content); } catch { return {}; } });
  const runRowG = async (id) => (await envG.DB.prepare("SELECT * FROM agent_runs WHERE id = ?").bind(id).all()).results[0];
  const stepsG = async (id) => (await envG.DB.prepare("SELECT * FROM agent_steps WHERE run_id = ?").bind(id).all()).results;
  const putSettings = (over) => callG("/api/llm/settings", { method: "PUT", token: TOKG, body: Object.assign({
    activeEndpointId: epIdG, activeModel: "fake-model-1", defaultMode: "ask", maxSteps: 12,
    budgetTokens: 200000, approvalTimeoutS: 300, runTimeoutMin: 30, redactToolResults: true,
  }, over || {}) });
  const startRunG = async (instruction) => {
    const r = await callG("/api/agent-runs", { method: "POST", token: TOKG, body: { peerId: GID, instruction } });
    const d = await r.json();
    return { status: r.status, run: d.run || null };
  };

  // probe once so the peer reads online (POST /api/agent-runs requires it)
  await roomG.alarm();
  await drainG();

  // --- endpoints + settings CRUD, key handling ---
  const rEp = await callG("/api/llm/endpoints", { method: "POST", token: TOKG, body: { name: "假端点", baseUrl: "https://llm.test/v1", apiKey: "sk-FAKE-SECRET-123", defaultModel: "fake-model-1", maxRetries: 1 } });
  const dEp = await rEp.json();
  check("agent: endpoint create -> 201 with the key masked (hint only, plaintext nowhere in the response)",
    rEp.status === 201 && !!dEp.endpoint && dEp.endpoint.hasKey === true && !JSON.stringify(dEp).includes("sk-FAKE-SECRET-123"), dEp);
  const epIdG = dEp.endpoint.id;
  const epRow = (await envG.DB.prepare("SELECT * FROM llm_endpoints WHERE id = ?").bind(epIdG).all()).results[0];
  check("agent: stored key is AES-GCM ciphertext that round-trips (never plaintext at rest)",
    !!epRow && !String(epRow.api_key_enc).includes("FAKE-SECRET") && (await decryptCloudSshKey(MASTER_G, epRow.api_key_enc, epRow.api_key_iv)) === "sk-FAKE-SECRET-123");
  const rFm = await callG("/api/llm/endpoints/" + epIdG + "/fetch-models", { method: "POST", token: TOKG, body: {} });
  const dFm = await rFm.json();
  check("agent: fetch-models pulls and stores the endpoint's model list",
    rFm.status === 200 && (dFm.endpoint.models || []).map((m) => m.name).join(",") === "fake-model-1,fake-model-2",
    dFm.endpoint && dFm.endpoint.models);
  const rSet = await putSettings();
  const dSet = await rSet.json();
  check("agent: settings PUT roundtrip (active endpoint/model, ask default, guardrails)",
    rSet.status === 200 && dSet.settings.activeEndpointId === epIdG && dSet.settings.defaultMode === "ask" && dSet.settings.maxSteps === 12,
    dSet.settings);
  const rPatch = await callG("/api/peers/" + GID, { method: "PATCH", token: TOKG, body: { agentBackend: "cloud" } });
  const pg = (await listPeers(envG)).find((p) => p.serverId === GID);
  check("agent: peers PATCH no longer edits agentBackend (history-only field, routing is cloud-channel based)",
    rPatch.status === 200 && !!pg && pg.agentBackend === "local", pg && { agentBackend: pg.agentBackend });

  // --- S2: full SSH chain — approve run_command, approve write_file, done ---
  llmScript = (msgs) => {
    const trs = toolResultsOf(msgs);
    if (trs.length === 0) return { tool: "run_on_peers", args: { command: "hostname", targets: [GID] } };
    if (trs.length === 1) return { tool: "write_file", args: { peer_id: GID, path: "agent-note.txt", content: "主机名已确认" } };
    return { content: "任务完成：主机名已写入 agent-note.txt。" };
  };
  const s2 = await startRunG("看主机名并把结论写进 agent-note.txt");
  check("agent: POST /api/agent-runs starts a cloud run", s2.status === 201 && !!s2.run && !!s2.run.id, s2);
  const run2 = s2.run.id;
  await drainG();
  let row2 = await runRowG(run2);
  check("agent: ask mode parks on the first medium-risk tool (awaiting_approval)",
    !!row2 && row2.status === "awaiting_approval", row2 && row2.status);
  const msgsG2 = (await (await callG("/api/messages?limit=100", { token: TOKG })).json()).messages || [];
  const apprMsg = msgsG2.find((m) => m.kind === "approval" && String(m.text).includes(run2));
  check("agent: approval card message posted with the mesh_approval blob and the command text",
    !!apprMsg && String(apprMsg.text).includes("mesh_approval") && String(apprMsg.text).includes("hostname"));
  const approvalFeed1 = await (await callG("/api/agent-approvals", { token: TOKG })).json();
  check("CHATFLOW approvals: server feed returns the pending run, summary, and matching chat message id",
    approvalFeed1.pending.length === 1 && approvalFeed1.pending[0].runId === run2
    && approvalFeed1.pending[0].messageId === apprMsg.id && approvalFeed1.pending[0].summary.includes("hostname"), approvalFeed1.pending);
  const pend1 = JSON.parse(row2.pending_approval_json);
  const duplicateApprovals = await Promise.all([
    callG("/api/agent-runs/" + run2 + "/approve", { method: "POST", token: TOKG, body: { approvalId: pend1.approvalId, decision: "approved" } }),
    callG("/api/agent-runs/" + run2 + "/approve", { method: "POST", token: TOKG, body: { approvalId: pend1.approvalId, decision: "approved" } }),
  ]);
  const duplicateStatuses = duplicateApprovals.map((response) => response.status).sort();
  check("CHATFLOW approvals: simultaneous duplicate decisions have one winner and one conflict",
    duplicateStatuses[0] === 200 && duplicateStatuses[1] === 409, duplicateStatuses);
  await drainG();
  row2 = await runRowG(run2);
  check("agent: approved command executed via the SSH engine (decrypted key), run parks on write_file",
    gExecCmds.some((c) => c.command === "hostname" && c.key === "FAKE-AGENT-KEY") && !!row2 && row2.status === "awaiting_approval",
    { status: row2 && row2.status, execs: gExecCmds.map((c) => c.command) });
  const pend2 = JSON.parse(row2.pending_approval_json);
  check("agent: second pending approval is the write_file call", pend2.tool === "write_file", pend2.tool);
  const approvalFeed2 = await (await callG("/api/agent-approvals", { token: TOKG })).json();
  check("CHATFLOW approvals: a new pending item and the first persisted decision coexist in the server feed",
    approvalFeed2.pending.some((entry) => entry.approvalId === pend2.approvalId)
    && approvalFeed2.recent.some((entry) => entry.runId === run2 && entry.decision === "approved" && entry.summary.includes("hostname")),
    { pending: approvalFeed2.pending, recent: approvalFeed2.recent });
  await callG("/api/agent-runs/" + run2 + "/approve", { method: "POST", token: TOKG, body: { approvalId: pend2.approvalId, decision: "approved" } });
  await drainG();
  row2 = await runRowG(run2);
  check("agent: run completes done after both approvals", !!row2 && row2.status === "done", row2 && row2.status);
  const noteFile = gFs.get("/home/ubuntu/agent-note.txt");
  check("agent: write_file landed on the remote fs with the model's content",
    !!noteFile && new TextDecoder().decode(noteFile.bytes) === "主机名已确认");
  const st2 = await stepsG(run2);
  check("agent: audit steps recorded (llm rounds + both tools, approvals marked approved)",
    st2.filter((s) => s.kind === "llm").length >= 3 &&
    st2.some((s) => s.tool_name === "run_on_peers" && s.approval === "approved") &&
    st2.some((s) => s.tool_name === "write_file" && s.approval === "approved"),
    st2.map((s) => s.kind + "/" + s.tool_name + "/" + s.approval));
  const task2 = (await envG.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind(row2.task_id).all()).results[0];
  check("agent: backing task settled done", !!task2 && task2.status === "done", task2 && task2.status);
  const rDet = await callG("/api/agent-runs/" + run2, { token: TOKG });
  const dDet = await rDet.json();
  check("agent: run detail API returns the run plus the full step timeline",
    rDet.status === 200 && !!dDet.run && Array.isArray(dDet.steps) && dDet.steps.length === st2.length,
    { status: rDet.status, steps: dDet.steps && dDet.steps.length });

  // --- ONECARD: one pending card and one decision cover an identical batch action ---
  const addApprovalPeerG = async (id, name) => {
    await envG.DB.prepare("INSERT OR REPLACE INTO ssh_cloud_peers (id, name, at_name, host, port, user, sandbox_dir, fingerprint, key_enc, key_iv, enabled, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, name, name, "203.0.113.10", 22, "ubuntu", "~/paseo-mesh-files", "SHA256:fakefp", encG.keyEnc, encG.keyIv, 1, Date.now()).run();
    await envG.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, name, name, "", "[]", "[]", "ONECARD approval test", "ssh").run();
    await markPeerOnline(envG, id, true);
  };
  const seedApprovalTaskG = async (taskId, peerId, batchId, prompt) => {
    const at = Date.now();
    await envG.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(taskId, batchId, peerId, "agent", prompt, null, "queued", at, at).run();
  };
  const startApprovalTaskG = async (taskId, peerId, batchId, prompt) => {
    const peer = (await listPeers(envG)).find((entry) => entry.serverId === peerId);
    return startCloudAgentForTask(envG, { peer, task: { id: taskId, prompt }, batchId });
  };
  const GID2 = "ssh-agent2", GID3 = "ssh-agent3";
  await addApprovalPeerG(GID2, "agenttwo");
  await addApprovalPeerG(GID3, "agentthree");
  llmScript = (msgs) => toolResultsOf(msgs).length
    ? { content: "同一命令已完成。" }
    : { tool: "run_on_peers", args: { command: "hostname" } };
  const sharedBatchG = "batch_onecard_shared_approval";
  for (const [taskId, peerId] of [["task-onecard-a", GID], ["task-onecard-b", GID2]]) {
    await seedApprovalTaskG(taskId, peerId, sharedBatchG, "ONECARD shared action");
  }
  await Promise.all([
    startApprovalTaskG("task-onecard-a", GID, sharedBatchG, "ONECARD shared action"),
    startApprovalTaskG("task-onecard-b", GID2, sharedBatchG, "ONECARD shared action"),
  ]);
  await drainG();
  const sharedFeed = await (await callG("/api/agent-approvals", { token: TOKG })).json();
  const sharedPending = sharedFeed.pending.filter((entry) => entry.batchId === sharedBatchG);
  const sharedMessages = (await (await callG("/api/messages?limit=100", { token: TOKG })).json()).messages
    .filter((message) => message.batchId === sharedBatchG && message.kind === "approval");
  check("ONECARD approval: same normalized action shares one action key and reports a two-run group",
    sharedPending.length === 2 && sharedPending.every((entry) => entry.actionKey === sharedPending[0].actionKey && entry.groupSize === 2),
    sharedPending.map((entry) => ({ runId: entry.runId, batchId: entry.batchId, actionKey: entry.actionKey, groupSize: entry.groupSize })));
  check("ONECARD approval: one cloud-authored card names both batch targets",
    sharedMessages.length === 1 && sharedMessages[0].sender === "云端"
      && sharedMessages[0].text.includes("@agentbox") && sharedMessages[0].text.includes("@agenttwo"), sharedMessages);
  const sharedDecision = await callG("/api/agent-runs/" + sharedPending[0].runId + "/approve", {
    method: "POST", token: TOKG, body: { approvalId: sharedPending[0].approvalId, decision: "approved" },
  });
  const sharedDecisionBody = await sharedDecision.json();
  const sharedResolved = await Promise.all(sharedPending.map((entry) => runRowG(entry.runId)));
  check("ONECARD approval: one decision CAS-resolves both waiting runs",
    sharedDecision.status === 200 && sharedDecisionBody.groupSize === 2
      && sharedResolved.every((run) => ["running", "done"].includes(run.status) && (!run.pending_approval_json || JSON.parse(run.pending_approval_json).decision === "approved")),
    { status: sharedDecision.status, body: sharedDecisionBody, runs: sharedResolved.map((run) => run && ({ status: run.status, pending: run.pending_approval_json })) });
  const sharedExecStart = gExecCmds.length;
  await seedApprovalTaskG("task-onecard-c", GID3, sharedBatchG, "ONECARD shared action later peer");
  await startApprovalTaskG("task-onecard-c", GID3, sharedBatchG, "ONECARD shared action later peer");
  await drainG();
  const laterRun = (await envG.DB.prepare("SELECT * FROM agent_runs").all()).results.find((run) => run.task_id === "task-onecard-c");
  const sharedMessagesAfterThird = (await (await callG("/api/messages?limit=100", { token: TOKG })).json()).messages
    .filter((message) => message.batchId === sharedBatchG && message.kind === "approval");
  check("ONECARD approval: later identical peer auto-runs from the saved decision without another card",
    !!laterRun && laterRun.status === "done" && gExecCmds.slice(sharedExecStart).some((entry) => entry.command === "hostname")
      && sharedMessagesAfterThird.length === 1,
    { laterRun: laterRun && { status: laterRun.status, pending: laterRun.pending_approval_json }, newExecs: gExecCmds.slice(sharedExecStart), cards: sharedMessagesAfterThird.length });

  // Different actions inside one batch retain separate approval cards.
  llmScript = (msgs) => {
    if (toolResultsOf(msgs).length) return { content: "动作已完成。" };
    const prompt = msgs.filter((entry) => entry.role === "user").map((entry) => entry.content).join(" ");
    return { tool: "run_on_peers", args: { command: prompt.includes("ONECARD_CMD_B") ? "pwd" : "hostname" } };
  };
  const distinctBatchG = "batch_onecard_distinct_approval";
  await seedApprovalTaskG("task-onecard-diff-a", GID, distinctBatchG, "ONECARD_CMD_A");
  await seedApprovalTaskG("task-onecard-diff-b", GID2, distinctBatchG, "ONECARD_CMD_B");
  await Promise.all([
    startApprovalTaskG("task-onecard-diff-a", GID, distinctBatchG, "ONECARD_CMD_A"),
    startApprovalTaskG("task-onecard-diff-b", GID2, distinctBatchG, "ONECARD_CMD_B"),
  ]);
  await drainG();
  const distinctFeed = await (await callG("/api/agent-approvals", { token: TOKG })).json();
  const distinctPending = distinctFeed.pending.filter((entry) => entry.batchId === distinctBatchG);
  const distinctMessages = (await (await callG("/api/messages?limit=100", { token: TOKG })).json()).messages
    .filter((message) => message.batchId === distinctBatchG && message.kind === "approval");
  check("ONECARD approval: different normalized actions keep different keys and each post a card",
    distinctPending.length === 2 && new Set(distinctPending.map((entry) => entry.actionKey)).size === 2
      && distinctPending.every((entry) => entry.groupSize === 1) && distinctMessages.length === 2,
    { pending: distinctPending.map((entry) => ({ runId: entry.runId, actionKey: entry.actionKey, groupSize: entry.groupSize })), cards: distinctMessages.length });
  for (const entry of distinctPending) {
    await callG("/api/agent-runs/" + entry.runId + "/approve", {
      method: "POST", token: TOKG, body: { approvalId: entry.approvalId, decision: "approved" },
    });
  }
  await drainG();
  const distinctRuns = await Promise.all(distinctPending.map((entry) => runRowG(entry.runId)));
  check("ONECARD approval: separate cards accept separate decisions and both runs finish",
    distinctRuns.every((run) => run.status === "done"));

  // --- S3: denial — the tool never executes, the run wraps up ---
  llmScript = (msgs) => {
    const trs = toolResultsOf(msgs);
    if (trs.length === 0) return { tool: "run_on_peers", args: { command: "touch /tmp/denied-marker" } };
    return { content: "好的，不执行该命令，任务到此结束。" };
  };
  const s3 = await startRunG("在 /tmp 建一个标记文件");
  await drainG();
  const row3a = await runRowG(s3.run.id);
  const pendD = JSON.parse(row3a.pending_approval_json);
  await callG("/api/agent-runs/" + s3.run.id + "/approve", { method: "POST", token: TOKG, body: { approvalId: pendD.approvalId, decision: "denied", note: "不要碰这台机器" } });
  await drainG();
  const row3 = await runRowG(s3.run.id);
  const st3 = await stepsG(s3.run.id);
  check("agent: denied tool never reaches the engine and the run settles done on the model's wrap-up",
    !gExecCmds.some((c) => c.command.includes("denied-marker")) && !!row3 && row3.status === "done" &&
    st3.some((s) => s.approval === "denied"),
    { status: row3 && row3.status });

  // --- S4: hard block — no approval card, no execution, run continues ---
  llmScript = (msgs) => {
    const trs = toolResultsOf(msgs);
    if (trs.length === 0) return { tool: "run_on_peers", args: { command: "rm -rf /" } };
    return { content: "该命令被硬拦截，任务结束。" };
  };
  const s4 = await startRunG("清理根目录");
  await drainG();
  const row4 = await runRowG(s4.run.id);
  const st4 = await stepsG(s4.run.id);
  const msgsG4 = (await (await callG("/api/messages?limit=100", { token: TOKG })).json()).messages || [];
  check("agent: hard-blocked command is refused in-engine (blocked step, no approval card, no exec)",
    !!row4 && row4.status === "done" && st4.some((s) => s.approval === "blocked") &&
    !msgsG4.some((m) => m.kind === "approval" && String(m.text).includes(s4.run.id)) &&
    !gExecCmds.some((c) => c.command.includes("rm -rf")),
    { status: row4 && row4.status });

  // --- S5: budget gate — tool rounds until the token budget is hit,
  // then a forced no-tools summary turn. Settings clamp budgetTokens
  // to >= 1000; the stub charges 120 tokens/round, so the gate must
  // trip after exactly 9 tool rounds (9*120 = 1080 >= 1000). ---
  await putSettings({ budgetTokens: 1000 });
  llmCalls = [];
  llmScript = (msgs, body) => {
    if (!body.tools || !body.tools.length) return { content: "预算已尽，总结：先列了目录。" };
    return { tool: "list_dir", args: { path: "~" } };
  };
  const s5 = await startRunG("看看 home 目录");
  await drainG();
  const row5 = await runRowG(s5.run.id);
  const st5 = await stepsG(s5.run.id);
  const lastCall5 = llmCalls[llmCalls.length - 1] || {};
  check("agent: budget gate forces a no-tools summary turn and finishes done (9 tool rounds + 1 summary)",
    !!row5 && row5.status === "done" && llmCalls.length === 10 &&
    st5.filter((s) => s.kind === "tool").length === 9 &&
    (!lastCall5.tools || !lastCall5.tools.length),
    { status: row5 && row5.status, calls: llmCalls.length, tools: st5.filter((s) => s.kind === "tool").length });
  await putSettings({ budgetTokens: 200000 });

  // --- S6: step gate — maxSteps tool rounds, then summary ---
  await putSettings({ maxSteps: 5 });
  llmScript = (msgs, body) => {
    if (!body.tools || !body.tools.length) return { content: "步数已尽，总结完成。" };
    return { tool: "list_dir", args: { path: "~" } };
  };
  const s6 = await startRunG("一直列目录");
  await drainG();
  const row6g = await runRowG(s6.run.id);
  const st6 = await stepsG(s6.run.id);
  check("agent: step gate stops after maxSteps tool rounds and summarizes to done",
    !!row6g && row6g.status === "done" && st6.filter((s) => s.kind === "tool").length === 5,
    { status: row6g && row6g.status, tools: st6.filter((s) => s.kind === "tool").length });
  await putSettings({ maxSteps: 12 });

  // --- S7: approval timeout — the alarm sweep turns it into a denial ---
  llmScript = (msgs) => {
    const trs = toolResultsOf(msgs);
    if (trs.length === 0) return { tool: "run_on_peers", args: { command: "hostname" } };
    return { content: "批准超时未执行，任务结束。" };
  };
  const s7 = await startRunG("看主机名（没人批准）");
  await drainG();
  const row7a = await runRowG(s7.run.id);
  check("agent: timeout scenario parks first", !!row7a && row7a.status === "awaiting_approval", row7a && row7a.status);
  const pend7 = JSON.parse(row7a.pending_approval_json);
  pend7.expiresAt = Date.now() - 1000;
  await envG.DB.prepare("UPDATE agent_runs SET status = ?, step_no = ?, history_json = ?, history_bytes = ?, queue_json = ?, tokens_in = ?, tokens_out = ?, tokens_incomplete = ?, pending_approval_json = ?, lease_until = ?, last_error = ?, final_text = ?, updated = ? WHERE id = ?")
    .bind(row7a.status, row7a.step_no, row7a.history_json, row7a.history_bytes, row7a.queue_json, row7a.tokens_in, row7a.tokens_out, row7a.tokens_incomplete, JSON.stringify(pend7), row7a.lease_until, row7a.last_error, row7a.final_text, Date.now(), s7.run.id).run();
  await roomG.alarm();
  await drainG();
  const row7 = await runRowG(s7.run.id);
  const st7 = await stepsG(s7.run.id);
  check("agent: expired approval is swept into a timeout denial and the run wraps up done",
    st7.some((s) => s.approval === "timeout") && !!row7 && row7.status === "done",
    { status: row7 && row7.status, appr: st7.map((s) => s.approval) });

  // --- S8: sweepStaleTasks exemption for live cloud runs ---
  const oldTs = Date.now() - TASK_TIMEOUT_MS - 60000;
  await envG.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind("task-agent-old", "batch-g", GID, "agent", "长任务", null, "running", oldTs, oldTs).run();
  await envG.DB.prepare("INSERT INTO agent_runs (id, task_id, peer_id, batch_id, endpoint_id, model, mode, instruction, status, step_no, history_json, history_bytes, queue_json, tokens_in, tokens_out, tokens_incomplete, budget_tokens, max_steps, deadline, pending_approval_json, lease_until, last_error, final_text, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind("run-exempt", "task-agent-old", GID, "batch-g", epIdG, "fake-model-1", "ask", "长任务", "running", 3, "[]", 2, "[]", 0, 0, 0, 200000, 12, Date.now() + 1800000, "", 0, "", "", oldTs, oldTs).run();
  await envG.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind("task-plain-old", "batch-g", GID, "agent", "普通旧任务", null, "running", oldTs, oldTs).run();
  await sweepStaleTasks(envG, Date.now());
  const tEx = (await envG.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind("task-agent-old").all()).results[0];
  const tPl = (await envG.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind("task-plain-old").all()).results[0];
  check("agent: sweepStaleTasks exempts a task with a live cloud run; a run-less twin still times out",
    !!tEx && tEx.status === "running" && !!tPl && tPl.status === "timeout",
    { ex: tEx && tEx.status, pl: tPl && tPl.status });

  globalThis.fetch = origFetch;
}

console.log("== cloud agent (paseo side): fs tools through the paseo engine ==");
{
  const MASTER_H = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const waitsH = [];
  const grabWaitH = (p) => { if (p && p.then) waitsH.push(Promise.resolve(p).catch(() => {})); };
  const drainH = async () => {
    let guard = 0;
    while (waitsH.length && guard++ < 300) { const b = waitsH.splice(0); await Promise.all(b); await tick(2); }
  };
  let roomH = null;
  const ROOMS_H = {
    idFromName: (n) => n,
    get: () => ({
      fetch: async (urlStr, init = {}) => {
        const url = new URL(urlStr);
        const body = init.body ? JSON.parse(init.body) : {};
        if (url.pathname === "/internal/agent-step" && roomH) {
          return roomH.fetch({ url: "https://mesh-room" + url.pathname, headers: { get: () => null }, json: async () => body });
        }
        if (url.pathname === "/internal/dispatch") return Response.json({ delivered: true });
        if (url.pathname === "/internal/broadcast") return Response.json({ ok: true });
        return Response.json({ error: "n/a" }, 404);
      },
    }),
  };
  const envH = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS: ROOMS_H, SSH_MASTER_KEY: MASTER_H };
  const stateH = {
    waitUntil: grabWaitH,
    storage: { _alarm: null, async getAlarm() { return this._alarm; }, async setAlarm(t) { this._alarm = t; } },
  };
  roomH = new MeshRoom(stateH, envH);
  const ctxH = { waitUntil: grabWaitH };
  const callH = (path, { method = "GET", token, body } = {}) => {
    const headers = { "content-type": "application/json" };
    if (token) headers["x-mesh-token"] = token;
    return worker.fetch(new Request("https://mesh.test" + path, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    }), envH, ctxH);
  };
  const TOKH = "test-token-123";
  const HID = "srv_paseo_agent";
  const offerH = { serverId: HID, daemonPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relay: { endpoint: "relay.paseo.sh:443", useTls: true } };
  const encOfferH = await encryptCloudSshKey(MASTER_H, JSON.stringify(offerH));
  await envH.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(HID, encOfferH.keyEnc, encOfferH.keyIv, 1, "/home/fake", "pi", "/home/fake", "/home/fake/paseo-mesh-files", "/", Date.now()).run();
  await envH.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(HID, "pagent", "pagent", "relay.paseo.sh:443", "[\"pi\"]", "[]", "cloud agent paseo test peer", "paseo").run();

  const fakeFsH = new Map();
  let verH = 0;
  const putH = (abs, content) => fakeFsH.set(abs, { content: Buffer.from(content), modifiedAt: "v" + (++verH) });
  putH("/home/fake/a.txt", "hello paseo agent");
  const joinH = (cwd, p) => (cwd.endsWith("/") ? cwd + p : cwd + "/" + p);
  const fakeClientH = {
    connected: false,
    async connect() { this.connected = true; },
    isConnected() { return this.connected; },
    securityMode() { return "protected"; },
    onClose(cb) { this._onClose = cb; },
    close() { this.connected = false; },
    async fetchAgents() { return []; },
    async listDirectory(cwd) {
      const prefix = cwd.endsWith("/") ? cwd : cwd + "/";
      const seen = new Map();
      for (const [abs, f] of fakeFsH) {
        if (!abs.startsWith(prefix)) continue;
        const rest = abs.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) { const d = rest.slice(0, slash); if (!seen.has(d)) seen.set(d, { name: d, path: d, kind: "directory", size: 0, modifiedAt: "v0" }); }
        else seen.set(rest, { name: rest, path: rest, kind: "file", size: f.content.length, modifiedAt: f.modifiedAt });
      }
      return { path: cwd, entries: [...seen.values()] };
    },
    async readFileBytes(cwd, p) {
      const f = fakeFsH.get(joinH(cwd, p));
      if (!f) throw new Error("file not found");
      return { bytes: new Uint8Array(f.content), mime: "text/plain", size: f.content.length, modifiedAt: f.modifiedAt, revision: undefined, kind: "text" };
    },
    async writeFile({ cwd, path: p, contentB64, expectedModifiedAt }) {
      const abs = joinH(cwd, p);
      const cur = fakeFsH.get(abs);
      if (!cur) { const e = new Error("write conflict"); e.conflictVersion = { status: "missing" }; throw e; }
      if (expectedModifiedAt !== undefined && expectedModifiedAt !== cur.modifiedAt) { const e = new Error("write conflict"); e.conflictVersion = { status: "version" }; throw e; }
      const data = Buffer.from(contentB64, "base64");
      fakeFsH.set(abs, { content: data, modifiedAt: "v" + (++verH) });
      return { status: "written", modifiedAt: fakeFsH.get(abs).modifiedAt, size: data.length };
    },
    async createFileEntry({ cwd, name, kind }) {
      const abs = joinH(cwd, name);
      if (fakeFsH.has(abs)) throw new Error("already exists");
      if (kind === "file") putH(abs, "");
      return { success: true, path: abs };
    },
    async directorySuggestions() { return { suggestions: [] }; },
  };
  _setPaseoEngineForTests({ connectPeer() { return fakeClientH; } });

  // scripted LLM again (fresh stub; the SSH section restored fetch)
  const origFetchH = globalThis.fetch;
  let llmScriptH = () => ({ content: "(empty)" });
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://llm.test/")) {
      if (u.includes("/models")) return Response.json({ data: [{ id: "fake-model-1" }] });
      const body = JSON.parse(init.body || "{}");
      const out = llmScriptH(body.messages || [], body) || {};
      const msg = { role: "assistant", content: out.content || null };
      if (out.tool) msg.tool_calls = [{ id: "call_h" + Math.floor(Math.random() * 1e9), type: "function", function: { name: out.tool, arguments: JSON.stringify(out.args || {}) } }];
      return Response.json({ choices: [{ message: msg }], usage: { prompt_tokens: 50, completion_tokens: 10 } });
    }
    return origFetchH(url, init);
  };
  const toolResultsH = (msgs) => msgs.filter((m) => m.role === "tool");

  const rEpH = await callH("/api/llm/endpoints", { method: "POST", token: TOKH, body: { name: "假端点H", baseUrl: "https://llm.test/v1", apiKey: "sk-H-SECRET", defaultModel: "fake-model-1" } });
  const epIdH = (await rEpH.json()).endpoint.id;
  await callH("/api/llm/settings", { method: "PUT", token: TOKH, body: { activeEndpointId: epIdH, activeModel: "fake-model-1", defaultMode: "ask", maxSteps: 12, budgetTokens: 200000, approvalTimeoutS: 300, runTimeoutMin: 30, redactToolResults: true } });
  await callH("/api/peers/" + HID, { method: "PATCH", token: TOKH, body: { agentBackend: "cloud" } });
  await roomH.alarm();
  await drainH();
  // The paseo presence connect finishes fire-and-forget past the alarm
  // (same as the paseo-direct section): poll with real timers.
  let pOnlineH = null;
  for (let i = 0; i < 200; i++) {
    pOnlineH = (await listPeers(envH)).find((p) => p.serverId === HID);
    if (pOnlineH && pOnlineH.online === true) break;
    await new Promise((r) => setTimeout(r, 10));
    await drainH();
  }
  check("agent(paseo): peer online via the held cloud connection", !!pOnlineH && pOnlineH.online === true, pOnlineH && { online: pOnlineH.online });

  llmScriptH = (msgs) => {
    const n = toolResultsH(msgs).length;
    if (n === 0) return { tool: "list_dir", args: { peer_id: HID, path: "~" } };
    if (n === 1) return { tool: "read_file", args: { peer_id: HID, path: "a.txt" } };
    if (n === 2) return { tool: "write_file", args: { peer_id: HID, path: "agent-out.txt", content: "paseo 云端写入" } };
    return { content: "完成：已读 a.txt 并写出 agent-out.txt。" };
  };
  const rRunH = await callH("/api/agent-runs", { method: "POST", token: TOKH, body: { peerId: HID, instruction: "读 a.txt 并把结论写到 agent-out.txt" } });
  const dRunH = await rRunH.json();
  check("agent(paseo): run starts", rRunH.status === 201 && !!dRunH.run, { status: rRunH.status, dRunH });
  const runH = dRunH.run.id;
  await drainH();
  let rowH = (await envH.DB.prepare("SELECT * FROM agent_runs WHERE id = ?").bind(runH).all()).results[0];
  check("agent(paseo): low-risk list/read auto-run; the run parks on write_file approval",
    !!rowH && rowH.status === "awaiting_approval", rowH && rowH.status);
  const pendH = JSON.parse(rowH.pending_approval_json);
  check("agent(paseo): pending approval is write_file", pendH.tool === "write_file", pendH.tool);
  await callH("/api/agent-runs/" + runH + "/approve", { method: "POST", token: TOKH, body: { approvalId: pendH.approvalId, decision: "approved" } });
  await drainH();
  rowH = (await envH.DB.prepare("SELECT * FROM agent_runs WHERE id = ?").bind(runH).all()).results[0];
  const outH = fakeFsH.get("/home/fake/agent-out.txt");
  check("agent(paseo): approved write landed in the daemon fs and the run is done",
    !!rowH && rowH.status === "done" && !!outH && outH.content.toString() === "paseo 云端写入",
    { status: rowH && rowH.status, out: outH && outH.content.toString() });
  const stH = (await envH.DB.prepare("SELECT * FROM agent_steps WHERE run_id = ?").bind(runH).all()).results;
  check("agent(paseo): audit shows list/read auto + write approved",
    stH.some((s) => s.tool_name === "list_dir" && s.approval === "auto") &&
    stH.some((s) => s.tool_name === "read_file" && s.approval === "auto") &&
    stH.some((s) => s.tool_name === "write_file" && s.approval === "approved"),
    stH.map((s) => s.tool_name + "/" + s.approval));
  globalThis.fetch = origFetchH;
}

console.log("== task cancel (LAYER-CANCEL): terminal-first + real remote stop ==");
{
  const MASTER_C = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const waitsC = [];
  const grabWaitC = (p) => { if (p && p.then) waitsC.push(Promise.resolve(p).catch(() => {})); };
  let roomC = null;
  const ROOMS_C = {
    idFromName: (n) => n,
    get: () => ({
      fetch: async (urlStr, init = {}) => {
        const url = new URL(urlStr);
        const body = init.body ? JSON.parse(init.body) : {};
        if (url.pathname.startsWith("/internal/") && roomC) {
          return roomC.fetch({ url: "https://mesh-room" + url.pathname, headers: { get: () => null }, json: async () => body });
        }
        return Response.json({ error: "n/a" }, 404);
      },
    }),
  };
  const envC = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS: ROOMS_C, SSH_MASTER_KEY: MASTER_C };
  const stateC = {
    waitUntil: grabWaitC,
    storage: { _alarm: null, async getAlarm() { return this._alarm; }, async setAlarm(t) { this._alarm = t; } },
  };
  roomC = new MeshRoom(stateC, envC);
  const taskRowC = async (id) => (await envC.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).all()).results[0];
  const msgsC = async (batch, kind) => {
    const all = (await envC.DB.prepare("SELECT * FROM messages ORDER BY ts DESC LIMIT ?").bind(1000).all()).results;
    return all.filter((m) => m.batch_id === batch && m.kind === kind);
  };
  const msgTotalC = async () => (await envC.DB.prepare("SELECT COUNT(*) AS n FROM messages").bind().all()).results[0].n;
  const untilC = async (fn, timeoutMs = 8000, label = "") => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 10)); }
    console.log("  (untilC timed out:", label + ")");
    return false;
  };
  const doDispatchC = async (peerId, payload) => {
    const res = await roomC.fetch({ url: "https://mesh-room/internal/dispatch", headers: { get: () => null }, json: async () => ({ peerId, payload }) });
    return res.json();
  };

  // --- paseo-cloud peer whose agent turn + exec both hang until stopped ---
  const PIDC = "srv_paseo_cancel";
  const offerC = { serverId: PIDC, daemonPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relay: { endpoint: "relay.paseo.sh:443", useTls: true } };
  const encC = await encryptCloudSshKey(MASTER_C, JSON.stringify(offerC));
  await envC.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(PIDC, encC.keyEnc, encC.keyIv, 1, "/home/fake", "pi", "/home/fake", "/home/fake/paseo-mesh-files", "/", Date.now()).run();
  await envC.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(PIDC, "pcancel", "pcancel", "relay.paseo.sh:443", "[\"pi\"]", "[]", "cancel test paseo peer", "paseo").run();
  const cState = { cancelCalls: [], killedTerms: [], turnResolve: null };
  const fakeClientC = {
    connected: false,
    async connect() { this.connected = true; },
    isConnected() { return this.connected; },
    securityMode() { return "protected"; },
    onClose(cb) { this._onClose = cb; },
    close() { this.connected = false; },
    async fetchAgents() { return []; },
    async runAgentTurn(input, timeoutMs, hooks) {
      if (hooks && hooks.onAgentId) hooks.onAgentId("agent-hang-1");
      return new Promise((res) => { cState.turnResolve = () => res({ status: "failed", result: "", error: "agent turn canceled", agentId: "agent-hang-1" }); });
    },
    async cancelAgent(id) { cState.cancelCalls.push(id); if (cState.turnResolve) { const r = cState.turnResolve; cState.turnResolve = null; r(); } },
    async createTerminal() { return { terminalId: "term-hang-1" }; },
    async subscribeTerminal() {},
    terminalInput() {},
    async captureTerminal() { return "shell banner, no marker ever"; },
    async killTerminal(id) { cState.killedTerms.push(id); },
  };
  _setPaseoEngineForTests({ connectPeer() { return fakeClientC; } });

  const seedC = async (id, kind, batch) => {
    await envC.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, batch, PIDC, kind, "hang please", null, "dispatched", Date.now(), Date.now()).run();
  };

  // agent task: dispatch is RETIRED (device_agent_retired) — the task
  // never runs on the daemon, so cancelling it settles the row with
  // nothing in flight to stop (stoppedVia "none", no cancel_agent RPC).
  await seedC("task-cancel-agent", "agent", "batch-cancel-1");
  const retC = await doDispatchC(PIDC, { type: "dispatch", taskId: "task-cancel-agent", prompt: "hang please" });
  check("cancel: agent dispatch is refused as retired, the task never reaches running",
    !!retC && retC.delivered === false && retC.reason === "device_agent_retired", retC);
  const outC1 = await cancelTask(envC, "task-cancel-agent");
  const tC1 = await taskRowC("task-cancel-agent");
  check("cancel: task settles cancelled with nothing in flight to stop",
    !!tC1 && tC1.status === "cancelled" && !!outC1.task && outC1.task.status === "cancelled" && outC1.stoppedVia === "none", { tC1, outC1 });
  check("cancel: daemon received NO cancel_agent (no agent ever started)",
    cState.cancelCalls.length === 0, cState.cancelCalls);
  const resMsgsC = await msgsC("batch-cancel-1", "result");
  check("cancel: no peer result message appears for the cancelled task", resMsgsC.length === 0);
  const sumC = (await msgsC("batch-cancel-1", "chat")).filter((m) => m.sender === "云端");
  check("cancel: batch fan-in settled with a 已取消 line", sumC.length === 1 && sumC[0].text.includes("已取消"), sumC.map((m) => m.text));
  const msgCountC = await msgTotalC();
  const lateC = await applyAdapterResult(envC, { taskId: "task-cancel-agent", status: "done", result: "late result that must be dropped" });
  const tC1b = await taskRowC("task-cancel-agent");
  const msgCountC2 = await msgTotalC();
  check("cancel: late executor result is dropped (still cancelled, no new messages)",
    !!lateC && lateC.task.status === "cancelled" && !!tC1b && tC1b.status === "cancelled" && msgCountC2 === msgCountC, { lateC, tC1b });
  const againC = await cancelTask(envC, "task-cancel-agent");
  check("cancel: cancelling a terminal task is a no-op (alreadyTerminal)", !!againC.alreadyTerminal && againC.task.status === "cancelled", againC);
  const missingC = await cancelTask(envC, "task-nope");
  check("cancel: unknown task -> task_not_found 404", !!missingC.error && missingC.status === 404, missingC);

  // exec task: capture never shows the marker; cancel must kill the terminal
  await seedC("task-cancel-exec", "exec", "batch-cancel-2");
  await doDispatchC(PIDC, { type: "exec", taskId: "task-cancel-exec", command: "sleep 999" });
  const runningC2 = await untilC(async () => { const t = await taskRowC("task-cancel-exec"); return t && t.status === "running"; }, 8000, "cancel exec running");
  check("cancel: paseo exec task reaches running", !!runningC2);
  const outC2 = await cancelTask(envC, "task-cancel-exec");
  const tC2 = await taskRowC("task-cancel-exec");
  check("cancel: exec task settles cancelled via cloud aborter",
    !!tC2 && tC2.status === "cancelled" && outC2.stoppedVia === "cloud", { tC2, outC2 });
  check("cancel: daemon terminal was killed", cState.killedTerms.includes("term-hang-1"), cState.killedTerms);
  _setPaseoEngineForTests(null);

  // --- ssh-cloud peer whose exec hangs until its abort signal flips ---
  const SIDS = "ssh-cancelbox";
  const encS = await encryptCloudSshKey(MASTER_C, "FAKE-CANCEL-KEY");
  await envC.DB.prepare("INSERT OR REPLACE INTO ssh_cloud_peers (id, name, at_name, host, port, user, sandbox_dir, fingerprint, key_enc, key_iv, enabled, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(SIDS, "cancelbox", "cancelbox", "203.0.113.10", 22, "ubuntu", "~/paseo-mesh-files", "SHA256:fakefp", encS.keyEnc, encS.keyIv, 1, Date.now()).run();
  await envC.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(SIDS, "cancelbox", "cancelbox", "", "[]", "[]", "cancel test ssh peer", "ssh").run();
  const sState = { execCalls: 0, mainCalls: 0, sawAbort: false, killCmd: "" };
  _setCloudSshEngineForTests({
    async exec(cfg, command, timeoutMs, signal, onChunk) {
      sState.execCalls++;
      const cmd = String(command);
      if (cmd.includes("__MESH_HOME__")) return { exitCode: 0, stdout: "__MESH_HOME__/home/ubuntu\n", stderr: "", error: "", timedOut: false };
      // the aborter's remote-kill exec: record it and succeed at once
      if (cmd.includes("kill -TERM")) { sState.killCmd = cmd; return { exitCode: 0, stdout: "", stderr: "", error: "", timedOut: false }; }
      sState.mainCalls++;
      // like the real wrapped exec: the remote shell prints its pid first
      if (onChunk) onChunk("stdout", "__MESH_PID_4242\n");
      // hang until aborted, exactly like the real engine's sliced wait
      for (let i = 0; i < 600; i++) {
        if (signal && signal.aborted) { sState.sawAbort = true; return { exitCode: -1, stdout: "", stderr: "", error: "", timedOut: false, aborted: true }; }
        await new Promise((r) => setTimeout(r, 10));
      }
      return { exitCode: 0, stdout: "should never finish", stderr: "", error: "", timedOut: false };
    },
    async upload() {},
    async openTerminal() { throw new Error("n/a"); },
  });
  if (roomC.cloudPeersCache) roomC.cloudPeersCache.at = 0; // expire the DO's cloud-peer config cache (row inserted after first use)
  await envC.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind("task-cancel-ssh", "batch-cancel-3", SIDS, "exec", "sleep 999", null, "dispatched", Date.now(), Date.now()).run();
  await doDispatchC(SIDS, { type: "exec", taskId: "task-cancel-ssh", command: "sleep 999" });
  const runningC3 = await untilC(async () => { const t = await taskRowC("task-cancel-ssh"); return t && t.status === "running"; }, 8000, "cancel ssh running");
  check("cancel: ssh exec task reaches running", !!runningC3);
  const outC3 = await cancelTask(envC, "task-cancel-ssh");
  const tC3 = await taskRowC("task-cancel-ssh");
  const sawAbortC = await untilC(async () => sState.sawAbort === true, 3000, "ssh engine observes abort");
  check("cancel: ssh exec settles cancelled; engine saw the abort signal; no retry resurrection; remote pid killed over a second exec",
    !!tC3 && tC3.status === "cancelled" && outC3.stoppedVia === "cloud" && !!sawAbortC && sState.mainCalls === 1 && sState.killCmd.includes("4242"),
    { tC3, outC3, sState });
  _setCloudSshEngineForTests(null);

  // --- adapter-served peer: no cloud aborter, cancel forwards over the socket ---
  const PIDA = "srv_adapter_cancel";
  await envC.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(PIDA, "adpcancel", "adpcancel", "", "[\"pi\"]", "[]", "cancel test adapter peer", "paseo").run();
  const adSockC = await roomConnect(roomC, "/adapter?peer=" + PIDA);
  const adInboxC = collectMessages(adSockC);
  adSockC.send(JSON.stringify({ type: "hello", peer: PIDA, bridgeFor: [PIDA] }));
  await tick();
  await envC.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind("task-cancel-adapter", "batch-cancel-4", PIDA, "agent", "hang please", null, "running", Date.now(), Date.now()).run();
  const outC4 = await cancelTask(envC, "task-cancel-adapter");
  const tC4 = await taskRowC("task-cancel-adapter");
  check("cancel: adapter-served task settles cancelled and the cancel is forwarded to the adapter socket",
    !!tC4 && tC4.status === "cancelled" && outC4.stoppedVia === "adapter" && adInboxC.some((m) => m.type === "cancel" && m.taskId === "task-cancel-adapter"),
    { tC4, outC4, inbox: adInboxC.map((m) => m.type) });
  adSockC.close();
}

// =====================================================================
// == SESSION-CTX (RETIRED 2026-12-02): per-peer continuous sessions
// == were removed with the cloud-only Agent; only the refusal is pinned.
// =====================================================================
{
  console.log("== continuous sessions (SESSION-CTX, retired) ==");
  const MASTER_S = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const waitsS = [];
  const grabWaitS = (p) => { if (p && p.then) waitsS.push(Promise.resolve(p).catch(() => {})); };
  let roomS = null;
  const roomReqS = (path, body) => ({ url: "https://mesh-room" + path, headers: { get: () => null }, json: async () => body });
  const ROOMS_S = {
    idFromName: (n) => n,
    get: () => ({
      fetch: async (urlStr, init = {}) => {
        const url = new URL(urlStr);
        const body = init.body ? JSON.parse(init.body) : {};
        if (url.pathname === "/internal/broadcast") return Response.json({ ok: true });
        return roomS.fetch(roomReqS(url.pathname, body));
      },
    }),
  };
  const envS = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS: ROOMS_S, SSH_MASTER_KEY: MASTER_S };
  const stateS = {
    waitUntil: grabWaitS,
    storage: { _alarm: null, async getAlarm() { return this._alarm; }, async setAlarm(t) { this._alarm = t; } },
  };
  roomS = new MeshRoom(stateS, envS);
  const ctxS = { waitUntil: grabWaitS };
  const callS = (path, { method = "GET", token, body } = {}) => {
    const headers = { "content-type": "application/json" };
    if (token) headers["x-mesh-token"] = token;
    return worker.fetch(new Request("https://mesh.test" + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), envS, ctxS);
  };
  const untilS = async (fn, timeoutMs = 9000, label = "") => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 10)); }
    console.log("  (untilS timed out:", label + ")");
    return false;
  };
  const taskRowS = async (id) => (await envS.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).all()).results[0];
  const sessRowS = async () => (await envS.DB.prepare("SELECT * FROM peer_sessions WHERE peer_id = ?").bind(PIDS).all()).results[0];
  const msgsS = async () => (await envS.DB.prepare("SELECT * FROM messages ORDER BY ts DESC LIMIT ?").bind(1000).all()).results.sort((a, b) => a.ts - b.ts);
  const doDispatchS = async (peerId, payload) => {
    const res = await roomS.fetch(roomReqS("/internal/dispatch", { peerId, payload }));
    return res.json();
  };

  const PIDS = "srv_paseo_sess";
  const offerS = { serverId: PIDS, daemonPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relay: { endpoint: "relay.paseo.sh:443", useTls: true } };
  const encOffS = await encryptCloudSshKey(MASTER_S, JSON.stringify(offerS));
  await envS.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(PIDS, encOffS.keyEnc, encOffS.keyIv, 1, "/home/fake", "pi", "/home/fake", "/home/fake/paseo-mesh-files", "/", Date.now()).run();
  await envS.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(PIDS, "sesspeer", "sess", "relay.paseo.sh:443", "[\"pi\"]", "[]", "session test peer", "paseo").run();
  await markPeerOnline(envS, PIDS, true);

  const sState = { seq: 0, agentId: null, alive: true, calls: [], hang: false, release: null, failSummary: false, dirHidden: false, dirClosed: false, noStartOnce: false, usage: { input: 40, output: 10, cached: 0 } };
  const fakeClientS = {
    connected: false,
    async connect() { this.connected = true; },
    isConnected() { return this.connected; },
    securityMode() { return "protected"; },
    onClose(cb) { this._onClose = cb; },
    close() { this.connected = false; },
    async fetchAgents() {
      if (sState.dirHidden) return [];
      if (sState.dirClosed && sState.agentId) return [{ id: sState.agentId, status: "closed" }];
      return sState.agentId && sState.alive ? [{ id: sState.agentId, status: "idle" }] : [];
    },
    async fetchAgent() { return null; },
    async runSessionTurn(input, timeoutMs, hooks) {
      sState.calls.push({ agentId: input.agentId || null, prompt: input.prompt });
      const effId = input.agentId || sState.agentId;
      if (hooks && hooks.onAgentId && effId) hooks.onAgentId(effId);
      if (sState.hang) return new Promise((res) => { sState.release = () => res({ status: "done", result: "hang reply", agentId: effId, usage: sState.usage, created: !input.agentId }); });
      if (input.prompt === SESSION_SUMMARY_PROMPT) {
        if (sState.failSummary) return { status: "failed", result: "", error: "summary boom", agentId: input.agentId, usage: null, created: false };
        return { status: "done", result: "交接摘要：暗号是紫色河马42，巡检进行到一半。", agentId: input.agentId, usage: sState.usage, created: false };
      }
      if (!input.agentId) {
        sState.agentId = "sess-agent-" + (++sState.seq); sState.alive = true;
        return { status: "done", result: "fresh reply", agentId: sState.agentId, usage: sState.usage, created: true };
      }
      if (input.agentId !== sState.agentId || !sState.alive) {
        return { status: "failed", result: "", error: "send_failed: agent gone", agentId: input.agentId, usage: null, created: false, sendFailed: true };
      }
      if (sState.noStartOnce) {
        sState.noStartOnce = false;
        return { status: "failed", result: "", error: "agent did not start the turn", agentId: input.agentId, usage: null, created: false };
      }
      return { status: "done", result: "session reply", agentId: input.agentId, usage: sState.usage, created: false };
    },
    async cancelAgent() {},
    async createTerminal() { throw new Error("n/a"); },
  };
  _setPaseoEngineForTests({ connectPeer() { return fakeClientS; } });
  const seedTaskS = async (id, batch) => {
    await envS.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, batch, PIDS, "agent", "task prompt " + id, null, "dispatched", Date.now(), Date.now()).run();
  };

  // --- RETIRED 2026-12-02 (cloud-only Agent): per-peer continuous
  // sessions and device-side agent dispatch no longer exist. A dispatch
  // for an agent task is refused, no daemon agent turn ever starts, and
  // no peer_sessions row is created. (The full SESSION-CTX scenario
  // suite — reuse, metering, serialization, rotation, self-heal — was
  // removed with the model it tested.) ---
  await seedTaskS("task-sess-1", "batch-sess-1");
  const retD1 = await doDispatchS(PIDS, { type: "dispatch", taskId: "task-sess-1", prompt: "记住暗号：紫色河马42" });
  check("session(retired): agent dispatch is refused as device_agent_retired",
    !!retD1 && retD1.delivered === false && retD1.reason === "device_agent_retired", retD1);
  const retT1 = await taskRowS("task-sess-1");
  check("session(retired): the task is left untouched and no daemon agent turn ever starts",
    !!retT1 && retT1.status === "dispatched" && sState.calls.length === 0, { status: retT1 && retT1.status, calls: sState.calls.length });
  check("session(retired): no peer_sessions row is created",
    !(await sessRowS()), await sessRowS());
  await seedTaskS("task-sess-2", "batch-sess-2");
  const retD2 = await doDispatchS(PIDS, { type: "dispatch", taskId: "task-sess-2", prompt: "暗号是什么" });
  const retT2 = await taskRowS("task-sess-2");
  check("session(retired): a second dispatch is refused the same way (no queue, no send path)",
    !!retD2 && retD2.delivered === false && !!retT2 && retT2.status === "dispatched" && sState.calls.length === 0,
    { retD2, status: retT2 && retT2.status });

  _setPaseoEngineForTests(null);
}


// ============================================================
// == xcopy (XPEER-PASTE): room-orchestrated cross-peer copy ==
// ============================================================
{
  console.log("== xcopy: cross-peer copy orchestration (fake paseo peers) ==");
  const MASTER_X = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const envX = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS, SSH_MASTER_KEY: MASTER_X };
  const stateX = {
    waitUntil: (p) => { if (p && p.catch) p.catch(() => {}); },
    storage: { _alarm: null, async getAlarm() { return this._alarm; }, async setAlarm(t) { this._alarm = t; } },
  };
  const roomX = new MeshRoom(stateX, envX);
  const SRC = "srv_xcopy_src", DST = "srv_xcopy_dst";
  for (const [pid, home] of [[SRC, "/home/src"], [DST, "/home/dst"]]) {
    const offerX = { serverId: pid, daemonPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relay: { endpoint: "relay.paseo.sh:443", useTls: true } };
    const encX = await encryptCloudSshKey(MASTER_X, JSON.stringify(offerX));
    await envX.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(pid, encX.keyEnc, encX.keyIv, 1, home, "pi", home, home + "/paseo-mesh-files", "/", Date.now()).run();
    await envX.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(pid, pid, pid, "relay.paseo.sh:443", "[\"pi\"]", "[]", "xcopy test peer", "paseo").run();
  }
  // In-memory fs fake: files map abs -> {content, sizeOverride?}; dirs set
  // for (possibly empty) directories. list/read/write/create mirror the
  // real engine's shapes incl. revision-conflict write semantics.
  const mkFakeClient = (shared) => {
    const files = shared ? shared.files : new Map();
    const dirs = shared ? shared.dirs : new Set(["/"]);
    let vseq = 0;
    const joinP = (cwd, p) => (cwd.endsWith("/") ? cwd + p : cwd + "/" + p);
    const client = {
      files, dirs,
      _state: { files, dirs },
      put(abs, content, sizeOverride) { files.set(abs, { content: Buffer.from(content), sizeOverride, modifiedAt: "v" + (++vseq) }); },
      connected: false,
      async connect() { this.connected = true; },
      isConnected() { return this.connected; },
      securityMode() { return "protected"; },
      onClose(cb) { this._onClose = cb; },
      close() { this.connected = false; },
      async fetchAgents() { return []; },
      async listDirectory(cwd) {
        const prefix = cwd.endsWith("/") ? cwd : cwd + "/";
        const seen = new Map();
        const addDir = (name) => { if (!seen.has(name)) seen.set(name, { name, path: name, kind: "directory", size: 0, modifiedAt: "v0" }); };
        for (const d of dirs) {
          if (!d.startsWith(prefix)) continue;
          const rest = d.slice(prefix.length);
          if (!rest) continue;
          addDir(rest.split("/")[0]);
        }
        for (const [abs, f] of files) {
          if (!abs.startsWith(prefix)) continue;
          const rest = abs.slice(prefix.length);
          const slash = rest.indexOf("/");
          if (slash >= 0) addDir(rest.slice(0, slash));
          else seen.set(rest, { name: rest, path: rest, kind: "file", size: f.sizeOverride ?? f.content.length, modifiedAt: f.modifiedAt });
        }
        return { path: cwd, entries: [...seen.values()] };
      },
      async readFileBytes(cwd, p, maxBytes) {
        const f = files.get(joinP(cwd, p));
        if (!f) throw new Error("file not found");
        const size = f.sizeOverride ?? f.content.length;
        let binary = f.content.includes(0);
        if (!binary) {
          try { new TextDecoder("utf-8", { fatal: true }).decode(f.content); }
          catch { binary = true; }
        }
        if (binary) {
          const error = new Error("file is binary or too large to read inline");
          error.code = size > (maxBytes || 1048576) ? "file_too_large" : "file_binary";
          error.size = size;
          error.maxBytes = maxBytes || 1048576;
          throw error;
        }
        const bytes = maxBytes ? f.content.subarray(0, maxBytes) : f.content;
        return { bytes: new Uint8Array(bytes), mime: "text/plain", size, modifiedAt: f.modifiedAt, revision: undefined, kind: "text" };
      },
      async writeFile({ cwd, path: p, contentB64, expectedModifiedAt }) {
        const abs = joinP(cwd, p);
        const cur = files.get(abs);
        if (!cur) { const e = new Error("write conflict"); e.conflictVersion = { status: "missing" }; throw e; }
        if (expectedModifiedAt !== undefined && expectedModifiedAt !== cur.modifiedAt) { const e = new Error("write conflict"); e.conflictVersion = { status: "version" }; throw e; }
        const data = Buffer.from(contentB64, "base64");
        files.set(abs, { content: data, modifiedAt: "v" + (++vseq) });
        return { status: "written", modifiedAt: files.get(abs).modifiedAt, size: data.length };
      },
      async createFileEntry({ cwd, name, kind }) {
        const abs = joinP(cwd, name);
        if (files.has(abs) || dirs.has(abs)) throw new Error(`"${name}" already exists`);
        if (kind === "directory") dirs.add(abs);
        else files.set(abs, { content: Buffer.alloc(0), modifiedAt: "v" + (++vseq) });
        return { success: true, path: abs };
      },
      async renameFileEntry({ cwd, path: p, name }) {
        const from = joinP(cwd, p); const f = files.get(from);
        if (!f) throw new Error("not found");
        files.set(joinP(cwd, name), f); files.delete(from);
        return { success: true };
      },
      async deleteFileEntry({ cwd, path: p }) {
        if (!files.delete(joinP(cwd, p))) throw new Error("not found");
        return { success: true };
      },
      async readFileStream(cwd, p, onChunk) {
        client.streamReads = (client.streamReads || 0) + 1;
        const f = files.get(joinP(cwd, p));
        if (!f) throw new Error("file not found");
        let off = 0;
        while (off < f.content.length) {
          const slice = f.content.subarray(off, off + 65536);
          onChunk(new Uint8Array(slice));
          off += slice.length;
        }
        return { size: f.content.length };
      },
      async uploadFileStream({ fileName, size, producer }) {
        client.streamUploads = (client.streamUploads || 0) + 1;
        const parts = [];
        let total = 0;
        for (;;) { const c = await producer(); if (c === null) break; parts.push(Buffer.from(c)); total += c.length; }
        if (total !== size) throw new Error("upload size mismatch: declared " + size + ", got " + total);
        const staged = "/.paseo/uploads/upload_fake/" + fileName;
        files.set(staged, { content: Buffer.concat(parts), modifiedAt: "v" + (++vseq) });
        return { path: staged, size: total };
      },
      // Terminal fake for paseoExec: echoes input, executes the
      // POSIX mv line the two-phase streamed write relies on, and
      // expands the completion-marker echo like the section-P fake.
      async createTerminal({ cwd }) { const id = "xterm-" + (++client._termSeq || (client._termSeq = 1)); client._terms.set(id, { cwd, buf: "", onData: null, doneLines: new Set() }); return { terminalId: id }; },
      async subscribeTerminal(id, onData) { const t = client._terms.get(id); if (t) t.onData = onData; },
      terminalInput(id, message) {
        const t = client._terms.get(id); if (!t || message.type !== "input") return;
        t.buf += message.data;
        if (t.onData) t.onData(new TextEncoder().encode(message.data));
      },
      async captureTerminal(id) {
        const t = client._terms.get(id); if (!t) return "";
        const out = [];
        for (const l of t.buf.split("\n")) {
          out.push(l);
          const mvM = /^mv -f -- '(.+)' '(.+)'$/.exec(l.trim());
          if (mvM && !t.doneLines.has(l)) {
            t.doneLines.add(l);
            const f = files.get(mvM[1]);
            if (f) { files.set(mvM[2], f); files.delete(mvM[1]); }
          }
          const m = /^echo __MESH_EXEC_DONE_(\S+?)_\$\?$/.exec(l.trim());
          if (m) out.push("__MESH_EXEC_DONE_" + m[1] + "_0");
        }
        return out.join("\n");
      },
      async killTerminal(id) { client._terms.delete(id); },
    };
    client._terms = new Map();
    client._termSeq = 0;
    return client;
  };
  const srcClient = mkFakeClient();
  const dstClient = mkFakeClient();
  srcClient.put("/home/src/note.txt", "hello xcopy");
  srcClient.put("/home/src/tree/a.txt", "A");
  srcClient.put("/home/src/tree/sub/b.txt", "B-content");
  srcClient.put("/home/src/tree/.hidden", "dotfile");
  srcClient.put("/home/src/tree/中文 名.txt", "cn-name");
  srcClient.dirs.add("/home/src/tree");
  srcClient.dirs.add("/home/src/tree/sub");
  srcClient.dirs.add("/home/src/tree/empty");
  srcClient.put("/home/src/big.bin", Buffer.alloc(5 * 1024 * 1024, 7));
  srcClient.put("/home/src/small.bin", Buffer.from(Array.from({ length: 2048 }, (_, i) => i % 256)));
  srcClient.put("/home/src/huge.bin", "tiny", 513 * 1024 * 1024);
  srcClient.put("/home/src/mix/ok.txt", "fine");
  srcClient.put("/home/src/mix/big2.bin", "tiny", 65 * 1024 * 1024);
  srcClient.dirs.add("/home/src/mix");
  dstClient.dirs.add("/home/dst");
  dstClient.dirs.add("/home/dst/inbox");
  const clientsX = { [SRC]: srcClient, [DST]: dstClient };
  const bulkClientsX = {};
  const connectCallsX = [];
  _setPaseoEngineForTests({ connectPeer(o, clientId) {
    connectCallsX.push({ serverId: o.serverId, clientId: String(clientId || "") });
    if (String(clientId || "").includes("bulk")) {
      if (!bulkClientsX[o.serverId]) bulkClientsX[o.serverId] = mkFakeClient(clientsX[o.serverId]._state);
      return bulkClientsX[o.serverId];
    }
    return clientsX[o.serverId];
  } });
  const brSockX = await roomConnect(roomX, "/ws");
  const brX = browserEndpoint(brSockX);
  const xcopy = async (reqId, fields) => {
    brX.send({ type: "fs_req", reqId, ...fields });
    await until(() => brX.inbox.some((m) => m.type === "fs_res" && m.reqId === reqId), 8000, "xcopy " + reqId);
    return brX.inbox.find((m) => m.type === "fs_res" && m.reqId === reqId);
  };

  const x1 = await xcopy("x-file", { peerId: DST, op: "xcopy", srcPeerId: SRC, path: "/home/src/note.txt", destDir: "/home/dst/inbox" });
  check("xcopy: single file lands byte-identical in the destination's current dir",
    !!x1 && x1.ok === true && x1.path === "/home/dst/inbox/note.txt" && x1.renamed === false
    && (dstClient.files.get("/home/dst/inbox/note.txt") || {}).content?.toString() === "hello xcopy", x1);
  check("xcopy: fs_progress heartbeats were streamed for the copy",
    brX.inbox.some((m) => m.type === "fs_progress" && m.reqId === "x-file"));

  const x2 = await xcopy("x-tree", { peerId: DST, op: "xcopy", srcPeerId: SRC, path: "/home/src/tree", destDir: "/home/dst/inbox" });
  check("xcopy: directory tree recurses (nested, dotfile, CJK+space names, empty dir kept)",
    !!x2 && x2.ok === true && x2.path === "/home/dst/inbox/tree"
    && (dstClient.files.get("/home/dst/inbox/tree/a.txt") || {}).content?.toString() === "A"
    && (dstClient.files.get("/home/dst/inbox/tree/sub/b.txt") || {}).content?.toString() === "B-content"
    && (dstClient.files.get("/home/dst/inbox/tree/.hidden") || {}).content?.toString() === "dotfile"
    && (dstClient.files.get("/home/dst/inbox/tree/中文 名.txt") || {}).content?.toString() === "cn-name"
    && dstClient.dirs.has("/home/dst/inbox/tree/empty"), x2);

  const x3 = await xcopy("x-dup", { peerId: DST, op: "xcopy", srcPeerId: SRC, path: "/home/src/note.txt", destDir: "/home/dst/inbox" });
  check("xcopy: name collision takes the fs-family free name (\" copy\")",
    !!x3 && x3.ok === true && x3.path === "/home/dst/inbox/note copy.txt" && x3.renamed === true, x3);

  const x4 = await xcopy("x-big", { peerId: DST, op: "xcopy", srcPeerId: SRC, path: "/home/src/big.bin", destDir: "/home/dst/inbox" });
  check("stream: >4 MiB single file streams through the two-phase paseo write and lands byte-identical",
    !!x4 && x4.ok === true && x4.path === "/home/dst/inbox/big.bin"
    && (dstClient.files.get("/home/dst/inbox/big.bin") || {}).content?.equals(Buffer.alloc(5 * 1024 * 1024, 7))
    && ((bulkClientsX[DST] || {}).streamUploads || 0) >= 1, x4);
  check("stream: no .meshpart or staged-upload leftover survives a streamed xcopy",
    ![...dstClient.files.keys()].some((p) => p.includes(".meshpart") || p.includes("/.paseo/uploads/")),
    [...dstClient.files.keys()]);
  const x4c = await xcopy("x-smallbin", { peerId: DST, op: "xcopy", srcPeerId: SRC, path: "/home/src/small.bin", destDir: "/home/dst/inbox" });
  check("xcopy: small binary file survives the buffered path via the streamed-read fallback",
    !!x4c && x4c.ok === true
    && (dstClient.files.get("/home/dst/inbox/small.bin") || {}).content?.equals(Buffer.from(Array.from({ length: 2048 }, (_, i) => i % 256))), x4c);
  check("stream: bulk connection carries the streamed read + upload, control connection carries neither",
    connectCallsX.some((c) => c.serverId === SRC && c.clientId === "mesh-room-bulk")
    && connectCallsX.some((c) => c.serverId === DST && c.clientId === "mesh-room-bulk")
    && ((bulkClientsX[SRC] || {}).streamReads || 0) >= 1 && (srcClient.streamReads || 0) === 0
    && ((bulkClientsX[DST] || {}).streamUploads || 0) >= 1 && (dstClient.streamUploads || 0) === 0,
    connectCallsX);
  const x4b = await xcopy("x-huge", { peerId: DST, op: "xcopy", srcPeerId: SRC, path: "/home/src/huge.bin", destDir: "/home/dst/inbox" });
  check("stream: >512 MiB single file is refused with the cap named in the error",
    !!x4b && x4b.ok === false && (x4b.error || "").includes("512 MiB") && !dstClient.files.has("/home/dst/inbox/huge.bin"), x4b);

  const x5 = await xcopy("x-mix", { peerId: DST, op: "xcopy", srcPeerId: SRC, path: "/home/src/mix", destDir: "/home/dst/inbox" });
  check("xcopy: partial tree failure reports per-file reasons and keeps what landed",
    !!x5 && x5.ok === false && (x5.error || "").includes("部分文件复制失败")
    && (dstClient.files.get("/home/dst/inbox/mix/ok.txt") || {}).content?.toString() === "fine"
    && !dstClient.files.has("/home/dst/inbox/mix/big2.bin"), x5);

  const x6 = await xcopy("x-self", { peerId: SRC, op: "xcopy", srcPeerId: SRC, path: "/home/src/tree", destDir: "/home/src/tree/inner" });
  check("xcopy: copying into its own subtree is refused",
    !!x6 && x6.ok === false && (x6.error || "").includes("自身或其子目录"), x6);

  const x7 = await xcopy("x-unsup", { peerId: "srv_no_cloud_row", op: "xcopy", srcPeerId: SRC, path: "/home/src/note.txt", destDir: "/home/dst/inbox" });
  check("xcopy: adapter-served side gets the XCOPY_UNSUPPORTED marker for the page fallback",
    !!x7 && x7.ok === false && (x7.error || "").startsWith("XCOPY_UNSUPPORTED"), x7);

  const srcJsX = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("xcopy page: paste path has no transfer-root guard left, multi-target picker wired",
    !srcJsX.includes("不在源 peer 传输根目录下，无法跨 peer 粘贴") && srcJsX.includes("fmXDstOpen") && srcJsX.includes("fsXCopyCall") && srcJsX.includes("fs_progress"));
  check("fm polish: tree has loading guard + SVG icons, crumb root joiner fixed, icon gaps tightened",
    srcJsX.includes("treeLoading") && srcJsX.includes("fmIconKind") && srcJsX.includes("idx === 1") && srcJsX.includes(".fmToolbar{display:flex;gap:4px"));
  check("stream pins: 512 MiB streamed cap and aligned 512 MiB attachment default",
    srcJsX.includes("STREAM_FILE_MAX_BYTES = 536870912") && srcJsX.includes("FILE_MAX_BYTES = 536870912")
    && srcJsX.includes("attach_max_mb INTEGER NOT NULL DEFAULT 512")
    && srcJsX.includes("STREAM_SPLIT_BYTES = 4 * 1024 * 1024") && srcJsX.includes("createStreamRelay"));
  check("stream pins: serveSource streams with per-mode limits and named-path errors",
    srcJsX.includes("serveSourceStreamed") && srcJsX.includes("over the SFTP read path") && srcJsX.includes("over the protocol read path")
    && srcJsX.includes("StreamChunkQueue") && !srcJsX.includes("while room receivers buffer"));
  check("stream pins: page downloads use the streamed mode and settings-based cap, xcopy timeout 4200s",
    srcJsX.includes("MAXDOWNLOAD = 536870912") && srcJsX.includes('mode: "download", sourcePeerId: peerId')
    && srcJsX.includes("当前流式下载上限 ") && srcJsX.includes("mbTextOf(MAXDOWNLOAD)") && srcJsX.includes("loadFileLimits()")
    && srcJsX.includes("4200000") && srcJsX.includes("超过 4200 秒"));
  const chatUploadStartX = srcJsX.indexOf("function chatUploadOne(entry, targetIds)");
  const chatUploadEndX = srcJsX.indexOf("function attSettle(tid)", chatUploadStartX);
  const chatUploadSrcX = srcJsX.slice(chatUploadStartX, chatUploadEndX);
  const chatSendStartX = srcJsX.indexOf("async function sendWithAttach(text, clientId)");
  const chatSendEndX = srcJsX.indexOf("function cancelChatAttachment(id)", chatSendStartX);
  const chatSendSrcX = srcJsX.slice(chatSendStartX, chatSendEndX);
  const pumpUploadStartX = srcJsX.indexOf("async function pumpUpload(tid)");
  const pumpUploadEndX = srcJsX.indexOf("async function createDownloadSink(tid)", pumpUploadStartX);
  const pumpUploadSrcX = srcJsX.slice(pumpUploadStartX, pumpUploadEndX);
  check("ATTACH512 pin: chat attachments use the per-chunk upload pump, not whole-file reads",
    chatUploadSrcX.includes('mode: "upload"') && !chatUploadSrcX.includes("arrayBuffer()")
    && pumpUploadSrcX.includes("up.file.slice") && pumpUploadSrcX.includes(".arrayBuffer()")
    && pumpUploadSrcX.includes('type: "file_chunk"'));
  check("ATTACH512 pin: attachment cards open the streamed browser download path",
    srcJsX.includes('startDownloadTransfer(card.getAttribute("data-attpeer")')
    && srcJsX.includes('mode: "download", sourcePeerId: peerId')
    && srcJsX.includes("createDownloadSink(tid)") && srcJsX.includes("queueDownloadChunk(tid, d)"));
  check("ATTACH512 pin: default attachment cap is 512 MiB",
    normalizeLlmSettings({}).attach_max_mb === 512 && attachLimitBytes(null) === 536870912
    && srcJsX.includes('attach_max_mb INTEGER NOT NULL DEFAULT 512'));
  check("ATTACH512 pin: over-limit error includes exact bytes and configured cap",
    fileTooLargeError(20 * 1048576, 10 * 1048576) === "文件超限：文件大小 20 MiB（20971520 字节），当前群聊附件/粘贴上限 10 MiB。请在 Agent 设置调整。");
  check("ATTACH512 pin: chat UI surfaces the server's configured-cap error and supports retry",
    chatSendSrcX.includes("if (r && r.error && !uploadError) uploadError = r.error")
    && chatSendSrcX.includes("showSendErr(uploadError ||") && chatSendSrcX.includes("entry.retryTargets = failedIds"));
  const paseoBundleX = fs.readFileSync(new URL("./worker/paseo-engine.js", import.meta.url), "utf8");
  const sshBundleX = fs.readFileSync(new URL("./worker/ssh-engine.js", import.meta.url), "utf8");
  check("stream pins: engine bundles carry the streaming primitives",
    paseoBundleX.includes("readFileStream") && paseoBundleX.includes("uploadFileStream")
    && sshBundleX.includes("fsReadStream") && sshBundleX.includes("fsWriteStream"));

  _setPaseoEngineForTests(null);
}

console.log("== paseoExec Windows: cmd submits lines on CR only ==");
{
  // True-machine root cause (@company, daemon 0.16.2, cmd shell):
  // ConPTY submits a typed line on CR; paseoExec used to append LF,
  // so commands sat in the input buffer and every exec on a Windows
  // peer died waiting for its completion marker (which also broke
  // the streamed sink's local move step). This fake reproduces cmd
  // semantics: input is echoed, a line executes only when CR
  // arrives, %ERRORLEVEL% expands, move /Y works, and a PowerShell
  // line is one unrecognized command (errorlevel 9009).
  const wfiles = new Map();
  const stagedW = "C:\\Users\\W\\.paseo\\uploads\\up1\\f.bin";
  const partW = "E:\\dst\\.f.bin.meshpart";
  wfiles.set(stagedW, { content: Buffer.from("win-bytes") });
  let wterm = null;
  const winClient = {
    async createTerminal() { wterm = { buf: "", out: [], err: 0, onData: null }; return { terminalId: "wt1" }; },
    async subscribeTerminal(id, onData) { if (wterm) wterm.onData = onData; },
    terminalInput(id, message) {
      if (!wterm || message.type !== "input") return;
      wterm.buf += message.data;
      if (wterm.onData) wterm.onData(new TextEncoder().encode(message.data));
    },
    async captureTerminal() {
      if (!wterm) return "";
      let idx;
      while ((idx = wterm.buf.indexOf("\r")) >= 0) {
        const line = wterm.buf.slice(0, idx).trim();
        wterm.buf = wterm.buf.slice(idx + 1);
        if (!line) continue;
        wterm.out.push(line);
        const mvM = /^move \/Y "(.+)" "(.+)"$/.exec(line);
        const mkM = /^echo __MESH_EXEC_DONE_(\S+?)_%ERRORLEVEL%$/.exec(line);
        if (mvM) {
          const f = wfiles.get(mvM[1]);
          if (f) { wfiles.set(mvM[2], f); wfiles.delete(mvM[1]); wterm.err = 0; }
          else wterm.err = 1;
        } else if (mkM) {
          wterm.out.push("__MESH_EXEC_DONE_" + mkM[1] + "_" + wterm.err);
        } else if (line.startsWith("Move-Item")) {
          wterm.err = 9009;
        }
      }
      return wterm.out.join("\n");
    },
    async killTerminal() { wterm = null; },
    async listDirectory(cwd) {
      const prefix = cwd.endsWith("\\") ? cwd : cwd + "\\";
      const entries = [];
      for (const abs of wfiles.keys()) {
        if (abs.startsWith(prefix) && !abs.slice(prefix.length).includes("\\")) entries.push({ name: abs.slice(prefix.length), path: abs.slice(prefix.length), kind: "file", size: 9 });
      }
      return { path: cwd, entries };
    },
  };
  const winRow = { id: "srv_WinExec", sep: "\\", cwd: "E:\\dst", home: "C:\\Users\\W" };
  const mvRes = await room.paseoMoveFile(winClient, winRow, stagedW, partW).then(() => "moved").catch((e) => "ERR:" + e.message);
  check("paseoExec win: paseoMoveFile lands the file via cmd move (CR-submitted lines)",
    mvRes === "moved" && wfiles.has(partW) && !wfiles.has(stagedW), mvRes);
  const exRes = await room.paseoExec(winClient, winRow, "wprobe1", "echo hello-win");
  check("paseoExec win: plain exec completes instead of dying on the marker timeout",
    exRes.status === "done", exRes);
}

console.log("== STREAM-RELAY backpressure: relay queue admission is byte-capped ==");
{
  // Producer awaits every push (the SFTP download loop's posture)
  // while the consumer drains slowly: admitted bytes must never
  // exceed the cap, and nothing may be lost or reordered.
  const q = new StreamChunkQueue(1024 * 1024);
  const CH = 256 * 1024, N = 16;
  let maxSeen = 0;
  const received = [];
  const consumer = (async () => {
    for (;;) {
      const c = await q.take();
      if (c === null) break;
      received.push(c[0]);
      if (q.bytes > maxSeen) maxSeen = q.bytes;
      await new Promise((r) => setTimeout(r, 25));
    }
  })();
  for (let i = 0; i < N; i++) {
    const chunk = new Uint8Array(CH); chunk[0] = i;
    await q.push(chunk);
    if (q.bytes > maxSeen) maxSeen = q.bytes;
  }
  q.close();
  await consumer;
  check("backpressure: admitted bytes never exceed the cap while the source outruns the sink",
    maxSeen <= 1024 * 1024 && q.highWater <= 1024 * 1024 && STREAM_QUEUE_MAX_BYTES === 4 * 1024 * 1024,
    { maxSeen, highWater: q.highWater });
  check("backpressure: no data lost or reordered under backpressure",
    received.length === N && received.every((v, i) => v === i), received);
  // A push into a full queue parks until a take frees budget.
  const q2 = new StreamChunkQueue(512 * 1024);
  await q2.push(new Uint8Array(256 * 1024));
  await q2.push(new Uint8Array(256 * 1024));
  let third = false;
  const p3 = q2.push(new Uint8Array(256 * 1024)).then(() => { third = true; });
  await new Promise((r) => setTimeout(r, 60));
  const blockedWhileFull = !third && q2.bytes === 512 * 1024;
  await q2.take();
  await p3;
  check("backpressure: push parks while the queue is full and resumes on drain",
    blockedWhileFull && third && q2.bytes === 512 * 1024, { blockedWhileFull, third });
  // Abort must release a parked producer, never deadlock it.
  const q3 = new StreamChunkQueue(256 * 1024);
  await q3.push(new Uint8Array(256 * 1024));
  let released = false;
  const p4 = q3.push(new Uint8Array(256 * 1024)).then(() => { released = true; });
  q3.abort();
  await p4;
  check("backpressure: abort releases parked pushes and take() ends",
    released && (await q3.take()) === null, { released });
}

console.log("== STREAM-RELAY pacing: upload sends respect the socket send window ==");
{
  const paseoMod = await import(new URL("./worker/paseo-engine.js", import.meta.url).href);
  const { UploadPacer, UPLOAD_PACE_HIGH_WATER_BYTES, UPLOAD_PACE_LOW_WATER_BYTES, UPLOAD_PACE_FALLBACK_WIRE_RATE, UPLOAD_PACE_WIRE_RATE } = paseoMod;
  check("pacer pins: socket pacing plus configurable per-client rate injection",
    UPLOAD_PACE_HIGH_WATER_BYTES === 512 * 1024 && UPLOAD_PACE_LOW_WATER_BYTES === 256 * 1024
    && UPLOAD_PACE_WIRE_RATE === 2 * 1024 * 1024 && UPLOAD_PACE_FALLBACK_WIRE_RATE === UPLOAD_PACE_WIRE_RATE
    && typeof UploadPacer === "function"
    && fs.readFileSync(new URL("./worker/paseo-engine.js", import.meta.url), "utf8").includes("upload pacing stalled")
    && fs.readFileSync(new URL("./worker/paseo-engine.js", import.meta.url), "utf8").includes("setUploadPaceMibS")
    && fs.readFileSync(new URL("./worker/paseo-engine-entry.ts", import.meta.url), "utf8").includes("this.uploadPaceMibS * 1024 * 1024")
    && fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8").includes("client.setUploadPaceMibS(settings ? settings.upload_pace_mib_s : 2)")
    && fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8").includes("bufferedAmount"));
  {
    let sleeps = 0;
    const unlimited = new UploadPacer(() => -1, () => false, { wireRate: 0, sleep: async () => { sleeps++; } });
    for (let i = 0; i < 4; i++) await unlimited.beforeSend(1024 * 1024);
    check("pacer: configured 0 rate skips token waits", sleeps === 0 && unlimited.stats().rateWaits === 0);
  }
  // Slow sink: the buffer starts over the high-water mark and drains
  // steadily; beforeSend must hold until it reaches low water.
  // (Huge wireRate isolates the window mechanism from the bucket.)
  {
    let buffered = 600 * 1024;
    const drainer = setInterval(() => { buffered = Math.max(0, buffered - 32 * 1024); }, 10);
    const pacer = new UploadPacer(() => buffered, () => false, { pollMs: 5, wireRate: 1024 * 1024 * 1024 });
    const t0 = Date.now();
    await pacer.beforeSend(175 * 1024);
    clearInterval(drainer);
    const el = Date.now() - t0;
    check("pacer: waits for the send buffer to drain to low water before sending",
      buffered <= UPLOAD_PACE_LOW_WATER_BYTES && el >= 60, { buffered, el });
  }
  // Fast producer, slow sink: admitted wire bytes must never push the
  // simulated buffer past the high-water mark.
  {
    let buffered = 0, maxBuffered = 0, sentFrames = 0;
    const WIRE = 175 * 1024, N = 16;
    const drainer = setInterval(() => { buffered = Math.max(0, buffered - 16 * 1024); }, 5);
    const pacer = new UploadPacer(() => buffered, () => false, { pollMs: 5, wireRate: 1024 * 1024 * 1024 });
    const t0 = Date.now();
    for (let i = 0; i < N; i++) {
      await pacer.beforeSend(WIRE);
      buffered += WIRE;
      sentFrames++;
      if (buffered > maxBuffered) maxBuffered = buffered;
    }
    clearInterval(drainer);
    const el = Date.now() - t0;
    check("pacer: simulated send buffer never exceeds the high-water mark under a slow sink",
      maxBuffered <= UPLOAD_PACE_HIGH_WATER_BYTES && sentFrames === N && el >= 400,
      { maxBuffered, sentFrames, el });
  }
  // A closed channel must interrupt a pacing wait immediately.
  {
    let closed = false;
    const pacer = new UploadPacer(() => 900 * 1024, () => closed, { pollMs: 5 });
    const p = pacer.beforeSend(1024);
    setTimeout(() => { closed = true; }, 30);
    let threw = "";
    try { await p; } catch (e) { threw = String((e && e.message) || e); }
    check("pacer: channel close interrupts the pacing wait (no hang on abort)",
      /channel closed/.test(threw), threw);
  }
  // A buffer that never drains must fail on the stall cap, not hang.
  {
    const pacer = new UploadPacer(() => 900 * 1024, () => false, { pollMs: 5, stallMs: 120 });
    let threw = "";
    try { await pacer.beforeSend(1024); } catch (e) { threw = String((e && e.message) || e); }
    check("pacer: an undraining buffer fails on the stall cap instead of hanging",
      /pacing stalled/.test(threw), threw);
  }
  // Rate fallback when the runtime cannot report bufferedAmount.
  {
    const pacer = new UploadPacer(() => -1, () => false, { fallbackWireRate: 2 * 1024 * 1024 });
    const t0 = Date.now();
    for (let i = 0; i < 16; i++) await pacer.beforeSend(128 * 1024);
    const el = Date.now() - t0;
    check("pacer: rate fallback holds the long-run wire rate near the cap",
      el >= 600 && el <= 5000 && UPLOAD_PACE_FALLBACK_WIRE_RATE === 2 * 1024 * 1024, { el });
  }
  // Dual mode: the wire-rate bucket caps sends even when the window
  // is armed and the local buffer stays empty — the production
  // failure mode (backlog hidden downstream in the relay) is exactly
  // "window never engages", so the bucket must not depend on it.
  {
    const pacer = new UploadPacer(() => 0, () => false, { wireRate: 256 * 1024, pollMs: 5 });
    const t0 = Date.now();
    for (let i = 0; i < 8; i++) await pacer.beforeSend(128 * 1024);
    const el = Date.now() - t0;
    const s = pacer.stats();
    check("pacer dual-mode: token bucket caps the wire rate even with an empty, observable buffer",
      el >= 3000 && el <= 12000 && s.mode === "window" && s.rateWaits >= 1 && s.windowWaits === 0,
      { el, s });
  }
  // Stats: window mode records waits, wait time and the deepest
  // buffer observed — the runtime evidence the room logs per upload.
  {
    let buffered = 600 * 1024;
    const drainer = setInterval(() => { buffered = Math.max(0, buffered - 32 * 1024); }, 10);
    const pacer = new UploadPacer(() => buffered, () => false, { pollMs: 5, wireRate: 1024 * 1024 * 1024 });
    await pacer.beforeSend(175 * 1024);
    await pacer.beforeSend(1024);
    clearInterval(drainer);
    const s = pacer.stats();
    check("pacer stats: window mode reports mode/waits/waitMs/maxBuffered/frames",
      s.mode === "window" && s.waits >= 1 && s.windowWaits >= 1 && s.waitMs > 0 && s.maxBuffered >= 600 * 1024 && s.frames === 2, s);
  }
  // Stats: unobservable buffer reports rate mode; a never-full
  // buffer reports window mode with zero waits.
  {
    const pRate = new UploadPacer(() => -1, () => false, { fallbackWireRate: 64 * 1024 * 1024 });
    await pRate.beforeSend(1024);
    const sRate = pRate.stats();
    const pWin = new UploadPacer(() => 0, () => false, { wireRate: 1024 * 1024 * 1024 });
    await pWin.beforeSend(1024);
    const sWin = pWin.stats();
    check("pacer stats: rate fallback reports mode=rate; idle window reports waits=0",
      sRate.mode === "rate" && sRate.frames === 1 && sWin.mode === "window" && sWin.waits === 0 && sWin.maxBuffered === 0,
      { sRate, sWin });
  }
  // Generation marker + stats plumbing pins (worker side).
  {
    const wsrc = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
    check("pacing generation marker: progress text carries the pace tag + live queue depth, completion carries pace stats",
      wsrc.includes("·恒速·队列") && wsrc.includes("配速统计") && wsrc.includes("pace = up.pace || null") && wsrc.includes("return { size, pace, sha256 }"));
  }
}

console.log("== NOSUB-CHAT: provider-less paseo peer is covered by the main agent ==");
{
  // --- unit: the shared routing rule (server + page mirror) ---
  const pcN = { kind: "paseo", enabled: true };
  check("cloud route: local backend + enabled paseo channel -> main agent takes",
    cloudAgentTakesPeer({ agentBackend: "local", provider: "", effProvider: "", cloud: pcN }) === true);
  check("cloud route: legacy peer provider choice does not change main-agent routing",
    cloudAgentTakesPeer({ agentBackend: "local", provider: "pi", effProvider: "", cloud: pcN }) === true);
  check("cloud route: a legacy provider in the cloud row does not change main-agent routing",
    cloudAgentTakesPeer({ agentBackend: "local", provider: "", effProvider: "", cloud: { kind: "paseo", enabled: true, provider: "pi" } }) === true);
  check("cloud route: an announced legacy provider does not change main-agent routing",
    cloudAgentTakesPeer({ agentBackend: "local", provider: "", effProvider: "claude", cloud: pcN }) === true);
  check("nosub: explicit cloud backend takes even with no cloud row",
    cloudAgentTakesPeer({ agentBackend: "cloud", provider: "", effProvider: "", cloud: null }) === true);
  check("nosub: no cloud channel + no provider -> not taken (adapter-only peer)",
    cloudAgentTakesPeer({ agentBackend: "local", provider: "", effProvider: "", cloud: null }) === false);
  check("nosub: disabled paseo channel -> not taken",
    cloudAgentTakesPeer({ agentBackend: "local", provider: "", effProvider: "", cloud: { kind: "paseo", enabled: false, provider: "" } }) === false);
  check("cloud route: an enabled ssh channel takes the peer too",
    cloudAgentTakesPeer({ agentBackend: "local", provider: "", effProvider: "", cloud: { kind: "ssh", enabled: true } }) === true);

  // --- source pins: home learning write-back + stale copy gone ---
  const srcN = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("nosub: home probe + D1 write-back + fs-meta sync present in the paseo file-tool path",
    srcN.includes("async learnPaseoHome(") && srcN.includes("UPDATE paseo_cloud_peers SET home = ? WHERE id = ?") && srcN.includes("this.learnPaseoHome(paseoRow, paseoClient)"));
  check("nosub copy: sidebar help + help modal no longer demand Adapter ALLOW_EXEC",
    !srcN.includes("需对方 Adapter 开 ALLOW_EXEC") && !srcN.includes("需要对方机器的 Adapter 开启"));

  // --- integration: routing + home learning through the real DO ---
  const MASTER_N = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const waitsN = [];
  const grabWaitN = (p) => { if (p && p.then) waitsN.push(Promise.resolve(p).catch(() => {})); };
  const drainN = async () => {
    let guard = 0;
    while (waitsN.length && guard++ < 300) { const b = waitsN.splice(0); await Promise.all(b); await tick(2); }
  };
  let roomN = null;
  const dispatchedN = [];
  const ROOMS_N = {
    idFromName: (n) => n,
    get: () => ({
      fetch: async (urlStr, init = {}) => {
        const url = new URL(urlStr);
        const body = init.body ? JSON.parse(init.body) : {};
        if (url.pathname === "/internal/agent-step" && roomN) {
          return roomN.fetch({ url: "https://mesh-room" + url.pathname, headers: { get: () => null }, json: async () => body });
        }
        if (url.pathname === "/internal/dispatch") { dispatchedN.push(body); return Response.json({ delivered: true }); }
        if (url.pathname === "/internal/broadcast") return Response.json({ ok: true });
        return Response.json({ error: "n/a" }, 404);
      },
    }),
  };
  const envN = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS: ROOMS_N, SSH_MASTER_KEY: MASTER_N };
  const stateN = {
    waitUntil: grabWaitN,
    storage: { _alarm: null, async getAlarm() { return this._alarm; }, async setAlarm(t) { this._alarm = t; } },
  };
  roomN = new MeshRoom(stateN, envN);
  const ctxN = { waitUntil: grabWaitN };
  const callN = (path, { method = "GET", token, body } = {}) => {
    const headers = { "content-type": "application/json" };
    if (token) headers["x-mesh-token"] = token;
    return worker.fetch(new Request("https://mesh.test" + path, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    }), envN, ctxN);
  };
  const TOKN = "test-token-123";
  const NID = "srv_nosub";
  const offerN = { serverId: NID, daemonPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relay: { endpoint: "relay.paseo.sh:443", useTls: true } };
  const encN = await encryptCloudSshKey(MASTER_N, JSON.stringify(offerN));
  // page-added peer shape: cloud row enabled, cwd/provider/home/files_dir ALL empty
  await envN.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(NID, encN.keyEnc, encN.keyIv, 1, "", "", "", "", "/", Date.now()).run();
  await envN.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(NID, "nosubpeer", "nosub", "relay.paseo.sh:443", "[]", "[]", "nosub test peer", "paseo").run();
  await markPeerOnline(envN, NID, true);
  // twin WITH a local provider (cloud-row provider set): must stay local
  const HID2 = "srv_hasprov";
  await envN.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(HID2, encN.keyEnc, encN.keyIv, 1, "/home/fake", "pi", "/home/fake", "", "/", Date.now()).run();
  await envN.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(HID2, "hasprovpeer", "hasprov", "relay.paseo.sh:443", "[\"pi\"]", "[]", "has-provider test peer", "paseo").run();
  await markPeerOnline(envN, HID2, true);

  // fake paseo client: terminal screen the home probe can read + a listable home
  let screenN = "";
  let sawCmdN = "";
  const fakeClientN = {
    connected: false,
    async connect() { this.connected = true; },
    isConnected() { return this.connected; },
    securityMode() { return "protected"; },
    onClose(cb) { this._onClose = cb; },
    close() { this.connected = false; },
    async fetchAgents() { return []; },
    async createTerminal() { screenN = ""; sawCmdN = ""; return { terminalId: "term-n1" }; },
    async subscribeTerminal(id, onData) { this._onData = onData; },
    async terminalInput(id, msg) {
      const data = (msg && msg.data) || "";
      screenN += data;
      if (data.includes("MESH_HOME_VAL")) sawCmdN = data;
      if (data.includes("__MESH_EXEC_DONE_")) {
        if (sawCmdN.includes("MESH_HOME_VAL")) screenN += "MESH_HOME_VAL=[/home/learned]\n";
        screenN += data.replace("$?", "0").replace("%ERRORLEVEL%", "0");
      }
    },
    async captureTerminal() { return screenN; },
    async killTerminal() {},
    async listDirectory(cwd) { return { path: cwd, entries: [{ name: "probe.txt", path: "probe.txt", kind: "file", size: 3, modifiedAt: "v1" }] }; },
  };
  _setPaseoEngineForTests({ connectPeer() { return fakeClientN; } });

  const origFetchN = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://llm.test/")) {
      if (u.includes("/models")) return Response.json({ data: [{ id: "fake-model-1" }] });
      const body = JSON.parse(init.body || "{}");
      const msgs = body.messages || [];
      const tools = msgs.filter((m) => m.role === "tool");
      const msg = { role: "assistant", content: null };
      if (tools.length === 0) msg.tool_calls = [{ id: "call_n1", type: "function", function: { name: "list_dir", arguments: JSON.stringify({ peer_id: NID, path: "~" }) } }];
      else msg.content = "已列出家目录。";
      return Response.json({ choices: [{ message: msg }], usage: { prompt_tokens: 40, completion_tokens: 8 } });
    }
    return origFetchN(url, init);
  };
  const rEpN = await callN("/api/llm/endpoints", { method: "POST", token: TOKN, body: { name: "假端点N", baseUrl: "https://llm.test/v1", apiKey: "sk-N-SECRET", defaultModel: "fake-model-1" } });
  const epIdN = (await rEpN.json()).endpoint.id;
  await callN("/api/llm/settings", { method: "PUT", token: TOKN, body: { activeEndpointId: epIdN, activeModel: "fake-model-1", defaultMode: "ask", maxSteps: 12, budgetTokens: 200000, approvalTimeoutS: 300, runTimeoutMin: 30, redactToolResults: true } });

  const mN = await createMessageWithTasks(envN, { sender: "user", text: "@nosub 看看家目录里有什么", hop: 0, kind: "chat" });
  const tN = mN.tasks && mN.tasks[0];
  check("nosub routing: provider-less paseo peer (backend=local) starts a cloud run, not a dispatch",
    !!tN && tN.status === "running" && dispatchedN.length === 0, tN && { status: tN.status, dispatched: dispatchedN.length });
  // The run row is inserted by the room when the agent-step lands,
  // which can trail the createMessageWithTasks return: poll for it.
  // (The memory shim has no agent_runs-by-peer_id query branch, so
  // filter the full table in JS.)
  const runsForN = async (batchId) => (await envN.DB.prepare("SELECT * FROM agent_runs").all()).results.filter((r) => r.batch_id === batchId);
  let runN = null;
  for (let i = 0; i < 300; i++) {
    await drainN();
    runN = (await runsForN(tN.batchId))[0] || null;
    if (runN && runN.status === "done") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  check("nosub routing: a cloud-role agent_run exists for the batch", !!runN && runN.peer_id === "mesh-cloud-role", runN && runN.id);
  check("nosub: the run completes (list_dir rode the learned home)", !!runN && runN.status === "done", runN && runN.status);
  const prowN = (await envN.DB.prepare("SELECT * FROM paseo_cloud_peers WHERE id = ?").bind(NID).all()).results[0];
  check("nosub: probed home persisted to paseo_cloud_peers.home", !!prowN && prowN.home === "/home/learned", prowN && prowN.home);
  const peerN = (await listPeers(envN)).find((p) => p.serverId === NID);
  check("nosub: fs meta synced from the learned home (file page cured too)", !!peerN && peerN.fsHome === "/home/learned", peerN && peerN.fsHome);

  const mH2 = await createMessageWithTasks(envN, { sender: "user", text: "@hasprov 干活", hop: 0, kind: "chat" });
  const tH2 = mH2.tasks && mH2.tasks[0];
  const h2TaskRows = (await envN.DB.prepare("SELECT * FROM tasks WHERE batch_id = ?").bind(tH2 && tH2.batchId).all()).results;
  check("primary routing: a peer with legacy provider metadata runs directly and creates no child task",
    !!tH2 && tH2.status === "running" && dispatchedN.length === 0 && h2TaskRows.length === 1, { task: tH2, taskCount: h2TaskRows.length, dispatched: dispatchedN.length });
  let runH2 = null;
  for (let i = 0; i < 300; i++) {
    await drainN();
    runH2 = (await runsForN(tH2.batchId))[0] || null;
    if (runH2 && runH2.status === "done") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  check("unify routing: the has-provider peer's cloud run completes via the cloud channel",
    !!runH2 && runH2.status === "done", runH2 && runH2.status);

  globalThis.fetch = origFetchN;
  _setPaseoEngineForTests(null);
}

console.log("== winfm: drive-root list fallback + tree-root follow + path normalisation ==");
{
  // paseoSplitAbsPath pins: a drive root's direct child splits to
  // the root itself as parent, never the drive-relative "E:".
  const sp1 = paseoSplitAbsPath("E:\\ubuntu", "\\");
  check("winfm: split of a drive-root child gives the root as parent", sp1.parent === "E:\\" && sp1.base === "ubuntu", sp1);
  const sp2 = paseoSplitAbsPath("E:\\", "\\");
  check("winfm: split of the drive root itself is parent=root base=''", sp2.parent === "E:\\" && sp2.base === "", sp2);
  const sp3 = paseoSplitAbsPath("C:\\a\\b.txt", "\\");
  check("winfm: split of a deep windows path unchanged", sp3.parent === "C:\\a" && sp3.base === "b.txt", sp3);
  const sp4 = paseoSplitAbsPath("E:\\ubuntu\\app\\f.txt", "\\");
  check("winfm: split below the root child unchanged", sp4.parent === "E:\\ubuntu\\app" && sp4.base === "f.txt", sp4);

  // Page pins + grab-tested fmNormPath / fmTreeRootFor.
  const rW = await call("/classic");
  const htmlW = await rW.text();
  check("winfm: page has fmNormPath + fmTreeRootFor + fmSyncTreeRoot",
    htmlW.includes("function fmNormPath(") && htmlW.includes("function fmTreeRootFor(") && htmlW.includes("function fmSyncTreeRoot("));
  check("winfm: tree renders from treeRoot, picker starts at treeRoot",
    htmlW.includes("st.treeRoot || st.home") && htmlW.includes("fmPickLoad(pickRoot)") && htmlW.includes("fmState(fmPeer).treeRoot || c.home"));
  const srcW = fs.readFileSync("./worker/worker.js", "utf8");
  check("winfm: paseoListDir fallback wired into fs list + copy walk",
    srcW.includes("await this.paseoListDir(client, row, abs)") && srcW.includes("this.paseoListDir(client, row, absDir)") && srcW.includes("async paseoListDirViaExec("));
  check("winfm: fmLoad syncs the tree root on all three exits (cache, network, failure)",
    (srcW.match(/fmSyncTreeRoot\(peerId\)/g) || []).length >= 3, (srcW.match(/fmSyncTreeRoot\(peerId\)/g) || []).length);
  const scriptW = htmlW.slice(htmlW.indexOf("function esc"));
  const grabW = (name) => {
    const start = scriptW.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = scriptW.indexOf("{", start);
    for (; i < scriptW.length; i++) { if (scriptW[i] === "{") depth++; else if (scriptW[i] === "}") { depth--; if (!depth) break; } }
    return scriptW.slice(start, i + 1);
  };
  const sbW = { console };
  vm.createContext(sbW);
  vm.runInContext(grabW("fmNormPath") + "\n" + grabW("fmTreeRootFor"), sbW);
  const norm = (p, s) => vm.runInContext("fmNormPath(" + JSON.stringify(p) + ", " + JSON.stringify(s) + ")", sbW);
  check("winfm: fmNormPath collapses the E: / E:/ / root spellings to one canonical root",
    norm("E:", "\\") === "E:\\" && norm("E:/", "\\") === "E:\\" && norm("E:\\", "\\") === "E:\\",
    [norm("E:", "\\"), norm("E:/", "\\")]);
  check("winfm: fmNormPath folds doubled separators + trailing sep (win + posix)",
    norm("E://ubuntu//app/", "\\") === "E:\\ubuntu\\app" && norm("E:\\ubuntu\\", "\\") === "E:\\ubuntu" && norm("/home//hatch/", "/") === "/home/hatch" && norm("/", "/") === "/");
  check("winfm: fmNormPath keeps a UNC share root trailing sep, drops deeper ones",
    norm("\\\\srv\\share\\dir\\", "\\") === "\\\\srv\\share\\dir" && norm("\\\\srv\\share\\", "\\") === "\\\\srv\\share\\");
  const rootFor = (st, c) => vm.runInContext("fmTreeRootFor(" + JSON.stringify(st) + ", " + JSON.stringify(c) + ")", sbW);
  check("winfm: tree root follows the browsed drive, stays home under home, posix outside = cwd",
    rootFor({ cwd: "E:\\ubuntu\\app", home: "C:\\Users\\Administrator", sep: "\\" }, { sep: "\\" }) === "E:\\" &&
    rootFor({ cwd: "C:\\Users\\Administrator\\docs", home: "C:\\Users\\Administrator", sep: "\\" }, { sep: "\\" }) === "C:\\Users\\Administrator" &&
    rootFor({ cwd: "/tmp/x", home: "/home/hatch", sep: "/" }, { sep: "/" }) === "/tmp/x" &&
    rootFor({ cwd: "/home/hatch/a", home: "/home/hatch", sep: "/" }, { sep: "/" }) === "/home/hatch");

  // paseoListDir behaviour on a bare MeshRoom prototype instance:
  // the fallback fires ONLY on the realpath fingerprint, shapes
  // rows like daemon entries, and rethrows the ORIGINAL daemon
  // error when the fallback itself fails.
  const roomW = Object.create(MeshRoom.prototype);
  const winRow = { id: "winfake", sep: "\\", cwd: "E:\\ubuntu\\app", home: "C:\\Users\\Administrator" };
  const mkWinClient = (opts) => {
    const terms = new Map(); let seq = 0;
    const files = new Map();
    const LS_JSON = JSON.stringify([
      { name: "System Volume Information", kind: "directory", size: null, modifiedAt: "2026-11-20T00:00:00.0000000Z" },
      { name: "DumpStack.log.tmp", kind: "file", size: 8192, modifiedAt: "2026-11-21T00:00:00.0000000Z" },
      { name: "ubuntu", kind: "directory", size: null, modifiedAt: "2026-11-22T00:00:00.0000000Z" },
    ]);
    return {
      termCount: () => seq,
      fileCount: () => files.size,
      async listDirectory(abs) {
        if (opts.listErr) throw new Error(opts.listErr);
        return { path: abs, entries: [{ name: "ok.txt", kind: "file", size: 3, modifiedAt: "2026-01-01T00:00:00.000Z" }] };
      },
      async readFileBytes(cwd, path) {
        const key = cwd + "|" + path;
        if (!files.has(key)) throw new Error("file not found: " + path);
        const bytes = new TextEncoder().encode(files.get(key));
        return { bytes, size: bytes.length, mime: "application/json", modifiedAt: "2026-11-24T00:00:00.000Z", revision: "v1", kind: "text" };
      },
      async deleteFileEntry({ cwd, path }) { files.delete(cwd + "|" + path); },
      async createTerminal() { const id = "wt" + (++seq); terms.set(id, { buf: "", done: new Set() }); return { terminalId: id }; },
      async subscribeTerminal() {},
      terminalInput(id, message) { const t = terms.get(id); if (t && message.type === "input") t.buf += message.data; },
      async captureTerminal(id) {
        const t = terms.get(id); if (!t) return "";
        const out = [];
        for (const raw of t.buf.split("\r")) {
          const line = raw.replace(/\n/g, "");
          if (!line) continue;
          out.push(line);
          if (t.done.has(line)) continue;
          t.done.add(line);
          if (line.includes("WriteAllText") && !opts.psFail) {
            const wm = /WriteAllText\('([^']+)'/.exec(line);
            if (wm) {
              const full = wm[1].replace(/\//g, "\\");
              const bi = full.lastIndexOf("\\");
              files.set(full.slice(0, bi) + "|" + full.slice(bi + 1), LS_JSON);
            }
          }
          const m = /^echo __MESH_EXEC_DONE_(\S+?)_%ERRORLEVEL%$/.exec(line.trim());
          if (m) out.push("__MESH_EXEC_DONE_" + m[1] + "_" + (opts.psFail ? "1" : "0"));
        }
        return out.join("\n");
      },
      async killTerminal(id) { terms.delete(id); },
    };
  };
  const REALPATH_ERR = "EPERM: operation not permitted, realpath 'E:\\System Volume Information'";
  const cOk = mkWinClient({});
  const plain = await roomW.paseoListDir(cOk, winRow, "E:\\ubuntu");
  check("winfm: a healthy listing passes through untouched, no exec spent", plain.length === 1 && plain[0].name === "ok.txt" && cOk.termCount() === 0, plain);
  const cFb = mkWinClient({ listErr: REALPATH_ERR });
  const fb = await roomW.paseoListDir(cFb, winRow, "E:\\");
  check("winfm: realpath failure on a drive root falls back to PowerShell-shaped entries",
    fb.length === 3 && fb[0].name === "System Volume Information" && fb[0].kind === "directory" && fb[0].size === null && fb[1].size === 8192 && fb[2].kind === "directory", fb);
  check("winfm: the listing scratch file is cleaned up after the read-back", cFb.fileCount() === 0, cFb.fileCount());
  const cFbFail = mkWinClient({ listErr: REALPATH_ERR, psFail: true });
  let fbErr = null;
  try { await roomW.paseoListDir(cFbFail, winRow, "E:\\"); } catch (e) { fbErr = e; }
  check("winfm: when the fallback also fails the ORIGINAL daemon error surfaces",
    !!fbErr && String(fbErr.message || fbErr).includes("realpath"), fbErr && fbErr.message);
  const cEnoent = mkWinClient({ listErr: "ENOENT: no such file or directory, realpath 'E:\\nope'", psFail: true });
  let enoentErr = null;
  try { await roomW.paseoListDir(cEnoent, winRow, "E:\\nope"); } catch (e) { enoentErr = e; }
  check("winfm: a missing dir whose daemon error also names realpath still surfaces its original error (fallback refuses non-directories)",
    !!enoentErr && String(enoentErr.message || enoentErr).includes("ENOENT"), enoentErr && enoentErr.message);
  const cPlain = mkWinClient({ listErr: "directory not found: E:\\nope" });
  let plainErr = null;
  try { await roomW.paseoListDir(cPlain, winRow, "E:\\nope"); } catch (e) { plainErr = e; }
  check("winfm: a non-realpath error never enters the fallback (no terminal spent)",
    !!plainErr && String(plainErr.message || plainErr).includes("directory not found") && cPlain.termCount() === 0, plainErr && plainErr.message);
  const cPosix = mkWinClient({ listErr: "EPERM: operation not permitted, realpath '/x'" });
  let posixErr = null;
  try { await roomW.paseoListDir(cPosix, { id: "pfake", sep: "/", cwd: "/home/x", home: "/home/x" }, "/"); } catch (e) { posixErr = e; }
  check("winfm: POSIX peers never take the PowerShell fallback",
    !!posixErr && String(posixErr.message || posixErr).includes("realpath") && cPosix.termCount() === 0, posixErr && posixErr.message);
}

// =====================================================================
// == WS-AUTO: workspace auto-adaptation on client connect. A paseo
// == daemon refuses terminals outside a registered workspace; the
// == room repairs that in the background when a client connects:
// == healthy peers untouched, empty cwd adopted, zero-workspace
// == daemons get open_project at cwd / learned home, failures
// == back off without breaking the peer.
// =====================================================================
console.log("== ws-auto: workspace auto-adaptation (fake engine) ==");
{
  check("wsauto: paseoPathWithin posix prefix semantics",
    paseoPathWithin("/home/a/b", "/home/a", "/") === true &&
    paseoPathWithin("/home/a", "/home/a", "/") === true &&
    paseoPathWithin("/home/ab", "/home/a", "/") === false &&
    paseoPathWithin("/anything", "/", "/") === true &&
    paseoPathWithin("", "/home/a", "/") === false);
  check("wsauto: paseoPathWithin windows semantics (case + slash folding, drive root)",
    paseoPathWithin("E:\\ubuntu\\app", "e:\\ubuntu", "\\") === true &&
    paseoPathWithin("E:/ubuntu/app", "E:\\ubuntu", "\\") === true &&
    paseoPathWithin("E:\\ubuntu2", "E:\\ubuntu", "\\") === false &&
    paseoPathWithin("E:\\", "E:\\", "\\") === true &&
    paseoPathWithin("E:\\x", "E:\\", "\\") === true);

  const MASTER_W = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const envW = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS, SSH_MASTER_KEY: MASTER_W };
  const stateW = {
    waitUntil: (p) => { if (p && p.catch) p.catch(() => {}); },
    storage: { _alarm: null, async getAlarm() { return this._alarm; }, async setAlarm(t) { this._alarm = t; } },
  };
  const roomW = new MeshRoom(stateW, envW);
  const untilAsyncW = async (fn, timeoutMs = 9000, label = "") => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 10)); }
    console.log("  (untilAsyncW timed out:", label + ")");
    return false;
  };
  // One scripted fake daemon per peer; call counts and the workspace
  // registry live in the script object, clients are thin wrappers.
  const mkWsPeer = (script) => {
    const calls = { fetch: 0, open: [], termCreate: [], list: [] };
    const state = { workspaces: [...(script.workspaces || [])] };
    const terms = new Map();
    const client = {
      connected: false,
      async connect() { this.connected = true; },
      isConnected() { return this.connected; },
      securityMode() { return "protected"; },
      onClose(cb) { this._onClose = cb; },
      close() { this.connected = false; },
      async fetchAgents() { return []; },
      async fetchWorkspaces() {
        calls.fetch++;
        if (script.failFetch) throw new Error("fetch_workspaces exploded");
        return state.workspaces.map((d) => ({ id: "wks_" + d, workspaceDirectory: d }));
      },
      async openProject(cwd) {
        calls.open.push(cwd);
        if (!state.workspaces.includes(cwd)) state.workspaces.push(cwd);
        return { id: "wks_" + cwd, workspaceDirectory: cwd };
      },
      async createTerminal({ cwd }) {
        calls.termCreate.push(cwd);
        const covered = state.workspaces.some((d) => cwd === d || (typeof cwd === "string" && cwd.startsWith(d.endsWith("/") ? d : d + "/")));
        if (!covered) throw new Error("workspaceId is required");
        const id = "wt-" + calls.termCreate.length + "-" + Math.random().toString(36).slice(2, 7);
        terms.set(id, { cwd, buf: "", onData: null });
        return { terminalId: id };
      },
      async subscribeTerminal(id, onData) { const t = terms.get(id); if (t) t.onData = onData; },
      terminalInput(id, message) {
        const t = terms.get(id); if (!t || message.type !== "input") return;
        t.buf += message.data;
        if (t.onData) t.onData(new TextEncoder().encode(message.data));
      },
      async captureTerminal(id) {
        const t = terms.get(id); if (!t) return "";
        const out = [];
        for (const l of t.buf.split("\n")) {
          out.push(l);
          const m = /^echo __MESH_EXEC_DONE_(\S+?)_\$\?$/.exec(l.trim());
          if (m) out.push(`__MESH_EXEC_DONE_${m[1]}_0`);
          else if (l.includes("MESH_HOME_VAL=[$HOME]") && script.homeEcho) out.push(`MESH_HOME_VAL=[${script.homeEcho}]`);
        }
        return out.join("\n");
      },
      async killTerminal(id) { terms.delete(id); },
      async listDirectory(cwd, path) {
        calls.list.push([cwd, path]);
        if (path === "~" && script.tildeRel) return { path: script.tildeRel, entries: script.tildeEntries || [] };
        if (script.tildeAbs && path === script.tildeAbs) return { path: script.tildeRel, entries: script.tildeVerifyEntries || script.tildeEntries || [] };
        if (path === "~") {
          if (script.tildePath) return { path: script.tildePath, entries: [] };
          throw new Error("no such directory: ~");
        }
        if (path === "/home") return { path: "/home", entries: (script.homeKids || []).map((n) => ({ name: n, kind: "directory" })) };
        return { path: cwd, entries: [] };
      },
      async directorySuggestions() { return { suggestions: (script.suggestions || []).map((p) => ({ path: p })) }; },
    };
    return { client, calls, state };
  };
  const scriptsW = {
    srv_ws_healthy: mkWsPeer({ workspaces: ["/home/a"] }),
    srv_ws_learn: mkWsPeer({ workspaces: ["/home/b/other", "/home/b"] }),
    srv_ws_zero: mkWsPeer({ workspaces: [], tildePath: "/home/c" }),
    srv_ws_cwd: mkWsPeer({ workspaces: [], homeEcho: "/home/d" }),
    srv_ws_fail: mkWsPeer({ workspaces: ["/home/e"], failFetch: true }),
    srv_ws_rootcwd: mkWsPeer({ workspaces: ["/home/f"] }),
    srv_ws_rootzero: mkWsPeer({ workspaces: [] }),
    srv_ws_rel: mkWsPeer({ workspaces: [], tildeRel: "root", tildeAbs: "/root", tildeEntries: [{ name: ".paseo", kind: "directory" }, { name: ".bashrc", kind: "file" }] }),
    srv_ws_relbad: mkWsPeer({ workspaces: [], tildeRel: "root", tildeAbs: "/root", tildeEntries: [{ name: ".paseo", kind: "directory" }], tildeVerifyEntries: [{ name: "other", kind: "directory" }], homeKids: ["x", "y"] }),
  };
  _setPaseoEngineForTests({
    connectPeer(o) { const s = scriptsW[o.serverId]; if (!s) throw new Error("unknown peer " + o.serverId); return s.client; },
  });
  const seedWsPeer = async (id, cfg) => {
    const offer = { serverId: id, daemonPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relay: { endpoint: "relay.paseo.sh:443", useTls: true } };
    const enc = await encryptCloudSshKey(MASTER_W, JSON.stringify(offer));
    await envW.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, enc.keyEnc, enc.keyIv, 1, cfg.cwd || "", "", cfg.home || "", cfg.files_dir || "", cfg.sep || "/", Date.now()).run();
    await envW.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, id, id, "relay.paseo.sh:443", "[]", "[]", "ws-auto test peer", "paseo").run();
  };
  await seedWsPeer("srv_ws_healthy", { cwd: "/home/a", home: "/home/a", files_dir: "/home/a/paseo-mesh-files" });
  await seedWsPeer("srv_ws_learn", { cwd: "", home: "/home/b", files_dir: "" });
  await seedWsPeer("srv_ws_zero", { cwd: "", home: "", files_dir: "" });
  await seedWsPeer("srv_ws_cwd", { cwd: "/work/d", home: "", files_dir: "" });
  await seedWsPeer("srv_ws_fail", { cwd: "/home/e", home: "/home/e", files_dir: "/home/e/paseo-mesh-files" });
  await seedWsPeer("srv_ws_rootcwd", { cwd: "/", home: "/home/f", files_dir: "/home/f/paseo-mesh-files" });
  await seedWsPeer("srv_ws_rootzero", { cwd: "/", home: "/home/g", files_dir: "" });
  await seedWsPeer("srv_ws_rel", { cwd: "", home: "", files_dir: "" });
  await seedWsPeer("srv_ws_relbad", { cwd: "", home: "", files_dir: "" });
  const cfgRowW = async (id) => (await envW.DB.prepare("SELECT * FROM paseo_cloud_peers WHERE id = ?").bind(id).all()).results[0];
  const healthyBefore = JSON.stringify(await cfgRowW("srv_ws_healthy"));

  // The presence sweep connects every peer; each connect runs a pass.
  await roomW.alarm();
  const settledW = await untilAsyncW(async () =>
    ["srv_ws_healthy", "srv_ws_learn", "srv_ws_zero", "srv_ws_cwd", "srv_ws_rootcwd", "srv_ws_rootzero", "srv_ws_rel"].every((id) => (roomW.wsAuto.get(id) || {}).state === "ok") &&
    (roomW.wsAuto.get("srv_ws_fail") || {}).state === "failed" &&
    (roomW.wsAuto.get("srv_ws_relbad") || {}).state === "failed", 12000, "ws-auto passes settle");
  check("wsauto: passes settle for all nine scripted peers", !!settledW,
    Object.fromEntries([...roomW.wsAuto].map(([k, v]) => [k, v.state + ":" + (v.action || v.lastError || "")])));

  // A: healthy — read-only, zero writes, zero probes.
  const cA = scriptsW.srv_ws_healthy;
  check("wsauto: healthy peer fetched workspaces exactly once, nothing opened, no terminal spent",
    cA.calls.fetch === 1 && cA.calls.open.length === 0 && cA.calls.termCreate.length === 0, cA.calls);
  check("wsauto: healthy peer config row is byte-identical afterwards",
    JSON.stringify(await cfgRowW("srv_ws_healthy")) === healthyBefore);
  check("wsauto: healthy verdict recorded as action=healthy",
    (roomW.wsAuto.get("srv_ws_healthy") || {}).action === "healthy", roomW.wsAuto.get("srv_ws_healthy"));

  // B: cwd adopted — the workspace rooted at home wins over the
  // first-listed one; files_dir filled; verified by one terminal.
  const cB = scriptsW.srv_ws_learn;
  const rowB = await cfgRowW("srv_ws_learn");
  check("wsauto: empty cwd adopted from the workspace rooted at home (not the first listed)",
    !!rowB && rowB.cwd === "/home/b" && cB.calls.open.length === 0, rowB);
  check("wsauto: adopted peer files_dir filled from home + verified with one terminal",
    !!rowB && rowB.files_dir === "/home/b/paseo-mesh-files" && cB.calls.termCreate.length === 1 && cB.calls.termCreate[0] === "/home/b",
    { rowB, termCreate: cB.calls.termCreate });
  check("wsauto: adopt action recorded", ((roomW.wsAuto.get("srv_ws_learn") || {}).action || "").includes("cwd-adopted"),
    roomW.wsAuto.get("srv_ws_learn"));

  // C: zero workspaces + zero config — home learned over the file
  // channel ("~"), workspace created there, full config filled.
  const cC = scriptsW.srv_ws_zero;
  const rowC = await cfgRowW("srv_ws_zero");
  check("wsauto: zero-workspace peer opened a project at the fs-learned home",
    cC.calls.open.length === 1 && cC.calls.open[0] === "/home/c", cC.calls.open);
  check("wsauto: zero-workspace peer config fully filled (cwd/home/files_dir)",
    !!rowC && rowC.cwd === "/home/c" && rowC.home === "/home/c" && rowC.files_dir === "/home/c/paseo-mesh-files", rowC);
  check("wsauto: zero-workspace peer verified by a terminal at the new cwd",
    cC.calls.termCreate.length === 1 && cC.calls.termCreate[0] === "/home/c", cC.calls.termCreate);
  const peersWC = await listPeers(envW);
  const pC = peersWC.find((p) => p.serverId === "srv_ws_zero");
  check("wsauto: fs meta synced to the peers row for the repaired peer",
    !!pC && pC.fsHome === "/home/c" && pC.fsRoot === "/home/c/paseo-mesh-files", pC);

  // D: zero workspaces but a configured cwd — open THERE (the
  // @company precedent); home then learned via the exec probe.
  const cD = scriptsW.srv_ws_cwd;
  const rowD = await cfgRowW("srv_ws_cwd");
  check("wsauto: zero-workspace peer with a configured cwd opened the project at the cwd",
    cD.calls.open.length === 1 && cD.calls.open[0] === "/work/d", cD.calls.open);
  check("wsauto: cwd-kept peer home + files_dir filled afterwards",
    !!rowD && rowD.cwd === "/work/d" && rowD.home === "/home/d" && rowD.files_dir === "/home/d/paseo-mesh-files", rowD);

  // F: root cwd ("/") with a real workspace — the placeholder is
  // adopted away, and no project is ever opened at the root.
  const cF = scriptsW.srv_ws_rootcwd;
  const rowF = await cfgRowW("srv_ws_rootcwd");
  check("wsauto: root cwd adopted to the real workspace, nothing opened at the root",
    !!rowF && rowF.cwd === "/home/f" && cF.calls.open.length === 0 &&
    ((roomW.wsAuto.get("srv_ws_rootcwd") || {}).action || "").includes("cwd-adopted"),
    { rowF, calls: cF.calls });

  // G: root cwd + zero workspaces — the project opens at the home,
  // never at "/".
  const cG = scriptsW.srv_ws_rootzero;
  const rowG = await cfgRowW("srv_ws_rootzero");
  check("wsauto: zero-workspace root-cwd peer opened at home, never at the root",
    cG.calls.open.length === 1 && cG.calls.open[0] === "/home/g" && !!rowG && rowG.cwd === "/home/g",
    { open: cG.calls.open, rowG });

  // H: zero workspaces + a daemon that reports "~" RELATIVE to the
  // requested cwd (the 0.12.0 shape): the home is the measured join
  // ("/" + "root"), trusted only because a second listing of the
  // joined path returned the same entry names.
  const cH = scriptsW.srv_ws_rel;
  const rowH = await cfgRowW("srv_ws_rel");
  check("wsauto: relative-tilde daemon home learned as the verified join (/root)",
    cH.calls.open.length === 1 && cH.calls.open[0] === "/root" && !!rowH && rowH.home === "/root" && rowH.cwd === "/root",
    { open: cH.calls.open, rowH });

  // I: same shape but the verification listing disagrees — the
  // join is NOT trusted, nothing is opened, and the pass fails
  // with the plain zero-workspaces reason (unknown stays unknown).
  const stI = roomW.wsAuto.get("srv_ws_relbad");
  check("wsauto: relative-tilde join rejected when the verification listing differs",
    !!stI && stI.state === "failed" && (stI.lastError || "").includes("no home could be learned") && scriptsW.srv_ws_relbad.calls.open.length === 0,
    stI);

  // E: fetch explodes — pass fails, the peer itself keeps working,
  // retries back off instead of hammering the daemon.
  const cE = scriptsW.srv_ws_fail;
  const stE = roomW.wsAuto.get("srv_ws_fail");
  check("wsauto: a failing pass is recorded with its reason, peer not blamed",
    !!stE && stE.state === "failed" && stE.fails === 1 && stE.lastError.includes("exploded"), stE);
  await envW.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind("task-ws-fail-exec", "batch-ws", "srv_ws_fail", "exec", "hostname", null, "dispatched", Date.now(), Date.now()).run();
  const djE = await (await roomW.fetch({
    url: "https://mesh-room/internal/dispatch",
    headers: { get: () => null },
    json: async () => ({ peerId: "srv_ws_fail", payload: { type: "exec", taskId: "task-ws-fail-exec", command: "hostname" } }),
  })).json();
  const execOkE = await untilAsyncW(async () => {
    const t = (await envW.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind("task-ws-fail-exec").all()).results[0];
    return t && t.status === "done";
  }, 9000, "ws-fail exec settle");
  check("wsauto: exec on the adaptation-failed peer still settles done (failure does not break the peer)",
    djE.delivered === true && !!execOkE, djE);
  const rowE = (await roomW.loadPaseoPeers(true)).find((r) => r.id === "srv_ws_fail");
  await roomW.ensurePaseoClient(rowE);
  check("wsauto: backoff suppresses an immediate retry (fetch count unchanged)",
    cE.calls.fetch === 1, cE.calls);
  roomW.wsAuto.get("srv_ws_fail").at = 0; // age the failure past the backoff
  await roomW.ensurePaseoClient(rowE);
  const retriedE = await untilAsyncW(async () => cE.calls.fetch === 2 && (roomW.wsAuto.get("srv_ws_fail") || {}).fails === 2, 6000, "ws-fail retry");
  check("wsauto: after the backoff expires a background retry runs and re-fails cleanly", !!retriedE,
    { fetch: cE.calls.fetch, st: roomW.wsAuto.get("srv_ws_fail") });

  // Once-per-connection: a healthy peer re-ensured on the same
  // client does not re-fetch.
  const rowA = (await roomW.loadPaseoPeers(true)).find((r) => r.id === "srv_ws_healthy");
  await roomW.ensurePaseoClient(rowA);
  check("wsauto: healthy peer is not re-measured on the same connection", cA.calls.fetch === 1, cA.calls);

  // Diag surface: the DO route answers with the gen tag + pass log,
  // and the token-authed edge route proxies it.
  const diagDo = await (await roomW.fetch({
    url: "https://mesh-room/internal/wsauto-status",
    headers: { get: () => null },
    json: async () => ({}),
  })).json();
  check("wsauto: DO status route reports gen + per-peer outcomes",
    diagDo.gen === "wsauto1" && diagDo.peers.srv_ws_healthy.action === "healthy" &&
    diagDo.peers.srv_ws_fail.state === "failed" && diagDo.peers.srv_ws_fail.lastError.includes("exploded"), diagDo);
  const ROOMS_W = {
    idFromName: (n) => n,
    get: () => ({
      fetch: (urlStr, init = {}) => roomW.fetch({
        url: urlStr,
        headers: { get: () => null },
        json: async () => (init.body ? JSON.parse(init.body) : {}),
      }),
    }),
  };
  const envW2 = { DB: envW.DB, MESH_TOKEN: "test-token-123", ROOMS: ROOMS_W, SSH_MASTER_KEY: MASTER_W };
  const diagEdge = await (await worker.fetch(new Request("https://mesh.test/api/diag/wsauto", {
    headers: { "x-mesh-token": "test-token-123" },
  }), envW2, ctx)).json();
  check("wsauto: edge diag route proxies the room status", diagEdge.gen === "wsauto1" && !!diagEdge.peers.srv_ws_zero, diagEdge);
  const diagAnon = await worker.fetch(new Request("https://mesh.test/api/diag/wsauto"), envW2, ctx);
  check("wsauto: edge diag route requires the mesh token", diagAnon.status === 401, diagAnon.status);
  _setPaseoEngineForTests(null);
}

// == FM-PASTE-TREE: the multi-peer paste dialog grows per-peer
// directory trees. Page pins + grab-tested root/base helpers; the
// live per-peer landing check runs on the real page (verify script).
{
  const rP = await call("/classic");
  const htmlP = await rP.text();
  check("fmpaste: page has the dialog session + tree machinery",
    htmlP.includes("var fmXDst = null") && htmlP.includes("function fmXDstTreeHtml(") &&
    htmlP.includes("function fmXDstToggle(") && htmlP.includes("function fmXDstRender(") &&
    htmlP.includes("function fmXDstRootFor(") && htmlP.includes("data-xdsttree"));
  check("fmpaste: dialog tree CSS in place, the long-path hint style retired",
    htmlP.includes(".fmXDstTree{") && htmlP.includes(".fmXDstDest{") && !htmlP.includes(".fmXDstRow .hint{"));
  const srcP = fs.readFileSync("./worker/worker.js", "utf8");
  check("FV-11: typed and selected paths feed the same per-target confirmation, validated as absolute",
    htmlP.includes("entry.dir = input.value") && htmlP.includes("entry.dir = input.value = path") && htmlP.includes("!fmIsAbs(dir, sep)")
      && htmlP.includes("targets.push({ peerId: peerId, name: peer.atName, dir: dir });"));
  check("FV-12: header drop opens confirmation and a directory drop uses the exact target",
    htmlP.includes("if (target.confirm) fmXDstOpen(clip, target.peerId);") && htmlP.includes("dir: target.dir }]);"));
  check("fmpaste: dialog trees ride the shared fetch path (no private list channel)",
    srcP.includes("fmTreeLoadKids(peerId, path)") && srcP.includes("fmPrefetch(peerId, path, st.listCache[path])"));
  check("fmpaste: toggle records the expand intent before riding an in-flight list",
    srcP.includes("entry.expanded[path] = !entry.expanded[path];") && srcP.includes("if (fmXDst === session) fmXDstRender();"));
  const scriptP = htmlP.slice(htmlP.indexOf("function esc"));
  const grabP = (name) => {
    const start = scriptP.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = scriptP.indexOf("{", start);
    for (; i < scriptP.length; i++) { if (scriptP[i] === "{") depth++; else if (scriptP[i] === "}") { depth--; if (!depth) break; } }
    return scriptP.slice(start, i + 1);
  };
  const sbP = { console };
  vm.createContext(sbP);
  vm.runInContext(
    "var fmStates = {};\n" +
    "function fmState(peerId){ return fmStates[peerId]; }\n" +
    "function fmConst(peerId){ return fmStates[peerId].__c; }\n" +
    grabP("fmTreeRootFor") + "\n" + grabP("fmXDstRootFor") + "\n" + grabP("fmXDstBase"), sbP);
  vm.runInContext(
    "fmStates.a = { treeRoot: 'E:\\\\', cwd: 'E:\\\\ubuntu\\\\app', home: 'C:\\\\Users\\\\Administrator', sep: '\\\\', __c: { sep: '\\\\', home: 'C:\\\\Users\\\\Administrator' } };\n" +
    "fmStates.b = { treeRoot: null, cwd: '/tmp/x', home: '/home/hatch', sep: '/', __c: { sep: '/', home: '/home/hatch' } };\n" +
    "fmStates.c = { treeRoot: null, cwd: '/home/hatch/a', home: '/home/hatch', sep: '/', __c: { sep: '/', home: '/home/hatch' } };", sbP);
  const rootForP = (pid) => vm.runInContext("fmXDstRootFor(" + JSON.stringify(pid) + ")", sbP);
  check("fmpaste: dialog tree root prefers the peer treeRoot, else derives it like the files tree",
    rootForP("a") === "E:\\" && rootForP("b") === "/tmp/x" && rootForP("c") === "/home/hatch",
    [rootForP("a"), rootForP("b"), rootForP("c")]);
  const baseP = (d, s) => vm.runInContext("fmXDstBase(" + JSON.stringify(d) + ", " + JSON.stringify(s) + ")", sbP);
  check("fmpaste: destination short display is the last segment (roots display as themselves)",
    baseP("/home/hatch/paseo-mesh-files", "/") === "paseo-mesh-files" && baseP("E:\\ubuntu", "\\") === "ubuntu" &&
    baseP("/", "/") === "/" && baseP("E:\\", "\\") === "E:\\",
    [baseP("/home/hatch/paseo-mesh-files", "/"), baseP("E:\\ubuntu", "\\")]);
}

console.log("== TERM-PERSIST: cap removal + tree settle ==");
{
  const srcT = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("termpersist: the per-peer terminal cap constant is gone from the worker",
    !srcT.includes("TERM_MAX_PER_PEER") && !srcT.includes("max 4 terminals"));
  check("termpersist: term_sessions table + term_list/term_attach handlers wired",
    srcT.includes("CREATE TABLE IF NOT EXISTS term_sessions") && srcT.includes('msg.type === "term_list"') && srcT.includes('msg.type === "term_attach"'));
  const goneAt = srcT.indexOf("onBrowserGone(ws)");
  const goneBody = goneAt >= 0 ? srcT.slice(goneAt, goneAt + 3200) : "";
  check("termpersist: page disconnect never kills a terminal (no kill path in onBrowserGone)",
    !!goneBody && !goneBody.includes("killTerminal") && !goneBody.includes("termKill"));
  check("termpersist: paseo engine bundle carries the daemon terminal list request",
    fs.readFileSync(new URL("./worker/paseo-engine.js", import.meta.url), "utf8").includes("list_terminals_request"));
  check("termpersist: reconcile matches the daemon list unfiltered by terminal id; adapter-restart purge spares cloud sessions",
    srcT.includes("await client.listTerminals()") && !srcT.includes("await client.listTerminals(cwd)")
    && srcT.includes('s.peerId === pid && s.cloud === "adapter"'));

  // C: a tree load must always land — children, or a clickable error
  // node — and landing must re-render even when the load was a
  // background prefetch (the stuck "loading" row of the bug report).
  const rT = await call("/classic");
  const htmlT = await rT.text();
  const scriptT = htmlT.slice(htmlT.indexOf("function esc"));
  const grabT = (name) => {
    const start = scriptT.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = scriptT.indexOf("{", start);
    for (; i < scriptT.length; i++) { if (scriptT[i] === "{") depth++; else if (scriptT[i] === "}") { depth--; if (!depth) break; } }
    return scriptT.slice(start, i + 1);
  };
  const sbT = { console, setTimeout, clearTimeout };
  vm.createContext(sbT);
  vm.runInContext(
    "var renderCount = 0;\n" +
    "var listInflight = new Map();\n" +
    "var __states = {};\n" +
    "var __fsImpl = null;\n" +
    "function fmState(pid){ return __states[pid]; }\n" +
    "function fmConst(pid){ return __states[pid]; }\n" +
    "function fsCall(pid, op, path){ return __fsImpl(pid, op, path); }\n" +
    "function fmJoinPath(pid, base, rel){ return (base.endsWith('/') ? base : base + '/') + rel; }\n" +
    "function fmPrefetch(){}\n" +
    "function fmSvg(){ return ''; }\n" +
    "function fmIcon(){ return ''; }\n" +
    "function fmQ(s){ return String(s == null ? '' : s); }\n" +
    "function fmRenderTree(){ renderCount++; }\n" +
    "function esc(s){ return String(s == null ? '' : s); }\n" +
    "var fmPeer = null, fmTreePeers = [];\n" +
    "var fmTreeSettleTimer = 0;\n" +
    "this.__setPeer = function(pid){ fmPeer = pid; fmTreePeers.push(pid); };\n" +
    "this.__mk = function(pid){ __states[pid] = { treeKids: {}, treeLoading: {}, treeExpanded: {}, expanded: {}, treeError: {}, listCache: {}, listInflight: {}, sep: '/', cwd: '/root', home: '/root', treeRoot: '/root' }; };\n" +
    "this.__setFs = function(f){ __fsImpl = f; };\n" +
    "this.__renders = function(){ return renderCount; };\n" +
    grabT("fmNormPath") + "\n" + grabT("fmGuessSep") + "\n" + grabT("fmJoin") + "\n" + grabT("fmTreeSettled") + "\n" + grabT("fmTreeLoadKids") + "\n" + grabT("fmTreeHtml"), sbT);
  const settleWait = () => new Promise((r) => setTimeout(r, 200));
  vm.runInContext("__mk('p1'); __setPeer('p1'); __setFs(function(){ return Promise.resolve({ entries: [{ name: 'sub', kind: 'directory', path: 'sub' }] }); });", sbT);
  await vm.runInContext("fmTreeLoadKids('p1', '/root')", sbT);
  await settleWait();
  const okState = vm.runInContext("({ kids: (fmState('p1').treeKids['/root'] || []).length, loading: !!fmState('p1').treeLoading['/root'], err: fmState('p1').treeError['/root'] || null, renders: __renders() })", sbT);
  check("treefix: a successful load lands the children, clears the flag and re-renders",
    okState.kids === 1 && okState.loading === false && okState.err === null && okState.renders >= 1, okState);
  vm.runInContext("__mk('p2'); __setPeer('p2'); __setFs(function(){ return Promise.reject(new Error('peer offline-ish')); });", sbT);
  const rendersBeforeFail = vm.runInContext("__renders()", sbT);
  await vm.runInContext("fmTreeLoadKids('p2', '/root').catch(function(){})", sbT);
  await settleWait();
  const failState = vm.runInContext("({ loading: !!fmState('p2').treeLoading['/root'], err: fmState('p2').treeError['/root'] || null, renders: __renders() })", sbT);
  check("treefix: a failed load records a visible error and still re-renders (never spins forever)",
    failState.loading === false && typeof failState.err === "string" && failState.err.includes("peer offline") && failState.renders > rendersBeforeFail, failState);
  const errHtml = vm.runInContext("fmTreeHtml('p2', '/root', 'root', 'directory')", sbT);
  check("treefix: the tree renders a clickable retry node for the failed directory",
    errHtml.includes("fmTreeErr") && errHtml.includes("data-treeretry") && errHtml.includes("重试"), errHtml);
  const okHtml = vm.runInContext("fmState('p1').expanded['/root'] = true; fmTreeHtml('p1', '/root', 'root', 'directory')", sbT);
  check("treefix: the loaded directory renders its child row, no error node",
    okHtml.includes("sub") && !okHtml.includes("fmTreeErr"), okHtml);
  // TREE-SILENT-LOAD: silent fetches never raise the loading flag,
  // a silent failure records no error, and an interactive call that
  // joins a silent in-flight fetch upgrades it to a visible load.
  const srcSilent = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("treesilent: prefetch and expansion restore pass the silent flag; user toggles stay interactive",
    srcSilent.includes("fmTreeLoadKids(peerId, p, { silent: true })") && srcSilent.includes("fmTreeLoadKids(peerId, expandedPaths[i], { silent: true })") && srcSilent.includes("await fmTreeLoadKids(peerId, path);"), srcSilent.length);
  vm.runInContext("__mk('p3'); __setPeer('p3'); var __res3 = null; __setFs(function(){ return new Promise(function(res){ __res3 = res; }); });", sbT);
  vm.runInContext("fmTreeLoadKids('p3', '/root', { silent: true })", sbT);
  const midSilent = vm.runInContext("({ loading: !!fmState('p3').treeLoading['/root'], silent: !!((fmState('p3').treeSilent || {})['/root']) })", sbT);
  check("treesilent: a silent fetch in flight sets no loading flag, only the silent marker",
    midSilent.loading === false && midSilent.silent === true, midSilent);
  const midSilentHtml = vm.runInContext("fmState('p3').expanded['/root'] = true; fmTreeHtml('p3', '/root', 'root', 'directory')", sbT);
  check("treesilent: mid-flight silent load renders no loading row and no spinner twisty",
    !midSilentHtml.includes("fmTreeLoad") && !midSilentHtml.includes("fmSpin"), midSilentHtml);
  vm.runInContext("__res3({ entries: [{ name: 'deep', kind: 'directory', path: 'deep' }] })", sbT);
  await settleWait();
  const doneSilent = vm.runInContext("({ kids: (fmState('p3').treeKids['/root'] || []).length, silent: !!((fmState('p3').treeSilent || {})['/root']), err: fmState('p3').treeError['/root'] || null })", sbT);
  check("treesilent: a silent fetch lands its children quietly (marker cleared, no error)",
    doneSilent.kids === 1 && doneSilent.silent === false && doneSilent.err === null, doneSilent);
  vm.runInContext("__mk('p4'); __setPeer('p4'); __setFs(function(){ return Promise.reject(new Error('silent boom')); });", sbT);
  await vm.runInContext("fmTreeLoadKids('p4', '/root', { silent: true }).catch(function(){})", sbT);
  await settleWait();
  const failSilent = vm.runInContext("({ loading: !!fmState('p4').treeLoading['/root'], err: fmState('p4').treeError['/root'] || null })", sbT);
  check("treesilent: a silent failure leaves no error row state behind",
    failSilent.loading === false && failSilent.err === null, failSilent);
  vm.runInContext("__mk('p5'); __setPeer('p5'); var __res5 = null; __setFs(function(){ return new Promise(function(res){ __res5 = res; }); });", sbT);
  vm.runInContext("var __joined = fmTreeLoadKids('p5', '/root', { silent: true }); var __upgraded = fmTreeLoadKids('p5', '/root');", sbT);
  const upState = vm.runInContext("({ loading: !!fmState('p5').treeLoading['/root'], silent: !!((fmState('p5').treeSilent || {})['/root']), same: __joined === __upgraded })", sbT);
  check("treesilent: an interactive call upgrades a silent in-flight fetch in place",
    upState.loading === true && upState.silent === false && upState.same === true, upState);
  vm.runInContext("__res5({ entries: [] })", sbT);
  await settleWait();

  var treeStoreValue = null;
  sbT.localStorage = {
    getItem: () => treeStoreValue,
    setItem: (key, value) => { treeStoreValue = value; },
  };
  sbT.document = {
    selected: { didScroll: false, scrollIntoView() { this.didScroll = true; } },
    querySelector() { return this.selected; },
  };
  vm.runInContext('var FM_TREE_EXPANDED_KEY = ["mesh", "fm", "tree", "expanded", "v1"].join(".");', sbT);
  vm.runInContext(
    grabT("fmTreeExpandedStore") + "\n" + grabT("fmTreePersistExpanded") + "\nasync " + grabT("fmTreeRestoreExpanded") + "\nasync " + grabT("fmTreeFollow"),
    sbT);
  vm.runInContext("__mk('treeA'); __mk('treeB'); __setPeer('treeA'); __setPeer('treeB');\n"
    + "fmState('treeA').treeRoot = '/home/a'; fmState('treeA').expanded = {'/home/a':true,'/home/a/one':true,'/home/a/one/two':true};\n"
    + "fmState('treeB').treeRoot = '/home/b'; fmState('treeB').expanded = {'/home/b':true,'/home/b/other':true};\n"
    + "fmTreePersistExpanded('treeA'); fmTreePersistExpanded('treeB');\n"
    + "fmState('treeA').expanded = {}; fmState('treeB').expanded = {}; fmState('treeA').treeRestoreRoot = null; fmState('treeB').treeRestoreRoot = null;", sbT);
  vm.runInContext("__setFs(function(){ return Promise.resolve({ entries: [] }); });", sbT);
  await vm.runInContext("Promise.all([fmTreeRestoreExpanded('treeA','/home/a'), fmTreeRestoreExpanded('treeB','/home/b')])", sbT);
  const restoredTrees = vm.runInContext("({ a: Object.keys(fmState('treeA').expanded).sort(), b: Object.keys(fmState('treeB').expanded).sort(), saved: Object.keys(JSON.parse(localStorage.getItem(FM_TREE_EXPANDED_KEY))).sort() })", sbT);
  check("FILEVIEW D: refresh restores expanded paths independently for each peer and root",
    restoredTrees.a.join('|') === '/home/a|/home/a/one|/home/a/one/two'
      && restoredTrees.b.join('|') === '/home/b|/home/b/other'
      && restoredTrees.saved.join('|') === 'treeA|treeB', restoredTrees);
  const beforeFollow = vm.runInContext("JSON.stringify(Object.keys(fmState('treeA').expanded).sort())", sbT);
  await vm.runInContext("fmTreeFollow('treeA')", sbT);
  const afterFollow = vm.runInContext("JSON.stringify(Object.keys(fmState('treeA').expanded).sort())", sbT);
  const followScrolled = sbT.document.selected.didScroll;
  check("FILEVIEW D: navigation highlight/scroll leaves the expanded set unchanged",
    beforeFollow === afterFollow && followScrolled, { beforeFollow, afterFollow, followScrolled });
}

console.log("== SUBCUT: primary-agent policy and legacy history ==");
{
  const src = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  const tools = AGENT_TOOLS.map((tool) => tool.function.name);
  const runtime = src.slice(src.indexOf("export async function ensureInit"), src.indexOf("export function createMemoryDB"));
  check("subcut: delegate tool, executor and live dispatch path are absent", !tools.includes("delegate_task") && !runtime.includes("agentStartDelegate") && !runtime.includes("pending_delegate_json"));
  const policy = agentSystemPrompt("subcut", "plan", "", "");
  check("subcut: main-agent policy prefers direct tools and calls a peer CLI only for long local development loops", policy.includes("常态是自己通过 run_command") && policy.includes("多步代码修改与验证") && policy.includes("Claude Code claude -p") && policy.includes("Codex codex exec") && policy.includes("Pi pi -p") && policy.includes("OpenCode opencode run"));
  check("subcut: CLI permission mapping, resume guidance and plan write ban are in the primary policy", policy.includes("--permission-mode plan") && policy.includes("--permission-mode auto") && policy.includes("--permission-mode bypassPermissions") && policy.includes("--sandbox read-only") && policy.includes("--dangerously-bypass-approvals-and-sandbox") && policy.includes("--tools read,grep,find,ls") && policy.includes("--auto 会自动批准未显式拒绝的权限") && policy.includes("--session-id <id>") && policy.includes("--resume <session-id>") && policy.includes("plan 模式不可运行任何可能写盘的 CLI"));
  check("subcut: primary policy contains no delegation or auxiliary-agent instructions", !policy.includes("delegate_task") && !policy.includes("委派") && !policy.includes("辅"));
  check("subcut: legacy columns remain inert while shared primary-session provider fields remain active", src.includes("origin_run_id TEXT") && src.includes("granted_mode TEXT") && src.includes("pending_delegate_json TEXT") && src.includes("pending_sub_install TEXT") && src.includes("sub_install_note TEXT") && src.includes("agent_cmd TEXT") && src.includes("work_dir TEXT") && src.includes("label TEXT") && !/origin_run_id|granted_mode|pending_delegate_json|pending_sub_install|sub_install_note|eff_provider|agent_cmd|r\.work_dir/.test(runtime) && src.includes("UPDATE paseo_cloud_peers SET cwd = ?, provider") && src.includes("INSERT OR REPLACE INTO peer_sessions (peer_id, agent_id, tokens_used, turns, seed, provider"));
  check("subcut: main-agent config resolver remains in place (cloud-role scoped)", src.includes("export async function resolveAgentConfig(env)") && src.includes("agent_endpoint_id") && src.includes("agent_model") && src.includes("agent_mode"));
  const envHistory = { DB: createMemoryDB(), MESH_TOKEN: "subcut-history-token" };
  await worker.fetch(new Request("https://mesh.test/classic"), envHistory, { waitUntil: () => {} });
  await envHistory.DB.prepare("INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, provider, status, created, updated, origin_run_id, granted_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind("legacy-subtask", "legacy-batch", "srv_legacy", "agent", "历史子任务提示", "pi", "done", Date.now(), Date.now(), "legacy-run", "ask").run();
  const historyResponse = await worker.fetch(new Request("https://mesh.test/api/tasks", { headers: { "x-mesh-token": envHistory.MESH_TOKEN } }), envHistory, { waitUntil: () => {} });
  const history = (await historyResponse.json()).tasks.find((task) => task.id === "legacy-subtask");
  check("subcut: legacy subtask rows remain readable in task history", historyResponse.status === 200 && !!history && history.prompt === "历史子任务提示" && history.status === "done");
  await envHistory.DB.prepare("INSERT INTO agent_runs (id, task_id, peer_id, batch_id, endpoint_id, model, mode, instruction, status, step_no, history_json, history_bytes, queue_json, tokens_in, tokens_out, tokens_incomplete, budget_tokens, max_steps, deadline, pending_approval_json, pending_xcopy_json, lease_until, last_error, final_text, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind("legacy-run", "legacy-subtask", "srv_legacy", "legacy-batch", "", "", "ask", "历史委派", "done", 1, "[]", 0, "[]", 0, 0, 0, 0, 0, 0, null, null, 0, "", "", Date.now(), Date.now()).run();
  await envHistory.DB.prepare("INSERT INTO agent_steps (id, run_id, step_no, kind, tool_name, args_json, risk_level, approval, result_json, output_id, tokens_in, tokens_out, duration_ms, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind("legacy-delegate-step", "legacy-run", 1, "tool", "delegate_task", JSON.stringify({ brief: "历史子任务提示" }), "high", null, JSON.stringify({ ok: true, task_id: "legacy-subtask" }), null, 0, 0, 12, Date.now()).run();
  const ledgerResponse = await worker.fetch(new Request("https://mesh.test/api/agent-runs/legacy-run", { headers: { "x-mesh-token": envHistory.MESH_TOKEN } }), envHistory, { waitUntil: () => {} });
  const ledger = await ledgerResponse.json();
  check("subcut: historical delegation ledger remains readable in run details", ledgerResponse.status === 200 && ledger.steps.some((step) => step.toolName === "delegate_task" && step.argsJson.includes("历史子任务提示")));
}

// == DETAIL-PASTE-FIX: (A) the paste dialog's default landing is
// the peer's home, not its browsed cwd; (B) run detail: seconds,
// newest-first steps, 2.5s auto-refresh, 95vh cap with a pinned header.
{
  const srcF = fs.readFileSync("./worker/worker.js", "utf8");
  const engF = fs.readFileSync("./worker/paseo-engine.js", "utf8");
  // LIMITS-UNIFY (supersedes the interim 55->170 exec alignment):
  // every run limit is a setting, 0/empty = unlimited, and the
  // enforcement sites gate on > 0.
  const nrm0 = normalizeLlmSettings(null);
  check("limits: settings defaults are all unlimited (0) incl. the new exec timeout",
    nrm0.max_steps === 0 && nrm0.run_timeout_min === 0 && nrm0.budget_tokens === 0 &&
    nrm0.approval_timeout_s === 0 && nrm0.exec_timeout_s === 0, nrm0);
  const nrm1 = normalizeLlmSettings({ max_steps: 500, run_timeout_min: 30, budget_tokens: 200000, approval_timeout_s: 300, exec_timeout_s: 90, session_ctx_limit: 100000 });
  check("limits: positive stored values survive unmolested (no 50-step ceiling any more)",
    nrm1.max_steps === 500 && nrm1.run_timeout_min === 30 && nrm1.budget_tokens === 200000 &&
    nrm1.approval_timeout_s === 300 && nrm1.exec_timeout_s === 90, nrm1);
  const envL = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123" };
  await worker.fetch(new Request("https://mesh.test/classic"), envL, { waitUntil: () => {} });
  await saveLlmSettings(envL, { active_endpoint_id: "", active_model: "", default_mode: "ask", max_steps: 0, run_timeout_min: 0, budget_tokens: 0, approval_timeout_s: 0, exec_timeout_s: 77, auto_up_to: "medium", redact_tool_results: 1, session_ctx_limit: 100000 });
  const gotL = await getLlmSettings(envL);
  check("limits: exec_timeout_s round-trips through save/load; zeroed limits stay zero",
    gotL.exec_timeout_s === 77 && gotL.max_steps === 0 && gotL.run_timeout_min === 0 && gotL.approval_timeout_s === 0, gotL);
  const runL0 = await createAgentRun(envL, { taskId: null, peerId: "srv_x", batchId: null, instruction: "x", endpoint: { id: "ep_none" }, model: "m", mode: "ask", settings: gotL });
  check("limits: a run created under unlimited settings carries deadline 0 (never time-settled)",
    runL0.deadline === 0 && runL0.max_steps === 0 && runL0.budget_tokens === 0, { deadline: runL0.deadline });
  const runL1 = await createAgentRun(envL, { taskId: null, peerId: "srv_x", batchId: null, instruction: "x", endpoint: { id: "ep_none" }, model: "m", mode: "ask", settings: { ...gotL, run_timeout_min: 30 } });
  check("limits: a positive run_timeout_min still produces a real deadline",
    runL1.deadline > Date.now() + 29 * 60000 && runL1.deadline < Date.now() + 31 * 60000, { deadline: runL1.deadline });
  check("limits: driver gates steps/budget/deadline on > 0",
    srcF.includes("run.max_steps > 0 && run.step_no >= run.max_steps") &&
    srcF.includes("run.budget_tokens > 0 && estTokens >= run.budget_tokens") &&
    srcF.includes("run.deadline > 0 && now() > run.deadline"));
  check("limits: sweep + approve endpoint never expire a zero deadline / zero expiresAt",
    srcF.includes("run.deadline > 0 && t > run.deadline") &&
    srcF.includes("pend.expiresAt > 0 && t > pend.expiresAt") &&
    srcF.includes("pend.expiresAt > 0 && now() > pend.expiresAt"));
  check("limits: approvals are created with expiresAt 0 when the wait is unlimited",
    srcF.includes("settings.approval_timeout_s > 0 ? now() + settings.approval_timeout_s * 1000 : 0"));
  check("limits: exec waits read the setting at every remaining call site (paseo + ssh; the primary-session site retired with SESSION-CTX)",
    (srcF.match(/exec_timeout_s > 0 \? /g) || []).length >= 2, (srcF.match(/exec_timeout_s > 0 \? /g) || []).length);
  check("limits: paseoExec exits an unlimited wait on repeated capture failure (dead connection)",
    srcF.includes("connection to the peer was lost while waiting"));
  const sshSrc = fs.readFileSync("./worker/ssh-engine.js", "utf8");
  check("limits: ssh exec treats timeoutMs <= 0 as no deadline but keeps abort/close exits",
    /> 0 \? Date\.now\(\) \+ [A-Za-z_$][\w$]* \+ 5e3 : Infinity/.test(sshSrc)
    && fs.readFileSync("./worker/ssh-engine-entry.ts", "utf8").includes("timeoutMs > 0 ? Date.now() + timeoutMs + 5000 : Infinity"));
  check("limits: paseo engine race ends an unlimited wait on connection close",
    engF.includes("connection closed while waiting for the turn to finish") && engF.includes("unlimited"));
  check("limits: settings form carries the exec-timeout field and the unlimited hint",
    srcF.includes('id="agSetExecTimeout"') && srcF.includes("单命令超时") && srcF.includes("以上留空或设为 0 表示不限"));
  check("limits: run meta renders unlimited instead of /0",
    srcF.includes('r.maxSteps > 0 ? r.maxSteps : "不限"') && srcF.includes('run.budgetTokens > 0 ? run.budgetTokens : "不限"'));
  const scriptF = srcF.slice(srcF.indexOf("function esc"));
  const grabF = (name) => {
    const start = scriptF.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = scriptF.indexOf("{", start);
    for (; i < scriptF.length; i++) { if (scriptF[i] === "{") depth++; else if (scriptF[i] === "}") { depth--; if (!depth) break; } }
    return scriptF.slice(start, i + 1);
  };
  const sbF = { console, fmTreePeers: [] };
  vm.createContext(sbF);
  vm.runInContext(
    "var __st = { loaded: true, cwd: '/elsewhere/deep', home: '/home/ann' };\n" +
    "function fmState(peerId){ return __st; }\n" +
    "function fmConst(peerId){ return { home: '/home/ann', sep: '/', transferRoot: '/home/ann/files' }; }\n" +
    grabF("fmXDstDestFor"), sbF);
  const dstF = sbF.fmXDstDestFor("srv_any");
  check("FV-9: a closed tree uses the announced home as its confirmation default",
    dstF.dir === "/home/ann" && String(dstF.label).includes("家目录"), dstF);
  sbF.fmTreePeers.push("srv_any");
  const dstOpen = sbF.fmXDstDestFor("srv_any");
  check("FV-10: an open tree uses its current directory without persisting an override",
    dstOpen.dir === "/elsewhere/deep" && dstOpen.label === "当前目录", dstOpen);

  // EXEC-CARD: the /exec result renders command + output as numbered
  // code blocks when the task is cached; plain fallback otherwise.
  const sbE = { console };
  vm.createContext(sbE);
  vm.runInContext(
    "var COPY_SVG = '';\n" +
    "var peersCache = [{ atName: '1', serverId: 'srv_x' }];\n" +
    "var tasksCache = [{ batchId: 'b1', peerId: 'srv_x', kind: 'exec', prompt: 'ls -la /tmp' }];\n" +
    "function extractErrObj(t){ return null; }\n" +
    "function errCardHtml(){ return 'ERRCARD'; }\n" +
    "function mdRender(t){ return t; }\n" +
    "function mdWrapLong(h){ return h; }\n" +
    "function resultIcon(){ return 'OK'; }\n" +
    grabF("esc") + "\n" + grabF("cbDisplay") + "\n" + grabF("codeBlockHtml") + "\n" +
    grabF("execTaskForResult") + "\n" + grabF("execCardHtml") + "\n" + grabF("resultCardHtml"), sbE);
  const cardE = sbE.resultCardHtml({ sender: "1", batchId: "b1", text: "line1\nline2" });
  check("execcard: cached exec result renders command + output as numbered code blocks",
    cardE.includes("execCard") && cardE.includes("cbL") && cardE.includes("ls -la /tmp") && cardE.includes("line1") && cardE.includes("命令") && cardE.includes("输出"), cardE.slice(0, 200));
  vm.runInContext("tasksCache = [];", sbE);
  const cardE2 = sbE.resultCardHtml({ sender: "1", batchId: "b1", text: "line1\nline2" });
  check("execcard: uncached (old) result keeps the previous plain rendering",
    !cardE2.includes("execCard") && cardE2.includes("line1"), cardE2.slice(0, 200));
  check("fix: run detail keeps newest-first steps and anchors the live refresh",
    srcF.includes("(d.steps || []).slice().reverse()") && srcF.includes("stepList.map(runStepHtml)") && srcF.includes("function captureRunDetailScroll(") && srcF.includes("function restoreRunDetailScroll(") && srcF.includes("followTop: scroller.scrollTop < 64") && srcF.includes("followBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 64"));
  check("fix: run detail times carry seconds (steps + header start)",
    srcF.includes("function fmtTimeSec(") && srcF.includes("fmtTimeSec(s.created)") && srcF.includes("fmtTimeSec(run.created)"));
  check("fix: run detail auto-refreshes at 2.5s and stops via the timer guard",
    srcF.includes("setInterval(refreshRunDetailTick, 2500)") && srcF.includes("function stopRunDetailTimer()"));
  check("fix: run detail modal caps at 95vh with internal scroll",
    srcF.includes("#runModal .modal{display:flex;flex-direction:column;max-height:95vh}") && srcF.includes("#runModal .mbody{overflow-y:auto"));
  const rmIdx = srcF.indexOf('id="runModal"');
  check("fix: runMeta sits outside the scrolling body (status line pinned)",
    rmIdx > 0 && srcF.indexOf('id="runMeta"', rmIdx) > rmIdx && srcF.indexOf('id="runMeta"', rmIdx) < srcF.indexOf('class="mbody"', rmIdx));
}

console.log("== SHELL-BASH: resolved shell (bash default, sh fallback) ==");
{
  // Paseo probe parser: the four outcomes.
  check("shellbash: paseo probe parser maps bash/sh/none/inconclusive",
    paseoShellFromProbe("noise __MESH_SHELL_IS_BASH__ tail") === "/bin/bash"
    && paseoShellFromProbe("__MESH_SHELL_IS_PLAIN_SH__") === "/bin/sh"
    && paseoShellFromProbe("__MESH_SHELL_IS_NONE__") === null
    && paseoShellFromProbe("unrelated output") === undefined
    && paseoShellFromProbe("") === undefined);
  check("shellbash: paseo probe command is the POSIX test -x ladder",
    PASEO_SHELL_PROBE_CMD.includes("test -x /bin/bash") && PASEO_SHELL_PROBE_CMD.includes("test -x /bin/sh")
    && PASEO_SHELL_PROBE_CMD.includes("__MESH_SHELL_IS_BASH__"));
  // Resolver semantics on a fake room: caching, Windows skip,
  // inconclusive results are not cached.
  const fakeRoom = { paseoShells: new Map(), calls: 0, mode: "bash",
    paseoExecWithShell: async function () { this.calls++; return { status: "done", result: this.mode === "bash" ? "__MESH_SHELL_IS_BASH__" : "no token here" }; } };
  const rs1 = await MeshRoom.prototype.resolvePaseoShell.call(fakeRoom, {}, { id: "srv_sh1", sep: "/" });
  const rs2 = await MeshRoom.prototype.resolvePaseoShell.call(fakeRoom, {}, { id: "srv_sh1", sep: "/" });
  check("shellbash: resolver returns bash and caches it (one probe per peer)",
    rs1 === "/bin/bash" && rs2 === "/bin/bash" && fakeRoom.calls === 1, { rs1, rs2, calls: fakeRoom.calls });
  const rsW = await MeshRoom.prototype.resolvePaseoShell.call(fakeRoom, {}, { id: "srv_shw", sep: "\\" });
  check("shellbash: resolver never probes Windows peers (daemon default stays)",
    rsW === null && fakeRoom.calls === 1, { rsW, calls: fakeRoom.calls });
  fakeRoom.mode = "none";
  const rsI1 = await MeshRoom.prototype.resolvePaseoShell.call(fakeRoom, {}, { id: "srv_sh2", sep: "/" });
  const rsI2 = await MeshRoom.prototype.resolvePaseoShell.call(fakeRoom, {}, { id: "srv_sh2", sep: "/" });
  check("shellbash: inconclusive probe resolves to no-override and is NOT cached",
    rsI1 === null && rsI2 === null && fakeRoom.calls === 3, { rsI1, rsI2, calls: fakeRoom.calls });
  // Wiring pins: exec + web terminal name the resolved shell, the
  // probe itself runs without an override, the engine forwards it.
  const wsrc = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("shellbash: paseoExec and the web terminal pass the resolved shell as the terminal command",
    wsrc.includes("paseoExecWithShell(client, row, taskId, command, abortState, shell)")
    && wsrc.includes("...(shell ? { command: shell } : {})")
    && (wsrc.match(/command: shell/g) || []).length >= 2);
  const peng = fs.readFileSync(new URL("./worker/paseo-engine.js", import.meta.url), "utf8");
  check("shellbash: paseo engine forwards command/args into create_terminal_request",
    peng.includes("input.command ? { command: input.command }") && peng.includes("create_terminal_request"));
  // SSH engine pure helpers, behaviorally, from the built bundle.
  const sshMod = await import(new URL("./worker/ssh-engine.js", import.meta.url).href);
  check("shellbash: ssh probe parser maps bash/sh/none/inconclusive",
    sshMod.sshShellFromProbe("__MESH_SHELL_IS_BASH__") === "/bin/bash"
    && sshMod.sshShellFromProbe("__MESH_SHELL_IS_PLAIN_SH__") === "/bin/sh"
    && sshMod.sshShellFromProbe("__MESH_SHELL_IS_NONE__") === null
    && sshMod.sshShellFromProbe("zzz") === undefined);
  check("shellbash: posixShellQuote is byte-exact (spaces, quotes, empty)",
    sshMod.posixShellQuote("a b") === "'a b'"
    && sshMod.posixShellQuote("it's") === "'it'\\''s'"
    && sshMod.posixShellQuote("") === "''");
  check("shellbash: wrapSshExecCommand execs the resolved shell with the verbatim command",
    sshMod.wrapSshExecCommand("/bin/bash", "echo $HOME && ls") === "exec /bin/bash -c 'echo $HOME && ls'"
    && sshMod.wrapSshExecCommand("/bin/sh", "echo hi") === "exec /bin/sh -c 'echo hi'"
    && sshMod.wrapSshExecCommand(null, "echo hi") === "echo hi");
  check("shellbash: wrapSshExecCommand keeps the bare command when the wrapped line would exceed the 4096-byte exec cap",
    sshMod.wrapSshExecCommand("/bin/bash", "x".repeat(5000)) === "x".repeat(5000));
  check("shellbash: sshTerminalExecLine is a login bash, a plain sh",
    sshMod.sshTerminalExecLine("/bin/bash") === "exec /bin/bash -l"
    && sshMod.sshTerminalExecLine("/bin/sh") === "exec /bin/sh");
  const sshBundle = fs.readFileSync(new URL("./worker/ssh-engine.js", import.meta.url), "utf8");
  check("shellbash: ssh engine keeps bash-first default and supports native/custom terminal shells",
    sshBundle.includes("resolveSshShell") && sshBundle.includes("wrapSshExecCommand(shell, command)")
    && sshBundle.includes('shellMode === "default" ? await resolveSshShell(cfg) : null')
    && sshBundle.includes('shellMode === "native" ? void 0')
    && sshBundle.includes('shellMode === "custom" ? String(opts.shellCmd || "").trim() || void 0')
    && sshBundle.includes("buildExecRequest(this.config.shellExec)")
    && sshBundle.includes("shellExec"));
}

console.log("== XCOPY-TOOL: cross-peer copy tool (units + state machine) ==");
{
  const srcXt = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("xcopy schema: pending_xcopy_json in CREATE + ALTER + insert/save shapes + shim",
    srcXt.includes("pending_xcopy_json TEXT") && srcXt.includes("agent_runs ADD COLUMN pending_xcopy_json")
    && (srcXt.match(/pending_xcopy_json/g) || []).length >= 12);
  const toolXt = AGENT_TOOLS.find((t) => t.function.name === "copy_to_peer");
  check("xcopy tool: schema shape (source_peer_id optional, source_path + targets required, peer_id/dest_dir per target)",
    !!toolXt && toolXt.function.parameters.required.join() === "source_path,targets"
    && !!toolXt.function.parameters.properties.source_peer_id
    && toolXt.function.parameters.properties.targets.items.required.join() === "peer_id,dest_dir");
  check("xcopy tool: description states the boundaries (single file, no directories, 512 MiB, same-machine uses cp)",
    !!toolXt && toolXt.function.description.includes("单个文件") && toolXt.function.description.includes("不支持目录")
    && toolXt.function.description.includes("512 MiB") && toolXt.function.description.includes("run_command"));
  check("xcopy gate: high risk; plan forbids, ask one card, auto follows ceiling, bypass direct",
    agentToolRisk("copy_to_peer", {}).level === "high"
    && agentGateDecision("plan", "high", "copy_to_peer", "high") === "plan"
    && agentGateDecision("ask", "high", "copy_to_peer", "high") === "approve"
    && agentGateDecision("auto", "high", "copy_to_peer", "high") === "auto"
    && agentGateDecision("auto", "medium", "copy_to_peer", "high") === "approve"
    && agentGateDecision("bypass", "low", "copy_to_peer", "high") === "bypass");
  check("xcopy hard-block (UNBLOCK-SIZECFG 改口径): user credential paths open, mesh-own secrets and account DBs still refused",
    agentPathBlocked("/home/u/.ssh/id_rsa") === "" && agentPathBlocked("/home/u/.ssh/config") === ""
    && agentPathBlocked("C:\\\\Users\\\\x\\\\.aws\\\\credentials") === "" && agentPathBlocked("/home/u/.gnupg/pubring.kbx") === ""
    && agentPathBlocked("/home/u/.paseo/hosts.json") !== ""
    && agentPathBlocked("/etc/shadow") !== "" && agentPathBlocked("/etc/passwd") !== ""
    && agentPathBlocked("/home/u/paseo-mesh/.mesh-token") !== "" && agentPathBlocked("/home/u/paseo-mesh/.ssh-master-key") !== ""
    && agentPathBlocked("/home/u/docs/xx.txt") === "" && agentPathBlocked("C:\\\\Users\\\\x\\\\dd") === ""
    && agentPathBlocked("/home/u/.ssh2/ok.txt") === "");
  // UNBLOCK-SIZECFG: size caps are settings (defaults = old constants,
  // 0 = unlimited); helpers resolve bytes; page + settings form wired.
  const nrmSz = normalizeLlmSettings({});
  const nrmSz2 = normalizeLlmSettings({ stream_max_mb: 0, attach_max_mb: 7 });
  const envSz = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123" };
  await saveLlmSettings(envSz, { stream_max_mb: 3, attach_max_mb: 2, default_mode: "ask" });
  const gotSz = await getLlmSettings(envSz);
  check("sizecfg: defaults 512/512, stored 0 kept, save/load round-trip",
    nrmSz.stream_max_mb === 512 && nrmSz.attach_max_mb === 512
    && nrmSz2.stream_max_mb === 0 && nrmSz2.attach_max_mb === 7
    && gotSz.stream_max_mb === 3 && gotSz.attach_max_mb === 2);
  const decapNorm = normalizeLlmSettings(null);
  const envDecap = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123" };
  const decapStored = {
    fm_edit_max_mb: 16, fm_preview_max_mb: 8, fm_hex_max_mb: 4, agent_read_max_kb: 2048,
    agent_result_cap_chars: 88000, agent_exec_tool_timeout_max_s: 2400, handover_summary_max_chars: 36000, upload_pace_mib_s: 0,
  };
  await saveLlmSettings(envDecap, decapStored);
  const decapLoaded = await getLlmSettings(envDecap);
  check("DECAP: normalized defaults and D1 settings round-trip match all eight fields",
    decapNorm.fm_edit_max_mb === 8 && decapNorm.fm_preview_max_mb === 4 && decapNorm.fm_hex_max_mb === 2
    && decapNorm.agent_read_max_kb === 1024 && decapNorm.agent_result_cap_chars === 64000
    && decapNorm.agent_exec_tool_timeout_max_s === 1800 && decapNorm.handover_summary_max_chars === 24000
    && decapNorm.upload_pace_mib_s === 2
    && Object.entries(decapStored).every(([key, value]) => decapLoaded[key] === value), decapLoaded);
  const fittedDecap = await agentFitResult(envDecap, { id: "run-decap-cap" }, "step-decap-cap", { ok: true, content: "x".repeat(12000) }, 1000);
  check("DECAP: configured result cap bounds history-fed content and stores a readable artifact",
    fittedDecap.text.length <= 1000 && !!fittedDecap.outputId);
  check("sizecfg: limit helpers (null=default, 0=Infinity, mb text)",
    streamLimitBytes(null) === 536870912 && attachLimitBytes(null) === 536870912
    && streamLimitBytes({ stream_max_mb: 0 }) === Infinity && attachLimitBytes({ attach_max_mb: 1 }) === 1048576
    && streamLimitBytes({ stream_max_mb: 2 }) === 2097152
    && limitMbText(Infinity) === "不限" && limitMbText(1048576) === "1 MiB" && limitMbText(536870912) === "512 MiB");
  const srcSz = await (await import("node:fs/promises")).readFile(new URL("./worker/worker.js", import.meta.url), "utf8");
  const sshBundleSz = await (await import("node:fs/promises")).readFile(new URL("./worker/ssh-engine.js", import.meta.url), "utf8");
  check("sizecfg: settings form fields, PUT keys, page loader, engine maxBytes wiring",
    srcSz.includes('id="agSetStreamMax"') && srcSz.includes('id="agSetAttachMax"')
    && srcSz.includes('has("streamMaxMb")') && srcSz.includes('has("attachMaxMb")')
    && srcSz.includes("streamMaxMb: (function ()") && srcSz.includes("attachMaxMb: (function ()")
    && srcSz.includes("fileSizeCaps()") && srcSz.includes("caps.stream") && srcSz.includes("caps.attach")
    && sshBundleSz.includes("maxBytes") && sshBundleSz.includes("dlCap"));
  const engineEntryDecap = await (await import("node:fs/promises")).readFile(new URL("./worker/paseo-engine-entry.ts", import.meta.url), "utf8");
  const engineBundleDecap = await (await import("node:fs/promises")).readFile(new URL("./worker/paseo-engine.js", import.meta.url), "utf8");
  check("DECAP: all page, Agent, handover and upload consumers use settings",
    ["agSetFmEditMax", "agSetFmPreviewMax", "agSetFmHexMax", "agSetAgentReadMax", "agSetAgentResultCap", "agSetAgentExecMax", "agSetHandoverMax", "agSetUploadPace"]
      .every((id) => srcSz.includes('id="' + id + '"'))
    && srcSz.includes("FM_EDIT_MAX = s.fmEditMaxMb * 1048576")
    && srcSz.includes("FM_INLINE_MAX = s.fmPreviewMaxMb * 1048576")
    && srcSz.includes("FM_HEX_MAX = s.fmHexMaxMb * 1048576")
    && srcSz.includes("settings.agent_read_max_kb * 1024")
    && srcSz.includes("settings.agent_result_cap_chars")
    && srcSz.includes("settings.agent_exec_tool_timeout_max_s")
    && srcSz.includes("settings.handover_summary_max_chars")
    && srcSz.includes('roomFetch(env, "/internal/upload-pace", { uploadPaceMibS: next.upload_pace_mib_s })')
    && srcSz.includes('path === "/internal/upload-pace"')
    && srcSz.includes("client.setUploadPaceMibS(rate)")
    && engineEntryDecap.includes("this.uploadPaceMibS * 1024 * 1024")
    && engineBundleDecap.includes("setUploadPaceMibS"));
  check("PERF2: missing SSH copy window uses the default and the setting has a bounded range",
    normalizeLlmSettings({}).xcopy_ssh_window === SFTP_WRITE_WINDOW_DEFAULT
    && normalizeLlmSettings({ xcopy_ssh_window: null }).xcopy_ssh_window === SFTP_WRITE_WINDOW_DEFAULT
    && normalizeLlmSettings({ xcopy_ssh_window: SFTP_WRITE_WINDOW_MAX + 1 }).xcopy_ssh_window === SFTP_WRITE_WINDOW_MAX);
  await saveLlmSettings(envSz, { ...gotSz, xcopy_ssh_window: 0 });
  check("PERF2: serial SSH window survives settings round-trip and limits are visible on the page",
    (await getLlmSettings(envSz)).xcopy_ssh_window === 0
    && srcSz.includes('id="agSetXCopyWindow"') && srcSz.includes('has("xcopySshWindow")'));
  const encX = new TextEncoder();
  const hAx = createSha256(); hAx.update(encX.encode("abc"));
  const hEx = createSha256();
  const bigX = new Uint8Array(1000003); for (let i = 0; i < bigX.length; i++) bigX[i] = (i * 7) % 251;
  const hBx = createSha256(); for (let off = 0; off < bigX.length; off += 999) hBx.update(bigX.subarray(off, off + 999));
  const refX = crypto.createHash("sha256").update(bigX).digest("hex");
  check("xcopy sha256: standard vectors + odd-chunk streaming matches node crypto",
    hAx.hex() === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    && hEx.hex() === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    && hBx.hex() === refX);
  const rosterXt = agentPeerRoster([
    { serverId: "srv_a", atName: "a", online: true, cloud: { kind: "paseo" } },
    { serverId: "srv_b", atName: "b", online: false, cloud: null },
  ], "srv_a");
  check("xcopy roster: @name -> peer_id with presence / channel / self markers",
    rosterXt.includes("@a = srv_a") && rosterXt.includes("在线") && rosterXt.includes("本 run 所在机器")
    && rosterXt.includes("@b = srv_b") && rosterXt.includes("离线"));
  check("xcopy prompt: roster + copy guidance injected only when a roster is passed",
    agentSystemPrompt("a", "ask", rosterXt).includes("copy_to_peer") && agentSystemPrompt("a", "ask", rosterXt).includes("@b = srv_b")
    && !agentSystemPrompt("a", "ask").includes("群内机器名册"));
  check("xcopy prompt: the user's original wording (with @names the router strips) is quoted for reference",
    agentSystemPrompt("a", "ask", rosterXt, "把 x 复制到 @b 的 /cc 下").includes("用户原话") && agentSystemPrompt("a", "ask", rosterXt, "把 x 复制到 @b 的 /cc 下").includes("@b 的 /cc 下")
    && !agentSystemPrompt("a", "ask", rosterXt, "把 x 复制过去").includes("用户原话")
    && srcXt.includes("SELECT text FROM messages WHERE batch_id"));
  const sumXt = agentApprovalSummary("copy_to_peer", { _srcAt: "a", _srcAbs: "/home/a/xx.txt", _srcSize: 2048, _legs: [{ at: "b", destDirAbs: "/home/b/cc" }, { at: "c", destDirAbs: "/home/c/dd" }] });
  check("xcopy card: summary lists source peer/path/size and every target landing",
    sumXt.includes("跨机器复制文件") && sumXt.includes("@a") && sumXt.includes("/home/a/xx.txt") && sumXt.includes("2.0 KiB")
    && sumXt.includes("@b：/home/b/cc") && sumXt.includes("@c：/home/c/dd"));
  const pkgXt = xcopyResultPackage({ srcAt: "a", srcPeerId: "srv_a", srcAbs: "/home/a/xx.txt", srcSize: 10, legs: [
    { peerId: "srv_b", at: "b", destDir: "/home/b/cc", status: "done", destPath: "/home/b/cc/xx.txt", bytes: 10, sha256: "ab12", shaVerified: true },
    { peerId: "srv_c", at: "c", destDir: "/home/c/dd", status: "failed", error: "@c 当前离线，无法接收复制" },
  ] });
  check("xcopy package: mixed legs -> ok:false, copied count, per-leg dest/bytes/sha or error",
    pkgXt.ok === false && pkgXt.copied === 1 && pkgXt.total === 2
    && pkgXt.results[0].dest_path === "/home/b/cc/xx.txt" && pkgXt.results[0].sha_verified === true && pkgXt.results[0].bytes === 10
    && pkgXt.results[1].ok === false && pkgXt.results[1].error.includes("离线"));
  check("xcopy wiring: park + Phase A3 consume + sweep roster + page label",
    srcXt.includes("agentStartXCopy") && srcXt.includes("agentConsumeXCopy") && srcXt.includes("agentXCopyPrecheck")
    && srcXt.includes("'awaiting_xcopy'") && srcXt.includes("等待跨机复制") && srcXt.includes("launchXCopyRunner"));

  // ---- state machine over two fake paseo peers with in-memory file systems ----
  const MASTER_X = Buffer.from(crypto.randomBytes(32)).toString("base64");
  const waitsXm = [];
  const grabWaitXm = (p) => { if (p && p.then) waitsXm.push(Promise.resolve(p).catch(() => {})); };
  const drainXm = async () => { let g = 0; while (waitsXm.length && g++ < 300) { const b = waitsXm.splice(0); await Promise.race([Promise.all(b), tick(100)]); } };
  let roomXm = null;
  const ROOMS_XM = {
    idFromName: (n) => n,
    get: () => ({
      fetch: async (urlStr, init = {}) => {
        const url = new URL(urlStr);
        const body = init.body ? JSON.parse(init.body) : {};
        if (roomXm && (url.pathname === "/internal/agent-step" || url.pathname === "/internal/dispatch")) {
          return roomXm.fetch({ url: "https://mesh-room" + url.pathname, headers: { get: () => null }, json: async () => body });
        }
        if (url.pathname === "/internal/broadcast") return Response.json({ ok: true });
        return Response.json({ error: "n/a" }, { status: 404 });
      },
    }),
  };
  const envXm = { DB: createMemoryDB(), MESH_TOKEN: "test-token-123", ROOMS: ROOMS_XM, SSH_MASTER_KEY: MASTER_X };
  const stateXm = { waitUntil: grabWaitXm, storage: { _alarm: null, async getAlarm() { return this._alarm; }, async setAlarm(t) { this._alarm = t; } } };
  roomXm = new MeshRoom(stateXm, envXm);
  const ctxXm = { waitUntil: grabWaitXm };
  const callXm = (p, { method = "GET", token, body } = {}) => {
    const headers = { "content-type": "application/json" };
    if (token) headers["x-mesh-token"] = token;
    return worker.fetch(new Request("https://mesh.test" + p, { method, headers, body: body ? JSON.stringify(body) : undefined }), envXm, ctxXm);
  };
  const TOKXM = "test-token-123";
  const XID1 = "srv_x1", XID2 = "srv_x2";
  const mkPeer = async (id, atName, home) => {
    const offer = { serverId: id, daemonPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relay: { endpoint: "relay.paseo.sh:443", useTls: true } };
    const enc = await encryptCloudSshKey(MASTER_X, JSON.stringify(offer));
    await envXm.DB.prepare("INSERT OR REPLACE INTO paseo_cloud_peers (id, offer_enc, offer_iv, enabled, cwd, provider, home, files_dir, sep, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, enc.keyEnc, enc.keyIv, 1, home, "pi", home, home + "/files", "/", Date.now()).run();
    await envXm.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, atName + "peer", atName, "relay.paseo.sh:443", "[\"pi\"]", "[]", "xcopy test peer", "paseo").run();
    await markPeerOnline(envXm, id, true);
  };
  await mkPeer(XID1, "x1", "/home/fake");
  await mkPeer(XID2, "x2", "/home/fake2");
  const joinP = (parent, name) => (parent.endsWith("/") ? parent + name : parent + "/" + name);
  const mkFsClient = (home, files, dirs) => ({
    connected: false,
    async connect() { this.connected = true; },
    isConnected() { return this.connected; },
    securityMode() { return "protected"; },
    onClose(cb) { this._onClose = cb; },
    close() { this.connected = false; },
    async fetchWorkspaces() { return [{ id: "wks_" + home, cwd: home }]; },
    async openProject() { return {}; },
    async fetchAgents() { return []; },
    async fetchAgent() { return null; },
    async listDirectory(abs) {
      if (files.has(abs)) throw new Error("not a directory: " + abs);
      if (!dirs.has(abs)) throw new Error("no such directory: " + abs);
      const prefix = abs.endsWith("/") ? abs : abs + "/";
      const out = new Map();
      const put = (name, kind, size) => { if (!out.has(name)) out.set(name, { name, kind, size, modifiedAt: 1 }); };
      for (const d of dirs) if (d !== abs && d.startsWith(prefix) && !d.slice(prefix.length).includes("/")) put(d.slice(prefix.length), "directory", 0);
      for (const [p, bytes] of files) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (rest.includes("/")) put(rest.split("/")[0], "directory", 0);
        else put(rest, "file", bytes.length);
      }
      return { entries: [...out.values()] };
    },
    async readFileBytes(parent, base) {
      const b = files.get(joinP(parent, base));
      if (!b) throw new Error("no such file: " + joinP(parent, base));
      return { bytes: b, size: b.length, modifiedAt: 1, revision: "r1", kind: "file" };
    },
    async createFileEntry({ cwd, name, kind }) {
      const abs = joinP(cwd, name);
      if (kind === "directory") dirs.add(abs);
      else if (!files.has(abs)) files.set(abs, new Uint8Array(0));
      return {};
    },
    async writeFile({ cwd, path: p, contentB64 }) {
      files.set(joinP(cwd, p), new Uint8Array(Buffer.from(contentB64, "base64")));
      return { revision: "r2" };
    },
    async deleteFileEntry({ cwd, path: p }) { files.delete(joinP(cwd, p)); dirs.delete(joinP(cwd, p)); return {}; },
    async renameFileEntry({ cwd, path: p, name }) {
      const from = joinP(cwd, p), to = joinP(cwd, name);
      if (files.has(from)) { files.set(to, files.get(from)); files.delete(from); }
      return {};
    },
    async readFileStream(parent, base, onChunk) {
      const b = files.get(joinP(parent, base));
      if (!b) throw new Error("no such file: " + joinP(parent, base));
      onChunk(b);
      return { size: b.length };
    },
  });
  const filesX1 = new Map([["/home/fake/xx.txt", new TextEncoder().encode("hello-xcopy-0123456789")]]);
  const dirsX1 = new Set(["/", "/home", "/home/fake"]);
  const filesX2 = new Map();
  const dirsX2 = new Set(["/", "/home", "/home/fake2"]);
  const clientX1 = mkFsClient("/home/fake", filesX1, dirsX1);
  const clientX2 = mkFsClient("/home/fake2", filesX2, dirsX2);
  _setPaseoEngineForTests({ connectPeer(offer) { return offer.serverId === XID2 ? clientX2 : clientX1; } });
  const cleanWriteX2 = clientX2.writeFile;
  clientX2.writeFile = (args) => cleanWriteX2({ ...args, contentB64: Buffer.alloc(filesX1.get("/home/fake/xx.txt").length).toString("base64") });
  let checksumFailureX = "";
  try {
    await roomXm.xcopyCore(XID1, XID2, "/home/fake/xx.txt", "/home/fake2", null, { verifySha: true });
  } catch (error) { checksumFailureX = error.message; }
  finally { clientX2.writeFile = cleanWriteX2; }
  check("PERF2: same-length destination corruption fails before publication and cleans staging",
    checksumFailureX.includes("SHA-256 校验不一致") && filesX2.size === 0 && filesX1.size === 1);
  const origFetchXm = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://llm.test/")) {
      if (u.includes("/models")) return Response.json({ data: [{ id: "fake-model-1" }] });
      const body = JSON.parse(init.body || "{}");
      const msgs = body.messages || [];
      const allText = msgs.map((m) => String(m.content || "")).join("\n");
      const tools = msgs.filter((m) => m.role === "tool");
      const msg = { role: "assistant", content: null };
      if (tools.length === 0) {
        let callArgs;
        if (allText.includes("场景B")) callArgs = { source_peer_id: XID1, source_path: "~/.mesh-token", targets: [{ peer_id: XID2, dest_dir: "/home/fake2/in" }] };
        else if (allText.includes("场景C")) callArgs = { source_peer_id: XID1, source_path: "~/xx.txt", targets: [{ peer_id: XID2, dest_dir: "/home/fake2/planin" }] };
        else callArgs = { source_peer_id: XID1, source_path: "~/xx.txt", targets: [{ peer_id: XID2, dest_dir: "/home/fake2/in" }] };
        msg.tool_calls = [{ id: "call_x_" + Math.random().toString(36).slice(2, 8), type: "function", function: { name: "copy_to_peer", arguments: JSON.stringify(callArgs) } }];
      } else {
        const fed = JSON.parse(tools[tools.length - 1].content || "{}");
        msg.content = fed && fed.ok ? "复制完成，主任务收尾。" : "复制未成：" + (fed.error_kind || "partial");
      }
      return Response.json({ choices: [{ message: msg }], usage: { prompt_tokens: 40, completion_tokens: 8 } });
    }
    return origFetchXm(url, init);
  };
  const rEpXm = await callXm("/api/llm/endpoints", { method: "POST", token: TOKXM, body: { name: "假端点X", baseUrl: "https://llm.test/v1", apiKey: "sk-X-SECRET", defaultModel: "fake-model-1" } });
  const epIdXm = (await rEpXm.json()).endpoint.id;
  await callXm("/api/llm/settings", { method: "PUT", token: TOKXM, body: { activeEndpointId: epIdXm, activeModel: "fake-model-1", defaultMode: "ask", maxSteps: 12, budgetTokens: 200000, approvalTimeoutS: 300, runTimeoutMin: 30, redactToolResults: true } });
  const runsXm = async () => (await envXm.DB.prepare("SELECT * FROM agent_runs").all()).results;
  // Cloud-only model: each scenario message creates ONE cloud-role run
  // (the @-mentions are target hints). Select the run under test by the
  // scenario message's batch id, or by run id.
  const runXmFor = async (batchId) => (await runsXm()).find((r) => r.batch_id === batchId);
  const runXmById = async (id) => (await runsXm()).find((r) => r.id === id);
  const pollXm = async (fn, label) => {
    for (let i = 0; i < 400; i++) { await drainXm(); if (await fn()) return true; await new Promise((r) => setTimeout(r, 10)); }
    console.log("  (pollXm timed out:", label + ")");
    return false;
  };
  // Scenario A: ask card -> approve -> parked copy -> landed + sha verified -> done.
  const mXmA = await createMessageWithTasks(envXm, { sender: "user", text: "@x1 场景A：把家目录下的 xx.txt 复制到 @x2 的 /home/fake2/in 下", hop: 0, kind: "chat" });
  const batchXmA = mXmA.tasks[0].batchId;
  check("xcopy sm: ask mode parks on ONE approval card for the whole copy order",
    await pollXm(async () => { const r = await runXmFor(batchXmA); return r && r.status === "awaiting_approval" && r.pending_approval_json && JSON.parse(r.pending_approval_json).tool === "copy_to_peer"; }, "copy card"));
  const msgsXm = (await envXm.DB.prepare("SELECT * FROM messages ORDER BY ts DESC LIMIT ?").bind(1000).all()).results;
  check("xcopy sm: the card text names the resolved source (peer + abs path + size) and the target landing",
    msgsXm.some((m) => String(m.text || "").includes("跨机器复制文件") && String(m.text || "").includes("/home/fake/xx.txt") && String(m.text || "").includes("@x2：/home/fake2/in")),
    msgsXm.map((m) => String(m.text || "").slice(0, 60)));
  const runXmA = await runXmFor(batchXmA);
  const pendXm = JSON.parse(runXmA.pending_approval_json);
  const rApprXm = await callXm("/api/agent-runs/" + runXmA.id + "/approve", { method: "POST", token: TOKXM, body: { approvalId: pendXm.approvalId, decision: "approved" } });
  check("xcopy sm: approval accepted; run completes done after the background copy",
    rApprXm.ok && await pollXm(async () => { const r = await runXmById(runXmA.id); return r && r.status === "done"; }, "run A done"));
  const landedXm = filesX2.get("/home/fake2/in/xx.txt");
  check("xcopy sm: the file landed in the auto-created target dir with identical bytes",
    !!landedXm && Buffer.from(landedXm).toString("utf8") === "hello-xcopy-0123456789",
    landedXm && Buffer.from(landedXm).toString("utf8"));
  const stepsXmA = (await envXm.DB.prepare("SELECT * FROM agent_steps").bind(runXmA.id).all()).results.filter((s) => s.tool_name === "copy_to_peer");
  check("xcopy sm: one audit step, result envelope ok with sha_verified and the real dest path",
    stepsXmA.length === 1 && (() => { try { const r = JSON.parse(stepsXmA[0].result_json); return r.ok === true && r.results[0].sha_verified === true && r.results[0].dest_path === "/home/fake2/in/xx.txt"; } catch { return false; } })(),
    stepsXmA.map((s) => String(s.result_json || "").slice(0, 120)));
  check("xcopy sm: pending_xcopy_json cleared at the end",
    (await runXmById(runXmA.id)).pending_xcopy_json == null);
  // Scenario B: a still-blocked source (mesh-own secret; user SSH keys
  // are open since UNBLOCK-SIZECFG) is refused before any card.
  const mXmB = await createMessageWithTasks(envXm, { sender: "user", text: "@x1 场景B：把 ~/.mesh-token 复制到 @x2 去", hop: 0, kind: "chat" });
  const batchXmB = mXmB.tasks[0].batchId;
  check("xcopy sm: hard-blocked source completes the run without ever parking on a card",
    await pollXm(async () => { const rs = await runsXm(); return rs.length >= 2 && rs.every((r) => r.status === "done"); }, "run B done"));
  const runXmB = await runXmFor(batchXmB);
  const stepsXmB = (await envXm.DB.prepare("SELECT * FROM agent_steps").bind(runXmB.id).all()).results.filter((s) => s.tool_name === "copy_to_peer" && s.approval === "blocked");
  check("xcopy sm: the blocked call is recorded as a blocked step and nothing landed",
    stepsXmB.length === 1 && ![...filesX2.keys()].some((k) => k.includes("mesh-token")), stepsXmB.length);
  // Scenario C: plan mode refuses the copy outright.
  await callXm("/api/llm/settings", { method: "PUT", token: TOKXM, body: { activeEndpointId: epIdXm, activeModel: "fake-model-1", defaultMode: "plan", maxSteps: 12, budgetTokens: 200000, approvalTimeoutS: 300, runTimeoutMin: 30, redactToolResults: true } });
  const mXmC = await createMessageWithTasks(envXm, { sender: "user", text: "@x1 场景C：把 xx.txt 复制到 @x2 的 planin 目录", hop: 0, kind: "chat" });
  const batchXmC = mXmC.tasks[0].batchId;
  check("xcopy sm: plan mode run completes with the copy refused (plan_denied step, nothing landed)",
    await pollXm(async () => { const rs = await runsXm(); return rs.length >= 3 && rs.every((r) => r.status === "done"); }, "run C done")
    && (await envXm.DB.prepare("SELECT * FROM agent_steps").bind((await runXmFor(batchXmC)).id).all()).results.some((s) => s.tool_name === "copy_to_peer" && s.approval === "plan_denied")
    && !filesX2.has("/home/fake2/planin/xx.txt"));
  globalThis.fetch = origFetchXm;
  _setPaseoEngineForTests(null);
}

console.log("== XCOPY-FIX: completion, cancellation and recovery ==");
{
  const originalNow = Date.now;
  const baseTime = originalNow();
  let clock = baseTime;
  Date.now = () => clock;
  const completeLeg = { status: "done", destPath: "/target/demo.txt", bytes: 8, shaVerified: true };
  const orderLeg = { peerId: "target", at: "target", destDir: "/target", status: "pending" };
  const copyCall = { id: "copy-fixture", name: "copy_to_peer", arguments: JSON.stringify({ source_peer_id: "source", source_path: "/source/demo.txt", targets: [{ peer_id: "target", dest_dir: "/target" }] }) };
  const order = (legs) => ({ toolCallId: copyCall.id, srcPeerId: "source", srcAt: "source", srcAbs: "/source/demo.txt",
    srcSize: 8, legs, approval: "bypass", createdAt: clock });

  function fixture() {
    clock = baseTime;
    const env = { DB: createMemoryDB() };
    const work = [];
    const kicks = [];
    const resumed = [];
    const nextTurns = [];
    const alarms = [];
    const values = new Map();
    const regularAt = clock + CLOUD_ALARM_MS;
    let alarmAt = regularAt;
    let transactions = Promise.resolve();
    const storage = {
      getAlarm: async () => alarmAt,
      setAlarm: async (time) => { alarmAt = time; alarms.push(time); },
      get: async (key) => values.get(key),
      put: async (key, value) => { values.set(key, value); },
      delete: async (key) => values.delete(key),
      transaction: (operation) => {
        const result = transactions.then(() => operation(storage));
        transactions = result.catch(() => {});
        return result;
      },
    };
    let room;
    const options = { loseKick: false, leg: async () => completeLeg, beforeStep: async () => {} };
    const wake = () => {
      room = new MeshRoom({ storage, waitUntil: (promise) => work.push(promise) }, env);
      room.agentXCopyPrecheck = async () => ({ resolved: order([{ ...orderLeg }]) });
      room.agentXCopyOneLeg = (...args) => options.leg(...args);
      const advance = room.stepAgentRunInner.bind(room);
      room.stepAgentRunInner = async (run) => {
        await options.beforeStep(run);
        if (run.status === "awaiting_xcopy" && JSON.parse(run.pending_xcopy_json).legs.every((leg) => ["done", "failed"].includes(leg.status))) {
          resumed.push({ id: run.id, at: clock });
        } else if (JSON.parse(run.history_json).some((message) => message.tool_call_id === copyCall.id)) {
          nextTurns.push(run.id);
          return;
        }
        await advance(run);
      };
      return room;
    };
    env.ROOMS = { idFromName: (name) => name, get: () => ({ fetch: async (input, init) => {
      if (new URL(input).pathname === "/internal/agent-step") {
        const kick = JSON.parse(init.body);
        kicks.push(kick);
        if (kick.xcopyReady) {
          if (options.loseKick) return Response.json({ ok: false }, { status: 503 });
          clock += 250;
        }
      }
      return room.fetch(new Request(input, init));
    } }) };
    const makeRun = async (legs = null) => {
      const peerIds = new Set(["source", "target", ...(legs ?? []).map((leg) => leg.peerId)]);
      for (const peerId of peerIds) {
        await env.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(peerId, peerId, peerId, null, "[]", "", "ssh").run();
      }
      const run = await createAgentRun(env, { peerId: "source", endpoint: { id: "fixture" }, model: "fixture", mode: "bypass",
        settings: { budget_tokens: 0, max_steps: 0, run_timeout_min: 0 } });
      run.queue_json = JSON.stringify([copyCall]);
      if (legs) {
        run.status = "awaiting_xcopy";
        run.pending_xcopy_json = JSON.stringify(order(legs));
      }
      await saveAgentRun(env, run);
      return run;
    };
    const drain = async () => {
      while (work.length) await Promise.all(work.splice(0));
    };
    const counts = async (runId) => {
      const run = await loadAgentRun(env, runId);
      const audit = (await env.DB.prepare("SELECT * FROM agent_steps WHERE run_id = ?").bind(runId).all()).results;
      return { run, results: JSON.parse(run.history_json).filter((message) => message.tool_call_id === copyCall.id),
        audit: audit.filter((step) => step.tool_name === copyCall.name) };
    };
    const fireAlarm = async () => {
      clock = alarmAt;
      const target = room;
      alarmAt = null;
      await target.alarm();
      await drain();
    };
    return { env, options, wake, room: wake(), makeRun, drain, fireAlarm, counts, resumed, kicks, nextTurns, alarms, regularAt };
  }

  try {
    for (const success of [true, false]) {
      const { options, room, makeRun, drain, counts, resumed, kicks, nextTurns, alarms } = fixture();
      let completedAt;
      let transfers = 0;
      options.leg = async () => {
        transfers++;
        clock += 800;
        completedAt = clock;
        if (!success) throw new Error("synthetic transfer failure");
        return completeLeg;
      };
      const run = await makeRun();
      await room.stepAgentRun(run.id);
      await drain();
      const outcome = await counts(run.id);
      check(`xcopy resume: ${success ? "8-byte copy" : "failed copy"} feeds back in 250 ms with one completion kick and no alarm`,
        resumed.length === 1 && resumed[0].at - completedAt === 250 && transfers === 1
        && kicks.filter((kick) => kick.xcopyReady).length === 1 && nextTurns.length === 1 && alarms.length === 0
        && outcome.results.length === 1 && outcome.audit.length === 1 && outcome.run.pending_xcopy_json === null
        && JSON.parse(outcome.results[0].content).ok === success, { resumed, completedAt, transfers, alarms });
    }

    {
      const { options, room, makeRun, drain, counts, resumed, kicks, alarms } = fixture();
      const entered = Promise.withResolvers();
      const legStarted = Promise.withResolvers();
      const finishLeg = Promise.withResolvers();
      const releaseOwner = Promise.withResolvers();
      options.leg = async () => { legStarted.resolve(); return finishLeg.promise; };
      options.beforeStep = async (run) => {
        if (run.status !== "awaiting_xcopy" || !JSON.parse(run.pending_xcopy_json).legs.some((leg) => leg.status === "running")) return;
        entered.resolve();
        await releaseOwner.promise;
      };
      const run = await makeRun();
      await room.stepAgentRun(run.id);
      await legStarted.promise;
      const owner = room.stepAgentRun(run.id);
      await entered.promise;
      finishLeg.resolve(completeLeg);
      await drain();
      const kickedUnderLease = kicks.length;
      const completedAt = clock;
      releaseOwner.resolve();
      await owner;
      await drain();
      const outcome = await counts(run.id);
      check("xcopy handoff: completion during an active step waits for release before a single kick",
        kickedUnderLease === 0 && kicks.filter((kick) => kick.xcopyReady).length === 1 && alarms.length === 0
        && resumed[0]?.at - completedAt === 250 && outcome.audit.length === 1, { kickedUnderLease, resumed, completedAt });
    }

    {
      const { env, options, room, makeRun, drain, counts } = fixture();
      const wonClaim = Promise.withResolvers();
      const finishLeg = Promise.withResolvers();
      let transfers = 0;
      options.leg = async () => { transfers++; wonClaim.resolve(); return finishLeg.promise; };
      const run = await makeRun([orderLeg, { ...orderLeg, peerId: "other", at: "other" }]);
      await room.stepAgentRun(run.id);
      await wonClaim.promise;
      await settleAgentRun(env, await loadAgentRun(env, run.id), "cancelled", "cancelled in flight");
      finishLeg.resolve(completeLeg);
      await drain();
      const outcome = await counts(run.id);
      check("xcopy cancel: cancellation during one leg drops late results and prevents dispatch of the next leg",
        transfers === 1 && outcome.run.status === "cancelled" && outcome.run.pending_xcopy_json === null
        && outcome.audit.length === 0 && outcome.results.length === 0, { transfers, status: outcome.run.status });
    }

    for (const cancelFirst of [true, false]) {
      const { env, room, makeRun, drain, counts, nextTurns } = fixture();
      const run = await makeRun([{ ...orderLeg, ...completeLeg }]);
      const batch = env.DB.batch;
      const cancel = async () => settleAgentRun(env, await loadAgentRun(env, run.id), "cancelled", "cancelled at consumption");
      env.DB.batch = async (statements) => {
        if (cancelFirst) await cancel();
        const result = await batch(statements);
        if (!cancelFirst) await cancel();
        return result;
      };
      await room.signalXCopyCompletion(run.id);
      await drain();
      const outcome = await counts(run.id);
      const expectedCount = cancelFirst ? 0 : 1;
      check(`xcopy cancel: ${cancelFirst ? "cancel before commit" : "commit before cancel"} leaves ${expectedCount} result and no next turn`,
        outcome.run.status === "cancelled" && outcome.run.pending_xcopy_json === null && nextTurns.length === 0
        && outcome.results.length === expectedCount && outcome.audit.length === expectedCount);
    }

    {
      const { options, wake, room, makeRun, drain, fireAlarm, counts, resumed, alarms, regularAt } = fixture();
      options.loseKick = true;
      let copies = 0;
      options.leg = async () => { copies++; return completeLeg; };
      const first = await makeRun();
      const second = await makeRun();
      await Promise.all([room.stepAgentRun(first.id), room.stepAgentRun(second.id)]);
      await drain();
      const failedAt = clock;
      const before = [...alarms];
      wake();
      options.loseKick = false;
      await fireAlarm();
      const results = await Promise.all([counts(first.id), counts(second.id)]);
      check("xcopy wake: two lost completions recover after 5 s from one persisted room alarm without re-copying",
        before.length === 1 && before[0] - failedAt === 5000 && alarms.at(-1) === regularAt && copies === 2
        && resumed.length === 2 && resumed.every((event) => event.at === before[0])
        && results.every((outcome) => outcome.results.length === 1 && outcome.audit.length === 1), { resumed, failedAt, alarms, copies });
    }

    {
      const { options, wake, makeRun, fireAlarm, counts } = fixture();
      const transferred = [];
      options.leg = async (order, leg) => { transferred.push(leg.peerId); return completeLeg; };
      const run = await makeRun([{ ...orderLeg, ...completeLeg }, { ...orderLeg, peerId: "interrupted", status: "running", attemptId: "lost" }]);
      wake();
      await fireAlarm();
      const outcome = await counts(run.id);
      check("xcopy wake: a new room claims only the interrupted leg and consumes one combined result",
        transferred.join() === "interrupted" && outcome.audit.length === 1 && outcome.results.length === 1, transferred);
    }

    {
      const { room, fireAlarm, alarms, regularAt } = fixture();
      room.cloudPresenceSweep = async () => { clock += 2000; };
      await fireAlarm();
      check("xcopy alarms: idle room retains its 120-second interval measured from the end of the regular sweep",
        alarms.length === 1 && alarms[0] === regularAt + 2000 + CLOUD_ALARM_MS, alarms);
    }

    {
      const { options, room, makeRun, drain, counts, kicks, nextTurns } = fixture();
      let copies = 0;
      options.leg = async () => { copies++; return completeLeg; };
      const run = await makeRun([{ ...orderLeg, ...completeLeg }]);
      await Promise.all([room.signalXCopyCompletion(run.id), room.signalXCopyCompletion(run.id), room.signalXCopyCompletion(run.id)]);
      await drain();
      await Promise.all([room.stepAgentRun(run.id, run.pending_xcopy_json), room.stepAgentRun(run.id, run.pending_xcopy_json)]);
      await drain();
      const outcome = await counts(run.id);
      check("xcopy idempotency: duplicate signals and stale completion kicks never copy, resume or log twice",
        copies === 0 && kicks.filter((kick) => kick.xcopyReady).length === 1 && nextTurns.length === 1
        && outcome.audit.length === 1 && outcome.results.length === 1);
    }
  } finally { Date.now = originalNow; }
}

console.log("== TERM-REFRESH: tab refresh button re-pulls the full replay in place ==");
{
  const srcR = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("termrefresh: every terminal tab carries a refresh icon button next to close",
    srcR.includes('refresh.className = "btn btn-ghost btn-icon trefresh"') && srcR.includes('setAttribute("data-trefresh", sid)')
    && srcR.includes('.trefresh{') && srcR.includes('.ttab.refreshing .trefresh svg'));
  check("termrefresh: mid-refresh output is buffered, and the unknown-session error lands the tab ended",
    srcR.includes("if (s.refreshing) { (s.refreshBuf || (s.refreshBuf = [])).push(")
    && srcR.includes('if (d.error === "unknown session")')
    && srcR.includes("function termMarkEnded(") && srcR.includes("function termFlushRefresh("));
  const rR = await call("/classic");
  const htmlR = await rR.text();
  const scriptR = htmlR.slice(htmlR.indexOf("function esc"));
  const grabR = (name) => {
    const start = scriptR.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = scriptR.indexOf("{", start);
    for (; i < scriptR.length; i++) { if (scriptR[i] === "{") depth++; else if (scriptR[i] === "}") { depth--; if (!depth) break; } }
    return scriptR.slice(start, i + 1);
  };
  const sbR = { console, setTimeout, clearTimeout };
  vm.createContext(sbR);
  vm.runInContext(
    "var termSessions = {};\n" +
    "var written = [];\n" +
    "function termWrite(sid, data){ written.push(data); }\n" +
    "this.__plan = function(s){ return termRefreshPlan(s); };\n" +
    "this.__flush = function(sid){ termFlushRefresh(sid); return { written: written, lastSeq: termSessions[sid].lastSeq }; };\n" +
    grabR("termRefreshPlan") + "\n" + grabR("termFlushRefresh"), sbR);
  const plans = vm.runInContext("([__plan(null), __plan({ exited: true }), __plan({ ended: true }), __plan({ attachDead: true }), __plan({ dormant: true, openedOnce: true }), __plan({ openedOnce: true }), __plan({ restored: true }), __plan({})])", sbR);
  check("termrefresh: plan — dead/attachDead lands ended, dormant materializes, live re-attaches, fresh opens",
    JSON.stringify(plans) === JSON.stringify(["none", "ended", "ended", "ended", "materialize", "attach", "attach", "open"]), plans);
  vm.runInContext("termSessions['ts_r'] = { lastSeq: 0, refreshBuf: [{ seq: 3, data: 'c' }, { seq: 1, data: 'a' }, { seq: 2, data: 'b' }, { seq: 2, data: 'b-dup' }, { seq: 5, data: 'e' }] };", sbR);
  const flushed = vm.runInContext("__flush('ts_r')", sbR);
  check("termrefresh: the held replay merges in seq order, each chunk exactly once, lastSeq lands on the max",
    JSON.stringify(flushed.written) === JSON.stringify(["a", "b", "c", "e"]) && flushed.lastSeq === 5, flushed);
}

console.log("== PREVIEW-TERM-FIX: page close intents persist and reconcile on term_list ==");
{
  const srcP = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("previewtermfix: closeTerm records the intent before the send; socket open flushes intents before listing",
    srcP.includes("termClosedMark(sid, s.peerId);") && srcP.includes("termClosedFlush();\n    termRequestLists();"));
  check("previewtermfix: md typography also scopes to .mdBody (file preview / summary members), with an hr rule",
    srcP.includes(".md hr,.mdBody hr{") && srcP.includes(".mdBody h3"));
  const rP = await call("/classic");
  const htmlP = await rP.text();
  const scriptP = htmlP.slice(htmlP.indexOf("function esc"));
  const grabP = (name) => {
    const start = scriptP.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = scriptP.indexOf("{", start);
    for (; i < scriptP.length; i++) { if (scriptP[i] === "{") depth++; else if (scriptP[i] === "}") { depth--; if (!depth) break; } }
    return scriptP.slice(start, i + 1);
  };
  const grabVarP = (name) => {
    const start = scriptP.indexOf("var " + name + " =");
    if (start < 0) throw new Error("var not found: " + name);
    return scriptP.slice(start, scriptP.indexOf(";", start) + 1);
  };
  const storeP = {};
  const sbP = { console, localStorage: { getItem: (k) => (k in storeP ? storeP[k] : null), setItem: (k, v) => { storeP[k] = String(v); }, removeItem: (k) => { delete storeP[k]; } }, sentCloses: [], restored: [] };
  vm.createContext(sbP);
  vm.runInContext(
    "var termSessions = {};\n" +
    "function wsSend(o){ if (o && o.type === \"term_close\") sentCloses.push(o.sessionId); return true; }\n" +
    "function restoreTermTab(m){ restored.push(m.sessionId); }\n" +
    grabVarP("TERM_CLOSED_KEY") + "\n" + grabP("termClosedLoad") + "\nvar termClosedIds = termClosedLoad();\n" +
    grabP("termClosedSave") + "\n" + grabP("termClosedMark") + "\n" + grabP("termClosedFlush") + "\n" + grabP("onTermList"), sbP);
  const o1 = JSON.parse(vm.runInContext(
    "termClosedMark('ts_dead', 'peerA'); termClosedMark('ts_gone', 'peerA');" +
    "onTermList({ peerId: 'peerA', sessions: [{ sessionId: 'ts_dead', peerId: 'peerA' }, { sessionId: 'ts_live', peerId: 'peerA' }] });" +
    "JSON.stringify({ ids: Object.keys(termClosedIds).sort(), sent: sentCloses, restored: restored, persisted: JSON.parse(localStorage.getItem('meshTermClosed') || '{}') })", sbP));
  check("previewtermfix: a listed-but-closed session is re-closed and never restored; its intent stays until the room drops it",
    o1.sent.includes("ts_dead") && !o1.restored.includes("ts_dead") && o1.ids.includes("ts_dead"), o1);
  check("previewtermfix: a live session restores as dormant; a fulfilled intent (no longer listed) is pruned and persisted",
    o1.restored.includes("ts_live") && !o1.ids.includes("ts_gone") && !!o1.persisted && ("ts_dead" in o1.persisted) && !("ts_gone" in o1.persisted), o1);
  const flushed = JSON.parse(vm.runInContext("sentCloses.length = 0; termClosedFlush(); JSON.stringify(sentCloses)", sbP));
  check("previewtermfix: socket-open flush re-sends every pending close intent",
    flushed.includes("ts_dead") && !flushed.includes("ts_gone"), flushed);
}

console.log("== TERM-DEAD-RACE: a judged-dead session lands ended and is never re-shelled ==");
{
  const srcD = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("termdeadrace: only an authoritative unknown-session verdict lands the tab ended (restored gets its own note)",
    srcD.includes('termMarkEnded(d.sessionId, s.restored ? ') && srcD.includes("[原会话已失效]") && !srcD.includes("[原会话已失效，已打开新终端]"));
  check("termdeadrace: a successful term_opened clears the stale death verdict",
    srcD.includes("s.attachDead = false;"));
  check("termdeadrace: ended tabs are immune — late term_opened reclaims the shell, late output is dropped",
    srcD.includes("if (s.exited || s.ended || s.userClosed) {") && srcD.includes("if (s.exited || s.ended) return;"));
  check("termdeadrace: the reconnect path never opens a fresh shell for a judged-dead session",
    srcD.includes("if (s.attachDead) { termMarkEnded(sid, "));
  check("termdeadrace: room reconciles D1-persisted paseo sessions before answering unknown session",
    srcD.includes("SELECT peer_id FROM term_sessions WHERE session_id = ?") && srcD.includes("await this.reconcilePaseoTerms(prow.peer_id)"));
}

console.log("== UI-POLISH: modal forms, approval icon/borders, run-modal footer, icon titles ==");
{
  const srcU = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  check("uipolish: shared field style covers every input type but checkbox/radio/hidden (no native-looking inputs)",
    srcU.includes(":where(input:not([type=checkbox],[type=radio],[type=hidden]),select,textarea:not(.xterm-helper-textarea,.fmEditArea),.select-trigger)"));
  check("uipolish: select loses the native arrow for a themed chevron; number loses its spinners",
    srcU.includes("select{appearance:none;padding:8px 36px 8px 12px") && srcU.includes("background-image:url(\"data:image/svg+xml")
    && srcU.includes("input[type=number]::-webkit-inner-spin-button"));
  check("uipolish: modal inputs, selects and textareas share the shadcn medium radius",
    /:where\(input:not\([^{}]*\)[^{}]*\{[^}]*border-radius:var\(--radius-md\)/.test(srcU));
  check("uipolish: approval head emoji is gone server-side and stripped page-side; shield/package SVGs in",
    !srcU.includes('const head = "🛂') && !srcU.includes('"🛂 云端 Agent 请求执行"')
    && srcU.includes('head.indexOf("🛂") === 0') && srcU.includes("var SHIELD_SVG") && !srcU.includes("var PKG_SVG")
    && !srcU.includes("📦 ' + esc(head)"));
  check("uipolish: approval card sheds its own box inside the chat card (one border layer less)",
    srcU.includes(".card .apprCard{background:transparent;border:0;border-radius:0;padding:0;max-height:none;overflow:visible;box-shadow:none}"));
  check("uipolish: run detail footer sits OUTSIDE the scrolling steps body, pinned by flex",
    srcU.includes('</div>\n    <div class="mfoot"><button class="btn btn-destructive" id="runStop"')
    && srcU.includes("#runModal .mfoot{flex:none;margin-top:8px}"));
  const rU = await call("/classic");
  const htmlU = await rU.text();
  const scriptU = htmlU.slice(htmlU.indexOf("function esc"));
  const grabU = (name) => {
    const start = scriptU.indexOf("function " + name + "(");
    if (start < 0) throw new Error("not found: " + name);
    let depth = 0, i = scriptU.indexOf("{", start);
    for (; i < scriptU.length; i++) { if (scriptU[i] === "{") depth++; else if (scriptU[i] === "}") { depth--; if (!depth) break; } }
    return scriptU.slice(start, i + 1);
  };
  const grabVarU = (name) => {
    const start = scriptU.indexOf("var " + name + " =");
    if (start < 0) throw new Error("var not found: " + name);
    return scriptU.slice(start, scriptU.indexOf(";", start) + 1);
  };
  const sbU = { console, setTimeout, clearTimeout };
  vm.createContext(sbU);
  vm.runInContext(
    grabU("esc") + "\n" + "var FM_BT = String.fromCharCode(96);\n" +
    grabVarU("MD_IMG_RE") + "\n" + grabVarU("COPY_SVG") + "\n" + grabVarU("STATUS_SVG_PATHS") + "\n" + grabVarU("STATUS_SVG_LABELS") + "\n" + grabVarU("WARNING_ICON_SVG") + "\n" + grabU("statusIcon") + "\n" + grabU("cbDisplay") + "\n" + grabU("codeBlockHtml") + "\n" + grabU("mdIsImgUrl") + "\n" + grabU("mdInline") + "\n" + grabU("mdRender") + "\n" +
    grabU("mdWrapLong") + "\n" + grabU("findJsonSpan") + "\n" + grabU("parseJsonBlob") + "\n" + grabU("errFromObj") + "\n" + grabU("extractErrObj") + "\n" + grabU("errDetailsHtml") + "\n" + grabU("errCardHtml") + "\n" + grabU("resultIcon") + "\n" + grabU("execTaskForResult") + "\n" + grabU("execCardHtml") + "\n" + grabU("resultCardHtml") + "\n" +
    grabU("resultCardHtml"), sbU);
  const icons = vm.runInContext("([resultIcon('执行失败: x'), resultIcon('已跳过: x'), resultIcon('执行超时: x'), resultIcon('done')])", sbU);
  check("uipolish: exec/result status icons carry matching plain-language titles",
    icons[0].includes('title="执行失败"') && icons[1].includes('title="已跳过"') && icons[2].includes('title="执行超时"') && icons[3].includes('title="已完成"'), icons);
  // (NOCARD: the summary card + dialog pins that stood here were retired
  // with the feature; batch results are ordinary cloud chat messages now.)
  check("uipolish 9: fx preview wiring (toggle button, iframe sandbox is exactly allow-scripts — no same-origin grant)",
    srcU.includes('data-tact="fx"') && srcU.includes('class="fmFxFrame" sandbox="allow-scripts"') && !srcU.includes('sandbox="allow-scripts allow-same-origin')
    && srcU.includes("function fmFxKind(name)"));
  const fxSb = { console };
  vm.createContext(fxSb);
  vm.runInContext(grabU("fmFxKind"), fxSb);
  const fxKinds = vm.runInContext("([fmFxKind('a.md'), fmFxKind('b.markdown'), fmFxKind('c.html'), fmFxKind('d.htm'), fmFxKind('e.txt'), fmFxKind('f.md.txt')])", fxSb);
  check("uipolish 9: fmFxKind classifies md/markdown/html/htm only",
    fxKinds[0] === "md" && fxKinds[1] === "md" && fxKinds[2] === "html" && fxKinds[3] === "html" && fxKinds[4] === null && fxKinds[5] === null, fxKinds);
  check("uipolish: tree highlight follows navigation without rebuilding expanded state",
    srcU.includes("async function fmTreeFollow(peerId)") && (srcU.split("fmTreeFollow(peerId);").length - 1) >= 2
    && srcU.includes('selected.scrollIntoView({ block: "nearest", inline: "nearest" })')
    && !srcU.includes("if (skip === target) continue;"));
  check("uipolish: tree rows toggle on double-click (twisty excluded), navigate absorbs the duplicate click",
    srcU.includes("row.ondblclick = function (event)") && srcU.includes("nowMs - (st.lastNavAt || 0) < 400"));
  const sbN = { console };
  sbN.navState = { cwd: "/a", loaded: true, selected: null, hist: ["/a"], histIdx: 0, sep: "/", lastNavAt: 0 };
  sbN.navLoads = [];
  vm.createContext(sbN);
  vm.runInContext("var fmPeer = 'p1';\nfunction fmState() { return navState; }\nfunction fmConst() { return { sep: '/' }; }\nfunction fmLoad(pid, p) { navLoads.push(p); navState.cwd = p; }\n"
    + grabU("fmNormPath") + "\n" + grabU("fmNavigate"), sbN);
  vm.runInContext("fmNavigate('/a/b'); fmNavigate('/a/b');", sbN);
  const absorbed = sbN.navLoads.length === 1 && sbN.navState.hist.length === 2;
  vm.runInContext("navState.lastNavAt = 0; fmNavigate('/a/b');", sbN);
  check("uipolish: second click of a double-click is absorbed (1 load, no history dup); an aged re-click navigates again",
    absorbed && sbN.navLoads.length === 2, sbN.navLoads);
}

console.log("== LEGACY-E2EE: protected preferred, legacy fallback, malformed ready fails ==");
{
  const paseoMod = await import(new URL("./worker/paseo-engine.js", import.meta.url).href);
  const { createPaseoEngine, SecureChannel, deriveLegacySharedKey, legacyEncryptBundle, legacyDecryptBundle, legacyEncryptedWireByteLength, b64encode, b64decode } = paseoMod;
  const te = new TextEncoder(); const td = new TextDecoder();
  const x25519Pair = () => {
    const kp = crypto.generateKeyPairSync("x25519");
    return {
      pub: new Uint8Array(Buffer.from(kp.publicKey.export({ format: "jwk" }).x, "base64url")),
      sec: new Uint8Array(Buffer.from(kp.privateKey.export({ format: "jwk" }).d, "base64url")),
    };
  };
  // --- crypto units (upstream crypto.ts semantics) ---
  {
    const d = x25519Pair(); const c = x25519Pair();
    const k1 = deriveLegacySharedKey(d.pub, c.sec);
    const k2 = deriveLegacySharedKey(c.pub, d.sec);
    const msg = te.encode("legacy unit payload");
    const bundle = legacyEncryptBundle(k1, msg);
    let tamperThrew = false, zeroThrew = false, shortThrew = false;
    const bad = bundle.slice(); bad[bad.length - 1] ^= 1;
    try { legacyDecryptBundle(k2, bad); } catch { tamperThrew = true; }
    try { deriveLegacySharedKey(new Uint8Array(32), c.sec); } catch { zeroThrew = true; }
    try { legacyDecryptBundle(k2, new Uint8Array(20)); } catch { shortThrew = true; }
    check("legacy-e2ee units: box.before derivation symmetric, bundle = nonce24+ct (overhead 40), wire length formula",
      Buffer.from(k1).equals(Buffer.from(k2)) && bundle.byteLength === msg.byteLength + 40
      && Buffer.from(legacyDecryptBundle(k2, bundle)).equals(Buffer.from(msg))
      && legacyEncryptedWireByteLength(100) === 4 * Math.ceil(140 / 3));
    check("legacy-e2ee units: tampered bundle, short bundle and small-order DH key all rejected",
      tamperThrew && zeroThrew && shortThrew);
  }
  // --- fake socket + scripted daemons ---
  const makeSocket = () => {
    const s = {
      sent: [], closedWith: null, onSend: null, _msg: null, _close: null, _err: null,
      send(d) { s.sent.push(d); if (s.onSend) s.onSend(d); },
      close(c, r) { s.closedWith = [c, r]; if (s._close) s._close(c, r || ""); },
      onMessage(cb) { s._msg = cb; },
      onClose(cb) { s._close = cb; },
      onError(cb) { s._err = cb; },
      emit(d) { if (s._msg) s._msg(d); },
      bufferedAmount: () => 0,
    };
    return s;
  };
  const offerFor = (daemonKeys) => ({ serverId: "srv_fake", daemonPublicKeyB64: b64encode(daemonKeys.pub), relayEndpoint: "relay.invalid:443", useTls: true });
  // A legacy-only daemon: bare e2ee_ready, then encrypted session JSON.
  const legacyDaemon = (socket, daemonKeys, serverInfoFeatures) => {
    let key = null;
    const sendEncrypted = (obj) => socket.emit(b64encode(legacyEncryptBundle(key, te.encode(JSON.stringify(obj)))));
    socket.onSend = (d) => {
      if (typeof d === "string" && d.startsWith("{")) {
        let p = null; try { p = JSON.parse(d); } catch { /* ignore */ }
        if (p && p.type === "e2ee_hello") {
          key = deriveLegacySharedKey(b64decode(p.key), daemonKeys.sec);
          socket.emit(JSON.stringify({ type: "e2ee_ready" }));
        }
        return;
      }
      if (!key) return;
      let obj = null;
      try { obj = JSON.parse(td.decode(legacyDecryptBundle(key, b64decode(d)))); } catch { return; }
      if (obj.type === "hello") {
        sendEncrypted({ type: "session", message: { type: "status", payload: { status: "server_info", serverId: "srv_fake", hostname: "fake", version: "0.12.0", features: serverInfoFeatures || {} } } });
        return;
      }
      if (obj.type === "session" && obj.message) {
        const m = obj.message;
        if (m.type === "fetch_agents_request") sendEncrypted({ type: "session", message: { type: "fetch_agents_response", payload: { requestId: m.requestId, entries: [], pageInfo: { hasMore: false } } } });
        else if (m.type === "fetch_workspaces_request") sendEncrypted({ type: "session", message: { type: "fetch_workspaces_response", payload: { requestId: m.requestId, entries: [{ id: "ws-legacy-1" }] } } });
      }
    };
  };
  // --- channel level: fallback + frame kinds ---
  {
    const daemonKeys = x25519Pair();
    const socket = makeSocket();
    let key = null; const daemonGot = [];
    socket.onSend = (d) => {
      if (typeof d === "string" && d.startsWith("{")) {
        const p = JSON.parse(d);
        if (p.type === "e2ee_hello") {
          key = deriveLegacySharedKey(b64decode(p.key), daemonKeys.sec);
          socket.emit(JSON.stringify({ type: "e2ee_ready" }));
        }
        return;
      }
      daemonGot.push(td.decode(legacyDecryptBundle(key, b64decode(d))));
    };
    const frames = [];
    const ch = new SecureChannel(socket, b64encode(daemonKeys.pub));
    ch.onFrame = (f) => frames.push(f);
    await new Promise((r) => ch.onOpen(r));
    ch.send("channel text payload");
    socket.emit(b64encode(legacyEncryptBundle(key, te.encode("{\"type\":\"status\"}"))));
    socket.emit(b64encode(legacyEncryptBundle(key, new Uint8Array([0x01, 0x00, 0xff, 0xfe, 0x41]))));
    check("legacy-e2ee channel: bare ready falls back to legacy, outbound text round-trips, mode + wire length report legacy",
      ch.securityMode() === "legacy" && daemonGot.join("") === "channel text payload"
      && ch.outboundWireByteLength(100) === legacyEncryptedWireByteLength(100));
    check("legacy-e2ee channel: decrypted UTF-8 arrives as a text frame, non-UTF-8 bytes as a binary frame",
      frames.length === 2 && frames[0].kind === "text" && frames[1].kind === "binary"
      && frames[1].data[0] === 0x01 && frames[1].data[2] === 0xff);
    socket.emit(b64encode(legacyEncryptBundle(key, new Uint8Array([0x01, 0x00, ...te.encode("echo MESH\r\n")]))));
    socket.emit(b64encode(legacyEncryptBundle(key, te.encode("  {\"type\":\"status\"}"))));
    check("legacy-e2ee channel: UTF-8-valid binary-opcode frame stays binary, whitespace-prefixed JSON stays text",
      frames.length === 4 && frames[2].kind === "binary" && frames[2].data[0] === 0x01 && td.decode(frames[2].data.subarray(2)) === "echo MESH\r\n"
      && frames[3].kind === "text");
    ch.close();
  }
  // --- client level: full legacy session ---
  {
    const daemonKeys = x25519Pair();
    const socket = makeSocket();
    legacyDaemon(socket, daemonKeys, {});
    const engine = createPaseoEngine({ openSocket: async () => socket });
    const client = engine.connectPeer(offerFor(daemonKeys), "harness-legacy");
    const info = await client.connect(8000);
    const wsList = await client.fetchWorkspaces();
    check("legacy-e2ee client: connect + server_info + fetchWorkspaces all work over the legacy fallback",
      !!info && info.version === "0.12.0" && client.securityMode() === "legacy"
      && wsList.length === 1 && wsList[0].id === "ws-legacy-1");
    client.close();
  }
  // --- client level: downgrade guard ---
  {
    const daemonKeys = x25519Pair();
    const socket = makeSocket();
    legacyDaemon(socket, daemonKeys, { relayProtectedSecurity: true });
    const engine = createPaseoEngine({ openSocket: async () => socket });
    const client = engine.connectPeer(offerFor(daemonKeys), "harness-downgrade");
    let err = "";
    try { await client.connect(8000); } catch (e) { err = String((e && e.message) || e); }
    check("legacy-e2ee client: server_info advertising protected on a legacy channel is refused as a downgrade",
      /downgrade refused/.test(err), err);
    client.close();
  }
  // --- refusals: a present-but-invalid protected never falls back ---
  const expectHandshakeRefused = async (readyObj, label) => {
    const daemonKeys = x25519Pair();
    const socket = makeSocket();
    socket.onSend = (d) => {
      if (typeof d === "string" && d.startsWith("{")) {
        let p = null; try { p = JSON.parse(d); } catch { /* ignore */ }
        if (p && p.type === "e2ee_hello") socket.emit(JSON.stringify(readyObj));
      }
    };
    const engine = createPaseoEngine({ openSocket: async () => socket });
    const client = engine.connectPeer(offerFor(daemonKeys), "harness-refuse");
    let err = "";
    try { await client.connect(8000); } catch (e) { err = String((e && e.message) || e); }
    check(label, !!err && !!socket.closedWith && socket.closedWith[0] === 4002, { err, closedWith: socket.closedWith });
    client.close();
  };
  await expectHandshakeRefused({ type: "e2ee_ready", protected: { v: 1, message: b64encode(new Uint8Array(64).fill(7)) } },
    "legacy-e2ee refusal: garbage protected msg2 fails the handshake (never falls back to legacy)");
  await expectHandshakeRefused({ type: "e2ee_ready", protected: { v: 2, message: "AAAA" } },
    "legacy-e2ee refusal: unsupported protected envelope version fails the handshake");
  await expectHandshakeRefused({ type: "e2ee_ready", protected: "garbage" },
    "legacy-e2ee refusal: non-object protected field fails the handshake");
  await expectHandshakeRefused({ type: "e2ee_ready", capabilities: 42 },
    "legacy-e2ee refusal: malformed capabilities in ready fails the handshake");

  const { encodeTunnelFrame, decodeTunnelFrame, TunnelCloseReason } = paseoMod;
  const daemonKeys = x25519Pair();
  const socket = makeSocket();
  let secret = null;
  const sendTunnel = (bytes) => socket.emit(b64encode(legacyEncryptBundle(secret, bytes)));
  socket.onSend = (data) => {
    if (!secret) {
      const hello = JSON.parse(data);
      secret = deriveLegacySharedKey(b64decode(hello.key), daemonKeys.sec);
      socket.emit(JSON.stringify({ type: "e2ee_ready" }));
      return;
    }
    const payload = legacyDecryptBundle(secret, b64decode(data));
    if (payload[0] === 123) {
      const hello = JSON.parse(new TextDecoder().decode(payload));
      if (hello.ticket === "legacy-tunnel-ticket") {
        sendTunnel(te.encode(JSON.stringify({ type: "tunnel_ready", initialStreamWindowBytes: 4, initialConnectionWindowBytes: 8 })));
      }
      return;
    }
    const frame = decodeTunnelFrame(payload);
    if (frame.type === "open") sendTunnel(encodeTunnelFrame({ type: "opened", streamId: frame.streamId, initialWindowBytes: 4 }));
  };
  const client = createPaseoEngine({ openSocket: async () => socket }).connectPeer(offerFor(daemonKeys), "legacy-tunnel");
  client.serverInfo = { features: { networkTunnel: true } };
  client.request = async () => ({ ticket: "legacy-tunnel-ticket" });
  const tunnel = await client.openTunnel({ timeoutMs: 1000 });
  check("svc dedicated connection: ticket handshake works with legacy E2EE", tunnel.securityMode() === "legacy");
  const legacyStream = await tunnel.openStream("127.0.0.1", 8080);
  let closed;
  legacyStream.listen({ onData() {}, onEnd() {}, onClose(reason, detail) { closed = { reason, detail }; } });
  const pendingWrite = legacyStream.write(new Uint8Array(5)).catch((error) => error.message);
  socket._err(new Error("tunnel socket failure"));
  check("svc dedicated connection: post-handshake error reaches the mux, stream listener and pending writer",
    tunnel.isClosed() && closed?.reason === TunnelCloseReason.HostUnreachable && closed.detail === "tunnel socket failure"
    && await pendingWrite === "tunnel socket failure");
}

console.log("== SVC-TUNNEL: packaged mux, registration gate, proxy framing and rewrites ==");
{
  const { createPaseoEngine, encodeTunnelFrame, decodeTunnelFrame, TunnelMux, TunnelCloseReason } = await import("./worker/paseo-engine.js");
  const { parseSvcRoute, proxySvc, rewriteSvcLocation, rewriteSvcCookie, svcHtmlRewriter } = await import("./worker/svc-proxy.js");
  const frame = { type: "open", streamId: 0x01020304, port: 8080, host: "127.0.0.1" };
  const encoded = encodeTunnelFrame(frame);
  const decoded = decodeTunnelFrame(encoded);
  check("svc codec: 16-byte BE header and Open round trip", Buffer.from(encoded.subarray(0, 20)).toString("hex") === "01010000010203040000000d000000001f900009"
    && Object.keys(frame).every((name) => decoded[name] === frame[name]));
  const data = Uint8Array.of(1, 2, 3, 4);
  const sent = [];
  let wireClosed = false;
  const mux = new TunnelMux((bytes) => sent.push(decodeTunnelFrame(bytes)), {
    maxFramePayloadBytes: 4, initialStreamWindowBytes: 4, initialConnectionWindowBytes: 6,
  }, () => { wireClosed = true; });
  const inbound = (frame) => mux.handleBinary(encodeTunnelFrame(frame));
  const opening = mux.openStream("127.0.0.1", 8080);
  const streamId = sent.at(-1).streamId;
  inbound({ type: "opened", streamId, initialWindowBytes: 2 });
  inbound({ type: "data", streamId, data });
  inbound({ type: "half_close", streamId });
  const stream = await opening;
  const events = [];
  stream.listen({ onData(chunk) { events.push(...chunk); stream.noteConsumed(chunk.length); }, onEnd() { events.push("end"); }, onClose() {} });
  check("svc mux: early data and half-close drain in order to the listener", events.join(",") === "1,2,3,4,end");
  check("svc mux: connection credit reflects exact consumption", sent.at(-1).type === "window_update" && sent.at(-1).streamId === 0 && sent.at(-1).creditBytes === 4);
  let written = false;
  const write = stream.write(data).then(() => { written = true; });
  await Promise.resolve();
  check("svc mux: write waits when stream credit runs out", !written && sent.at(-1).data?.length === 2);
  const concurrent = await stream.write(data).catch((error) => error.message);
  check("svc mux: bounded writer rejects a second outstanding chunk", /pending tunnel write/.test(concurrent));
  stream.end();
  inbound({ type: "window_update", streamId, creditBytes: 2 });
  await write;
  check("svc mux: half-close is emitted after the queued bytes", sent.at(-1).type === "half_close" && sent.at(-2).data?.length === 2);
  const second = mux.openStream("127.0.0.1", 8080);
  const secondId = sent.at(-1).streamId;
  inbound({ type: "opened", streamId: secondId, initialWindowBytes: 4 });
  const secondStream = await second;
  let connectionDrained = false;
  const secondWrite = secondStream.write(data).then(() => { connectionDrained = true; });
  await Promise.resolve();
  check("svc mux: connection window is shared across streams", !connectionDrained && sent.at(-1).data?.length === 2);
  inbound({ type: "window_update", streamId: 0, creditBytes: 2 });
  await secondWrite;
  inbound({ type: "data", streamId: secondId, data });
  inbound({ type: "data", streamId: secondId, data: Uint8Array.of(5) });
  check("svc mux: peer exceeding stream receive credit is rejected", secondStream.isClosed() && sent.at(-1).reason === TunnelCloseReason.FlowControlError && !mux.isClosed());
  const third = mux.openStream("127.0.0.1", 8080);
  const thirdId = sent.at(-1).streamId;
  inbound({ type: "opened", streamId: thirdId, initialWindowBytes: 4 });
  const fourth = mux.openStream("127.0.0.1", 8080);
  const fourthId = sent.at(-1).streamId;
  inbound({ type: "opened", streamId: fourthId, initialWindowBytes: 4 });
  inbound({ type: "data", streamId: thirdId, data });
  inbound({ type: "data", streamId: fourthId, data });
  check("svc mux: connection receive overflow aborts the wire", mux.isClosed() && wireClosed && (await third).isClosed() && (await fourth).isClosed());

  let dialCount = 0;
  let lateClosed = false;
  let resolveDial;
  const client = createPaseoEngine({ openSocket: () => { dialCount++; return new Promise((resolve) => { resolveDial = resolve; }); } })
    .connectPeer({ serverId: "srv_svc_test", relayEndpoint: "relay.test", useTls: true }, "svc-harness");
  const unsupported = await client.openTunnel().catch((error) => error);
  check("svc ticket: missing capability refuses the dial", unsupported.code === "unsupported_capability" && dialCount === 0);
  client.serverInfo = { features: { networkTunnel: true } };
  client.request = async () => ({});
  const noTicket = await client.openTunnel().catch((error) => error);
  check("svc ticket: a response without a ticket fails before dialing", /carried no ticket/.test(noTicket.message) && dialCount === 0);
  client.request = async () => ({ ticket: "test-ticket" });
  const timeout = await client.openTunnel({ timeoutMs: 15 }).catch((error) => error);
  resolveDial({ close() { lateClosed = true; } });
  await tick(1);
  check("svc ticket: relay dialing counts toward the handshake timeout and late sockets close", /handshake timed out/.test(timeout.message) && lateClosed);

  const peerId = SEED_PEERS[0].server_id;
  const api = `/api/peers/${peerId}/services`;
  const token = env.MESH_TOKEN;
  const prefix = `/svc/${peerId}/19081/`;
  const route = parseSvcRoute(prefix + "dir/index.html");
  const unauthorized = await call(prefix);
  const unregistered = await call(prefix, { token });
  check("svc route: unauthenticated request is rejected at the existing auth gate", unauthorized.status === 401 && (await unauthorized.json()).error === "unauthorized");
  check("svc route: authenticated unregistered port passes the gate and reaches the room forward stage (502 from the stub room)", unregistered.status === 502 && (await unregistered.text()).includes("隧道代理连接中断"));
  const service = { name: "隧道回归", port: 19081, path: "../dir/index.html?test=1" };
  const created = await call(api, { method: "POST", token, body: service });
  const listing = await (await call(api, { token })).json();
  check("svc registry: persisted path is normalized and new services default private", created.status === 201
    && listing.services[0]?.path === "/dir/index.html?test=1" && listing.services[0]?.isPublic === 0);
  check("svc registry: duplicate name is rejected", (await call(api, { method: "POST", token, body: service })).status === 409);
  check("svc route: an unrelated unregistered port also forwards for the owner (502 = room forward stage)", (await call(`/svc/${peerId}/19082/`, { token })).status === 502);
  const forwardingEnv = { ...env, ROOMS: { idFromName: () => "main", get: () => ({ fetch: (request) => new Response(new URL(request.url).pathname) }) } };
  const forwarded = await worker.fetch(new Request("https://mesh.test" + prefix, { headers: { "x-mesh-token": token } }), forwardingEnv, ctx);
  check("svc route: the authorized registered pair reaches the room", (await forwarded.text()) === prefix);
  const cookieHeal = await worker.fetch(new Request("https://mesh.test" + prefix + "dir/index.html?token=" + encodeURIComponent(token)), forwardingEnv, ctx);
  check("svc route: ?token= auth sets the mesh_token cookie for subresources", (cookieHeal.headers.get("set-cookie") || "").includes("mesh_token=" + token) && (cookieHeal.headers.get("set-cookie") || "").includes("HttpOnly"));
  check("svc route: header auth does not set a cookie", !(forwarded.headers.get("set-cookie") || "").includes("mesh_token="));
  const publicService = { name: "公开回归", port: 19083, path: "/", isPublic: true };
  const publicCreated = await call(api, { method: "POST", token, body: publicService });
  const publicPrefix = `/svc/${peerId}/19083/`;
  const publicForwarded = await worker.fetch(new Request("https://mesh.test" + publicPrefix), forwardingEnv, ctx);
  check("svc public: an explicitly public registered service opens without a token",
    publicCreated.status === 201 && publicForwarded.status === 200 && (await publicForwarded.text()) === publicPrefix);
  const apiStillPrivate = await call("/api/peers");
  const privateStillPrivate = await call(prefix);
  check("svc public: API routes and unmarked services still require a token",
    apiStillPrivate.status === 401 && privateStillPrivate.status === 401);
  const publicOff = await call(api + "?name=" + encodeURIComponent(publicService.name), {
    method: "PATCH", token, body: { ...publicService, isPublic: false },
  });
  const afterOff = await worker.fetch(new Request("https://mesh.test" + publicPrefix), forwardingEnv, ctx);
  check("svc public: PATCH returns the saved state and turning it off restores the token gate",
    publicOff.status === 200 && (await publicOff.json()).service.isPublic === false
      && afterOff.status === 401);
  await call(api + "?name=" + encodeURIComponent(service.name), { method: "DELETE", token });
  check("svc route: deleting the last mark at a port keeps owner access (502 = room forward stage)", (await call(prefix, { token })).status === 502);

  check("svc Location: loopback and root paths map to the same prefix, external Location is preserved",
    rewriteSvcLocation("http://localhost:19081/page?q=yes#part", route) === prefix + "page?q=yes#part"
    && rewriteSvcLocation("/next", route) === prefix + "next"
    && rewriteSvcLocation("../next", route, "/dir/index.html") === prefix + "next"
    && rewriteSvcLocation("https://external.test/path", route) === "https://external.test/path");
  check("svc cookies: rewrite Path, remove Domain, reject mesh cookie", rewriteSvcCookie("sid=x; Domain=localhost; Path=/test; HttpOnly", prefix) === `sid=x; HttpOnly; Path=${prefix}`
    && rewriteSvcCookie("mesh_token=x; Path=/", prefix) === null);
  const handlers = new Map();
  const htmlFixture = { on(selector, handler) { handlers.set(selector, handler); return this; }, onDocument() { return this; } };
  svcHtmlRewriter(htmlFixture, prefix, "early");
  let base = "";
  handlers.get("head").element({ prepend(value) { base = value; } });
  const attributes = new Map([["href", "/site.css"], ["src", "//external.test/lib.js"], ["action", "/post"]]);
  handlers.get("[href], [src], [action]").element({ getAttribute: (name) => attributes.get(name), setAttribute: (name, value) => attributes.set(name, value) });
  check("svc HTML: base inserted at start of head and root attributes scoped", base === `<base href="${prefix}">`
    && attributes.get("href") === prefix + "site.css" && attributes.get("action") === prefix + "post" && attributes.get("src") === "//external.test/lib.js");
  svcHtmlRewriter(htmlFixture, prefix, "skip");
  handlers.get("head").element({ prepend() { base = "duplicated"; } });
  check("svc HTML: a document with a base tag does not get another", base !== "duplicated");

  let listener;
  let requestWire = "";
  let consumed = 0;
  let releases = 0;
  const reply = ["HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\nLocation: /next\r\n",
    "Set-Cookie: sid=ok; Domain=localhost; Path=/\r\nSet-Cookie: mesh_token=wrong\r\n\r\n2\r\nAB\r\n", "3\r\nCDE\r\n0\r\n\r\n"];
  const fakeStream = {
    async write(bytes) {
      requestWire += new TextDecoder().decode(bytes);
      if (requestWire.endsWith("payload")) {
        for (const part of reply) listener.onData(new TextEncoder().encode(part));
        listener.onEnd();
      }
    },
    close() {}, listen(value) { listener = value; }, noteConsumed(size) { consumed += size; },
  };
  const proxied = await proxySvc(new Request("https://mesh.test" + prefix + "api?x=1&token=" + encodeURIComponent(token), {
    method: "POST", body: "payload", headers: { "content-length": "7", "x-mesh-token": token, cookie: `mesh_token=${token}; service=own`, authorization: `Bearer ${token}` },
  }), parseSvcRoute(prefix + "api"), fakeStream, () => { releases++; }, token);
  check("svc HTTP: method, normalized host, query and body forwarded without mesh credentials", requestWire.startsWith("POST /api?x=1 HTTP/1.1\r\n")
    && requestWire.includes("host: 127.0.0.1:19081\r\n") && requestWire.includes("cookie: service=own\r\n") && requestWire.endsWith("payload") && !requestWire.includes(token));
  check("svc HTTP: stream response status, scoped headers and chunked body", proxied.status === 201 && proxied.headers.get("location") === prefix + "next"
    && proxied.headers.getSetCookie().join("") === `sid=ok; Path=${prefix}` && await proxied.text() === "ABCDE"
    && consumed === reply.join("").length && releases === 1);
}

console.log("== PLATFORM-POLISH: settings display follows saved configuration ==");
{
  const html = await (await call("/classic")).text();
  const scope = vm.createContext({ URL, encodeURIComponent, decodeURIComponent });
  for (const name of ["agOverrideLines", "agPeerSources"]) {
    const source = html.match(new RegExp("^function " + name + "\\([\\s\\S]*?^}", "m"));
    vm.runInContext(source[0], scope);
  }
  const { agOverrideLines, agPeerSources } = scope;
  const endpoints = [
    { id: "primary", name: "主端点", isDefault: true, models: [{ name: "首个模型" }] },
    { id: "extra", name: "全局端点", defaultModel: "默认模型" },
  ];
  const modes = [{ value: "ask", textContent: "询问（写/执行逐个批准）" }, { value: "auto", textContent: "自主（低风险直跑）" }];
  const override = { atName: "machine", agentEndpointId: "primary", agentModel: "单机模型", sessionLimit: 1000, agentMode: "auto" };
  const global = { activeEndpointId: "extra", activeModel: "全局模型", defaultMode: "ask", sessionCtxLimit: 0 };
  check("PP-A1: per-peer Agent overrides are retired — the overrides list is always empty (history fields never resolve)",
    agOverrideLines([override, { atName: "inherits", sessionLimit: 0 }]).join() === "");
  check("PP-A2: peer source labels prefer single-machine or global values per field",
    agPeerSources(override, global, endpoints, modes) === "端点 · 主端点（单机）\n模型 · 单机模型（单机）\n运行模式 · 自主（单机）"
      && agPeerSources({}, global, endpoints, modes) === "端点 · 全局端点（全局）\n模型 · 全局模型（全局）\n运行模式 · 询问（全局）");
  check("PP-A3: a missing saved endpoint falls back to the endpoint default and model list",
    agPeerSources({ agentEndpointId: "removed" }, { ...global, activeModel: "" }, endpoints, modes).startsWith("端点 · 主端点（端点默认）\n模型 · 首个模型（端点默认）")
      && agPeerSources({}, { ...global, activeModel: "" }, endpoints, modes).includes("模型 · 默认模型（端点默认）"));
}

console.log("== PLATFORM-POLISH: service panel capability and preset ==");
{
  const html = await (await call("/classic")).text();
  const scope = vm.createContext({ URL });
  for (const name of ["svcCanProbe", "svcPanelStatus", "svcVncPresetPath", "svcVncPort"]) {
    const source = html.match(new RegExp("^function " + name + "\\([^\\n]*\\{[^\\n]*\\}\\s*$|^function " + name + "\\([\\s\\S]*?^}", "m"));
    vm.runInContext(source[0], scope);
  }
  const { svcCanProbe, svcPanelStatus, svcVncPresetPath, svcVncPort } = scope;
  const peer = { serverId: "svc-peer_a", kind: "paseo", online: true, cloud: { kind: "paseo", enabled: true } };
  const oldDaemon = { tunnelSupported: false, tunnelDaemonVersion: "0.13.4" };
  check("PP-B1: offline, unsupported and failed probes describe different states",
    svcPanelStatus({ ...peer, online: false }, oldDaemon, null).startsWith("离线，未探测")
      && svcPanelStatus(peer, oldDaemon, null).includes("在线，不支持")
      && svcPanelStatus(peer, oldDaemon, null).includes("daemon 0.13.4")
      && svcPanelStatus(peer, oldDaemon, false).startsWith("探测失败"));
  const newDaemon = { tunnelSupported: true };
  check("PP-B2: a successful manual query can establish a live capability and an unknown version stays unknown",
    svcCanProbe(peer) && !svcCanProbe({ ...peer, kind: "ssh" })
      && svcPanelStatus({ ...peer, online: false }, newDaemon, newDaemon).includes("通过 Paseo 隧道打开")
      && svcPanelStatus(peer, newDaemon, null).includes("版本未知"));
  check("PP-B3: a noVNC preset uses the selected peer and port and rejects invalid ports",
    svcVncPresetPath(peer.serverId, 42080) === "/vnc.html?path=svc/svc-peer_a/42080/websockify&autoconnect=true"
      && [0, 65536, 42.5, NaN].every((port) => svcVncPresetPath(peer.serverId, port) === ""));
  check("FILEVIEW: stored noVNC paths edit back to the current peer's port and ignore another peer's path",
    svcVncPort({ path: svcVncPresetPath(peer.serverId, 6080) }, peer) === 6080
      && svcVncPort({ path: svcVncPresetPath("srv_other_peer", 6080) }, peer) === 0);
  check("FILEVIEW: service type form hides magic paths and defaults public access off",
    html.includes('id="svcType"><option value="web">通用 Web 服务</option><option id="svcTypeVnc" value="novnc">noVNC 远程桌面</option>')
      && html.includes('<details id="svcAdvanced"><summary>高级：自定义路径</summary>')
      && html.includes('id="svcPublic" type="checkbox" role="switch">免令牌公开访问</label>')
      && html.includes("function svcTypeUpdate()") && html.includes("function svcEdit(name)"));
}

console.log("== FILEVIEW-VSCODE: keyboard, tree, and copy completion ==");
{
  const html = await (await call("/classic")).text();
  const extract = name => html.match(new RegExp("^(?:async )?function " + name + "\\([^\\n]*\\{[\\s\\S]*?^}", "m"))[0];
  check("FV-5: shortcut help lists the same chords, navigation and clipboard keys as the dispatcher",
    ["T", "L", "P", "F", "Enter", "F2", "Delete", "X", "C", "V", "Esc", "?"].every(key => html.includes(`<kbd>${key}</kbd>`))
      && html.includes('document.addEventListener("keydown", fmHandleKey, true)'));
  check("FV-6: editing targets bypass file shortcuts while Escape is handled first",
    extract("fmHandleKey").includes('target.closest("input,textarea,select,[contenteditable=true],.xterm,#tab-term")')
      && extract("fmHandleKey").indexOf('key === "escape"') < extract("fmHandleKey").indexOf("target.isContentEditable"));
  check("FV-7: the tree more button and context click share list actions and touch targets",
    extract("fmBindTreeRow").split("fmRowCtxItems(path, kind, peerId)").length === 3
      && html.includes(".fmTreeMore{margin-left:auto;opacity:0") && html.includes('class="btn btn-ghost btn-icon fmTreeMore"')
      && !extract("fmTreeHtml").includes("加载中"));
  const pathScope = vm.createContext({ fmConst: peer => ({ sep: peer === "win" ? "\\" : "/" }) });
  vm.runInContext(["fmNormPath", "fmPathWithin", "fmParentDir", "fmMoveIssue"].map(extract).join("\n"), pathScope);
  check("FV-8: moves block their own paths, descendants and same parent, with Windows case folding",
    !!pathScope.fmMoveIssue({ peerId: "unix", path: "/data/source" }, "/data/source")
      && !!pathScope.fmMoveIssue({ peerId: "unix", path: "/data/source" }, "/data/source/child")
      && !!pathScope.fmMoveIssue({ peerId: "unix", path: "/data/source" }, "/data")
      && !pathScope.fmMoveIssue({ peerId: "unix", path: "/data/source" }, "/data/source-other")
      && !!pathScope.fmMoveIssue({ peerId: "win", path: "C:\\Files\\Source" }, "c:/files/source/child"));

  async function runCut(failLast, failDeleteOnce, cancelAfterFirst) {
    const events = [];
    const deleteKeys = new Map();
    let summary;
    const clipboard = { mode: "cut", peerId: "origin", items: [{ path: "/source/first" }, { path: "/source/last" }] };
    let lastFailures = failLast === "once" ? 1 : Infinity;
    const receiver = { cwd: "/", checked: {} };
    const scope = vm.createContext({
      fmClip: clipboard, fmTransferBusy: false, fmBatchShow() {}, fmBaseName: path => path,
      fmCloseTabsWhere() {}, fmClipRender() {}, fmSyncTreeRoot() {}, fmRefreshDirs() {},
      fmConst: () => ({ sep: "/" }), fmState: () => receiver, esc: String,
      newTid: prefix => prefix + "-test", toast() {}, wsSend: () => true,
      async fsXCopyCall(peerId, sourcePeer, path) {
        events.push(`copy:${peerId}:${path}`);
        if ((failLast === true || failLast === "once") && peerId === "third" && path.endsWith("last") && lastFailures-- > 0) {
          throw new Error("permission denied");
        }
        if (cancelAfterFirst && events.filter(event => event.startsWith("copy:")).length === 1) scope.fmCancelX();
        return { path: "/destination" + path };
      },
      async fsCall(peerId, op, params) {
        events.push(`${op}:${peerId}:${params.path}`);
        if (op === "delete") {
          const keys = deleteKeys.get(params.path) || [];
          keys.push(params.idemKey);
          deleteKeys.set(params.path, keys);
          if (failDeleteOnce && params.path.endsWith("last") && keys.length === 1) throw new Error("delete denied");
        }
      },
      fmBatchSummaryGroups(_title, _groups, detail) { summary = detail; },
    });
    vm.runInContext(["fmNormPath", "fmPathWithin", "fmParentDir", "fmOpKey", "fmXStatusMeta", "fmXCounts", "fmXGroupFind", "fmXGroupFor",
      "fmXItemHtml", "fmXGroupsHtml", "fmXRenderMatrix", "fmCutDeleteHtml", "fmXRenderCut", "fmXCopyGroup", "fmXRun",
      "fmCancelX", "fmCompleteCut", "fmDeleteCutSources", "fmRetryX", "fmRetryCutDel"].map(extract).join("\n"), scope);
    await scope.fmXRun(clipboard, [{ peerId: "second", dir: "/two", name: "second" }, { peerId: "third", dir: "/three", name: "third" }]);
    return { events, deleteKeys, summary, clip: scope.fmClip, busy: scope.fmTransferBusy, scope };
  }
  const successful = await runCut(false);
  check("FV-13: successful cut sends all four copies before deleting both sources",
    successful.events.length === 6 && successful.events.slice(0, 4).every(event => event.startsWith("copy:"))
      && successful.events.slice(4).every(event => event.startsWith("delete:origin:")) && successful.clip === null && !successful.busy, successful);
  const failed = await runCut(true);
  check("FV-14: a failure on the last target leaves every source and retains the clipboard",
    failed.events.length === 4 && failed.events.every(event => event.startsWith("copy:"))
      && failed.clip.items.length === 2 && failed.summary.includes("所有源文件保留") && !failed.busy, failed);
  const retryOnce = await runCut("once");
  const retryStart = retryOnce.events.length;
  await retryOnce.scope.fmRetryX();
  const retryEvents = retryOnce.events.slice(retryStart);
  const retryGroups = retryOnce.scope.fmXOp.groups;
  check("PERF2-B2: retrying a partial matrix copies only failed files, then completes the cut",
    retryStart === 4 && retryEvents.filter(event => event.startsWith("copy:")).length === 1
      && retryEvents[0] === "copy:third:/source/last"
      && retryGroups.every(group => group.results.every(result => result.status === "done"))
      && retryOnce.scope.fmClip === null && !retryOnce.scope.fmTransferBusy, { retryStart, retryEvents, retryGroups });
  const cancelled = await runCut(false, false, true);
  const cancelledGroups = cancelled.scope.fmXOp.groups;
  check("PERF2-B2: cancelling a cut keeps completed items, marks current and untouched targets, and deletes no source",
    cancelled.events.length === 1 && cancelledGroups.length === 2
      && cancelledGroups[0].results[0].status === "done" && cancelledGroups[0].results[1].status === "cancelled"
      && cancelledGroups[1].results.every(result => result.status === "cancelled")
      && cancelled.clip && cancelled.summary.includes("已取消"), cancelled);
  const deleteRetry = await runCut(false, true);
  const beforeRetry = deleteRetry.events.length;
  await deleteRetry.scope.fmRetryCutDel();
  const firstKeys = deleteRetry.deleteKeys.get("/source/last") || [];
  check("PERF2-B2: a failed source delete is retryable alone with the same idempotency key",
    beforeRetry === 6 && deleteRetry.events.slice(beforeRetry).length === 1
      && deleteRetry.events.at(-1) === "delete:origin:/source/last"
      && firstKeys.length === 2 && firstKeys[0] === firstKeys[1] && deleteRetry.summary.includes("已删除"), deleteRetry);
}

console.log("== PERF2-B2: idempotency lifecycle and retry UI wiring ==");
{
  const idemEnv = { DB: createMemoryDB() };
  const active = new Set();
  const first = await _idemClaimForTests(idemEnv, "perf2:xcopy:1", "xcopy", active);
  const duplicate = await _idemClaimForTests(idemEnv, "perf2:xcopy:1", "xcopy", active);
  await _idemDoneForTests(idemEnv, "perf2:xcopy:1", { path: "/dest/file" }, active);
  const done = await _idemClaimForTests(idemEnv, "perf2:xcopy:1", "xcopy", new Set());
  check("PERF2-B2 idem: live duplicate is busy, completion is reusable, and the active key is released",
    first.owner && duplicate.busy && !active.has("perf2:xcopy:1") && done.done && done.result.path === "/dest/file");

  const oldRoom = new Set();
  await _idemClaimForTests(idemEnv, "perf2:upload:stale", "upload", oldRoom);
  const restarted = await _idemClaimForTests(idemEnv, "perf2:upload:stale", "upload", new Set());
  check("PERF2-B2 idem: a running row with no live owner is taken over after room restart", restarted.owner);
  const releasedRoom = new Set();
  await _idemClaimForTests(idemEnv, "perf2:delete:retry", "delete", releasedRoom);
  await _idemFailForTests(idemEnv, "perf2:delete:retry", releasedRoom);
  const reclaimed = await _idemClaimForTests(idemEnv, "perf2:delete:retry", "delete", new Set());
  check("PERF2-B2 idem: failure releases the key for an explicit retry", reclaimed.owner && releasedRoom.size === 0);

  const pageHtml = await (await call("/classic")).text();
  check("PERF2-B2 UI: upload, copy, cut and delete expose per-item retry and cancel, preview errors retry, and the xcopy matrix is persisted",
    pageHtml.includes('data-tretry=') && pageHtml.includes('data-tcancel=') && pageHtml.includes('var retry = tab.errorType === "read"')
      && pageHtml.includes("function fmReloadTab(") && pageHtml.includes("function fmRetryX(")
      && pageHtml.includes("function fmRetryDel(") && pageHtml.includes("function fmRetryCutDel(")
      && pageHtml.includes("fmCutDelRetry") && pageHtml.includes("fmXItem") && pageHtml.includes("idemKeys")
      && pageHtml.includes("options.idemKey") && pageHtml.includes('idemKey: fmOpKey("cutdel"')
      && pageHtml.includes("tab.viewScroll = area.scrollTop") && pageHtml.includes("tab.viewSelStart = area.selectionStart"));
  const transferScope = vm.createContext({ transfersMap: {}, renderTransfers() {} });
  const extractPage = (name) => pageHtml.match(new RegExp("^(?:async )?function " + name + "\\([^\\n]*\\{[\\s\\S]*?^}", "m"))[0];
  vm.runInContext(extractPage("upsertTransfer"), transferScope);
  transferScope.upsertTransfer({ id: "cancel-test", name: "f", size: 10, mode: "upload",
    targets: [{ peerId: "done", status: "done" }, { peerId: "slow", status: "active" }] });
  transferScope.transfersMap["cancel-test"].targets.slow = { status: "cancelled", bytes: 0, error: "未完成" };
  transferScope.upsertTransfer({ id: "cancel-test", targets: [{ peerId: "slow", status: "error", bytes: 10, error: "aborted by sender" }] });
  const cancelRow = transferScope.transfersMap["cancel-test"].targets;
  check("PERF2-B2 UI: a cancelled upload target stays cancelled after the room's abort summary",
    cancelRow.done.status === "done" && cancelRow.slow.status === "cancelled" && cancelRow.slow.error === "未完成", cancelRow);
}

console.log("== PERF2-B3: file list virtual window ==");
{
  const pageHtml = await (await call("/classic")).text();
  check("PERF2-B3: the list renders an overscanned window with full-height spacers, and selection/keyboard can enter the window",
    pageHtml.includes("function fmListRange(") && pageHtml.includes("function fmListRowHtml(")
      && pageHtml.includes("function fmListEnsureVisible(") && pageHtml.includes("vis.slice(range.start, range.end)")
      && pageHtml.includes('class="fmSpacer"') && pageHtml.includes("st.listStart = range.start")
      && pageHtml.includes("fmListEnsureVisible(path)") && pageHtml.includes("new ResizeObserver")
      && pageHtml.includes("fmVisibleEntries(lst)") && pageHtml.includes("fmSelectListRow(nextPath)")
      && pageHtml.includes("#fmTree{display:none;position:fixed") && pageHtml.includes("body.fmnav #fmTree{display:flex")
      && pageHtml.includes("function fmTreeBarHtml(") && pageHtml.includes('var drawerOpen = document.body.classList.contains("fmTreeFull") || !fmNarrow.matches')
      && pageHtml.includes('if (fmNarrow.matches && (which === "tree" || wasTree)) fmRenderTree();'));
  const extractPage = (name) => pageHtml.match(new RegExp("^(?:async )?function " + name + "\\([^\\n]*\\{[\\s\\S]*?^}", "m"))[0];
  const scope = vm.createContext({ fmNarrow: { matches: false } });
  vm.runInContext(extractPage("fmListRange"), scope);
  const shallow = vm.runInContext("fmListRange({ clientHeight: 600, scrollTop: 0 }, { rowH: 33, headH: 33 }, Array(1200), 0)", scope);
  const deep = vm.runInContext("fmListRange({ clientHeight: 600, scrollTop: 3300 }, { rowH: 33, headH: 33 }, Array(1200), 3300)", scope);
  const tail = vm.runInContext("fmListRange({ clientHeight: 600, scrollTop: 39033 }, { rowH: 33, headH: 33 }, Array(1200), 39033)", scope);
  check("PERF2-B3: 1,200 rows mount roughly two viewports (plus tail), not the full directory",
    shallow.start === 0 && shallow.end > 20 && shallow.end <= 60
      && deep.start <= 99 && deep.end > 99 && deep.end - deep.start <= 70
      && tail.start < 1200 && tail.end === 1200 && tail.end - tail.start <= 60, { shallow, deep, tail });
  const nameHeader = pageHtml.indexOf('data-sortkey="name">名称');
  const timeHeader = pageHtml.indexOf('data-sortkey="modifiedAt">修改时间');
  const sizeHeader = pageHtml.indexOf('data-sortkey="size">大小');
  const timeCell = pageHtml.indexOf('class="fmTime"');
  const sizeCell = pageHtml.indexOf('class="fmSize"');
  check("FILEVIEW F: list metadata orders modified time before size and preserves both sort keys",
    nameHeader >= 0 && timeHeader > nameHeader && sizeHeader > timeHeader && timeCell >= 0 && sizeCell > timeCell
      && pageHtml.includes('data-sortkey="modifiedAt"') && pageHtml.includes('data-sortkey="size"')
      && pageHtml.includes('.fmRowMeta{display:flex;align-items:center;gap:0;margin-left:24px;')
      && pageHtml.includes('.fmRowMeta .fmSize::before{content:" · "}') && pageHtml.includes('.fmDirRow .fmSize{display:none}'));
}

console.log("== BACKUPMOD: encrypted config backup and transactional merge ==");
console.log("== HEARTBEAT: progress, stall reports, dedupe and channel state ==");
console.log("== HOTSWAP: build-version self-check and idle replacement ==");
await runHotswapPins(check);
await runHeartbeatPins(check);
await runBackupPins(check);

console.log("== SNIPPETS: schema, API and cloud role ==");
{
  const DB = sqliteD1();
  const snippetEnv = { DB, MESH_TOKEN: "snippets-harness-token" };
  const columns = DB.sqlite.prepare("PRAGMA table_info(snippets)").all();
  check("SNIPPETS: D1 schema has the required columns and nullable metadata",
    columns.map(({ name, type }) => `${name}:${type}`).join(" ") === "id:TEXT title:TEXT lang:TEXT tags:TEXT content:TEXT created_at:INTEGER updated_at:INTEGER"
      && columns[0].pk === 1 && columns.slice(2, 4).every((column) => column.notnull === 0));

  const request = (suffix, method = "GET", body, headers = {}) => worker.fetch(new Request("https://mesh.test/api/snippets" + suffix, {
    method, headers: { "x-mesh-token": snippetEnv.MESH_TOKEN, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), snippetEnv, ctx);
  const list = async (suffix = "") => (await (await request(suffix)).json()).snippets;
  const content = "  " + "😀".repeat(205) + "\nNeedle after preview: 100%\n";
  const payload = { title: "Request builder", lang: "TypeScript", tags: " HTTP, frontend, ", content };
  const created = await request("", "POST", payload);
  const entry = await created.json();
  const itemPath = "/" + entry?.id;
  const [summary] = await list() || [];
  const detail = await (await request(itemPath)).json();
  check("SNIPPETS: create, list preview by Unicode characters and read exact content",
    created.status === 201 && entry?.tags === "HTTP,frontend" && entry.created_at === entry.updated_at
      && summary?.id === entry.id && summary.preview === Array.from(content).slice(0, 200).join("")
      && !Object.hasOwn(summary, "content") && detail.content === content);

  const second = await (await request("", "POST", { title: "Request parser", tags: "http-client", content: "parse(value)" })).json();
  check("SNIPPETS: literal title, tag and full-content search plus exact tag filtering",
    (await list("?q=PARSER"))?.[0]?.id === second.id && (await list("?q=front"))?.[0]?.id === entry.id
      && (await list("?q=Needle&tag=http"))?.[0]?.id === entry.id && (await list("?tag=HTTP"))?.length === 1
      && (await list("?q=%25"))?.length === 1 && (await list("?tag=HTTP,frontend"))?.length === 0);
  const unauthorized = await request("", "GET", undefined, { "x-mesh-token": "" });
  const otherOrigin = await request(itemPath, "DELETE", undefined, { origin: "https://elsewhere.test" });
  check("SNIPPETS: API requires Mesh auth, rejects cross-origin writes and unsupported methods",
    unauthorized.status === 401 && otherOrigin.status === 403 && created.headers.get("cache-control") === "no-store"
      && (await request(itemPath, "POST", payload)).status === 405);

  const oversized = await request("", "POST", { ...payload, content: "界".repeat(87382) });
  const atLimit = await request(itemPath, "PUT", { ...payload, content: "x".repeat(256 * 1024) });
  check("SNIPPETS: required fields and UTF-8 limit are enforced for writes",
    oversized.status === 413 && /256 KiB/.test((await oversized.json()).message)
      && atLimit.ok && (await atLimit.json()).content.length === 256 * 1024
      && (await request("", "POST", { content })).status === 400
      && (await request(itemPath, "PUT", { title: "Only a title" })).status === 400);
  const updated = await request(itemPath, "PUT", { title: "Request builder", content });
  const changed = await updated.json();
  check("SNIPPETS: update replaces editable fields and preserves creation time",
    updated.ok && changed.id === entry.id && changed.created_at === entry.created_at && changed.updated_at >= entry.updated_at
      && changed.lang === null && changed.tags === null && changed.content === content);

  const tool = CLOUD_ROLE_TOOLS.find((item) => item.function.name === "get_snippet");
  const mode = "plan";
  const run = { id: "snippet-pin-run", peer_id: CLOUD_ROLE_ID, mode };
  check("SNIPPETS: get_snippet is retired — not offered to the cloud role and absent from its system prompt",
    tool === undefined
      && !cloudRoleSystemPrompt("", "", mode).includes("get_snippet")
      && !resolveCollectiveCloudTargets("列出所有代码片段", []).matched);
  const snippetRoom = new MeshRoom({}, snippetEnv);
  const retired = await snippetRoom.agentExecTool({ ...run, mode: "bypass" }, "get_snippet", {});
  check("SNIPPETS: a hallucinated get_snippet call is refused as an unknown platform tool",
    retired.ok === false && retired.error_kind === "bad_args" && /未知平台工具/.test(retired.error || ""));

  check("SNIPPETS: delete removes the row and subsequent reads or deletes return 404",
    (await request(itemPath, "DELETE")).ok && (await request(itemPath)).status === 404
      && (await request(itemPath, "DELETE")).status === 404 && (await list())?.length === 1);
  DB.sqlite.close();
}

console.log("== NOTES: D1 schema, API and cloud role ==");
{
  const DB = sqliteD1();
  const noteEnv = { DB, MESH_TOKEN: "notes-harness-token" };
  const columns = DB.sqlite.prepare("PRAGMA table_info(agent_notes)").all();
  check("NOTES: D1 schema stores a unique key, exact value and update time",
    columns.map(({ name, type }) => `${name}:${type}`).join(" ") === "key:TEXT value:TEXT updated_at:INTEGER"
      && columns[0].pk === 1 && columns.every((column) => column.notnull === 1));

  const run = { id: "note-pin-run", peer_id: CLOUD_ROLE_ID, mode: "ask" };
  const room = new MeshRoom({}, noteEnv);
  const exec = (tool, args, owner = run) => room.agentExecTool(owner, tool, args);
  const names = ["note_save", "note_get", "note_list", "note_delete"];
  const tools = names.map((name) => CLOUD_ROLE_TOOLS.find((item) => item.function.name === name));
  check("NOTES: four low-risk tools are registered without approval and described for cross-round memory",
    tools.every(Boolean) && tools.every((tool) => agentToolRisk(tool.function.name, {}).level === "low")
      && agentGateDecision("ask", "low", "note_save", "low") === "auto"
      && tools[0].function.parameters.required.join(",") === "key,value"
      && tools[1].function.parameters.required.join(",") === "key"
      && tools[2].function.parameters.properties && Object.keys(tools[2].function.parameters.properties).length === 0
      && tools[3].function.parameters.required.join(",") === "key"
      && cloudRoleSystemPrompt("", "", "ask").includes("note_save")
      && cloudRoleSystemPrompt("", "", "ask").includes("跨轮"));

  const key = "btc-price-test";
  const value = "  " + "😀".repeat(205) + "\nBTC=123.45\n待办：复查";
  const saved = await exec("note_save", { key: "  " + key + "  ", value });
  const got = await exec("note_get", { key });
  check("NOTES: save trims the key and get returns the exact value and timestamp",
    saved.ok && saved.key === key && saved.saved === true && got.ok && got.key === key
      && got.value === value && got.updated_at === saved.updated_at);

  await exec("note_save", { key, value: "updated" });
  const overwritten = await exec("note_get", { key });
  await exec("note_save", { key, value });
  const restored = await exec("note_get", { key });
  check("NOTES: saving an existing key overwrites it in place", overwritten.value === "updated" && restored.value === value);

  const listed = await exec("note_list", {});
  const preview = Array.from(value).slice(0, 200).join("");
  check("NOTES: list returns key, a 200-character preview and updated_at without the full value",
    listed.ok && listed.notes.length === 1 && listed.notes[0].key === key
      && listed.notes[0].preview === preview && listed.notes[0].updated_at === restored.updated_at
      && !Object.hasOwn(listed.notes[0], "value"));

  const countNotes = () => DB.sqlite.prepare("SELECT count(*) AS count FROM agent_notes").get().count;
  const beforeInvalid = countNotes();
  const invalid = await Promise.all([
    exec("note_save", { key: "   ", value: "x" }),
    exec("note_save", { key: 42, value: "x" }),
    exec("note_save", { key: "k".repeat(129), value: "x" }),
    exec("note_save", { key: "bad-value", value: 42 }),
    exec("note_get", { key: "" }),
    exec("note_delete", { key: null }),
  ]);
  check("NOTES: empty, non-string and overlong keys plus non-string values are rejected before any write",
    invalid.every((result) => result.ok === false && result.error_kind === "bad_args" && /key|value/.test(result.error))
      && countNotes() === beforeInvalid
      && validatePlatformToolArgs("note_save", { key: "ok", value: "x" }) === "");

  const exactValue = "x".repeat(64 * 1024);
  const beforeLimit = countNotes();
  const atLimit = await exec("note_save", { key: "limit", value: exactValue });
  const overAscii = await exec("note_save", { key: "limit", value: exactValue + "x" });
  const overUtf8 = await exec("note_save", { key: "limit", value: "界".repeat(21846) });
  const afterLimit = await exec("note_get", { key: "limit" });
  check("NOTES: the value limit is 64 KiB of UTF-8 and a rejected save leaves the stored value untouched",
    atLimit.ok && overAscii.error_kind === "bad_args" && /64 KiB/.test(overAscii.error)
      && overUtf8.error_kind === "bad_args" && /64 KiB/.test(overUtf8.error)
      && afterLimit.value === exactValue && countNotes() === beforeLimit + 1);

  const missing = await exec("note_get", { key: "missing-note" });
  const deleteMissing = await exec("note_delete", { key: "missing-note" });
  const deleteExisting = await exec("note_delete", { key });
  const afterDelete = await exec("note_get", { key });
  check("NOTES: missing get is structured, delete is idempotent and an existing row is removed",
    missing.ok === false && missing.error_kind === "not_found"
      && deleteMissing.ok === true && deleteMissing.deleted === false
      && deleteExisting.ok === true && deleteExisting.deleted === true && afterDelete.error_kind === "not_found");

  const insertBulk = DB.sqlite.prepare("INSERT INTO agent_notes (key, value, updated_at) VALUES (?, ?, ?)");
  for (let index = 0; index < 101; index++) insertBulk.run("bulk-" + String(index).padStart(3, "0"), "value-" + index, 1_800_000_000_000 + index);
  const capped = await exec("note_list", {});
  check("NOTES: note_list caps the result at 100 rows and reports truncation",
    capped.ok && capped.notes.length === 100 && capped.truncated === true && capped.notes[0].key === "bulk-100");
  DB.sqlite.prepare("DELETE FROM agent_notes WHERE key LIKE 'bulk-%'").run();

  const originalPrepare = DB.prepare;
  DB.prepare = (sql) => {
    if (sql.startsWith("INSERT INTO agent_notes")) throw new Error("D1 unavailable");
    return originalPrepare(sql);
  };
  const failedSave = await exec("note_save", { key: "write-failure", value: "x" });
  DB.prepare = originalPrepare;
  check("NOTES: a D1 write failure returns a structured storage error instead of escaping the run",
    failedSave.ok === false && failedSave.error_kind === "storage" && /保存失败/.test(failedSave.error));

  const apiRequest = (suffix = "", method = "GET", headers = {}) => worker.fetch(new Request("https://mesh.test/api/agent-notes" + suffix, {
    method, headers: { "x-mesh-token": noteEnv.MESH_TOKEN, ...headers },
  }), noteEnv, ctx);
  const apiList = await apiRequest();
  const apiNotes = (await apiList.json()).notes;
  const unauthorized = await apiRequest("", "GET", { "x-mesh-token": "" });
  const crossOrigin = await apiRequest("/limit", "DELETE", { origin: "https://elsewhere.test" });
  check("NOTES: API requires auth, returns previews without values and rejects cross-origin writes",
    apiList.ok && apiList.headers.get("cache-control") === "no-store" && apiNotes.length === 1
      && apiNotes[0].key === "limit" && apiNotes[0].preview === "x".repeat(200) && !Object.hasOwn(apiNotes[0], "value")
      && unauthorized.status === 401 && crossOrigin.status === 403 && (await apiRequest("", "POST")).status === 405
      && (await apiRequest("/", "DELETE")).status === 400);

  await exec("note_save", { key: "folder/price", value: "slash-key" });
  const deleted = await apiRequest("/" + encodeURIComponent("folder/price"), "DELETE");
  const deleteAgain = await apiRequest("/" + encodeURIComponent("folder/price"), "DELETE");
  const remaining = (await (await apiRequest()).json()).notes;
  check("NOTES: API delete decodes encoded keys and stays idempotent", deleted.ok && deleteAgain.ok
    && !remaining.some((note) => note.key === "folder/price"));

  const pageHtml = await (await worker.fetch(new Request("https://mesh.test/classic"), noteEnv, ctx)).text();
  check("NOTES: console adds a read-only Agent memory tab with key, preview, time and delete only",
    pageHtml.includes('data-tab="agent-notes"') && pageHtml.includes("Agent 记忆")
      && pageHtml.includes("agentNoteList") && pageHtml.includes("agentNoteDeleteGo")
      && !pageHtml.includes("agentNoteSave") && !pageHtml.includes("agentNoteEdit"));

  const planRun = { ...run, mode: "plan" };
  const planList = await exec("note_list", {}, planRun);
  const planSave = await exec("note_save", { key: "plan-write", value: "x" }, planRun);
  check("NOTES: plan mode can read notes but still refuses note writes", planList.ok && planSave.error_kind === "plan");
  DB.sqlite.close();
}

console.log("== HTTPFETCH: cloud role http_fetch tool ==");
{
  const tool = CLOUD_ROLE_TOOLS.find((item) => item.function.name === "http_fetch");
  const schema = tool?.function.parameters;
  check("HTTPFETCH: tool registration exposes the URL, method, headers and body contract",
    tool?.function.description.includes("技能") && tool.function.description.includes("状态码")
      && schema?.required?.join(",") === "url" && schema.properties.url.type === "string"
      && schema.properties.method.enum.join(",") === "GET,HEAD,POST,PUT,PATCH,DELETE"
      && schema.properties.headers.type === "object" && schema.properties.headers.additionalProperties.type === "string"
      && schema.properties.body.type === "string" && cloudRoleSystemPrompt("", "", "ask").includes("http_fetch"));

  const level = (method) => agentToolRisk("http_fetch", method ? { method } : {}).level;
  check("HTTPFETCH: GET and HEAD stay low risk while write methods require the existing approval flow",
    level() === "low" && level("GET") === "low" && level("HEAD") === "low"
      && ["POST", "PUT", "PATCH", "DELETE"].every((method) => level(method) === "high")
      && agentGateDecision("ask", "medium", "http_fetch", "low") === "auto"
      && agentGateDecision("auto", "medium", "http_fetch", "high") === "approve"
      && agentGateDecision("plan", "medium", "http_fetch", "low") === "auto"
      && agentGateDecision("plan", "medium", "http_fetch", "high") === "plan"
      && agentGateDecision("bypass", "medium", "http_fetch", "high") === "bypass");

  const room = new MeshRoom({}, {});
  const run = { id: "httpfetch-pin-run", peer_id: CLOUD_ROLE_ID, mode: "ask" };
  const lookup = (args) => room.agentExecTool(run, "http_fetch", args);
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const calls = [];
  let fetchImpl = async () => new Response("unexpected", { status: 500 });
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: init.body, headers: new Headers(init.headers) });
    return fetchImpl(url, init);
  };
  try {
    const invalid = [
      validatePlatformToolArgs("http_fetch", {}),
      validatePlatformToolArgs("http_fetch", { url: "ftp://files.test/a" }),
      validatePlatformToolArgs("http_fetch", { url: "https://api.test/a", method: "TRACE" }),
      validatePlatformToolArgs("http_fetch", { url: "https://api.test/a", headers: { "X-Count": 2 } }),
      validatePlatformToolArgs("http_fetch", { url: "https://api.test/a", body: { value: 1 } }),
    ];
    const rejectedUrl = await lookup({ url: "ftp://files.test/a" });
    const rejectedMethod = await lookup({ url: "https://api.test/a", method: "TRACE" });
    check("HTTPFETCH: invalid URL, method, headers and body are rejected in Chinese before any request",
      invalid.every(Boolean) && invalid[0].includes("url") && invalid[2].includes("method")
        && invalid[3].includes("headers") && invalid[4].includes("body")
        && rejectedUrl.error_kind === "bad_args" && rejectedMethod.error_kind === "bad_args"
        && calls.length === 0);

    fetchImpl = async () => new Response('{"answer":42}', { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
    const json = await lookup({ url: "https://api.test/json" });
    fetchImpl = async () => new Response("plain text", { status: 201, headers: { "content-type": "text/plain; charset=utf-8" } });
    const text = await lookup({ url: "https://api.test/text", headers: { "X-Test": "yes" }, body: "ignored" });
    check("HTTPFETCH: JSON and text responses return status, content type and body; GET ignores and notes the body",
      json.ok && json.status === 200 && json.contentType.includes("application/json") && JSON.parse(json.body).answer === 42
        && text.ok && text.status === 201 && text.contentType.includes("text/plain") && text.body === "plain text"
        && text.bodyIgnored?.includes("GET") && calls.at(-1).method === "GET" && calls.at(-1).body === undefined
        && calls.at(-1).headers.get("x-test") === "yes");

    fetchImpl = async () => new Response('{"saved":true}', { status: 200, headers: { "content-type": "application/json" } });
    const posted = await lookup({ url: "https://api.test/items", method: "POST", headers: { "Content-Type": "application/json" }, body: '{"name":"a"}' });
    check("HTTPFETCH: write methods forward the method, headers and body",
      posted.ok && posted.status === 200 && calls.at(-1).method === "POST" && calls.at(-1).body === '{"name":"a"}'
        && calls.at(-1).headers.get("content-type") === "application/json");

    fetchImpl = async () => new Response("missing", { status: 404, headers: { "content-type": "text/plain" } });
    const notFound = await lookup({ url: "https://api.test/missing" });
    check("HTTPFETCH: HTTP error statuses are returned as-is with their body",
      notFound.ok && notFound.status === 404 && notFound.body === "missing");

    fetchImpl = async () => new Response(new Uint8Array([0, 1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } });
    const image = await lookup({ url: "https://api.test/image.png" });
    check("HTTPFETCH: binary content returns only status, content type and size",
      image.ok && image.status === 200 && image.contentType === "image/png" && image.sizeBytes === 4
        && !Object.hasOwn(image, "body"));

    fetchImpl = async () => new Response("x".repeat(1024 * 1024 + 64), { status: 200, headers: { "content-type": "text/plain" } });
    const huge = await lookup({ url: "https://api.test/huge" });
    check("HTTPFETCH: text over 1 MiB keeps the first 1 MiB and marks the result truncated",
      huge.ok && huge.body.length === 1024 * 1024 && huge.truncated === true && huge.message.includes("1 MiB"));

    const capDB = sqliteD1();
    try {
      const capEnv = { DB: capDB };
      const capRun = { id: "httpfetch-paging-run", peer_id: CLOUD_ROLE_ID, mode: "ask" };
      const pageBody = "page".repeat(3000);
      const fitted = await agentFitResult(capEnv, capRun, "httpfetch-paging-step",
        { ok: true, status: 200, contentType: "text/plain", body: pageBody }, 1200);
      let paged = "", pageFits = true;
      for (let offset = 0; pageFits;) {
        const page = await new MeshRoom({}, capEnv).agentExecTool(capRun, "read_tool_output",
          { output_id: fitted.outputId, offset }, { agent_result_cap_chars: 1200 });
        pageFits = page.ok && JSON.stringify(page).length <= 1200;
        paged += page.content || "";
        offset = paged.length;
        if (!page.truncated) break;
      }
      check("HTTPFETCH: oversized tool results keep the full body behind read_tool_output paging",
        !!fitted.outputId && pageFits && JSON.parse(paged).body === pageBody);
    } finally {
      capDB.sqlite.close();
    }

    let redirectCalls = 0;
    fetchImpl = async (url) => {
      redirectCalls++;
      return String(url) === "https://api.test/start"
        ? new Response(null, { status: 302, headers: { location: "/finish" } })
        : new Response("redirected", { status: 200, headers: { "content-type": "text/plain" } });
    };
    const redirected = await lookup({ url: "https://api.test/start" });
    check("HTTPFETCH: redirects are followed and the final response is returned",
      redirected.ok && redirected.body === "redirected" && redirectCalls === 2 && calls.at(-1).url === "https://api.test/finish");

    let aborted = false;
    globalThis.setTimeout = (callback, ms, ...args) => originalSetTimeout(callback, ms === 30_000 ? 1 : ms, ...args);
    fetchImpl = async (url, init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => {
      aborted = true;
      reject(init.signal.reason);
    }, { once: true }));
    const timedOut = await lookup({ url: "https://api.test/slow" });
    globalThis.setTimeout = originalSetTimeout;
    fetchImpl = async () => { throw new TypeError("network down"); };
    const network = await lookup({ url: "https://api.test/down" });
    check("HTTPFETCH: timeout and network failures return structured errors without escaping the run",
      timedOut.ok === false && timedOut.error_kind === "timeout" && aborted
        && network.ok === false && network.error_kind === "transport" && network.error.includes("HTTP 请求失败"));
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  }
}

console.log("== WEBSEARCH: cloud role web_search tool ==");
{
  const tool = CLOUD_ROLE_TOOLS.find((item) => item.function.name === "web_search");
  const schema = tool?.function.parameters;
  const prompt = cloudRoleSystemPrompt("", "", "ask");
  check("WEBSEARCH: tool registration exposes query/count, stays low risk and is described in the prompt",
    tool?.function.description.includes("搜索") && schema?.required?.join(",") === "query"
      && schema.properties.query.type === "string" && schema.properties.count.type === "integer"
      && schema.properties.count.default === 5 && schema.properties.count.maximum === 10
      && agentToolRisk("web_search", {}).level === "low"
      && agentGateDecision("ask", "low", "web_search", "low") === "auto"
      && agentGateDecision("plan", "low", "web_search", "low") === "auto"
      && prompt.includes("web_search") && normalizeLlmSettings(null).web_search_provider === "tavily");

  const DB = sqliteD1();
  const env = { DB, MESH_TOKEN: "WEBSEARCH_TEST_TOKEN", ROOMS };
  const ctxWeb = { waitUntil: (promise) => { promise && promise.catch && promise.catch(() => {}); } };
  const pageHtml = await (await worker.fetch(new Request("https://mesh.test/classic"), env, ctxWeb)).text();
  check("WEBSEARCH: Agent settings page adds provider, password key input, configured status and clear control",
    pageHtml.includes('id="agSetWebSearchProvider"') && pageHtml.includes('id="agSetWebSearchKey" type="password"')
      && pageHtml.includes('id="agSetWebSearchKeyHint"') && pageHtml.includes('id="agSetWebSearchClear"')
      && pageHtml.includes("Tavily") && pageHtml.includes("Brave"));

  const room = new MeshRoom({}, env);
  const run = { id: "websearch-pin-run", peer_id: CLOUD_ROLE_ID, mode: "ask" };
  const exec = (args) => room.agentExecTool(run, "web_search", args);
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const calls = [];
  let fetchImpl = async () => new Response("unexpected", { status: 500 });
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: init.body, headers: new Headers(init.headers) });
    return fetchImpl(url, init);
  };
  try {
    const missing = await exec({ query: "今日新闻" });
    const invalid = [
      validatePlatformToolArgs("web_search", {}),
      validatePlatformToolArgs("web_search", { query: "   " }),
      validatePlatformToolArgs("web_search", { query: "x".repeat(501) }),
      validatePlatformToolArgs("web_search", { query: "ok", count: 1.5 }),
      validatePlatformToolArgs("web_search", { query: "ok", count: "3" }),
    ];
    const rejected = await exec({ query: "ok", count: 1.5 });
    check("WEBSEARCH: an unconfigured key returns the exact Chinese error before any request",
      missing.ok === false && missing.error_kind === "not_configured"
        && missing.error === "未配置搜索 API Key，请在 Agent 设置里填写" && calls.length === 0);
    check("WEBSEARCH: empty/overlong query and non-integer count are rejected in Chinese before execution",
      invalid.every(Boolean) && invalid[0].includes("query") && invalid[1].includes("query")
        && invalid[2].includes("500") && invalid[3].includes("count") && invalid[4].includes("count")
        && rejected.ok === false && rejected.error_kind === "bad_args" && calls.length === 0);

    await saveLlmSettings(env, { ...normalizeLlmSettings(null), web_search_provider: "tavily", web_search_api_key: "tavily-pin-key" });
    const stored = await getLlmSettings(env);
    const view = llmSettingsView(stored);
    check("WEBSEARCH: provider/key persist while the settings view exposes only configured status",
      stored.web_search_provider === "tavily" && stored.web_search_api_key === "tavily-pin-key"
        && view.webSearchProvider === "tavily" && view.webSearchApiKeyConfigured === true
        && !Object.hasOwn(view, "webSearchApiKey") && !JSON.stringify(view).includes("tavily-pin-key"));

    fetchImpl = async () => new Response(JSON.stringify({ results: [
      { title: "Result one", url: "https://example.com/one", content: "Snippet one", published_date: "2026-01-02" },
      { title: "Result two", url: "https://example.com/two", content: "Snippet two" },
    ] }), { status: 200, headers: { "content-type": "application/json" } });
    const tavily = await exec({ query: "  codex cli  ", count: 25 });
    const tavilyCall = calls.at(-1);
    const tavilyBody = JSON.parse(tavilyCall.body);
    check("WEBSEARCH: Tavily request maps content to snippet and clamps count above 10",
      tavilyCall.url === "https://api.tavily.com/search" && tavilyCall.method === "POST"
        && tavilyBody.api_key === "tavily-pin-key" && tavilyBody.query === "codex cli"
        && tavilyBody.max_results === 10 && tavilyBody.search_depth === "basic"
        && tavily.ok && tavily.results.length === 2
        && tavily.results[0].title === "Result one" && tavily.results[0].snippet === "Snippet one"
        && tavily.results[0].published === "2026-01-02" && !Object.hasOwn(tavily.results[1], "published"));

    await exec({ query: "default count" });
    const defaultBody = JSON.parse(calls.at(-1).body);
    fetchImpl = async () => new Response('{"results":[]}', { status: 200, headers: { "content-type": "application/json" } });
    const empty = await exec({ query: "no matches" });
    check("WEBSEARCH: count defaults to 5 and an empty search returns [] with a Chinese note",
      defaultBody.max_results === 5 && empty.ok && empty.results.length === 0 && empty.message === "未找到搜索结果。");

    await saveLlmSettings(env, { ...normalizeLlmSettings(null), web_search_provider: "brave", web_search_api_key: "brave-pin-key" });
    fetchImpl = async () => new Response(JSON.stringify({ web: { results: [
      { title: "Brave result", url: "https://example.org/brave", description: "Brave snippet", page_age: "2 days ago" },
    ] } }), { status: 200, headers: { "content-type": "application/json" } });
    const brave = await exec({ query: "hello world", count: 2 });
    const braveCall = calls.at(-1);
    const braveUrl = new URL(braveCall.url);
    check("WEBSEARCH: Brave sends encoded query/count and maps description to snippet",
      braveUrl.origin + braveUrl.pathname === "https://api.search.brave.com/res/v1/web/search"
        && braveCall.method === "GET" && braveUrl.searchParams.get("q") === "hello world"
        && braveUrl.searchParams.get("count") === "2"
        && braveCall.headers.get("x-subscription-token") === "brave-pin-key"
        && brave.ok && brave.results.length === 1 && brave.results[0].snippet === "Brave snippet"
        && brave.results[0].published === "2 days ago");

    fetchImpl = async () => new Response("unauthorized", { status: 401 });
    const unauthorized = await exec({ query: "key failure" });
    check("WEBSEARCH: upstream 401/403 says the key is invalid or quota exhausted in Chinese",
      unauthorized.ok === false && unauthorized.error_kind === "auth"
        && unauthorized.error.includes("Key 无效或额度耗尽"));

    fetchImpl = async () => new Response("server error", { status: 503 });
    const upstream = await exec({ query: "upstream failure" });
    fetchImpl = async () => new Response("not json", { status: 200, headers: { "content-type": "text/plain" } });
    const malformed = await exec({ query: "bad response" });
    check("WEBSEARCH: upstream HTTP failures and malformed responses stay structured and Chinese",
      upstream.ok === false && upstream.error_kind === "upstream" && upstream.error.includes("HTTP 503")
        && malformed.ok === false && malformed.error_kind === "bad_response" && /无法识别/.test(malformed.error));

    let aborted = false;
    globalThis.setTimeout = (callback, ms, ...args) => originalSetTimeout(callback, ms === 30_000 ? 1 : ms, ...args);
    fetchImpl = async (url, init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => {
      aborted = true;
      reject(init.signal.reason);
    }, { once: true }));
    const timedOut = await exec({ query: "slow search" });
    globalThis.setTimeout = originalSetTimeout;
    check("WEBSEARCH: the 30-second deadline aborts the upstream request with a structured timeout",
      timedOut.ok === false && timedOut.error_kind === "timeout" && aborted);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    DB.sqlite.close();
  }
}

console.log("== UTILPACK: cloud role time, calculator and text tools ==");
{
  const findTool = (name) => CLOUD_ROLE_TOOLS.find((item) => item.function.name === name);
  const timeTool = findTool("get_time");
  const calcTool = findTool("calculate");
  const textTool = findTool("text_tools");
  const prompt = cloudRoleSystemPrompt("", "", "ask");
  check("UTILPACK: three low-risk tools are registered with schemas and prompt guidance",
    timeTool?.function.parameters.properties.timezone.type === "string"
      && calcTool?.function.parameters.required?.join(",") === "expression"
      && textTool?.function.parameters.required?.join(",") === "op,text"
      && textTool.function.parameters.properties.op.enum.join(",") === TEXT_TOOL_OPS.join(",")
      && ["get_time", "calculate", "text_tools"].every((name) => agentToolRisk(name, {}).level === "low"
        && agentGateDecision("ask", "medium", name, "low") === "auto"
        && agentGateDecision("plan", "low", name, "low") === "auto")
      && prompt.includes("get_time") && prompt.includes("calculate") && prompt.includes("text_tools"));

  const epoch = Date.parse("2026-12-01T17:30:00Z");
  const shanghai = getTimeToolResult("Asia/Shanghai", epoch);
  const utc = getTimeToolResult("UTC", epoch);
  const defaultZone = getTimeToolResult(undefined, epoch);
  check("UTILPACK: one instant formats as Shanghai and UTC local date, time and weekday",
    shanghai.ok && shanghai.iso === "2026-12-01T17:30:00.000Z"
      && shanghai.local_date === "2026-12-02" && shanghai.local_time === "01:30:00" && shanghai.weekday === "星期三"
      && shanghai.unix_seconds === Math.floor(epoch / 1000)
      && utc.ok && utc.local_date === "2026-12-01" && utc.local_time === "17:30:00" && utc.weekday === "星期二"
      && utc.unix_seconds === shanghai.unix_seconds
      && defaultZone.ok && defaultZone.timezone === "Asia/Shanghai" && defaultZone.local_date === "2026-12-02");

  const room = new MeshRoom({}, {});
  const run = { id: "utilpack-pin-run", peer_id: CLOUD_ROLE_ID, mode: "plan" };
  const invalidZone = validatePlatformToolArgs("get_time", { timezone: "Mars/Olympus" });
  const offsetZone = validatePlatformToolArgs("get_time", { timezone: "+08:00" });
  const wrongZoneType = validatePlatformToolArgs("get_time", { timezone: 8 });
  const rejectedZone = await room.agentExecTool(run, "get_time", { timezone: "Mars/Olympus" });
  check("UTILPACK: invalid timezone is rejected in Chinese before execution",
    invalidZone.includes("时区无效") && offsetZone.includes("时区无效") && wrongZoneType.includes("IANA")
      && rejectedZone.ok === false && rejectedZone.error_kind === "bad_args" && rejectedZone.error.includes("时区无效"));

  const calcCases = [
    ["2 + 3 * 4", 14], ["(2+3)*4", 20], ["2^3^2", 512], ["-2^2", -4], ["2^-2", 0.25],
    ["sqrt(9)+abs(-4)+min(3,1,2)+max(3,1,2)", 11], ["0.1+0.2", 0.3], ["10%4", 2], [".5*8", 4],
  ];
  const calcResults = calcCases.map(([expression, expected]) => {
    const result = calculateExpression(expression);
    return result.ok && result.result === expected;
  });
  const planCalc = await room.agentExecTool(run, "calculate", { expression: "(2+3)*4" });
  check("UTILPACK: calculator honors precedence, parentheses, powers, functions and decimals",
    calcResults.every(Boolean) && planCalc.ok && planCalc.result === 20);

  const calcErrors = [
    calculateExpression("1/(2-2)"), calculateExpression("5%0"),
    calculateExpression("(1+2"), calculateExpression("1+2)"),
    calculateExpression("2 & 3"), calculateExpression("sqrt(-1)"),
  ];
  const workerSource = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  const parserSource = workerSource.slice(workerSource.indexOf("function parseArithmeticExpression"),
    workerSource.indexOf("export function calculateExpression"));
  check("UTILPACK: calculator returns structured Chinese errors and uses no eval/Function",
    calcErrors.every((result) => result.ok === false && result.error_kind === "invalid_expression" && /[\u4e00-\u9fff]/.test(result.error))
      && calcErrors[0].error.includes("除以零") && calcErrors[1].error.includes("取余")
      && calcErrors[2].error.includes("括号") && calcErrors[3].error.includes("括号")
      && calcErrors[4].error.includes("多余") && calcErrors[5].error.includes("负数")
      && parserSource.includes("parseAdditive") && !/\beval\s*\(/.test(parserSource) && !/\bFunction\s*\(/.test(parserSource));

  const overText = "界".repeat(21846);
  const textValidation = [
    validatePlatformToolArgs("text_tools", {}),
    validatePlatformToolArgs("text_tools", { op: "rot13", text: "x" }),
    validatePlatformToolArgs("text_tools", { op: "md5" }),
    validatePlatformToolArgs("text_tools", { op: "md5", text: overText }),
  ];
  const rejectedText = await room.agentExecTool(run, "text_tools", { op: "rot13", text: "x" });
  check("UTILPACK: text_tools validates op, text type and the 64 KiB UTF-8 cap before execution",
    textValidation[0].includes("op") && textValidation[1].includes("仅支持")
      && textValidation[2].includes("text") && textValidation[3].includes("64 KiB")
      && validatePlatformToolArgs("text_tools", { op: "md5", text: "x".repeat(65536) }) === ""
      && rejectedText.ok === false && rejectedText.error_kind === "bad_args");

  const original = "你好, mesh +/=?& 100%";
  const encoded = await room.agentExecTool(run, "text_tools", { op: "base64_encode", text: original });
  const decoded = await room.agentExecTool(run, "text_tools", { op: "base64_decode", text: encoded.result });
  const urlEncoded = await room.agentExecTool(run, "text_tools", { op: "url_encode", text: original });
  const urlDecoded = await room.agentExecTool(run, "text_tools", { op: "url_decode", text: urlEncoded.result });
  const badBase64 = await room.agentExecTool(run, "text_tools", { op: "base64_decode", text: "%%%" });
  const badUrl = await room.agentExecTool(run, "text_tools", { op: "url_decode", text: "%E0%A4%A" });
  check("UTILPACK: Base64 and URL encode/decode round-trip and reject invalid input",
    encoded.ok && decoded.ok && decoded.result === original
      && urlEncoded.ok && urlDecoded.ok && urlDecoded.result === original
      && badBase64.ok === false && badBase64.error_kind === "invalid_text" && badBase64.error.includes("Base64")
      && badUrl.ok === false && badUrl.error_kind === "invalid_text" && badUrl.error.includes("URL"));

  const formatted = await room.agentExecTool(run, "text_tools", { op: "json_format", text: '{"b":2,"a":[1,true]}' });
  const validJson = await room.agentExecTool(run, "text_tools", { op: "json_validate", text: '{"ok":true}' });
  const invalidJson = await room.agentExecTool(run, "text_tools", { op: "json_validate", text: '{"a":}' });
  const invalidNested = await room.agentExecTool(run, "text_tools", { op: "json_validate", text: '{"a":"}","b":}' });
  const invalidFormat = await room.agentExecTool(run, "text_tools", { op: "json_format", text: '{"a":}' });
  check("UTILPACK: JSON format and validate return validity plus line/column position",
    formatted.ok && JSON.parse(formatted.result).a[0] === 1 && formatted.result.includes('\n  "b": 2')
      && validJson.ok && validJson.valid === true
      && invalidJson.ok && invalidJson.valid === false && invalidJson.position === 5
      && invalidJson.line === 1 && invalidJson.column === 6 && invalidJson.error.includes("第 1 行第 6 列")
      && invalidNested.ok && invalidNested.valid === false && invalidNested.position === 13
      && invalidFormat.ok === false && invalidFormat.error_kind === "invalid_text"
      && invalidFormat.position === 5 && invalidFormat.line === 1 && invalidFormat.column === 6);

  const shaEmpty = await room.agentExecTool(run, "text_tools", { op: "sha256", text: "" });
  const shaAbc = await room.agentExecTool(run, "text_tools", { op: "sha256", text: "abc" });
  const md5Empty = await room.agentExecTool(run, "text_tools", { op: "md5", text: "" });
  const md5Abc = await room.agentExecTool(run, "text_tools", { op: "md5", text: "abc" });
  check("UTILPACK: SHA-256 and MD5 match the empty-string and abc standard vectors",
    shaEmpty.ok && shaEmpty.result === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
      && shaAbc.ok && shaAbc.result === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
      && md5Empty.ok && md5Empty.result === "d41d8cd98f00b204e9800998ecf8427e"
      && md5Abc.ok && md5Abc.result === "900150983cd24fb0d6963f7d28e17f72");
}

console.log("== SKILLS: schema, API and cloud role rounds ==");
{
  const DB = sqliteD1();
  const skillsEnv = { DB, MESH_TOKEN: "skills-harness-token" };
  const columns = DB.sqlite.prepare("PRAGMA table_info(cloud_skills)").all();
  check("SKILLS: D1 schema stores custom skills with a unique name and a default enabled flag",
    columns.map(({ name, type }) => `${name}:${type}`).join(" ") === "id:TEXT name:TEXT description:TEXT body:TEXT enabled:INTEGER created_at:INTEGER updated_at:INTEGER"
      && columns[0].pk === 1 && columns[4].notnull === 1 && columns[4].dflt_value === "1"
      && DB.sqlite.prepare("PRAGMA index_list(cloud_skills)").all().some((index) => index.origin === "u" && index.unique === 1));

  const request = (suffix, method = "GET", body, headers = {}) => worker.fetch(new Request("https://mesh.test/api/cloud-skills" + suffix, {
    method, headers: { "x-mesh-token": skillsEnv.MESH_TOKEN, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), skillsEnv, ctx);
  const list = async () => (await (await request("")).json()).skills;
  const payload = { name: "zeta-ops", description: " 运维说明 ", body: "🛠".repeat(203) + "\n保留末尾换行\n" };
  const [builtin] = await list() || [];
  const builtinResponse = await request("/mesh-platform");
  const builtinDetail = await builtinResponse.json();
  check("SKILLS: builtin metadata precedes custom skills and only detail includes the embedded manual",
    builtin?.id === "mesh-platform" && builtin.name === "mesh-platform" && builtin.builtin === true && !!builtin.description
      && Object.keys(builtin).sort().join(",") === "builtin,description,id,name"
      && builtinResponse.ok && builtinResponse.headers.get("cache-control") === "no-store"
      && builtinDetail.builtin === true && builtinDetail.body === await loadPlatformSkill(skillsEnv));

  const protectedResponses = await Promise.all([
    request("/mesh-platform", "PUT", payload), request("/mesh-platform", "DELETE"),
    request("/mesh-platform/enabled", "PATCH", { enabled: 0 }),
  ]);
  const protectedErrors = await Promise.all(protectedResponses.map((response) => response.json()));
  check("SKILLS: editing, deleting and toggling mesh-platform are all rejected",
    protectedResponses.every((response) => response.status === 403)
      && protectedErrors.every((data) => data.error === "builtin_read_only")
      && (await (await request("/mesh-platform")).json()).body === builtinDetail.body);

  check("SKILLS: routes require Mesh authentication and same-origin writes",
    (await request("/mesh-platform", "GET", undefined, { "x-mesh-token": "" })).status === 401
      && (await request("", "POST", payload, { origin: "https://elsewhere.test" })).status === 403
      && (await request("/mesh-platform/enabled")).status === 405);

  const created = await request("", "POST", payload);
  const entry = await created.json();
  const itemPath = "/" + entry.id;
  const [listedBuiltin, preview] = await list() || [];
  const detail = await (await request(itemPath)).json();
  check("SKILLS: create enables the skill, list previews 200 Unicode characters and detail returns exact body",
    created.status === 201 && entry.enabled === 1 && entry.created_at === entry.updated_at
      && listedBuiltin?.builtin === true && preview?.id === entry.id && preview.description === "运维说明"
      && preview.enabled === 1 && preview.created_at === entry.created_at && preview.updated_at === entry.updated_at
      && preview.preview === Array.from(payload.body).slice(0, 200).join("") && !Object.hasOwn(preview, "body")
      && detail.body === payload.body);

  const alpha = { name: "alpha-ops", description: "巡检说明", body: "先收集巡检结果。" };
  const alphaId = (await (await request("", "POST", alpha)).json()).id;
  const beta = { name: "beta-ops", description: "交接说明", body: "整理交接要点。" };
  const betaPath = "/" + (await (await request("", "POST", beta)).json()).id;
  const conflicts = await Promise.all([
    request("", "POST", payload), request(itemPath, "PUT", alpha),
    request("", "POST", { ...payload, name: "mesh-platform" }), request(itemPath, "PUT", { ...payload, name: "mesh-platform" }),
  ]);
  const conflictCodes = await Promise.all(conflicts.map(async (response) => (await response.json()).error));
  check("SKILLS: create and update reject duplicate or reserved names explicitly",
    conflicts.every((response) => response.status === 409)
      && conflictCodes.join(",") === "name_taken,name_taken,reserved_name,reserved_name");

  const atLimit = await request(itemPath, "PUT", { ...payload, body: "界".repeat(87381) + "x" });
  const overLimit = await request("", "POST", { ...payload, body: "界".repeat(87382) });
  check("SKILLS: writes validate names, required fields, enable values and the 256 KiB UTF-8 limit",
    atLimit.ok && Buffer.byteLength((await atLimit.json()).body) === 256 * 1024 && overLimit.status === 413
      && (await request("", "POST", { ...payload, name: "Bad_name" })).status === 400
      && (await request("", "POST", { ...payload, name: "a".repeat(65) })).status === 400
      && (await request("", "POST", { ...payload, description: " " })).status === 400
      && (await request(itemPath, "PUT", { ...payload, body: "\n" })).status === 400
      && (await request(itemPath + "/enabled", "PATCH", { enabled: "yes" })).status === 400
      && (await request(itemPath + "/enabled", "PATCH", { enabled: true })).status === 200);

  const disabled = await request(itemPath + "/enabled", "PATCH", { enabled: 0 });
  const revised = { name: "zeta-review", description: "更新后的说明", body: "核对摘要中的数据。\n" };
  const updated = await request(itemPath, "PUT", revised);
  const changed = await updated.json();
  const enabled = await request(itemPath + "/enabled", "PATCH", { enabled: 1 });
  const reloaded = await (await request(itemPath)).json();
  check("SKILLS: edit preserves creation time and enabled state, with a dedicated toggle for both values",
    disabled.ok && (await disabled.json()).enabled === 0
      && updated.ok && changed.id === entry.id && changed.name === revised.name && changed.description === revised.description
      && changed.body === revised.body && changed.created_at === entry.created_at && changed.updated_at >= entry.updated_at && changed.enabled === 0
      && enabled.ok && reloaded.enabled === 1 && reloaded.updated_at >= changed.updated_at);

  await request(betaPath + "/enabled", "PATCH", { enabled: 0 });
  DB.sqlite.prepare("INSERT INTO cloud_skills (id, name, description, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("empty-skill-pin", "empty-skill", "空白记录", " \n", 1, 1);
  const endpoint = { id: "ep_cloud_skills_pin", baseUrl: "https://cloud-skills-llm.test/v1" };
  DB.sqlite.prepare("INSERT INTO llm_endpoints (id, name, base_url, api_key_enc, api_key_iv, default_model, max_retries, created, updated) VALUES (?, ?, ?, '', '', ?, 0, ?, ?)")
    .run(endpoint.id, "SKILLS", endpoint.baseUrl, "fake-model", 1, 1);
  const settings = await getLlmSettings(skillsEnv);
  const room = new MeshRoom({}, skillsEnv);
  const makeRun = () => createAgentRun(skillsEnv, {
    peerId: CLOUD_ROLE_ID, instruction: "检查技能注入", endpoint, model: "fake-model", mode: "plan", settings,
  });
  const requests = [];
  const originalFetch = globalThis.fetch;
  const originalPrepare = DB.prepare;
  const originalWarn = console.warn;
  let warningCount = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== endpoint.baseUrl + "/chat/completions") return originalFetch(url, init);
    requests.push(JSON.parse(init.body));
    const message = { role: "assistant", content: "技能检查完成" };
    if (requests.length === 1) {
      message.tool_calls = [{ id: "skills-round-call", type: "function", function: { name: "get_time", arguments: "{}" } }];
    }
    return Response.json({ choices: [{ message }] });
  };
  console.warn = (...args) => {
    if (String(args[0]).startsWith("[cloud-skills]")) warningCount++;
    else originalWarn(...args);
  };
  try {
    const run = await makeRun();
    await room.stepAgentRun(run.id);
    const firstPrompt = requests[0]?.messages[0]?.content;
    check("SKILLS: real cloud role round appends enabled nonblank skills in name order after mesh-platform",
      firstPrompt?.endsWith(`${builtinDetail.body}\n\n## Skill: ${alpha.name}\n\n${alpha.body}\n\n## Skill: ${revised.name}\n\n${revised.body}`)
        && !firstPrompt.includes("## Skill: beta-ops") && !firstPrompt.includes("## Skill: empty-skill")
        && firstPrompt.includes("当前设备名册") && firstPrompt.includes("执行目标也按此名册判断")
        && JSON.stringify(requests[0].tools) === JSON.stringify(CLOUD_ROLE_TOOLS));

    await request("/" + alphaId + "/enabled", "PATCH", { enabled: 0 });
    await request(betaPath + "/enabled", "PATCH", { enabled: 1 });
    await room.stepAgentRun(run.id);
    const secondPrompt = requests[1]?.messages[0]?.content;
    check("SKILLS: the next LLM round in the same run reloads enabled skills",
      secondPrompt?.includes("## Skill: beta-ops\n\n" + beta.body) && !secondPrompt.includes("## Skill: alpha-ops")
        && (await loadAgentRun(skillsEnv, run.id))?.status === "done");

    const explicitInstruction = "/" + revised.name + " 检查显式技能";
    const explicitBatch = "batch_explicit_skill_pin";
    DB.sqlite.prepare("INSERT INTO messages (id, ts, sender, text, batch_id, hop, kind) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("msg_explicit_skill_pin", Date.now(), "user", explicitInstruction, explicitBatch, 0, "chat");
    const explicitRun = await createAgentRun(skillsEnv, {
      peerId: CLOUD_ROLE_ID, batchId: explicitBatch, instruction: explicitInstruction,
      endpoint, model: "fake-model", mode: "plan", settings,
    });
    await room.stepAgentRun(explicitRun.id);
    const explicitPrompt = requests[2]?.messages[0]?.content;
    const explicitUserMessage = requests[2]?.messages.filter((message) => message.role === "user").at(-1)?.content;
    const storedExplicit = DB.sqlite.prepare("SELECT text FROM messages WHERE id = ?").get("msg_explicit_skill_pin")?.text;
    check("SLASHUI explicit skill round: selected skill is first, annotated, and only the LLM history loses the prefix",
      explicitPrompt?.includes("## Skill: " + revised.name + "\n\n用户显式调用了技能 " + revised.name + "，本轮以它为主指令\n\n" + revised.body)
        && explicitPrompt.indexOf("## Skill: " + revised.name) < explicitPrompt.indexOf(builtinDetail.body)
        && explicitUserMessage === "检查显式技能" && storedExplicit === explicitInstruction
        && (await loadAgentRun(skillsEnv, explicitRun.id))?.instruction === explicitInstruction, { explicitPrompt, explicitUserMessage, storedExplicit });

    DB.prepare = (sql) => {
      if (sql.includes("FROM cloud_skills")) throw new Error("skill storage unavailable");
      return originalPrepare(sql);
    };
    const fallbackRun = await makeRun();
    await room.stepAgentRun(fallbackRun.id);
    const fallbackPrompt = requests[3]?.messages[0]?.content;
    check("SKILLS: a D1 skill read failure logs a warning and the cloud role completes with the builtin manual",
      warningCount === 1 && fallbackPrompt?.endsWith(builtinDetail.body) && !fallbackPrompt.includes("## Skill:")
        && (await loadAgentRun(skillsEnv, fallbackRun.id))?.status === "done");
  } finally {
    DB.prepare = originalPrepare;
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }

  const deleted = await request(itemPath, "DELETE");
  check("SKILLS: delete removes the custom record and item operations return 404 afterwards",
    deleted.ok && (await deleted.json()).ok === true && (await request(itemPath)).status === 404
      && (await request(itemPath, "PUT", revised)).status === 404
      && (await request(itemPath + "/enabled", "PATCH", { enabled: 1 })).status === 404
      && (await request(itemPath, "DELETE")).status === 404 && !(await list())?.some((item) => item.id === entry.id));
  DB.sqlite.close();
}

console.log("== MCP: schema, API, Streamable HTTP and cloud role tools ==");
{
  const DB = sqliteD1();
  const mcpEnv = { DB, MESH_TOKEN: "mcp-harness-marker" };
  const columns = DB.sqlite.prepare("PRAGMA table_info(mcp_servers)").all();
  check("MCP: D1 schema stores unique server names, optional headers and a nullable discovery count",
    columns.map(({ name, type }) => `${name}:${type}`).join(" ") === "id:TEXT name:TEXT url:TEXT headers:TEXT enabled:INTEGER created_at:INTEGER updated_at:INTEGER tools_count:INTEGER tools_json:TEXT"
      && columns[0].pk === 1 && columns[3].notnull === 0 && columns[4].dflt_value === "1" && columns[7].dflt_value === null && columns[8].dflt_value === null
      && DB.sqlite.prepare("PRAGMA index_list(mcp_servers)").all().some((index) => index.origin === "u" && index.unique === 1));

  const api = (path, method = "GET", body, headers = {}) => worker.fetch(new Request("https://mesh.test" + path, {
    method, headers: { "x-mesh-token": mcpEnv.MESH_TOKEN, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), mcpEnv, ctx);
  const request = (suffix, ...args) => api("/api/mcp-servers" + suffix, ...args);
  const list = async () => (await (await request("")).json()).servers;
  const authHeader = "Bearer mcp-fixture-value";
  const fixture = { name: "json-tools", url: "https://json-mcp.test/mcp", headers: { Authorization: authHeader } };
  const sseFixture = { name: "sse-tools", url: "https://sse-mcp.test/mcp" };
  const empty = await request("");
  check("MCP: authenticated list starts empty and write routes enforce same-origin",
    empty.ok && empty.headers.get("cache-control") === "no-store" && (await empty.json()).servers.length === 0
      && (await request("", "GET", undefined, { "x-mesh-token": "" })).status === 401
      && (await request("", "POST", fixture, { origin: "https://other.test" })).status === 403);
  check("MCP: create rejects bad slugs, non-HTTP URLs, URL credentials and malformed headers",
    (await request("", "POST", { ...fixture, name: "UPPER" })).status === 400
      && (await request("", "POST", { ...fixture, url: "stdio://command" })).status === 400
      && (await request("", "POST", { ...fixture, url: "https://demo:fixture@json-mcp.test/mcp" })).status === 400
      && (await request("", "POST", { ...fixture, headers: { "X-Example": "value\r\nInjected: yes" } })).status === 400
      && (await request("", "POST", { ...fixture, headers: ["Bearer fixture"] })).status === 400);

  const created = await request("", "POST", fixture);
  const jsonServer = await created.json();
  const sseServer = await (await request("", "POST", sseFixture)).json();
  const jsonPath = "/" + jsonServer.id;
  const ssePath = "/" + sseServer.id;
  const stored = () => DB.sqlite.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(jsonServer.id);
  check("MCP: create and list report header presence and never return saved header values",
    created.status === 201 && jsonServer.enabled === 1 && jsonServer.hasHeaders === true && jsonServer.toolsCount === null
      && !Object.hasOwn(jsonServer, "headers") && JSON.parse(stored().headers).authorization === authHeader
      && (await list()).every((server) => !Object.hasOwn(server, "headers")) && sseServer.hasHeaders === false);
  const duplicateCreate = await request("", "POST", fixture);
  const duplicateUpdate = await request(ssePath, "PUT", fixture);
  check("MCP: duplicate names produce an explicit 409 on create and update",
    duplicateCreate.status === 409 && (await duplicateCreate.json()).error === "name_taken"
      && duplicateUpdate.status === 409 && (await duplicateUpdate.json()).error === "name_taken");
  const renamed = await request(jsonPath, "PUT", { name: "json-tools", url: "https://json-mcp.test/mcp" });
  const preserved = stored();
  const cleared = await request(jsonPath, "PUT", { ...fixture, headers: {} });
  check("MCP: update keeps headers when omitted and clears them with an empty object",
    renamed.ok && (await renamed.json()).hasHeaders === true && preserved.updated_at > jsonServer.updated_at
      && cleared.ok && (await cleared.json()).hasHeaders === false && stored().headers === null);
  await request(jsonPath, "PUT", fixture);
  const disabled = await request(jsonPath + "/enabled", "PATCH", { enabled: 0 });
  const boolEnabled = await request(jsonPath + "/enabled", "PATCH", { enabled: true });
  const boolResult = await boolEnabled.json();
  await request(jsonPath + "/enabled", "PATCH", { enabled: 0 });
  check("MCP: enabled route accepts numeric 0/1 and booleans, rejects other values and methods",
    disabled.ok && (await disabled.json()).enabled === 0 && stored().enabled === 0
      && boolEnabled.ok && boolResult.enabled === 1
      && (await request(jsonPath + "/enabled", "PATCH", { enabled: 2 })).status === 400
      && (await request(jsonPath + "/test", "GET")).status === 405
      && (await request(jsonPath + "/test/extra", "POST")).status === 404);

  const failureServer = await (await request("", "POST", { name: "bad-tools", url: "https://bad-mcp.test/mcp" })).json();
  const tools = [
    { name: "lookup.item", description: "Find an item as provided by the server", inputSchema: { type: "object", properties: { count: { type: "integer", default: 9 } }, additionalProperties: true } },
    { name: "lookup_item", description: "Conflicts with lookup.item", inputSchema: { type: "object" } },
    { name: "Health_check-1", inputSchema: { type: "object", properties: {} } },
  ];
  const endpoint = { id: "ep_mcp_pin", baseUrl: "https://mcp-llm.test/v1" };
  DB.sqlite.prepare("INSERT INTO llm_endpoints (id, name, base_url, api_key_enc, api_key_iv, default_model, max_retries, created, updated) VALUES (?, ?, ?, '', '', ?, 0, ?, ?)")
    .run(endpoint.id, "MCP", endpoint.baseUrl, "fake-model", 1, 1);
  const settings = await getLlmSettings(mcpEnv);
  const modelTool = "mcp__json-tools__lookup_item";
  const modelArgs = { nested: ["Bearer example-credential", { text: mcpEnv.MESH_TOKEN }], count: 3 };
  const safeArgs = { nested: ["Bearer ***", { text: "[平台令牌已脱敏]" }], count: 3 };
  const makeRun = () => createAgentRun(mcpEnv, {
    peerId: CLOUD_ROLE_ID, instruction: "查询样例数据", endpoint, model: "fake-model", mode: "ask", settings,
  });
  const rpcCalls = [];
  const modelRequests = [];
  const warnings = [];
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const originalSetTimeout = globalThis.setTimeout;
  let streamCancelled = 0;
  let simulateTimeout = false;
  let aborted = false;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === endpoint.baseUrl + "/chat/completions") {
      modelRequests.push(body);
      const message = { role: "assistant", content: "查询结束" };
      const explicitToolPrompt = body.messages[0]?.content?.includes("用户显式要求调用工具 " + modelTool);
      if (!explicitToolPrompt && !body.messages.some((entry) => entry.role === "tool")) {
        message.tool_calls = [{ id: "mcp-call", type: "function", function: { name: modelTool, arguments: JSON.stringify(modelArgs) } }];
      }
      return Response.json({ choices: [{ message }] });
    }
    const headers = new Headers(init.headers);
    rpcCalls.push({ url, body, headers, redirect: init.redirect });
    if (url === "https://bad-mcp.test/mcp") {
      if (!simulateTimeout) return new Response("remote failure", { status: 503 });
      return new Promise((resolve, reject) => init.signal.addEventListener("abort", () => {
        aborted = true;
        reject(init.signal.reason);
      }, { once: true }));
    }
    const sse = url === sseFixture.url;
    if (sse && body.method === "initialize" && body.params.protocolVersion === "2025-03-26") return new Response(null, { status: 400 });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = body.method === "initialize" ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} } }
      : body.method === "tools/list" ? { tools } : { content: [{ type: "text", text: "已找到数据" }] };
    const message = { jsonrpc: "2.0", id: body.id, result };
    if (!sse) return Response.json(message, { headers: body.method === "initialize" ? { "mcp-session-id": "fixture-json-session" } : {} });
    const firstLine = `event: message\r\ndata: ${JSON.stringify({ ...message, id: "unrelated", result: { tools: [] } })}\r\n\r\n`;
    const frame = `data: {"jsonrpc":"2.0", "id":${JSON.stringify(body.id)},\r\ndata: "result":${JSON.stringify(result)}}\r\n\r\n`;
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        for (const line of [firstLine, frame.slice(0, 10), frame.slice(10)]) controller.enqueue(encoder.encode(line));
      },
      cancel() { streamCancelled++; },
    }), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
  };
  console.warn = (...args) => {
    if (String(args[0]).startsWith("[mcp]")) warnings.push(args);
    else originalWarn(...args);
  };
  try {
    const beforeTest = stored();
    const jsonTest = await request(jsonPath + "/test", "POST");
    const jsonCalls = rpcCalls.splice(0);
    check("MCP: JSON test initializes and propagates session, negotiated version and custom headers",
      jsonTest.ok && JSON.stringify((await jsonTest.json()).tools) === JSON.stringify(tools)
        && jsonCalls.map(({ body }) => body.method).join(",") === "initialize,notifications/initialized,tools/list"
        && jsonCalls[0].body.params.protocolVersion === "2025-03-26" && !jsonCalls[0].headers.has("mcp-session-id")
        && jsonCalls[1].body.id === undefined && jsonCalls.slice(1).every(({ headers }) => headers.get("mcp-session-id") === "fixture-json-session" && headers.get("mcp-protocol-version") === "2025-03-26")
        && jsonCalls.every(({ headers, redirect }) => headers.get("authorization") === authHeader && headers.get("accept") === "application/json, text/event-stream" && redirect === "manual"));
    check("MCP: a successful connection test works on a disabled server and leaves the entire row untouched",
      beforeTest.enabled === 0 && beforeTest.tools_count === null && JSON.stringify(stored()) === JSON.stringify(beforeTest));

    const sseTest = await request(ssePath + "/test", "POST");
    const sseCalls = rpcCalls.splice(0);
    check("MCP: SSE test retries the older version, matches split response frames and closes open streams",
      sseTest.ok && JSON.stringify((await sseTest.json()).tools) === JSON.stringify(tools) && streamCancelled === 2
        && sseCalls.map(({ body }) => body.method).join(",") === "initialize,initialize,notifications/initialized,tools/list"
        && sseCalls[1].body.params.protocolVersion === "2024-11-05" && sseCalls[3].headers.get("mcp-protocol-version") === "2024-11-05"
        && sseCalls.every(({ headers }) => !headers.has("mcp-session-id")));
    const failedTest = await request("/" + failureServer.id + "/test", "POST");
    check("MCP: failed HTTP connection tests report the failing method and HTTP status",
      failedTest.status === 502 && (await failedTest.json()).message.includes("initialize 返回 HTTP 503"));
    simulateTimeout = true;
    globalThis.setTimeout = (callback, ms, ...args) => originalSetTimeout(callback, ms === 30_000 ? 1 : ms, ...args);
    const timedOutTest = await request("/" + failureServer.id + "/test", "POST");
    check("MCP: the 30-second deadline aborts upstream requests and returns a structured timeout",
      timedOutTest.status === 504 && (await timedOutTest.json()).error === "mcp_timeout" && aborted);
    simulateTimeout = false;
    globalThis.setTimeout = originalSetTimeout;
    rpcCalls.length = 0;

    await request(jsonPath + "/enabled", "PATCH", { enabled: 1 });
    await request(ssePath + "/enabled", "PATCH", { enabled: 0 });
    const room = new MeshRoom({}, mcpEnv);
    const run = await makeRun();
    await room.stepAgentRun(run.id);
    const firstTools = modelRequests[0]?.tools || [];
    const dynamic = firstTools.filter((tool) => tool.function.name.startsWith("mcp__"));
    check("MCP: each cloud model round lists only enabled servers and skips a broken server with a warning",
      rpcCalls.filter(({ body }) => body.method === "tools/list").length === 1 && !rpcCalls.some(({ url }) => url === sseFixture.url)
        && warnings.some(([message, name]) => message === "[mcp] discovery failed" && name === failureServer.name)
        && firstTools.length === CLOUD_ROLE_TOOLS.length + 2 && modelRequests[0]?.messages[0].content.includes("mcp__"));
    check("MCP: names are sanitized, the first collision wins and metadata is forwarded unchanged",
      dynamic[0]?.function.name === modelTool && dynamic[1]?.function.name === "mcp__json-tools__Health_check-1"
        && dynamic[0].function.description === tools[0].description && JSON.stringify(dynamic[0].function.parameters) === JSON.stringify(tools[0].inputSchema)
        && warnings.some(([message, name]) => message === "[mcp] duplicate tool skipped" && name === modelTool));
    check("MCP: the server list caches the last successful Agent discovery and leaves failed or unqueried counts unset",
      (await list()).every(({ id, toolsCount, tools: cachedTools }) => toolsCount === (id === jsonServer.id ? tools.length : null)
        && (id === jsonServer.id ? JSON.stringify(cachedTools) === JSON.stringify(tools.map((tool) => tool.name)) : cachedTools.length === 0)));

    const pendingRun = await loadAgentRun(mcpEnv, run.id);
    const pending = JSON.parse(pendingRun?.pending_approval_json || "null");
    check("MCP: high-risk calls wait for approval with redacted parameters in the card and history",
      pendingRun?.status === "awaiting_approval" && pending?.tool === modelTool && pending.riskLevel === "high"
        && JSON.stringify(pending.args) === JSON.stringify(safeArgs) && !pendingRun.history_json.includes("example-credential")
        && !rpcCalls.some(({ body }) => body.method === "tools/call"));
    const approve = (pendingRun, pending) => api("/api/agent-runs/" + pendingRun.id + "/approve", "POST", {
      approvalId: pending?.approvalId, decision: "approved",
    });
    const approved = await approve(pendingRun, pending);
    const resumed = new MeshRoom({}, mcpEnv);
    await resumed.stepAgentRun(run.id);
    const forwarded = rpcCalls.find(({ body }) => body.method === "tools/call");
    check("MCP: approval resumes from D1 without re-listing and forwards the original tool name and redacted args",
      approved.ok && rpcCalls.filter(({ body }) => body.method === "tools/list").length === 1
        && forwarded?.body.params.name === tools[0].name && JSON.stringify(forwarded.body.params.arguments) === JSON.stringify(safeArgs)
        && forwarded.headers.get("mcp-session-id") === "fixture-json-session");
    await resumed.stepAgentRun(run.id);
    check("MCP: another model round refreshes tools once and receives the prior tool result",
      rpcCalls.filter(({ body }) => body.method === "tools/list").length === 2
        && modelRequests[1]?.messages.some((message) => message.role === "tool" && message.content.includes("已找到数据"))
        && (await loadAgentRun(mcpEnv, run.id))?.status === "done");
    const explicitToolRun = await createAgentRun(mcpEnv, {
      peerId: CLOUD_ROLE_ID, instruction: "/" + modelTool + " 检查显式工具", endpoint, model: "fake-model", mode: "ask", settings,
    });
    await resumed.stepAgentRun(explicitToolRun.id);
    const explicitToolRequest = modelRequests.find((request) => request.messages[0]?.content?.includes("用户显式要求调用工具 " + modelTool));
    const explicitToolUser = explicitToolRequest?.messages.filter((message) => message.role === "user").at(-1)?.content;
    check("SLASHUI explicit MCP round: cached full name adds the annotation and the LLM history loses only the prefix",
      explicitToolRequest?.messages[0]?.content.includes("用户显式要求调用工具 " + modelTool + " 处理下面的内容")
        && explicitToolUser === "检查显式工具"
        && (await loadAgentRun(mcpEnv, explicitToolRun.id))?.instruction === "/" + modelTool + " 检查显式工具"
        && (await loadAgentRun(mcpEnv, explicitToolRun.id))?.status === "done", { explicitToolUser });
    const changedRun = await makeRun();
    await resumed.stepAgentRun(changedRun.id);
    const changedPending = await loadAgentRun(mcpEnv, changedRun.id);
    await request(jsonPath + "/enabled", "PATCH", { enabled: 0 });
    await approve(changedPending, JSON.parse(changedPending?.pending_approval_json || "null"));
    await resumed.stepAgentRun(changedRun.id);
    check("MCP: an approval cannot reach a server disabled after discovery",
      (await loadAgentRun(mcpEnv, changedRun.id))?.history_json.includes("mcp_unavailable")
        && rpcCalls.filter(({ body }) => body.method === "tools/call").length === 1);
    check("MCP: remote tools share delegation's approval policy in every Agent mode",
      ["ask", "auto", "plan", "bypass"].map((mode) => agentGateDecision(mode, "medium", modelTool, agentToolRisk(modelTool, {}).level)).join(",") === "approve,approve,plan,bypass");
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    console.warn = originalWarn;
  }
  const changed = await request(jsonPath, "PUT", { ...fixture, url: "https://json-mcp.test/new" });
  const changedView = await changed.json();
  check("MCP: updating connection settings clears the count cache and preserves the enabled state",
    changed.ok && changedView.toolsCount === null && changedView.tools.length === 0
      && stored().enabled === 0 && stored().tools_json === null);
  check("MCP: delete removes the server and later item operations return 404",
    (await request(jsonPath, "DELETE")).ok && (await request(jsonPath + "/test", "POST")).status === 404
      && (await request(jsonPath, "PUT", fixture)).status === 404 && (await request(jsonPath, "DELETE")).status === 404
      && !(await list()).some((server) => server.id === jsonServer.id));
  DB.sqlite.close();
}

{
  const wsrcTf = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  const fitNowBody = wsrcTf.slice(wsrcTf.indexOf("function termFitNow(sess) {"), wsrcTf.indexOf("function termRefit(sid) {"));
  check("TERMFIT: fit measures the xterm element own box, not the pane",
    fitNowBody.includes("el.clientHeight / cell.height") && fitNowBody.includes("el.clientWidth - sbw")
    && fitNowBody.includes("proposeDimensions") && wsrcTf.includes("termFitNow(cur)") && wsrcTf.includes("termFitNow(sess)"),
    {});
}

{
  const hookSrcTr = fs.readFileSync(new URL("./web/src/hooks/use-terminals.ts", import.meta.url), "utf8");
  const paneSrcTr = fs.readFileSync(new URL("./web/src/components/terminal-pane.tsx", import.meta.url), "utf8");
  const resetBody = hookSrcTr.slice(hookSrcTr.indexOf('frame.type === "term_reset"'), hookSrcTr.indexOf('frame.type === "term_opened"'));
  check("TERMRESTORE: term_reset empties local replay and resets the mounted xterm",
    hookSrcTr.includes("output.current.set(sid, { lastSeq: 0, lines: [] })")
      && resetBody.includes("replaceOutput(sid)"),
    resetBody);
  check("TERMRESTORE: replacement bytes follow an in-band xterm reset in write order",
    paneSrcTr.includes('const TERMINAL_RESET = "\\x1bc"')
      && paneSrcTr.includes("reset ? TERMINAL_RESET + data : data")
      && paneSrcTr.indexOf("if (reset) term.reset();") < paneSrcTr.indexOf("term.write(payload)"),
    {});
}

{
  const wsrcJb = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
  const jbBody = wsrcJb.slice(wsrcJb.indexOf("async function jumpToBottom() {"), wsrcJb.indexOf("$('jumpBtn').onclick"));
  check("JUMPBTN: back-to-bottom re-pins in passes until msgAtBottom, gesture cancels",
    jbBody.includes("renderVirtualWindow(true)") && jbBody.includes("msgAtBottom(box)")
    && jbBody.includes("jumpGeneration") && wsrcJb.includes('jumpBtn").onclick = function () { jumpToBottom(); }')
    && !wsrcJb.includes('box.scrollTo({ top: box.scrollHeight, behavior: "smooth" })'),
    {});
}

console.log("== SVC1 three-layer service config ==");
{
  const { resolveSvcVisibility, resolveSvcForward } = _svcForTests;
  const on = { autoForward: true, autoPublic: true };
  const off = { autoForward: false, autoPublic: false };
  check("SVC1: service public beats peer private and global off",
    resolveSvcVisibility({ visibility: "public" }, { svc_public: "private" }, off).isPublic === true
    && resolveSvcVisibility({ visibility: "public" }, { svc_public: "private" }, off).source === "service");
  check("SVC1: service private beats peer public and global on",
    resolveSvcVisibility({ visibility: "private" }, { svc_public: "public" }, on).isPublic === false);
  check("SVC1: inherit falls to peer level",
    resolveSvcVisibility({ visibility: "inherit" }, { svc_public: "public" }, off).isPublic === true
    && resolveSvcVisibility({ visibility: "inherit" }, { svc_public: "private" }, on).isPublic === false
    && resolveSvcVisibility({ visibility: "inherit" }, { svc_public: "private" }, on).source === "peer");
  check("SVC1: inherit + inherit falls to global switch",
    resolveSvcVisibility({ visibility: "inherit" }, { svc_public: "inherit" }, on).isPublic === true
    && resolveSvcVisibility({}, {}, off).isPublic === false
    && resolveSvcVisibility({}, {}, off).source === "global");
  check("SVC1: forward resolution peer beats global",
    resolveSvcForward({ svc_forward: "on" }, off) === true
    && resolveSvcForward({ svc_forward: "off" }, on) === false
    && resolveSvcForward({ svc_forward: "inherit" }, on) === true
    && resolveSvcForward({}, off) === false);

  const { parseSvcPorts } = _svcPortsForTests;
  const ssOut = "__SVC_PORTS_BEGIN__\nLISTEN 0 4096 127.0.0.1:6080 0.0.0.0:* users:((\"websockify\",pid=11,fd=3))\nLISTEN 0 511 0.0.0.0:3000 0.0.0.0:* users:((\"node\",pid=12,fd=4))\nLISTEN 0 4096 [::]:22 [::]:* users:((\"sshd\",pid=13,fd=5))\n__SVC_PORTS_END__";
  const ssParsed = parseSvcPorts(ssOut, false);
  check("SVC1: ss output parses ports + processes",
    ssParsed.length === 3 && ssParsed[0].port === 22 && ssParsed[1].process === "node" && ssParsed[2].port === 6080, ssParsed);
  const netstatOut = "tcp 0 0 0.0.0.0:22 0.0.0.0:* LISTEN 1234/sshd\ntcp 0 0 127.0.0.1:6379 0.0.0.0:* LISTEN 2345/redis-server";
  const nsParsed = parseSvcPorts(netstatOut, false);
  check("SVC1: netstat output parses without markers",
    nsParsed.length === 2 && nsParsed[1].process === "redis-server", nsParsed);
  const winOut = "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1100\n  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       2200\n  TCP    127.0.0.1:9000         127.0.0.1:51000        ESTABLISHED     2200";
  const winParsed = parseSvcPorts(winOut, true);
  check("SVC1: windows netstat parses LISTENING only",
    winParsed.length === 2 && winParsed[1].port === 8080 && winParsed[1].process === "PID 2200", winParsed);

  // API-level: settings roundtrip + three-layer resolution through the
  // services API + the unauthenticated /svc gate.
  const peerId = SEED_PEERS[0].server_id;
  const putSettings = await call("/api/services/settings", { method: "PUT", token: "test-token-123", body: { autoForward: false, autoPublic: false } });
  check("SVC1: settings PUT ok", putSettings.status === 200, putSettings.status);
  const created = await call(`/api/peers/${peerId}/services`, { method: "POST", token: "test-token-123", body: { name: "svc1-pin", port: 18080, path: "/", visibility: "inherit" } });
  check("SVC1: service create ok", created.status === 201, created.status);
  const list1 = await (await call(`/api/peers/${peerId}/services`, { token: "test-token-123" })).json();
  const svc1 = list1.services.find((s) => s.name === "svc1-pin");
  check("SVC1: inherit + all defaults resolves private from global",
    !!svc1 && (svc1.isPublic === 0 || svc1.isPublic === false) && svc1.visibilitySource === "global", svc1);
  const patchPeer = await call(`/api/peers/${peerId}`, { method: "PATCH", token: "test-token-123", body: { svcPublic: "public" } });
  check("SVC1: peer override PATCH ok", patchPeer.status === 200, patchPeer.status);
  const list2 = await (await call(`/api/peers/${peerId}/services`, { token: "test-token-123" })).json();
  const svc2 = list2.services.find((s) => s.name === "svc1-pin");
  check("SVC1: peer override makes inherit service public (source=peer)",
    !!svc2 && (svc2.isPublic === 1 || svc2.isPublic === true) && svc2.visibilitySource === "peer", svc2);
  const gateOpen = await call(`/svc/${peerId}/18080/`);
  check("SVC1: unauthenticated /svc passes the 401 gate when resolved public", gateOpen.status !== 401, gateOpen.status);
  await call(`/api/peers/${peerId}/services?name=${encodeURIComponent("svc1-pin")}`, { method: "PATCH", token: "test-token-123", body: { name: "svc1-pin", port: 18080, path: "/", visibility: "private" } });
  const list3 = await (await call(`/api/peers/${peerId}/services`, { token: "test-token-123" })).json();
  const svc3 = list3.services.find((s) => s.name === "svc1-pin");
  check("SVC1: explicit private beats peer public (source=service)",
    !!svc3 && (svc3.isPublic === 0 || svc3.isPublic === false) && svc3.visibilitySource === "service", svc3);
  const gateClosed = await call(`/svc/${peerId}/18080/`);
  check("SVC1: unauthenticated /svc blocked at 401 when resolved private", gateClosed.status === 401, gateClosed.status);
  await call(`/api/peers/${peerId}`, { method: "PATCH", token: "test-token-123", body: { svcPublic: "inherit" } });
  await call(`/api/peers/${peerId}/services?name=${encodeURIComponent("svc1-pin")}`, { method: "DELETE", token: "test-token-123" });
}

async function runRollbackPins() {
  console.log("== ROLLBACK: chat edits and context rotation ==");
  const DB = sqliteD1();
  const sent = [];
  const envRollback = { DB, MESH_TOKEN: "ROLLBACK_TEST_TOKEN", ROOMS: {
    idFromName: (key) => key,
    get: () => ({ fetch: async (url, init) => {
      if (new URL(url).pathname === "/internal/broadcast") sent.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    } }),
  } };
  _resetInit();
  await ensureInit(envRollback);
  const ctxRollback = { waitUntil: (promise) => promise?.catch?.(() => {}) };
  const callRollback = (path, body, method = body ? "POST" : "GET", token = envRollback.MESH_TOKEN) => worker.fetch(
    new Request(`https://mesh.test${path}`, { method, headers: { "content-type": "application/json", "x-mesh-token": token },
      ...(body ? { body: JSON.stringify(body) } : {}) }), envRollback, ctxRollback);
  const readChat = (conversation = "main", params = "") => callRollback(`/api/messages?conversation=${conversation}${params}`).then((response) => response.json());
  const edit = (mode, messageId, conversationId = "main") => callRollback(`/api/messages/${mode}`, { messageId, conversationId });
  const base = Date.now() - 10000;
  const putMessage = DB.sqlite.prepare("INSERT INTO messages (id, ts, sender, kind, batch_id, conversation_id, text) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const addMessage = (id, offset, sender = "user", kind = "chat", batch = null, conversation = "main", text = id) =>
    putMessage.run(id, base + offset, sender, kind, batch, conversation, text);
  const putRun = DB.sqlite.prepare("INSERT INTO agent_runs (id, peer_id, batch_id, conversation_id, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const addRun = (id, batch, conversation, status = "done", peer = CLOUD_ROLE_ID) => putRun.run(id, peer, batch, conversation, status, base, base);
  const putTask = DB.sqlite.prepare(`INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, status, created, updated, conversation_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const addTask = (id, batch, conversation, status = "done", peer = CLOUD_ROLE_ID) => putTask.run(id, batch, peer, "agent", id, status, base, base, conversation);
  const state = async (conversation = "main") => JSON.parse((await getPeerSession(envRollback, CLOUD_ROLE_ID, conversation)).seed);
  const exists = (id) => !!DB.sqlite.prepare("SELECT 1 FROM messages WHERE id = ?").get(id);
  const modelFetch = globalThis.fetch;
  try {
    const addConversation = DB.sqlite.prepare("INSERT INTO conversations (id, title, created_at, last_at) VALUES (?, ?, ?, ?)");
    for (const id of ["legacy", "large", "ambiguous", "token"]) addConversation.run(id, id, base, base);
    const endpoint = "rollback-model";
    DB.sqlite.prepare("INSERT INTO llm_endpoints (id, name, base_url, default_model, max_retries, is_default) VALUES (?, ?, ?, ?, 0, 1)")
      .run(endpoint, endpoint, "https://mock-rollback.test/v1", "mock-model");
    const getSettings = () => callRollback("/api/llm/settings").then((response) => response.json()).then((body) => body.settings);
    const putSettings = (body) => callRollback("/api/llm/settings", body, "PUT").then((response) => response.json()).then((body) => body.settings);
    const defaults = await getSettings();
    check("rollback: context turn cap defaults to 0", defaults.sessionCtxTurns === 0 && defaults.sessionCtxLimit === 100000);
    await putSettings({ activeEndpointId: endpoint, activeModel: "mock-model" });
    let summaries = 0;
    globalThis.fetch = async () => {
      summaries++;
      return Response.json({ choices: [{ message: { role: "assistant", content: "handover summary" } }] });
    };
    const runData = (index) => ({ id: `raw-run-${index}`, batch_id: `raw-${index}`, conversation_id: "main", instruction: `Question ${index}`, final_text: `Answer ${index}` });
    for (let index = 0; index < 70; index++) {
      addMessage(`raw-user-${index}`, index * 2, "user", "chat", `raw-${index}`);
      await recordCloudRoleSessionTurn(envRollback, runData(index));
      addMessage(`raw-cloud-${index}`, index * 2 + 1, "云端", "result", `raw-${index}`);
    }
    await recordCloudRoleSessionTurn(envRollback, runData(0));
    const unlimited = await state();
    check("rollback: 70 turns survive and replaying the oldest run does not duplicate it",
      unlimited.turns.length === 70 && unlimited.turns[0].runId === "raw-run-0" && unlimited.processed.length === 70
        && unlimited.turns[0].userCursor.id === "raw-user-0" && unlimited.turns[0].batchId === "raw-0");
    check("rollback: authenticated list reports no summary boundary for an unrotated session", (await readChat()).summaryThrough === null);
    check("rollback: message mutation requires authentication", (await callRollback("/api/messages/delete", { messageId: "raw-user-0" }, "POST", "")).status === 401);

    const begin = async (id, conversationId, offset) => {
      const batchId = `batch-${id}`;
      addMessage(`user-${id}`, offset, "user", "chat", batchId, conversationId);
      addTask(id, batchId, conversationId, "queued");
      return startCloudAgentForTask(envRollback, { task: { id, prompt: id }, batchId, conversationId });
    };
    const finish = (id, run) => {
      DB.sqlite.prepare("UPDATE agent_runs SET status = 'done' WHERE id = ?").run(run.id);
      DB.sqlite.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(id);
    };
    const openRun = await begin("unlimited", "main", 140);
    check("rollback: default zero cap never rotates on turn count", !!openRun.run && summaries === 0 && (await state()).turns.length === 70);
    for (const mode of ["delete", "rollback"]) {
      const busy = await edit(mode, "raw-user-69");
      check(`rollback: ${mode} rejects a live cloud run`, busy.status === 409 && (await busy.json()).error === "session_busy" && exists("raw-user-69"));
    }
    finish("unlimited", openRun.run);

    const updated = await putSettings({ sessionCtxTurns: 70, sessionCtxRatio: 91, uploadPaceMiBps: 3, webSearchProvider: "brave" });
    const partial = await putSettings({ maxSteps: 21 });
    check("rollback: setting survives a partial settings save alongside adjacent settings",
      updated.sessionCtxTurns === 70 && partial.sessionCtxTurns === 70 && partial.sessionCtxRatio === 91 && partial.webSearchProvider === "brave");
    const rotation = await begin("turn-cap", "main", 150);
    const rotated = await state();
    const boundary = await readChat("main", "&around_id=user-turn-cap");
    check("rollback: positive turn cap rotates via the summary model and advertises the covered reply cursor",
      !!rotation.run && summaries === 1 && rotated.turns.length === 0 && rotated.summary === "handover summary"
        && boundary.summaryThrough.id === "raw-cloud-69"
        && sent.some((frame) => frame.summaryThrough?.id === "raw-cloud-69" && frame.message?.text.includes("70 轮")));
    finish("turn-cap", rotation.run);
    const archived = await edit("rollback", "raw-cloud-69");
    const archivedDelete = await edit("delete", "raw-user-69");
    check("rollback: summarized rows are rejected for both actions", archived.status === 409 && archivedDelete.status === 409
      && (await archived.json()).error === "message_summarized" && (await archivedDelete.json()).message.includes("摘要") && exists("raw-cloud-69"));
    check("rollback: the prompt that triggered rotation stays editable even though it predates the notice",
      (await edit("delete", "user-turn-cap")).ok && !exists("user-turn-cap"));

    await putSettings({ sessionCtxLimit: 100, sessionCtxRatio: 90 });
    addMessage("token-user", 230, "user", "chat", "token-old", "token");
    addMessage("token-reply", 231, "云端", "chat", "token-old", "token");
    await savePeerSession(envRollback, { peer_id: CLOUD_ROLE_ID, last_prompt_tokens: 90, turns: 1, seed: JSON.stringify({ version: 1,
      summary: "", turns: [{ user: "question", assistant: "answer", runId: "token-old-run", batchId: "token-old" }], processed: ["token-old-run"] }) }, "token");
    const tokenRun = await begin("token-cap", "token", 240);
    check("rollback: token ratio still triggers rotation with a token-specific notice", !!tokenRun.run && summaries === 2
      && sent.some((frame) => frame.message?.conversationId === "token" && frame.message.text.includes("token 上限") && frame.message.text.includes("90%")));
    finish("token-cap", tokenRun.run);

    const legacyTurn = (id) => ({ user: `Question ${id}`, assistant: `Answer ${id}` });
    addMessage("legacy-summary", 300, "user", "chat", null, "legacy");
    addMessage("old-rotation-notice", 310, "mesh-router", "notice", null, "legacy", "上下文轮换 · @云端 已生成交接摘要。");
    addMessage("lost-64", 320, "user", "chat", "lost-batch", "legacy");
    addMessage("lost-64-cut", 321, "云端", "result", "lost-batch", "legacy");
    addRun("lost-run", "lost-batch", "legacy");
    for (const [index, label] of ["first", "second", "third"].entries()) {
      addMessage(`legacy-user-${label}`, 330 + index * 3, "user", "chat", `legacy-${label}`, "legacy");
      addMessage(`legacy-reply-${label}`, 331 + index * 3, "云端", "result", `legacy-${label}`, "legacy");
      addRun(`legacy-run-${label}`, `legacy-${label}`, "legacy");
      addTask(`legacy-task-${label}`, `legacy-${label}`, "legacy");
    }
    await savePeerSession(envRollback, { peer_id: CLOUD_ROLE_ID, turns: 3, seed: JSON.stringify({ version: 1, summary: "older handover",
      turns: [legacyTurn("first"), legacyTurn("second"), legacyTurn("third")],
      processed: ["previous-summary-run", "legacy-run-first", "legacy-run-second", "legacy-run-third"] }) }, "legacy");
    check("rollback: legacy notice supplies the summary boundary", (await readChat("legacy")).summaryThrough?.id === "old-rotation-notice"
      && (await edit("delete", "legacy-summary", "legacy")).status === 409);
    check("rollback: deleting a message from another conversation returns 404", (await edit("delete", "legacy-user-first")).status === 404);
    check("rollback: a message lost by the historical turn cap can be deleted without removing retained turns",
      (await edit("delete", "lost-64", "legacy")).ok && !exists("lost-64") && (await state("legacy")).turns.length === 3);
    DB.sqlite.prepare("INSERT INTO message_favorites (message_id, saved_at) VALUES (?, ?)").run("legacy-reply-second", base);
    const removed = await edit("delete", "legacy-reply-second", "legacy");
    const removedBody = await removed.json();
    const retained = await state("legacy");
    check("rollback: deleting a cloud reply removes only its half of the turn, keeping the question in context",
      removed.ok && removedBody.deleted === 1 && !exists("legacy-reply-second") && exists("legacy-user-second")
        && retained.summary === "older handover"
        && retained.turns.map((turn) => turn.runId).join(",") === "legacy-run-first,legacy-run-second,legacy-run-third"
        && retained.turns[1].user === "Question second" && retained.turns[1].assistant === null);
  check("rollback: favorites are removed with the message and the incremental frame carries the deleted ID",
      !DB.sqlite.prepare("SELECT 1 FROM message_favorites WHERE message_id = ?").get("legacy-reply-second")
        && sent.some((frame) => frame.editId === removedBody.change?.editId && frame.messageId === "legacy-reply-second"));
    const tail = await edit("rollback", "legacy-reply-third", "legacy");
    check("rollback: rollback at a reply truncates its turn and leaves earlier turns and earlier messages",
      tail.ok && (await tail.json()).deleted === 1 && (await state("legacy")).turns.length === 2 && exists("legacy-user-third"));
    check("rollback: deleting the remaining half later drops the turn entirely",
      (await edit("delete", "legacy-user-second", "legacy")).ok && !exists("legacy-user-second")
        && (await state("legacy")).turns.map((turn) => turn.runId).join(",") === "legacy-run-first");
    const lostTail = await edit("rollback", "lost-64-cut", "legacy");
    check("rollback: rollback at a previously truncated legacy turn clears later turns and preserves summary and ledger",
      lostTail.ok && (await state("legacy")).turns.length === 0 && (await state("legacy")).summary === "older handover"
        && DB.sqlite.prepare("SELECT conversation_id FROM tasks WHERE id = ?").get("legacy-task-third").conversation_id === "legacy"
        && DB.sqlite.prepare("SELECT 1 FROM agent_runs WHERE id = ?").get("legacy-run-first") && exists("legacy-summary"));

    addMessage("ambiguous-user-one", 410, "user", "chat", "ambiguous-batch", "ambiguous");
    addMessage("ambiguous-user-two", 411, "user", "chat", "ambiguous-batch", "ambiguous");
    addMessage("ambiguous-reply", 413, "云端", "result", "ambiguous-batch", "ambiguous");
    addRun("ambiguous-run", "ambiguous-batch", "ambiguous");
    await savePeerSession(envRollback, { peer_id: CLOUD_ROLE_ID, turns: 1, seed: JSON.stringify({ version: 1, summary: "",
      turns: [legacyTurn("ambiguous")], processed: ["ambiguous-run"] }) }, "ambiguous");
    check("rollback: a non-unique legacy association is marked and refused", (await readChat("ambiguous")).messages.every((message) => message.contextLocked)
      && (await edit("delete", "ambiguous-user-one", "ambiguous")).status === 409 && exists("ambiguous-user-one"));

    addMessage("same-ts-a", 500, "user", "chat", null, "large");
    addMessage("same-ts-b", 500, "user", "chat", null, "large");
    for (let index = 0; index < 502; index++) addMessage(`tail-${index}`, 501 + index, "mesh-router", "notice", null, "large");
    addMessage("tail-active", 1200, "device", "result", "live-device", "large");
    addTask("live-device-task", "live-device", "large", "running", "device");
    const denied = await edit("rollback", "same-ts-b", "large");
    check("rollback: a protected batch in a later chunk rejects the whole rollback", denied.status === 409
      && (await denied.json()).error === "message_batch_busy" && exists("same-ts-b") && exists("tail-501"));
    DB.sqlite.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run("live-device-task");
    DB.sqlite.prepare("INSERT INTO mesh_migrations (name) VALUES (?)").run("d1keep-message-prune-in-progress");
    const collision = await edit("rollback", "same-ts-b", "large");
    check("rollback: an existing prune marker returns a conflict without partially deleting",
      collision.status === 409 && (await collision.json()).error === "message_edit_conflict" && exists("same-ts-b"));
    DB.sqlite.prepare("DELETE FROM mesh_migrations WHERE name = ?").run("d1keep-message-prune-in-progress");
    const large = await edit("rollback", "same-ts-b", "large");
    const largeBody = await large.json();
    check("rollback: rollback spans 500-row chunks, preserves same-ts earlier IDs and emits the exact range",
      large.ok && largeBody.deleted === 504 && exists("same-ts-a") && !exists("same-ts-b") && !exists("tail-501")
        && largeBody.change?.from.id === "same-ts-b" && largeBody.change.through.id === "tail-active" && exists("legacy-summary"));
    DB.sqlite.prepare("DELETE FROM peer_sessions WHERE peer_id = ?").run(CLOUD_ROLE_ID);
    check("rollback: the summary boundary remains in the conversation after the session seed is cleared",
      (await readChat()).summaryThrough?.id === "raw-cloud-69");
    const cleared = await callRollback("/api/messages/clear", { conversationId: "main" });
    check("rollback: clearing the conversation resets the persistent summary boundary",
      cleared.ok && (await readChat()).summaryThrough === null);
  } finally {
    globalThis.fetch = modelFetch;
    DB.sqlite.close();
  }
}

async function runForkPins() {
  console.log("== FORK: conversation snapshots ==");
  const DB = memoryD1();
  const prepareD1 = DB.prepare;
  DB.prepare = (sql) => {
    const statement = prepareD1(sql);
    return { ...statement.bind(), bind: statement.bind };
  };
  DB.batch = async (statements) => {
    DB.sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      DB.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      DB.sqlite.exec("ROLLBACK");
      throw error;
    }
  };
  const frames = [];
  const env = { DB, MESH_TOKEN: "FORK_TEST_TOKEN", ROOMS: {
    idFromName: (key) => key,
    get: () => ({ fetch: async (url, init) => {
      if (new URL(url).pathname === "/internal/broadcast") frames.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    } }),
  } };
  const ctx = { waitUntil: (promise) => promise?.catch?.(() => {}) };
  const call = (path, body, token = env.MESH_TOKEN) => worker.fetch(
    new Request(`https://mesh.test${path}`, { method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", "x-mesh-token": token }, ...(body ? { body: JSON.stringify(body) } : {}) }), env, ctx);
  const edit = (mode, messageId, conversationId, token) => call(`/api/messages/${mode}`, { messageId, conversationId }, token);
  const readChat = (id, suffix = "") => call(`/api/messages?conversation=${id}${suffix}`).then((response) => response.json());
  const base = Date.now() - 40 * 86400000;
  const sourceId = "fork-source";
  const allMessages = (id) => DB.sqlite.prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY ts, id").all(id);
  const conversationRow = (id) => DB.sqlite.prepare("SELECT * FROM conversations WHERE id = ?").get(id);
  const state = async (id) => JSON.parse((await getPeerSession(env, CLOUD_ROLE_ID, id))?.seed || "null");
  try {
    _resetInit();
    await ensureInit(env);
    const addConversation = DB.sqlite.prepare(`INSERT INTO conversations (id, title, pinned, archived, created_at, last_user_msg_at, last_at, context_summary_cursor)
      VALUES (?, ?, 1, 1, ?, ?, ?, ?)`);
    const addSource = (id, title, cursor = "") => addConversation.run(id, title, base, base, base, cursor);
    const cursor = (id, offset) => ({ id, ts: base + offset });
    addSource(sourceId, "现场调查", JSON.stringify(cursor("fork-boundary", 1)));
    addSource("fork-legacy", "旧会话");
    addSource("fork-ambiguous", "关联冲突");
    const longTitle = "分".repeat(79) + "🧪";
    addSource("fork-large", longTitle);
    const insert = DB.sqlite.prepare(`INSERT INTO messages (id, ts, sender, text, mentions, batch_id, hop, kind, client_id, conversation_id, quote_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const message = (id, offset, options = {}) => insert.run(id, base + offset, options.sender ?? "user", options.text ?? id,
      options.mentions ?? "[]", options.batch ?? null, options.hop ?? 0, options.kind ?? "chat", options.client ?? null,
      options.conversation ?? sourceId, options.quote ? JSON.stringify(options.quote) : null);
    const run = DB.sqlite.prepare(`INSERT INTO agent_runs (id, peer_id, batch_id, conversation_id, status, created, updated, pending_approval_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const saveState = (id, summary, turns = [], processed = []) => savePeerSession(env, { peer_id: CLOUD_ROLE_ID,
      tokens_used: 12345, last_prompt_tokens: 99999, last_prompt_at: base, turns: turns.length,
      seed: JSON.stringify({ version: 1, summary, turns, processed }), provider: "fork-provider" }, id);
    const quote = (id, offset, snippet = id) => ({ ...cursor(id, offset), sender: "user", conversationId: sourceId, snippet });
    message("fork-covered", 0);
    message("fork-boundary", 1, { sender: "mesh-router", kind: "notice" });
    message("fork-device", 1, { sender: "device", kind: "result", batch: "device-job", hop: 2, mentions: '["@device"]',
      quote: quote("gone-message", 0, "已保留的引用快照") });
    const approvalText = '待审记录\n{"mesh_approval":{"runId":"device-run","approvalId":"device-approval"}}';
    message("fork-approval", 2, { sender: "device", kind: "approval", batch: "device-job", text: approvalText });
    const turns = ["first", "second", "third"].map((label, index) => {
      const batchId = `fork-batch-${label}`;
      const runId = `fork-run-${label}`;
      const promptId = `fork-user-${label}`;
      const replyId = `fork-reply-${label}`;
      const offset = 3 + index * 2;
      message(promptId, offset, { batch: batchId, client: `client-${label}` });
      message(replyId, offset + 1, { sender: "云端", kind: "result", batch: batchId, quote: quote(promptId, offset) });
      run.run(runId, CLOUD_ROLE_ID, batchId, sourceId, "done", base, base, null);
      return { runId, user: `提问 ${label}`, assistant: `回复 ${label}`,
        ...(index === 1 ? {} : { batchId, userCursor: cursor(promptId, offset), replyCursor: cursor(replyId, offset + 1) }) };
    });
    await saveState(sourceId, "交接摘要", turns, ["summarized-run", ...turns.map((turn) => turn.runId)]);
    run.run("device-run", "device", "device-job", sourceId, "awaiting_approval", base, base, JSON.stringify({ approvalId: "device-approval" }));
    DB.sqlite.prepare(`INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, status, created, updated, conversation_id)
      VALUES ('device-task', 'device-job', 'device', 'exec', 'device', 'running', ?, ?, ?)`).run(base, base, sourceId);
    DB.sqlite.prepare("INSERT INTO message_favorites (message_id, saved_at) VALUES ('fork-user-first', ?)").run(base);

    const unauthorized = await edit("fork", "fork-user-first", sourceId, "invalid-token");
    const missing = await edit("fork", "fork-user-first", "main");
    const invalid = await edit("fork", "", sourceId);
    check("fork: authenticates, scopes the target to its conversation, and validates target IDs", unauthorized.status === 401 && missing.status === 404
      && invalid.status === 400, [unauthorized.status, missing.status, invalid.status]);
    const summarized = await edit("fork", "fork-boundary", sourceId);
    check("fork: denies a target at the persistent summary boundary with a Chinese reason", summarized.status === 409
      && (await summarized.json()).message === "已进入摘要，不能从此条分支");
    run.run("busy-fork", CLOUD_ROLE_ID, "busy-fork-batch", sourceId, "running", base, base, null);
    const busy = await edit("fork", "fork-user-first", sourceId);
    check("fork: rejects a live source cloud run", busy.status === 409 && (await busy.json()).error === "session_busy");
    DB.sqlite.prepare("DELETE FROM agent_runs WHERE id = 'busy-fork'").run();

    const nowBefore = Date.now();
    const sourceBefore = JSON.stringify([conversationRow(sourceId), allMessages(sourceId), await getPeerSession(env, CLOUD_ROLE_ID, sourceId)]);
    const fullResponse = await edit("fork", "fork-reply-second", sourceId);
    const full = await fullResponse.json();
    const fullId = full.conversation?.id || "missing-full-fork";
    const copied = allMessages(fullId);
    const originals = allMessages(sourceId).slice(0, 8);
    const byText = new Map(copied.map((row) => [row.text, row]));
    const fullState = await state(fullId);
    const session = await getPeerSession(env, CLOUD_ROLE_ID, fullId);
    check("fork: copies the inclusive record prefix with fresh IDs, null client IDs and preserved fields and order", fullResponse.ok && full.copied === 8
      && copied.length === originals.length && copied.every((row, index) => row.id.startsWith("msg_") && row.id !== originals[index].id
        && row.client_id === null && ["ts", "sender", "text", "mentions", "hop", "kind"].every((key) => row[key] === originals[index][key])), full);
    const cursorMatches = (mapped, row) => mapped?.id === row?.id && mapped?.ts === row?.ts;
    check("fork: retains the summary and full turns through a reply, including legacy turn remapping", fullState?.summary === "交接摘要"
      && fullState.turns.length === 2 && fullState.processed.join(",") === "fork-run-first,fork-run-second"
      && fullState.turns.every((turn, index) => {
        const label = index === 0 ? "first" : "second";
        const prompt = byText.get(`fork-user-${label}`);
        const reply = byText.get(`fork-reply-${label}`);
        return turn.user === turns[index].user && turn.assistant === turns[index].assistant
          && turn.batchId.startsWith("batch_") && turn.batchId !== originals.find((row) => row.text === prompt?.text)?.batch_id
          && turn.batchId === prompt?.batch_id && turn.batchId === reply?.batch_id
          && cursorMatches(turn.userCursor, prompt) && cursorMatches(turn.replyCursor, reply);
      }));
    check("fork: inherits the provider and starts with fresh usage and prompt counters", session?.turns === 2 && session.provider === "fork-provider"
      && session.tokens_used === 0 && session.last_prompt_tokens === 0 && session.last_prompt_at === 0);
    const fullChat = await readChat(fullId);
    const fullBoundary = JSON.parse(conversationRow(fullId)?.context_summary_cursor || "null");
    check("fork: remaps a persisted summary cursor and preserves same-timestamp boundary ordering", cursorMatches(fullBoundary, byText.get("fork-boundary"))
      && fullChat.summaryThrough?.id === fullBoundary?.id && (await edit("fork", byText.get("fork-boundary")?.id, fullId)).status === 409);
    const linkedQuote = fullChat.messages?.find((item) => item.text === "fork-reply-second")?.quote;
    const unlinkedQuote = fullChat.messages?.find((item) => item.text === "fork-device")?.quote;
    check("fork: locates internal quotes in the branch and preserves external snapshots without navigation", linkedQuote?.conversationId === fullId
      && linkedQuote?.id === byText.get("fork-user-second")?.id && linkedQuote.snippet === "fork-user-second"
      && unlinkedQuote?.snippet === "已保留的引用快照" && !unlinkedQuote.id && !unlinkedQuote.conversationId);
    const approvals = await call(`/api/agent-approvals?conversation=${fullId}`).then((response) => response.json());
    check("fork: permits active device work and leaves tasks, runs, approvals and favorites in the source",
      JSON.stringify([conversationRow(sourceId), allMessages(sourceId), await getPeerSession(env, CLOUD_ROLE_ID, sourceId)]) === sourceBefore
      && DB.sqlite.prepare("SELECT status FROM tasks WHERE id = 'device-task'").get().status === "running"
      && DB.sqlite.prepare("SELECT status FROM agent_runs WHERE id = 'device-run'").get().status === "awaiting_approval"
      && !DB.sqlite.prepare("SELECT 1 FROM tasks WHERE conversation_id = ?").get(fullId)
      && !DB.sqlite.prepare("SELECT 1 FROM agent_runs WHERE conversation_id = ?").get(fullId)
      && byText.get("fork-device")?.batch_id === null && byText.get(approvalText)?.batch_id === null
      && approvals.pending?.length === 0 && approvals.recent?.length === 0
      && DB.sqlite.prepare("SELECT message_id FROM message_favorites").all().map((row) => row.message_id).join(",") === "fork-user-first");
    const view = full.conversation;
    check("fork: starts unpinned and unarchived, uses fork time for all timestamps, and survives an idle sweep", view?.title === "现场调查 · 分支"
      && view.id.startsWith("conv_") && !view.pinned && !view.archived && view.createdAt >= nowBefore && view.createdAt <= Date.now()
      && view.lastUserMsgAt === view.createdAt && view.lastAt === view.createdAt
      && !(await sweepIdleConversations(DB, 30)).includes(fullId) && !!conversationRow(fullId));
    const listed = await call("/api/conversations").then((response) => response.json());
    check("fork: publishes the completed conversation in the active list and broadcasts its refresh frame",
      listed.conversations?.some((row) => row.id === fullId) && frames.filter((frame) => frame.type === "conversations").length === 1);

    const half = await edit("fork", "fork-user-second", sourceId).then((response) => response.json());
    const halfId = half.conversation?.id || "missing-half-fork";
    const halfState = await state(halfId);
    check("fork: a prompt branch contains the question without its future reply", half.copied === 7 && halfState?.turns.length === 2
      && halfState.turns[1].user === "提问 second" && halfState.turns[1].assistant === null && !halfState.turns[1].replyCursor
      && !allMessages(halfId).some((row) => row.text === "fork-reply-second"));
    const early = await edit("fork", "fork-device", sourceId).then((response) => response.json());
    const earlyState = await state(early.conversation?.id || "missing-early-fork");
    check("fork: a point before the first turn copies only the summary into the context", early.copied === 3 && earlyState?.summary === "交接摘要"
      && earlyState.turns.length === 0 && earlyState.processed.length === 0);
    const deleteReply = await edit("delete", byText.get("fork-reply-first")?.id, fullId);
    check("fork: deleting a copied reply updates only the matching half in the branch", deleteReply.ok
      && (await state(fullId))?.turns[0]?.assistant === null && (await state(fullId)).turns[0].user === "提问 first"
      && JSON.stringify([conversationRow(sourceId), allMessages(sourceId), await getPeerSession(env, CLOUD_ROLE_ID, sourceId)]) === sourceBefore);
    const roll = await edit("rollback", "fork-user-second", sourceId);
    check("fork: source rollback leaves the branch messages and context independent", roll.ok && (await state(sourceId))?.turns.length === 1
      && allMessages(fullId).some((row) => row.text === "fork-reply-second") && (await state(fullId))?.turns.length === 2);
    const rollBranch = await edit("rollback", byText.get("fork-reply-second")?.id, fullId);
    check("fork: rollback on a remapped batch stays local to that branch", rollBranch.ok && (await state(fullId))?.turns.length === 1
      && (await state(sourceId))?.turns[0]?.assistant === "回复 first" && (await state(halfId))?.turns.length === 2);

    message("legacy-notice", 1, { conversation: "fork-legacy", kind: "notice", sender: "mesh-router", text: "上下文轮换 · @云端 已生成交接摘要。" });
    message("legacy-target", 2, { conversation: "fork-legacy" });
    await saveState("fork-legacy", "旧摘要");
    const legacy = await edit("fork", "legacy-target", "fork-legacy").then((response) => response.json());
    const legacyId = legacy.conversation?.id || "missing-legacy-fork";
    check("fork: a legacy rotation notice supplies the copied boundary without storing a new cursor", conversationRow(legacyId)?.context_summary_cursor === ""
      && (await readChat(legacyId)).summaryThrough?.id === allMessages(legacyId)[0]?.id && (await state(legacyId))?.summary === "旧摘要");

    for (const [index, suffix] of ["user-a", "user-b", "reply"].entries()) {
      message(`ambiguous-${suffix}`, index, { conversation: "fork-ambiguous", batch: "ambiguous-fork-batch",
        ...(index === 2 ? { sender: "云端", kind: "result" } : {}) });
    }
    message("ambiguous-target", 3, { conversation: "fork-ambiguous" });
    await saveState("fork-ambiguous", "", [{ runId: "ambiguous-fork-run", batchId: "ambiguous-fork-batch", user: "提问", assistant: "回复" }]);
    const ambiguous = await edit("fork", "ambiguous-target", "fork-ambiguous");
    const ambiguousChat = await readChat("fork-ambiguous", "&limit=1");
    check("fork: marks and rejects non-unique context even when the ambiguous batch is outside the loaded page", ambiguous.status === 409
      && (await ambiguous.json()).message.includes("无法唯一确定") && ambiguousChat.messages?.[0]?.forkLocked === true);

    const chunkSizes = [];
    let beforeRead;
    let beforeCopy;
    const prepare = DB.prepare;
    DB.prepare = (sql) => {
      if (beforeRead && sql.startsWith("SELECT id, ts, quote_json FROM messages WHERE")) {
        const runBeforeRead = beforeRead;
        beforeRead = undefined;
        runBeforeRead();
      }
      const statement = prepare(sql);
      if (!sql.startsWith("INSERT INTO messages") || !sql.includes("FROM json_each(?) AS copy")) return statement;
      return { bind: (...args) => {
        chunkSizes.push(JSON.parse(args[0]).length);
        if (beforeCopy) {
          const runBeforeCopy = beforeCopy;
          beforeCopy = undefined;
          runBeforeCopy();
        }
        return statement.bind(...args);
      } };
    };
    for (let index = 0; index < 1002; index++) {
      const id = `large-${String(index).padStart(4, "0")}`;
      message(id, Math.floor(index / 2), { conversation: "fork-large",
        ...(index === 1001 ? { quote: { ...quote("large-0000", 0), conversationId: "fork-large" } } : {}) });
    }
    await saveState("fork-large", "");
    beforeRead = () => message("large-1000-new", 500, { conversation: "fork-large" });
    const large = await edit("fork", "large-1001", "fork-large").then((response) => response.json());
    const largeMessages = allMessages(large.conversation?.id || "missing-large-fork");
    check("fork: 1002 records use 500/500/2 inserts and exclude a new source row with the same timestamp", large.copied === 1002
      && chunkSizes.join(",") === "500,500,2" && largeMessages.length === 1002 && largeMessages.at(-1).text === "large-1001"
      && !largeMessages.some((row) => row.text === "large-1000-new") && JSON.parse(largeMessages.at(-1).quote_json)?.id === largeMessages[0].id);
    check("fork: truncates an appended title to 80 characters at a Unicode boundary", large.conversation?.title === longTitle);

    const counts = () => ["conversations", "messages", "peer_sessions"].map((table) => DB.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count).join(",");
    const before = counts();
    const frameCount = frames.length;
    beforeCopy = () => DB.sqlite.prepare("UPDATE peer_sessions SET seed = ? WHERE peer_id = ?")
      .run(JSON.stringify({ version: 1, summary: "并发更新", turns: [], processed: [] }), `conv:fork-large:${CLOUD_ROLE_ID}`);
    const conflict = await edit("fork", "large-1001", "fork-large");
    check("fork: a seed change at publish returns a retry conflict and leaves no branch rows or events", conflict.status === 409
      && (await conflict.json()).message.includes("重试") && counts() === before && frames.length === frameCount);
    await saveState("fork-large", "");
    DB.sqlite.exec(`CREATE TRIGGER fork_pin_fail_copy BEFORE INSERT ON messages
      WHEN NEW.conversation_id <> 'fork-large' AND NEW.text = 'large-0600'
      BEGIN SELECT RAISE(ABORT, 'injected fork copy failure'); END`);
    const failed = await edit("fork", "large-1001", "fork-large");
    check("fork: an insert failure in the second chunk rolls back the new conversation, messages and session", failed.status === 500
      && counts() === before && frames.length === frameCount);
  } finally {
    DB.sqlite.close();
  }
}

await runRollbackPins();
await runForkPins();
await runScopePins(check);
await runPageoptPins(check);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
