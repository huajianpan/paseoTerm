// test-bridge-adapter.mjs — standalone tests for the paseo-mesh BRIDGE mode
// (createBridgeCore), the shared fs_req/fs_res handler (bridge + local core),
// and the extracted helpers (makePaseo / parseBridgePeers / loadHostsMap).
// Everything runs against injected fakes: no network, no real daemon, and
// only fake connection strings ("test-conn-A"). Run: node test-bridge-adapter.mjs
import {
  createAdapterCore, createBridgeCore, makePaseo, parseBridgePeers, loadHostsMap,
  parseSshPeersConfig, shellQuote, buildSshCommand,
  uniqueRemoteName, createSshPeerCore,
  FILE_CHUNK_BYTES,
} from "./adapter/adapter.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("  ok -", name); }
  else { fail++; console.log("  FAIL -", name, extra === undefined ? "" : JSON.stringify(extra)); }
}
const tick = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
async function until(pred, timeoutMs = 6000, label = "") {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (pred()) return true; await new Promise((r) => setTimeout(r, 10)); }
  console.log("  (until timed out:", label + ")");
  return false;
}
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// ---------- fake paseo CLI (per-peer, injectable as paseoRun) ----------
// Simulates: run/wait/logs for dispatch; terminal create/send-keys/capture/
// kill with a tiny screen model. Typing a line + Enter "executes" it: echo
// commands print their text, other commands set the exit code to the
// configured value, and the exec done-marker echo expands %ERRORLEVEL%/$?
// to the last command's exit code, exactly like a real shell would.
function makeFakePaseo({ runBehavior = "ok", execExitCode = 0, waitBehavior = "ok", agentStatus = "idle", captureEmpty = false } = {}) {
  const calls = [];
  let screen = "";
  let lineBuf = "";
  let lastExit = 0;
  async function paseoRun(args, opts) {
    calls.push([...args]);
    const [a, b] = args;
    if (a === "run") {
      if (runBehavior === "fail") return { code: 1, out: "", err: "provider unavailable: no provider on this peer" };
      return { code: 0, out: JSON.stringify({ id: "agent-1" }), err: "" };
    }
    if (a === "wait") {
      if (waitBehavior === "hang") return new Promise(() => {}); // never resolves: the 2026-11-21 stall
      return { code: 0, out: "", err: "" };
    }
    if (a === "logs") return { code: 0, out: "REMOTE_AGENT_OK", err: "" };
    if (a === "ls") {
      if (agentStatus === "missing") return { code: 0, out: "[]", err: "" };
      return { code: 0, out: JSON.stringify([{ id: "agent-1", shortId: "agent-1", status: agentStatus }]), err: "" };
    }
    if (a === "terminal" && b === "create") return { code: 0, out: JSON.stringify({ id: "term-1" }), err: "" };
    if (a === "terminal" && b === "kill") return { code: 0, out: "", err: "" };
    if (a === "terminal" && b === "capture") return { code: 0, out: captureEmpty ? "" : screen, err: "" };
    if (a === "terminal" && b === "send-keys") {
      for (const k of args.slice(3)) {
        if (k === "Enter") {
          const line = lineBuf; lineBuf = "";
          screen += line + "\n";
          const mm = line.match(/echo __MESH_EXEC_DONE_(.+)_(\%ERRORLEVEL\%|\$\?)\s*$/);
          if (mm) {
            screen += `__MESH_EXEC_DONE_${mm[1]}_${lastExit}\n`;
          } else if (line.trim().startsWith("echo ")) {
            // Expand the home variables like a real shell would, so the
            // bridge's home-resolution probe gets an absolute path.
            screen += line.trim().slice(5).replaceAll("$HOME", "/home/fake").replaceAll("%USERPROFILE%", "C:\\Users\\fake") + "\n";
            lastExit = 0;
          } else if (line.trim()) {
            lastExit = execExitCode;
          }
        } else {
          lineBuf += k;
        }
      }
      return { code: 0, out: "", err: "" };
    }
    return { code: 0, out: "", err: "" };
  }
  return { paseoRun, calls, getScreen: () => screen };
}

// ---------- fake DaemonClient SDK (in-memory store) ----------
// Store key: `${cwd}\n${rel}` -> {bytes, modifiedAt, revision}.
function makeFakeSdk() {
  const store = new Map();
  const calls = [];
  let revCounter = 0;
  const key = (cwd, rel) => cwd + "\n" + rel;
  const sdk = {
    calls, store,
    seed(cwd, rel, bytes) {
      store.set(key(cwd, rel), { bytes: Buffer.from(bytes), modifiedAt: "2026-11-20T00:00:05.000Z", revision: "rev-seed" });
    },
    get(cwd, rel) { const v = store.get(key(cwd, rel)); return v ? v.bytes : null; },
    async listDirectory(cwd, pathArg) {
      calls.push(["listDirectory", cwd, pathArg]);
      const entries = [];
      for (const [k, v] of store) {
        const [c, rel] = k.split("\n");
        if (c !== cwd) continue;
        entries.push({ name: rel.split(/[\\/]/).pop(), path: rel, kind: "file", size: v.bytes.length, modifiedAt: v.modifiedAt });
      }
      return { path: cwd, entries };
    },
    async readFile(cwd, rel, requestId, maxBytes, timeout) {
      calls.push(["readFile", cwd, rel, requestId, maxBytes, timeout]);
      const v = store.get(key(cwd, rel));
      if (!v) throw new Error("file not found: " + rel);
      let bytes = v.bytes;
      if (Number.isInteger(maxBytes) && maxBytes > 0) bytes = bytes.subarray(0, maxBytes);
      return { bytes: new Uint8Array(bytes), mime: "application/octet-stream", size: v.bytes.length, path: rel, kind: "binary", modifiedAt: v.modifiedAt, revision: v.revision };
    },
    async writeFile(input) {
      calls.push(["writeFile", input]);
      const buf = Buffer.from(input.content, input.contentEncoding === "base64" ? "base64" : "utf8");
      revCounter++;
      const rec = { bytes: buf, modifiedAt: "2026-11-20T00:01:0" + revCounter + ".000Z", revision: "rev-" + revCounter };
      store.set(key(input.cwd, input.path), rec);
      return { status: "written", modifiedAt: rec.modifiedAt, size: buf.length, revision: rec.revision };
    },
    async uploadFileStream(input) {
      calls.push(["uploadFileStream", { fileName: input.fileName, size: input.size }]);
      const chunks = [];
      let size = 0;
      for (;;) {
        const chunk = await input.producer();
        if (!chunk) break;
        chunks.push(Buffer.from(chunk));
        size += chunk.length;
      }
      if (size !== input.size) throw new Error("stream size mismatch");
      const rel = input.fileName;
      store.set(key("/work", rel), { bytes: Buffer.concat(chunks), modifiedAt: "2026-11-20T00:02:00.000Z", revision: "rev-stream" });
      return { path: "/work/" + rel, size };
    },
    async createFileEntry(input) {
      calls.push(["createFileEntry", input]);
      const rel = !input.parentPath || input.parentPath === "." ? input.name : input.parentPath + "/" + input.name;
      if (input.kind === "file" && !store.has(key(input.cwd, rel))) {
        store.set(key(input.cwd, rel), { bytes: Buffer.alloc(0), modifiedAt: "2026-11-20T00:00:01.000Z", revision: "rev-0" });
      }
      return { cwd: input.cwd, parentPath: input.parentPath, path: rel, success: true, error: null, requestId: "r1" };
    },
    async deleteFileEntry(input) {
      calls.push(["deleteFileEntry", input]);
      store.delete(key(input.cwd, input.path));
      return { cwd: input.cwd, path: input.path, success: true, error: null, requestId: "r1" };
    },
    async renameFileEntry(input) {
      calls.push(["renameFileEntry", input]);
      const old = store.get(key(input.cwd, input.path));
      if (!old) return { cwd: input.cwd, path: input.path, renamedPath: null, success: false, error: "not found", requestId: "r1" };
      store.delete(key(input.cwd, input.path));
      const idx = Math.max(input.path.lastIndexOf("/"), input.path.lastIndexOf("\\"));
      const dir = idx >= 0 ? input.path.slice(0, idx + 1) : "";
      store.set(key(input.cwd, dir + input.name), old);
      return { cwd: input.cwd, path: input.path, renamedPath: dir + input.name, success: true, error: null, requestId: "r1" };
    },
    async duplicateFileEntry(input) {
      calls.push(["duplicateFileEntry", input]);
      const old = store.get(key(input.cwd, input.path));
      if (!old) return { cwd: input.cwd, path: input.path, duplicatedPath: null, success: false, error: "not found", requestId: "r1" };
      const dup = input.path + " copy";
      store.set(key(input.cwd, dup), { ...old });
      return { cwd: input.cwd, path: input.path, duplicatedPath: dup, success: true, error: null, requestId: "r1" };
    },
    async getDirectorySuggestions(options) {
      calls.push(["getDirectorySuggestions", options]);
      return { directories: ["/home/x/docs"], entries: [{ path: "/home/x/docs", kind: "directory" }], error: null, requestId: "r1" };
    },
    async close() { calls.push(["close"]); },
  };
  return sdk;
}

function makeBridge({ paseoFake, sdk, shellKind = "posix", cwd = "/", allowExec = true, execTimeoutMs = 5000, reconcileMs, reconcileGraceMs }) {
  const sent = [];
  const core = createBridgeCore({
    send: (o) => sent.push(o),
    config: {
      peerId: "srv_testpeer", connection: "test-conn-A", paseoBin: "paseo",
      cwd, shellKind, allowExec, execTimeoutMs, reconcileMs, reconcileGraceMs,
      paseoRun: paseoFake ? paseoFake.paseoRun : undefined,
      sdkFactory: sdk ? async () => sdk : undefined,
    },
  });
  return { core, sent };
}

console.log("== helpers: parseBridgePeers / loadHostsMap / makePaseo ==");
{
  check("parseBridgePeers trims, drops empties, dedups",
    JSON.stringify(parseBridgePeers(" srv_a, srv_b,,srv_a,  srv_c ")) === JSON.stringify(["srv_a", "srv_b", "srv_c"]),
    parseBridgePeers(" srv_a, srv_b,,srv_a,  srv_c "));
  check("parseBridgePeers empty/undefined -> []",
    parseBridgePeers("").length === 0 && parseBridgePeers(undefined).length === 0 && parseBridgePeers(null).length === 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-hosts-"));
  const hp = path.join(dir, "hosts.json");
  fs.writeFileSync(hp, JSON.stringify([
    { serverId: "srv_o8CtnstfictY", status: "online", lastOnlineAt: "2026-11-20T05:36:38.121Z", connection: "test-conn-A" },
    { serverId: "srv_iKia7rXG1fnD", status: "offline", lastOnlineAt: "2026-11-20T04:18:00.000Z", connection: "test-conn-B" },
  ]));
  const m = loadHostsMap(hp);
  check("loadHostsMap reads array form (2 entries)", m.size === 2, m.size);
  check("loadHostsMap carries status + connection per serverId",
    m.get("srv_o8CtnstfictY")?.status === "online" && m.get("srv_o8CtnstfictY")?.connection === "test-conn-A" &&
    m.get("srv_iKia7rXG1fnD")?.status === "offline");
  check("loadHostsMap missing file -> empty Map", loadHostsMap(path.join(dir, "nope.json")).size === 0);
  fs.writeFileSync(hp, "{not json");
  check("loadHostsMap invalid JSON -> empty Map", loadHostsMap(hp).size === 0);

  // makePaseo arg composition via a stub binary that echoes its argv.
  const stub = path.join(dir, "paseo-stub.sh");
  fs.writeFileSync(stub, "#!/bin/sh\nprintf '%s' \"$*\"\nprintf '\\n'\nexit 0\n");
  fs.chmodSync(stub, 0o755);
  const withHost = makePaseo({ paseoBin: stub, paseoHostUrl: "test-conn-A" });
  const r1 = await withHost(["run", "--json", "hello"]);
  check("makePaseo prepends --host <connection>", r1.code === 0 && r1.out.trim() === "--host test-conn-A run --json hello", r1.out);
  const noHost = makePaseo({ paseoBin: stub, paseoHostUrl: "" });
  const r2 = await noHost(["run", "--json"]);
  check("makePaseo without host passes args verbatim", r2.code === 0 && r2.out.trim() === "run --json", r2.out);
}

console.log("== bridge dispatch ==");
{
  const fake = makeFakePaseo();
  const { core, sent } = makeBridge({ paseoFake: fake, sdk: makeFakeSdk() });
  await core.handleMessage({ type: "dispatch", taskId: "t1", prompt: "do the thing" });
  const res = sent.find((m) => m.type === "result" && m.taskId === "t1");
  check("dispatch: status running sent first", sent[0]?.type === "status" && sent[0]?.status === "running", sent[0]);
  check("dispatch: result done containing agent output", res?.status === "done" && (res?.result || "").includes("REMOTE_AGENT_OK"), res);
  check("dispatch: paseo called run -> wait -> logs in order",
    JSON.stringify(fake.calls.map((c) => c[0])) === JSON.stringify(["run", "wait", "logs"]), fake.calls);
  check("dispatch: run args carry --json --no-wait + prompt",
    fake.calls[0].includes("--json") && fake.calls[0].includes("--no-wait") && fake.calls[0].includes("do the thing"), fake.calls[0]);
  check("dispatch: run args carry --cwd <peer cwd> (remote daemon workspace)",
    fake.calls[0].includes("--cwd") && fake.calls[0][fake.calls[0].indexOf("--cwd") + 1] === "/", fake.calls[0]);
  core.shutdown();
}
{
  const fake = makeFakePaseo({ runBehavior: "fail" });
  const { core, sent } = makeBridge({ paseoFake: fake, sdk: makeFakeSdk() });
  await core.handleMessage({ type: "dispatch", taskId: "t2", prompt: "hi", provider: "claude" });
  const res = sent.find((m) => m.type === "result" && m.taskId === "t2");
  check("dispatch provider failure: result failed with paseo error text, no hang",
    res?.status === "failed" && (res?.error || "").includes("provider unavailable"), res);
  core.shutdown();
}

console.log("== bridge exec ==");
{
  const fake = makeFakePaseo();
  const { core, sent } = makeBridge({ paseoFake: fake, sdk: makeFakeSdk(), allowExec: false });
  await core.handleMessage({ type: "exec", taskId: "e0", command: "echo hi" });
  const res = sent.find((m) => m.type === "result" && m.taskId === "e0");
  check("exec gate off: failed with ALLOW_EXEC wording",
    res?.status === "failed" && (res?.error || "").includes("ALLOW_EXEC is not 1"), res);
  check("exec gate off: no terminal was created", !fake.calls.some((c) => c[0] === "terminal"), fake.calls);
  core.shutdown();
}
{
  const fake = makeFakePaseo();
  const { core, sent } = makeBridge({ paseoFake: fake, sdk: makeFakeSdk(), shellKind: "posix", cwd: "/" });
  await core.handleMessage({ type: "exec", taskId: "e1", command: "echo HELLO_FROM_REMOTE" });
  const res = sent.find((m) => m.type === "result" && m.taskId === "e1");
  check("exec posix: result done", res?.status === "done", res);
  check("exec posix: output contains the command output", (res?.result || "").includes("HELLO_FROM_REMOTE"), res?.result);
  check("exec posix: marker machinery not leaked into output", !(res?.result || "").includes("__MESH_EXEC_DONE"), res?.result);
  check("exec posix: command echo line cleaned from output", (res?.result || "").trim() === "HELLO_FROM_REMOTE", res?.result);
  check("exec posix: terminal created at peer cwd + killed afterwards",
    fake.calls.some((c) => c[0] === "terminal" && c[1] === "create" && c.includes("--cwd") && c.includes("/")) &&
    fake.calls.some((c) => c[0] === "terminal" && c[1] === "kill"), fake.calls);
  core.shutdown();
}
{
  const fake = makeFakePaseo({ execExitCode: 3 });
  const { core, sent } = makeBridge({ paseoFake: fake, sdk: makeFakeSdk(), shellKind: "win", cwd: "E:\\ubuntu\\app" });
  await core.handleMessage({ type: "exec", taskId: "e2", command: "failingcmd" });
  const res = sent.find((m) => m.type === "result" && m.taskId === "e2");
  check("exec win: non-zero %ERRORLEVEL% -> failed 'exit code 3'",
    res?.status === "failed" && res?.error === "exit code 3", res);
  const keysCall = fake.calls.find((c) => c[0] === "terminal" && c[1] === "send-keys");
  check("exec win: marker command used %ERRORLEVEL%",
    !!keysCall && keysCall.some((a) => String(a).includes("%ERRORLEVEL%")), keysCall);
  core.shutdown();
}

console.log("== bridge web terminal ==");
{
  const fake = makeFakePaseo();
  const { core, sent } = makeBridge({ paseoFake: fake, sdk: makeFakeSdk(), allowExec: false });
  await core.handleMessage({ type: "term_open", sessionId: "tw0" });
  check("term gate off: term_error with ALLOW_EXEC wording",
    sent.some((m) => m.type === "term_error" && m.sessionId === "tw0" && m.error.includes("ALLOW_EXEC is not 1")), sent);
  core.shutdown();
}
{
  const fake = makeFakePaseo();
  const { core, sent } = makeBridge({ paseoFake: fake, sdk: makeFakeSdk(), allowExec: true });
  await core.handleMessage({ type: "term_open", sessionId: "tw1" });
  check("term: term_opened after remote terminal create",
    sent.some((m) => m.type === "term_opened" && m.sessionId === "tw1"), sent);
  await core.handleMessage({ type: "term_input", sessionId: "tw1", data: "echo HELLO_TERM\n" });
  const got = await until(
    () => sent.some((m) => m.type === "term_output" && m.sessionId === "tw1" && m.data.includes("HELLO_TERM")),
    5000, "term delta");
  check("term: screen growth after input arrives as term_output delta", got,
    sent.filter((m) => m.type === "term_output"));
  await core.handleMessage({ type: "term_close", sessionId: "tw1" });
  check("term: close kills the remote terminal",
    fake.calls.some((c) => c[0] === "terminal" && c[1] === "kill"), fake.calls);
  core.shutdown();
}

console.log("== bridge files: receiver via SDK streaming ==");
{
  const sdk = makeFakeSdk();
  const { core, sent } = makeBridge({ paseoFake: makeFakePaseo(), sdk, cwd: "/work" });
  const data = crypto.randomBytes(300000); // 2 chunks
  const chunks = [data.subarray(0, FILE_CHUNK_BYTES), data.subarray(FILE_CHUNK_BYTES)];
  await core.handleMessage({ type: "file_begin", transferId: "tr1", name: "up.bin", size: data.length });
  check("receiver: file_ready on begin", sent.some((m) => m.type === "file_ready" && m.transferId === "tr1"), sent);
  await core.handleMessage({ type: "file_chunk", transferId: "tr1", seq: 0, data: chunks[0].toString("base64") });
  await core.handleMessage({ type: "file_chunk", transferId: "tr1", seq: 1, data: chunks[1].toString("base64") });
  const acks = sent.filter((m) => m.type === "file_ack" && m.transferId === "tr1");
  check("receiver: cumulative acks seq 0 then 1 with byte counts",
    acks.length === 2 && acks[0].seq === 0 && acks[0].bytes === chunks[0].length &&
    acks[1].seq === 1 && acks[1].bytes === data.length, acks);
  await core.handleMessage({ type: "file_end", transferId: "tr1", sha256: sha256(data) });
  check("receiver: file_done after verified end", sent.some((m) => m.type === "file_done" && m.transferId === "tr1"), sent);
  const stored = sdk.get("/work", "up.bin");
  check("receiver: SDK store holds the exact bytes (base64 write verified)",
    !!stored && stored.equals(data), stored && stored.length);
  check("receiver: streamed upload path used, no buffered writeFile call",
    sdk.calls.some((c) => c[0] === "uploadFileStream") && !sdk.calls.some((c) => c[0] === "writeFile"), sdk.calls.map((c) => c[0]));
  check("receiver: streamed temp entry atomically renamed to final path",
    sdk.calls.some((c) => c[0] === "renameFileEntry" && c[1].path.includes(".meshpart-") && c[1].name === "up.bin"), sdk.calls.filter((c) => c[0] === "renameFileEntry"));
  core.shutdown();
}
{
  // Out-of-order delivery: seq 1 first must buffer silently; seq 0 completes the ack.
  const sdk = makeFakeSdk();
  const { core, sent } = makeBridge({ paseoFake: makeFakePaseo(), sdk, cwd: "/work" });
  const data = crypto.randomBytes(300000);
  const chunks = [data.subarray(0, FILE_CHUNK_BYTES), data.subarray(FILE_CHUNK_BYTES)];
  await core.handleMessage({ type: "file_begin", transferId: "tr2", name: "ooo.bin", size: data.length });
  await core.handleMessage({ type: "file_chunk", transferId: "tr2", seq: 1, data: chunks[1].toString("base64") });
  check("receiver: out-of-order chunk buffered without ack",
    !sent.some((m) => m.type === "file_ack" && m.transferId === "tr2"), sent);
  await core.handleMessage({ type: "file_chunk", transferId: "tr2", seq: 0, data: chunks[0].toString("base64") });
  const ack = sent.find((m) => m.type === "file_ack" && m.transferId === "tr2");
  check("receiver: gap fill acks cumulatively (seq 1, all bytes)", ack?.seq === 1 && ack?.bytes === data.length, ack);
  await core.handleMessage({ type: "file_end", transferId: "tr2", sha256: sha256(data) });
  const stored = sdk.get("/work", "ooo.bin");
  check("receiver: out-of-order file reassembled byte-identical", !!stored && stored.equals(data));
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  const { core, sent } = makeBridge({ paseoFake: makeFakePaseo(), sdk, cwd: "/work" });
  const data = Buffer.from("small payload");
  await core.handleMessage({ type: "file_begin", transferId: "tr3", name: "bad.bin", size: data.length });
  await core.handleMessage({ type: "file_chunk", transferId: "tr3", seq: 0, data: data.toString("base64") });
  await core.handleMessage({ type: "file_end", transferId: "tr3", sha256: "0".repeat(64) });
  check("receiver: sha256 mismatch -> file_error",
    sent.some((m) => m.type === "file_error" && m.transferId === "tr3" && m.error.includes("sha256")), sent);
  check("receiver: sha256 mismatch -> nothing persisted", sdk.get("/work", "bad.bin") === null);
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  const { core, sent } = makeBridge({ paseoFake: makeFakePaseo(), sdk, cwd: "/work" });
  await core.handleMessage({ type: "file_begin", transferId: "tr4", name: "../evil.bin", size: 3 });
  check("receiver: '..' path rejected with file_error",
    sent.some((m) => m.type === "file_error" && m.transferId === "tr4"), sent);
  core.shutdown();
}

console.log("== bridge files: sender via SDK (ack window) ==");
{
  const sdk = makeFakeSdk();
  const payload = crypto.randomBytes(1200000); // 7 chunks — exercises the window
  sdk.seed("/work", "note.bin", payload);
  const { core, sent } = makeBridge({ paseoFake: makeFakePaseo(), sdk, cwd: "/work" });
  await core.handleMessage({ type: "file_pull", transferId: "tr5", path: "note.bin" });
  const meta = sent.find((m) => m.type === "file_meta" && m.transferId === "tr5");
  check("sender: file_pull -> file_meta with correct size + name",
    meta?.size === payload.length && meta?.name === "note.bin", meta);
  await core.handleMessage({ type: "file_start", transferId: "tr5", targets: ["browser"] });
  const chunkCount = () => sent.filter((m) => m.type === "file_chunk" && m.transferId === "tr5").length;
  check("sender: first window of 4 chunks flows without acks", await until(() => chunkCount() === 4, 3000, "window"), chunkCount());
  await new Promise((r) => setTimeout(r, 200));
  check("sender: 5th chunk gated until the target acks (window = 4)", chunkCount() === 4, chunkCount());
  await core.handleMessage({ type: "file_ack", transferId: "tr5", peerId: "browser", seq: 3, bytes: 4 * FILE_CHUNK_BYTES });
  const ended = await until(() => sent.some((m) => m.type === "file_end" && m.transferId === "tr5"), 4000, "file_end");
  check("sender: remaining chunks + file_end after ack", ended, chunkCount());
  const chunks = sent.filter((m) => m.type === "file_chunk" && m.transferId === "tr5").sort((a, b) => a.seq - b.seq);
  const assembled = Buffer.concat(chunks.map((c) => Buffer.from(c.data, "base64")));
  check("sender: chunks arrive in order and assemble byte-identical",
    chunks.every((c, i) => c.seq === i) && assembled.equals(payload), chunks.map((c) => c.seq));
  const end = sent.find((m) => m.type === "file_end" && m.transferId === "tr5");
  check("sender: file_end sha256 matches the source", end?.sha256 === sha256(payload), end);
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  const { core, sent } = makeBridge({ paseoFake: makeFakePaseo(), sdk, cwd: "/work" });
  await core.handleMessage({ type: "file_pull", transferId: "tr6", path: "missing.bin" });
  check("sender: pull of a missing file -> file_error",
    sent.some((m) => m.type === "file_error" && m.transferId === "tr6"), sent);
  await core.handleMessage({ type: "file_pull", transferId: "tr7", path: "../secret.bin" });
  check("sender: pull of a '..' path -> file_error",
    sent.some((m) => m.type === "file_error" && m.transferId === "tr7"), sent);
  core.shutdown();
}

console.log("== bridge fs_req/fs_res ==");
function makeFsBridge(shellKind, sdk, cwd) {
  return makeBridge({ paseoFake: makeFakePaseo(), sdk, shellKind, cwd: cwd || (shellKind === "win" ? "E:\\ubuntu\\app" : "/") });
}
async function fsReq(core, sent, msg) {
  const before = sent.length;
  await core.handleMessage({ type: "fs_req", ...msg });
  return sent.slice(before).find((m) => m.type === "fs_res" && m.reqId === msg.reqId);
}
{
  const sdk = makeFakeSdk();
  sdk.seed("/home/x", "f.txt", Buffer.from("hello fs"));
  sdk.seed("/home/x", "g.txt", Buffer.from("second"));
  const { core, sent } = makeFsBridge("posix", sdk);
  const res = await fsReq(core, sent, { reqId: "f1", op: "list", path: "/home/x" });
  check("fs list (posix): ok + entries passed through",
    res?.ok === true && Array.isArray(res.entries) && res.entries.length === 2 &&
    res.entries.some((e) => e.name === "f.txt"), res);
  check("fs list (posix): SDK called listDirectory(abs, '.')",
    sdk.calls.some((c) => c[0] === "listDirectory" && c[1] === "/home/x" && c[2] === "."), sdk.calls);
  check("fs list: fs_res carries no forPeer (the send wrapper stamps it)",
    res && !("forPeer" in res), res && Object.keys(res));
  core.shutdown();
}
{
  // Regression (path unification): the real daemon echoes back the RELATIVE
  // path it was handed ("." / ".paseo"), which the old code propagated as
  // the canonical path — previews then resolved against the daemon default
  // workspace (ENOENT /home/hatch/config.json, H:\works\data\.omc).
  const sdk = makeFakeSdk();
  sdk.seed("/home/x/.paseo", "config.json", Buffer.from("{}"));
  const origList = sdk.listDirectory.bind(sdk);
  sdk.listDirectory = async (cwd, p) => { const r = await origList(cwd, p); return { path: ".paseo", entries: r.entries }; };
  const { core, sent } = makeFsBridge("posix", sdk);
  const res = await fsReq(core, sent, { reqId: "f1b", op: "list", path: "/home/x/.paseo" });
  check("fs list: relative daemon echo is NOT propagated — requested absolute path returned",
    res?.ok === true && res.path === "/home/x/.paseo", res);
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  sdk.seed("E:\\ubuntu\\app\\dir", "f.txt", Buffer.from("win file"));
  const { core, sent } = makeFsBridge("win", sdk);
  const res = await fsReq(core, sent, { reqId: "f2", op: "list", path: "E:\\ubuntu\\app\\dir" });
  check("fs list (win): ok + entries", res?.ok === true && res.entries?.some((e) => e.name === "f.txt"), res);
  check("fs list (win): SDK cwd is the absolute win dir verbatim",
    sdk.calls.some((c) => c[0] === "listDirectory" && c[1] === "E:\\ubuntu\\app\\dir" && c[2] === "."), sdk.calls);
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  sdk.seed("/home/x", "f.txt", Buffer.from("hello fs"));
  const { core, sent } = makeFsBridge("posix", sdk);
  const res = await fsReq(core, sent, { reqId: "f3", op: "read", path: "/home/x/f.txt" });
  check("fs read (posix): ok + base64 content + revision + size, not truncated",
    res?.ok === true && Buffer.from(res.contentB64 || "", "base64").toString() === "hello fs" &&
    res.revision === "rev-seed" && res.size === 8 && res.truncated === false, res);
  const rc = sdk.calls.find((c) => c[0] === "readFile");
  check("fs read (posix): split (cwd=parent, rel=base) + spec'd maxBytes/timeout args",
    rc?.[1] === "/home/x" && rc?.[2] === "f.txt" && rc?.[3] === undefined && rc?.[4] === 1048576 && rc?.[5] === 30000, rc);
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  sdk.seed("E:\\ubuntu\\app\\dir", "f.txt", Buffer.from("win file"));
  const { core, sent } = makeFsBridge("win", sdk);
  const res = await fsReq(core, sent, { reqId: "f4", op: "read", path: "E:\\ubuntu\\app\\dir\\f.txt" });
  const rc = sdk.calls.find((c) => c[0] === "readFile");
  check("fs read (win): split (cwd='E:\\ubuntu\\app\\dir', rel='f.txt')",
    res?.ok === true && rc?.[1] === "E:\\ubuntu\\app\\dir" && rc?.[2] === "f.txt", rc);
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  sdk.seed("/home/x", "f.txt", Buffer.from("old"));
  const { core, sent } = makeFsBridge("posix", sdk);
  const res = await fsReq(core, sent, { reqId: "f5", op: "write", path: "/home/x/f.txt", content: "new text" });
  const wc = sdk.calls.find((c) => c[0] === "writeFile");
  check("fs write existing: ok + new revision returned", res?.ok === true && typeof res.revision === "string" && res.revision.startsWith("rev-"), res);
  check("fs write existing: probed revision passed through to writeFile",
    wc?.[1].expectedRevision === "rev-seed" && wc?.[1].expectedModifiedAt === "2026-11-20T00:00:05.000Z", wc?.[1]);
  check("fs write existing: utf8 input sent as base64 with base64 encoding",
    wc?.[1].contentEncoding === "base64" && Buffer.from(wc[1].content, "base64").toString() === "new text", wc?.[1]);
  check("fs write existing: bytes landed in the store", sdk.get("/home/x", "f.txt")?.toString() === "new text");
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  const { core, sent } = makeFsBridge("posix", sdk);
  const content = Buffer.from("brand new file");
  const res = await fsReq(core, sent, { reqId: "f6", op: "write", path: "/home/x/new.txt", contentB64: content.toString("base64") });
  const ci = sdk.calls.findIndex((c) => c[0] === "createFileEntry");
  const wi = sdk.calls.findIndex((c) => c[0] === "writeFile");
  check("fs write missing: ok", res?.ok === true, res);
  check("fs write missing: createFileEntry (cwd=parent, parentPath='.', name=base) ran before writeFile",
    ci >= 0 && wi > ci && sdk.calls[ci][1].cwd === "/home/x" && sdk.calls[ci][1].parentPath === "." &&
    sdk.calls[ci][1].name === "new.txt" && sdk.calls[ci][1].kind === "file", sdk.calls.map((c) => c[0]));
  check("fs write missing: bytes landed in the store", sdk.get("/home/x", "new.txt")?.equals(content) === true);
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  sdk.seed("/home/x", "f.txt", Buffer.from("old"));
  const { core, sent } = makeFsBridge("posix", sdk);
  const res = await fsReq(core, sent, {
    reqId: "f7", op: "write", path: "/home/x/f.txt", content: "pinned",
    expectedModifiedAt: "2026-01-01T00:00:00.000Z", expectedRevision: "rev-pinned",
  });
  const wc = sdk.calls.find((c) => c[0] === "writeFile");
  check("fs write pinned version: msg's expected* used verbatim (no probe values)",
    res?.ok === true && wc?.[1].expectedModifiedAt === "2026-01-01T00:00:00.000Z" && wc?.[1].expectedRevision === "rev-pinned", wc?.[1]);
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  sdk.seed("/home/x", "f.txt", Buffer.from("x"));
  sdk.seed("E:\\ubuntu\\app\\dir", "f.txt", Buffer.from("x"));
  const posix = makeFsBridge("posix", sdk);
  const c1 = await fsReq(posix.core, posix.sent, { reqId: "f8", op: "create", parentPath: "/home/x", name: "newdir", kind: "directory" });
  const cc = sdk.calls.find((c) => c[0] === "createFileEntry");
  check("fs create (posix): createFileEntry({cwd: parentPath, parentPath: '.', name, kind}) + joined path",
    c1?.ok === true && c1.path === "/home/x/newdir" &&
    cc?.[1].cwd === "/home/x" && cc?.[1].parentPath === "." && cc?.[1].name === "newdir" && cc?.[1].kind === "directory", { c1, cc });
  const d1 = await fsReq(posix.core, posix.sent, { reqId: "f9", op: "delete", path: "/home/x/f.txt" });
  const dc = sdk.calls.find((c) => c[0] === "deleteFileEntry");
  check("fs delete (posix): deleteFileEntry split (parent, base)",
    d1?.ok === true && dc?.[1].cwd === "/home/x" && dc?.[1].path === "f.txt", dc);
  const r1 = await fsReq(posix.core, posix.sent, { reqId: "f10", op: "rename", path: "/home/x/g.txt", name: "h.txt" });
  check("fs rename (posix): missing source surfaces the daemon payload error",
    r1?.ok === false && (r1?.error || "").includes("not found"), r1);
  sdk.seed("/home/x", "g.txt", Buffer.from("g"));
  const r2 = await fsReq(posix.core, posix.sent, { reqId: "f11", op: "rename", path: "/home/x/g.txt", name: "h.txt" });
  const rc = sdk.calls.filter((c) => c[0] === "renameFileEntry").pop();
  check("fs rename (posix): renameFileEntry split + joined new absolute path",
    r2?.ok === true && r2.path === "/home/x/h.txt" && rc?.[1].cwd === "/home/x" && rc?.[1].path === "g.txt" && rc?.[1].name === "h.txt", { r2, rc });
  const du = await fsReq(posix.core, posix.sent, { reqId: "f12", op: "duplicate", path: "/home/x/h.txt" });
  const duc = sdk.calls.find((c) => c[0] === "duplicateFileEntry");
  check("fs duplicate (posix): SDK payload passed through (duplicatedPath)",
    du?.ok === true && du.duplicatedPath === "h.txt copy" && duc?.[1].cwd === "/home/x" && duc?.[1].path === "h.txt", { du, duc });
  posix.core.shutdown();

  const win = makeFsBridge("win", sdk);
  const wc1 = await fsReq(win.core, win.sent, { reqId: "f13", op: "create", parentPath: "E:\\ubuntu\\app", name: "n.txt", kind: "file" });
  check("fs create (win): joined path uses backslashes", wc1?.ok === true && wc1.path === "E:\\ubuntu\\app\\n.txt", wc1);
  const wd = await fsReq(win.core, win.sent, { reqId: "f14", op: "delete", path: "E:\\ubuntu\\app\\dir\\f.txt" });
  const wdc = sdk.calls.filter((c) => c[0] === "deleteFileEntry").pop();
  check("fs delete (win): split (cwd='E:\\ubuntu\\app\\dir', path='f.txt')",
    wd?.ok === true && wdc?.[1].cwd === "E:\\ubuntu\\app\\dir" && wdc?.[1].path === "f.txt", wdc);
  const wr = await fsReq(win.core, win.sent, { reqId: "f15", op: "rename", path: "E:\\ubuntu\\app\\dir\\f.txt", name: "g.txt" });
  check("fs rename (win): file was deleted above -> error; recreate then rename joins with backslash",
    wr?.ok === false, wr);
  sdk.seed("E:\\ubuntu\\app\\dir", "f.txt", Buffer.from("x"));
  const wr2 = await fsReq(win.core, win.sent, { reqId: "f16", op: "rename", path: "E:\\ubuntu\\app\\dir\\f.txt", name: "g.txt" });
  check("fs rename (win): joined new path uses backslashes",
    wr2?.ok === true && wr2.path === "E:\\ubuntu\\app\\dir\\g.txt", wr2);
  win.core.shutdown();
}
{
  const sdk = makeFakeSdk();
  const { core, sent } = makeFsBridge("posix", sdk);
  const res = await fsReq(core, sent, { reqId: "f17", op: "suggest", path: "/home/x/do" });
  const sc = sdk.calls.find((c) => c[0] === "getDirectorySuggestions");
  check("fs suggest: ok + suggestions payload returned",
    res?.ok === true && Array.isArray(res.suggestions?.directories) && res.suggestions.directories.includes("/home/x/docs"), res);
  check("fs suggest: partial path passed as the d.ts query",
    sc?.[1].query === "/home/x/do", sc);
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  sdk.listDirectory = async () => { throw new Error("EPERM: operation not permitted"); };
  const { core, sent } = makeFsBridge("posix", sdk);
  const res = await fsReq(core, sent, { reqId: "f18", op: "list", path: "/protected" });
  check("fs error: SDK throw -> fs_res ok:false with the daemon error text",
    res?.ok === false && (res?.error || "").includes("EPERM"), res);
  const bad1 = await fsReq(core, sent, { reqId: "f19", op: "read", path: "" });
  check("fs validation: empty path -> ok:false", bad1?.ok === false, bad1);
  const bad2 = await fsReq(core, sent, { reqId: "f20", op: "read", path: "/home/x/a\0b" });
  check("fs validation: NUL in path -> ok:false", bad2?.ok === false, bad2);
  const bad3 = await fsReq(core, sent, { reqId: "f21", op: "nope", path: "/home/x" });
  check("fs validation: unknown op -> ok:false", bad3?.ok === false && (bad3?.error || "").includes("unknown fs op"), bad3);
  core.shutdown();
}
{
  const sdk = makeFakeSdk();
  sdk.seed("/home/x", "passwd", Buffer.from([0, 65, 255]));
  sdk.readFile = async () => { throw new Error("file is binary or too large to read inline"); };
  const { core, sent } = makeFsBridge("posix", sdk);
  const res = await fsReq(core, sent, { reqId: "f18b", op: "read", path: "/home/x/passwd" });
  check("fs binary read: preserve content classification and actual size for the page",
    res?.ok === false && res.code === "file_binary" && res.size === 3 && res.maxBytes === 1048576);
  core.shutdown();
}

console.log("== local core fs_req (shared handler, lazy SDK) ==");
{
  const sdk = makeFakeSdk();
  sdk.seed("/home/x", "f.txt", Buffer.from("local hello"));
  let constructed = 0;
  const sent = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-local-fs-"));
  const core = createAdapterCore({
    send: (o) => sent.push(o),
    config: { allowExec: false, filesDir: dir, sdkFactory: async () => { constructed++; return sdk; } },
  });
  check("local fs: SDK client not constructed at core creation (lazy)", constructed === 0, constructed);
  await core.handleMessage({ type: "term_open", sessionId: "lz1" }); // non-fs traffic
  check("local fs: non-fs traffic still constructs no SDK client", constructed === 0, constructed);
  check("local fs: gated term_open still answered (term_error)",
    sent.some((m) => m.type === "term_error" && m.sessionId === "lz1"), sent);

  await core.handleMessage({ type: "fs_req", reqId: "L1", op: "list", path: "/home/x" });
  const l1 = sent.find((m) => m.type === "fs_res" && m.reqId === "L1");
  check("local fs list: ok + entries, SDK constructed exactly once",
    l1?.ok === true && l1.entries?.some((e) => e.name === "f.txt") && constructed === 1, { l1, constructed });
  check("local fs list: split listDirectory('/home/x', '.')",
    sdk.calls.some((c) => c[0] === "listDirectory" && c[1] === "/home/x" && c[2] === "."), sdk.calls);
  check("local fs: fs_res has no forPeer (DO attributes by socket route)",
    l1 && !("forPeer" in l1), l1 && Object.keys(l1));

  await core.handleMessage({ type: "fs_req", reqId: "L2", op: "read", path: "/home/x/f.txt" });
  const l2 = sent.find((m) => m.type === "fs_res" && m.reqId === "L2");
  const rc = sdk.calls.filter((c) => c[0] === "readFile").pop();
  check("local fs read: ok + content + probed split (parent, base), client cached",
    l2?.ok === true && Buffer.from(l2.contentB64 || "", "base64").toString() === "local hello" &&
    rc?.[1] === "/home/x" && rc?.[2] === "f.txt" && constructed === 1, { l2, rc, constructed });

  await core.handleMessage({ type: "fs_req", reqId: "L3", op: "write", path: "/home/x/f.txt", content: "local write" });
  const l3 = sent.find((m) => m.type === "fs_res" && m.reqId === "L3");
  const wc = sdk.calls.find((c) => c[0] === "writeFile");
  check("local fs write: ok + probed revision passed through, bytes landed",
    l3?.ok === true && wc?.[1].expectedRevision === "rev-seed" && sdk.get("/home/x", "f.txt")?.toString() === "local write", { l3, wc });

  core.shutdown();
  check("local fs: shutdown closes the SDK client", sdk.calls.some((c) => c[0] === "close"), sdk.calls.map((c) => c[0]));
}

console.log("== bridge web terminal — SDK streaming ==");
function makeTermSdk() {
  const sdk = makeFakeSdk();
  const t = { receive: null, alive: true, inputs: [], created: [], killed: [], captureThrows: false, released: false };
  sdk.createTerminal = async (cwd, name, reqId, opts) => {
    const id = "ft-" + (t.created.length + 1);
    t.created.push({ id, cwd, name, opts });
    return { terminal: { id, cwd } };
  };
  sdk.observeTerminal = (id, receive, opts) => {
    t.receive = receive;
    return { ready: Promise.resolve({}), release: async () => { t.released = true; } };
  };
  sdk.sendTerminalInput = (id, msg) => {
    t.inputs.push(msg);
    if (msg.type === "input" && String(msg.data).includes("echo STREAM_OK")) {
      setTimeout(() => { if (t.receive) t.receive({ type: "output", data: new TextEncoder().encode("STREAM_OK\r\n") }); }, 5);
    }
  };
  sdk.captureTerminal = async (id, opts) => {
    if (t.captureThrows) throw new Error("capture boom");
    // The home-probe marker line lets the bridge's background home
    // resolution succeed against this fake (posix $HOME expansion).
    return { lines: t.alive ? ["__MESH_HOME__/home/fake", "$ prompt"] : [] };
  };
  sdk.killTerminal = async (id) => { t.killed.push(id); return {}; };
  sdk.__t = t;
  return sdk;
}
function makeStreamBridge(sdk, sdkFactory, extraConfig) {
  const sent = [];
  const fake = makeFakePaseo();
  const core = createBridgeCore({
    send: (o) => sent.push(o),
    config: {
      peerId: "srv_testpeer", connection: "test-conn-A", paseoBin: "paseo",
      cwd: "/work", shellKind: "posix", allowExec: true, execTimeoutMs: 5000,
      paseoRun: fake.paseoRun,
      sdkFactory: sdkFactory || (async () => sdk),
      termLiveMs: 60,
      ...(extraConfig || {}),
    },
  });
  return { core, sent, fake };
}
{
  const sdk = makeTermSdk();
  const t = sdk.__t;
  const { core, sent } = makeStreamBridge(sdk);
  await core.handleMessage({ type: "term_open", sessionId: "ts1", cols: 111, rows: 33 });
  check("stream: term_opened after SDK createTerminal",
    sent.some((m) => m.type === "term_opened" && m.sessionId === "ts1"), sent);
  const web1 = t.created.filter((c) => c.name === "mesh-web");
  check("stream: createTerminal got the resolved HOME cwd (not the dispatch cwd) + size from term_open",
    web1.length === 1 && web1[0].cwd === "/home/fake" && web1[0].opts?.size?.cols === 111 && web1[0].opts?.size?.rows === 33, t.created);
  t.receive({ type: "replay", replay: { type: "data", data: new TextEncoder().encode("\x1b[H\x1b[2J\x1b[?1049hSNAPSHOT$ ") } });
  await tick();
  check("stream: replay forwarded as term_output with screen-control codes stripped (reconnect-safe)",
    sent.some((m) => m.type === "term_output" && m.sessionId === "ts1" && m.data.includes("SNAPSHOT$ ") && !m.data.includes("\x1b[")), sent.filter((m) => m.type === "term_output"));
  await core.handleMessage({ type: "term_input", sessionId: "ts1", data: "echo STREAM_OK\n" });
  check("stream: input forwarded RAW via sendTerminalInput (no send-keys translation)",
    t.inputs.some((i) => i.type === "input" && i.data === "echo STREAM_OK\n"), t.inputs);
  const got = await until(
    () => sent.some((m) => m.type === "term_output" && m.sessionId === "ts1" && m.data.includes("STREAM_OK")),
    3000, "stream output");
  check("stream: live output event arrives as term_output", got, sent.filter((m) => m.type === "term_output"));
  await core.handleMessage({ type: "term_input", sessionId: "ts-unknown", data: "x" });
  check("stream: input for unknown session -> term_error (page re-opens)",
    sent.some((m) => m.type === "term_error" && m.sessionId === "ts-unknown" && m.error.includes("unknown")), sent);
  // shell exit: capture returns 0 lines twice -> term_close
  t.alive = false;
  const closed = await until(
    () => sent.some((m) => m.type === "term_close" && m.sessionId === "ts1"),
    4000, "stream exit close");
  check("stream: exited shell (0-line captures) -> term_close", closed, sent);
  core.shutdown();
}
{
  const sdk = makeTermSdk();
  const t = sdk.__t;
  const { core, sent } = makeStreamBridge(sdk);
  await core.handleMessage({ type: "term_open", sessionId: "ts2" });
  await core.handleMessage({ type: "term_open", sessionId: "ts2" });
  const web2 = t.created.filter((c) => c.name === "mesh-web");
  check("stream: re-open of same session replaces the old terminal",
    web2.length === 2 && t.killed.includes(web2[0].id), { created: t.created.length, killed: t.killed });
  await core.handleMessage({ type: "term_close", sessionId: "ts2" });
  check("stream: term_close kills the SDK terminal + releases the subscription",
    t.killed.includes(web2[1].id) && t.released === true, { killed: t.killed, released: t.released });
  core.shutdown();
}
{
  // Stream failure: capture throws 3x -> term_error + lazy SDK client reset
  // (the factory must run again for the next open).
  let factoryCalls = 0;
  const sdk = makeTermSdk();
  const t = sdk.__t;
  const { core, sent } = makeStreamBridge(sdk, async () => { factoryCalls++; return sdk; });
  await core.handleMessage({ type: "term_open", sessionId: "ts3" });
  check("stream fail: first open built the SDK client once", factoryCalls === 1, factoryCalls);
  t.captureThrows = true;
  const erred = await until(
    () => sent.some((m) => m.type === "term_error" && m.sessionId === "ts3"),
    5000, "stream fail error");
  check("stream fail: repeated capture failure -> term_error", erred, sent);
  t.captureThrows = false;
  await core.handleMessage({ type: "term_open", sessionId: "ts4" });
  check("stream fail: SDK client was reset — factory ran again for the next open",
    factoryCalls === 2 && sent.some((m) => m.type === "term_opened" && m.sessionId === "ts4"), { factoryCalls });
  core.shutdown();
}
{
  // Pinned termCwd: web terminals start exactly there, the home probe never
  // runs, and the dispatch cwd is untouched.
  const sdk = makeTermSdk();
  const t = sdk.__t;
  const { core, sent, fake } = makeStreamBridge(sdk, null, { termCwd: "/pinned/home" });
  await core.handleMessage({ type: "term_open", sessionId: "tp1" });
  check("termCwd pin: createTerminal used the pinned directory",
    t.created.length === 1 && t.created[0].cwd === "/pinned/home", t.created);
  check("termCwd pin: no home-probe terminal was created (SDK or CLI)",
    !t.created.some((c) => c.name === "mesh-probe") && !fake.calls.some((c) => c[0] === "terminal" && c[1] === "create"), t.created);
  core.shutdown();
}
{
  // Explicit cwd on term_open ("open terminal here") beats the home default.
  const sdk = makeTermSdk();
  const t = sdk.__t;
  const { core, sent } = makeStreamBridge(sdk);
  await core.handleMessage({ type: "term_open", sessionId: "tc1", cwd: "/elsewhere/deep" });
  const webTc = t.created.filter((c) => c.name === "mesh-web");
  check("term_open cwd: createTerminal used the explicit directory",
    webTc.length === 1 && webTc[0].cwd === "/elsewhere/deep", t.created);
  core.shutdown();
}

console.log("== fs copyto/moveto (batch clipboard primitives) ==");
{
  const sdk = makeFakeSdk();
  sdk.seed("/home/x", "a.txt", Buffer.from("alpha"));
  sdk.seed("/home/y", "a.txt", Buffer.from("existing"));
  const { core, sent } = makeFsBridge("posix", sdk);
  const cp = await fsReq(core, sent, { reqId: "c1", op: "copyto", path: "/home/x/a.txt", destDir: "/home/y" });
  check("copyto: collision auto-renames like duplicate (name copy.ext)",
    cp?.ok === true && cp.path === "/home/y/a copy.txt" && cp.renamed === true, cp);
  check("copyto: bytes landed at the renamed dest, source kept",
    sdk.get("/home/y", "a copy.txt")?.toString() === "alpha" && sdk.get("/home/x", "a.txt")?.toString() === "alpha");
  const mv = await fsReq(core, sent, { reqId: "c2", op: "moveto", path: "/home/x/a.txt", destDir: "/home/y" });
  check("moveto: next free suffix used, source deleted, bytes moved",
    mv?.ok === true && mv.path === "/home/y/a copy 2.txt" && sdk.get("/home/x", "a.txt") === null
      && sdk.get("/home/y", "a copy 2.txt")?.toString() === "alpha", mv);
  const self = await fsReq(core, sent, { reqId: "c3", op: "copyto", path: "/home/y", destDir: "/home/y/sub" });
  check("copyto: copying into itself/subdir is refused", self?.ok === false, self);
  core.shutdown();
}

console.log("== fs home op: files view opens at the peer's HOME (follow-up) ==");
{
  // Local core: the adapter's own machine home.
  const sent = [];
  const core = createAdapterCore({ send: (o) => sent.push(o), config: { sdkFactory: makeFakeSdk({}) } });
  const r = await fsReq(core, sent, { reqId: "h1", op: "home" });
  check("fs home (local core): resolves to os.homedir()", r?.ok === true && r.path === os.homedir(), r);
  core.shutdown();
}
{
  // Bridge core with a termCwd PIN: the pin is the home (B's Termux home
  // in production) — no probe needed, same source as the terminal's cwd.
  const sent = [];
  const core = createBridgeCore({
    send: (o) => sent.push(o),
    config: { paseoRun: (async () => ({ code: 0, stdout: "{}", stderr: "" })), cwd: "/work", shellKind: "posix", termCwd: "/data/data/com.termux/files/home" },
  });
  const r = await fsReq(core, sent, { reqId: "h2", op: "home" });
  check("fs home (bridge, pinned): resolves to the termCwd pin", r?.ok === true && r.path === "/data/data/com.termux/files/home", r);
  // DEHARDCODE: the announced fs meta comes from the same resolutions —
  // home = termCwd pin, transferRoot = dispatch cwd, sep from shellKind.
  const meta = core.fsMeta();
  check("bridge fsMeta (pinned): home=termCwd pin, transferRoot=dispatch cwd",
    meta.home === "/data/data/com.termux/files/home" && meta.transferRoot === "/work" && meta.sep === "/", meta);
  core.shutdown();
}
{
  // Bridge core without a pin: fsMeta home starts unknown, then the
  // on-machine probe fills it in and fires onFsMeta exactly once (main
  // re-announces the hello with the learned home).
  const sent = [];
  let metaCalls = 0;
  const core = createBridgeCore({
    send: (o) => sent.push(o),
    config: { paseoRun: (async () => ({ code: 0, stdout: "{}", stderr: "" })), sdkFactory: async () => makeTermSdk(), cwd: "/work", shellKind: "posix", onFsMeta: () => { metaCalls++; } },
  });
  check("bridge fsMeta (probe): home unknown until the probe lands",
    core.fsMeta().home === "" && core.fsMeta().transferRoot === "/work", core.fsMeta());
  const r = await fsReq(core, sent, { reqId: "h4", op: "home" });
  check("bridge fsMeta (probe): home filled from the probe + onFsMeta fired once",
    r?.ok === true && core.fsMeta().home === "/home/fake" && metaCalls === 1, { meta: core.fsMeta(), metaCalls });
  core.shutdown();
}
{
  // Bridge core without a pin: the on-machine $HOME probe (the terminal's
  // own resolution machinery) supplies the home.
  const sent = [];
  const core = createBridgeCore({
    send: (o) => sent.push(o),
    config: { paseoRun: (async () => ({ code: 0, stdout: "{}", stderr: "" })), sdkFactory: async () => makeTermSdk(), cwd: "/work", shellKind: "posix" },
  });
  const r = await fsReq(core, sent, { reqId: "h3", op: "home" });
  check("fs home (bridge, probe): resolves via the terminal home probe", r?.ok === true && r.path === "/home/fake", r);
  core.shutdown();
}

console.log("== local terminal: explicit nested cwd lands (FAILURE 3) ==");
{
  // The page bug dropped the cwd before term_open; the DO forwards it and
  // the local TermManager must spawn IN it. Exercises the real local path
  // (createAdapterCore → TermManager → real shell) with a nested dir.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-term-cwd-"));
  const deep = path.join(base, "inner", "deep");
  fs.mkdirSync(deep, { recursive: true });
  const sent = [];
  const core = createAdapterCore({ send: (o) => sent.push(o), config: { allowExec: true, filesDir: base } });
  await core.handleMessage({ type: "term_open", sessionId: "cwd1", cwd: deep });
  check("local term_open with an explicit nested cwd opens (no term_error)",
    sent.some((m) => m.type === "term_opened" && m.sessionId === "cwd1") && !sent.some((m) => m.type === "term_error"),
    sent.filter((m) => m.sessionId === "cwd1"));
  await core.handleMessage({ type: "term_input", sessionId: "cwd1", data: "pwd\n" });
  let out = "";
  const t0 = Date.now();
  while (Date.now() - t0 < 6000) {
    out = sent.filter((m) => m.type === "term_output" && m.sessionId === "cwd1").map((m) => m.data).join("");
    if (out.includes(deep)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  check("local terminal's pwd IS the explicit nested cwd", out.includes(deep), out.slice(-240));
  await core.handleMessage({ type: "term_close", sessionId: "cwd1" });
  core.shutdown();
  fs.rmSync(base, { recursive: true, force: true });
}


console.log("== reconcile: a hung paseo wait is healed from daemon agent state ==");
{
  const REC = { reconcileMs: 40, reconcileGraceMs: 30 };
  // (a) wait hangs, agent already idle -> reconciler settles done from logs
  const fakeA = makeFakePaseo({ waitBehavior: "hang", agentStatus: "idle" });
  const A = makeBridge({ paseoFake: fakeA, sdk: makeFakeSdk(), ...REC });
  A.core.handleMessage({ type: "dispatch", taskId: "t-rec-a", prompt: "do the thing" });
  const okA = await until(() => A.sent.some((m) => m.type === "result" && m.taskId === "t-rec-a"), 3000, "rec-a");
  const resA = A.sent.filter((m) => m.type === "result" && m.taskId === "t-rec-a");
  check("reconcile: hung wait still delivers a result", okA && resA.length === 1, A.sent);
  check("reconcile: healed result is done with the agent's logs",
    resA.length === 1 && resA[0].status === "done" && String(resA[0].result).includes("REMOTE_AGENT_OK"), resA);
  check("reconcile: the reconciler really polled ls", fakeA.calls.some((c) => c[0] === "ls"), fakeA.calls);
  A.core.shutdown();
  // (b) wait hangs, agent still running -> left alone, no premature result
  const fakeB = makeFakePaseo({ waitBehavior: "hang", agentStatus: "running" });
  const B = makeBridge({ paseoFake: fakeB, sdk: makeFakeSdk(), ...REC });
  B.core.handleMessage({ type: "dispatch", taskId: "t-rec-b", prompt: "long task" });
  await new Promise((r) => setTimeout(r, 300));
  check("reconcile: a running agent is never settled early",
    !B.sent.some((m) => m.type === "result" && m.taskId === "t-rec-b"), B.sent);
  B.core.shutdown();
  // (c) wait hangs, agent gone from the daemon -> failed after two misses
  const fakeC = makeFakePaseo({ waitBehavior: "hang", agentStatus: "missing" });
  const C = makeBridge({ paseoFake: fakeC, sdk: makeFakeSdk(), ...REC });
  C.core.handleMessage({ type: "dispatch", taskId: "t-rec-c", prompt: "ghost" });
  const okC = await until(() => C.sent.some((m) => m.type === "result" && m.taskId === "t-rec-c"), 3000, "rec-c");
  const resC = C.sent.filter((m) => m.type === "result" && m.taskId === "t-rec-c");
  check("reconcile: a vanished agent settles failed (not found)",
    okC && resC.length === 1 && resC[0].status === "failed" && /not found/.test(resC[0].error || ""), resC);
  C.core.shutdown();
  // (d) wait hangs, agent in error state -> failed with logs attached
  const fakeD = makeFakePaseo({ waitBehavior: "hang", agentStatus: "error" });
  const D = makeBridge({ paseoFake: fakeD, sdk: makeFakeSdk(), ...REC });
  D.core.handleMessage({ type: "dispatch", taskId: "t-rec-d", prompt: "boom" });
  const okD = await until(() => D.sent.some((m) => m.type === "result" && m.taskId === "t-rec-d"), 3000, "rec-d");
  const resD = D.sent.filter((m) => m.type === "result" && m.taskId === "t-rec-d");
  check("reconcile: an errored agent settles failed",
    okD && resD.length === 1 && resD[0].status === "failed" && String(resD[0].result).includes("REMOTE_AGENT_OK"), resD);
  D.core.shutdown();
  // (e) healthy wait path with the reconciler armed -> exactly one result
  const fakeE = makeFakePaseo({ agentStatus: "idle" });
  const E = makeBridge({ paseoFake: fakeE, sdk: makeFakeSdk(), ...REC });
  await E.core.handleMessage({ type: "dispatch", taskId: "t-rec-e", prompt: "normal" });
  await new Promise((r) => setTimeout(r, 250));
  const resE = E.sent.filter((m) => m.type === "result" && m.taskId === "t-rec-e");
  check("reconcile: healthy path stays single-result", resE.length === 1 && resE[0].status === "done", E.sent);
  E.core.shutdown();
  // (f) the LOCAL core heals the same way (fake paseoBin whose wait hangs)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-fake-paseo-"));
  const stub = path.join(dir, "paseo");
  fs.writeFileSync(stub, "#!/bin/sh\ncase \"$1\" in\nrun) printf '{\"id\":\"agent-9\"}' ;;\nwait) exec sleep 30 ;;\nlogs) printf 'LOCAL_AGENT_OK' ;;\nls) printf '[{\"id\":\"agent-9\",\"status\":\"idle\"}]' ;;\nesac\nexit 0\n");
  fs.chmodSync(stub, 0o755);
  const sentL = [];
  const coreL = createAdapterCore({ send: (o) => sentL.push(o), config: { paseoBin: stub, allowExec: false, reconcileMs: 40, reconcileGraceMs: 30 } });
  coreL.handleMessage({ type: "dispatch", taskId: "t-rec-local", prompt: "local thing" });
  const okL = await until(() => sentL.some((m) => m.type === "result" && m.taskId === "t-rec-local"), 3000, "rec-local");
  const resL = sentL.filter((m) => m.type === "result" && m.taskId === "t-rec-local");
  check("reconcile: local core heals a hung wait too",
    okL && resL.length === 1 && resL[0].status === "done" && String(resL[0].result).includes("LOCAL_AGENT_OK"), sentL);
  coreL.shutdown();
}

// ---------- SSH peers: config, command building, core over a fake ssh ----------
console.log("== ssh peers: config parsing + command building ==");
{
  const { peers, errors } = parseSshPeersConfig([
    { name: "NAS", host: "192.168.1.9", user: "root" },
    { name: "dev", host: "dev.local", user: "u", port: 2222, identityFile: "/keys/dev", sandboxDir: "/data/files" },
  ]);
  check("ssh cfg: valid entries normalized (name lowercased, id derived ssh-<name>)",
    peers.length === 2 && errors.length === 0 && peers[0].id === "ssh-nas" && peers[0].name === "nas", { peers, errors });
  check("ssh cfg: defaults applied (port 22, default sandbox)",
    peers[0].port === 22 && peers[0].sandboxDir === "~/paseo-mesh-files" && !Object.hasOwn(peers[0], "agentCmd"), peers[0]);
  check("ssh cfg: explicit connection and file fields preserved",
    peers[1].port === 2222 && peers[1].identityFile === "/keys/dev" && peers[1].sandboxDir === "/data/files" && !Object.hasOwn(peers[1], "agentCmd") && !Object.hasOwn(peers[1], "workDir"), peers[1]);
  const bad = parseSshPeersConfig([
    { name: "bad name!", host: "h", user: "u" },
    { name: "dup", host: "h", user: "u" },
    { name: "dup", host: "h", user: "u" },
    { name: "nohost", user: "u" },
    { name: "nouser", host: "h" },
    { name: "badport", host: "h", user: "u", port: 70000 },
    { name: "bothauth", host: "h", user: "u", identityFile: "/k", password: "x" },
    "not-an-object",
  ]);
  check("ssh cfg: invalid entries dropped with reasons (bad name/dup/no host/no user/bad port/both auth/non-object)",
    bad.peers.length === 1 && bad.peers[0].name === "dup" && bad.errors.length === 7, bad.errors);
  const wrapped = parseSshPeersConfig({ peers: [{ name: "w", host: "h", user: "u" }] });
  check("ssh cfg: {peers:[...]} wrapper accepted", wrapped.peers.length === 1 && wrapped.errors.length === 0);
  const notArr = parseSshPeersConfig({ nope: 1 });
  check("ssh cfg: non-array document rejected wholesale", notArr.peers.length === 0 && notArr.errors.length === 1);
  check("shellQuote: plain + quote-escape + empty",
    shellQuote("abc") === "'abc'" && shellQuote("a'b") === "'a'\\''b'" && shellQuote("") === "''");
  const key = buildSshCommand({ port: 2222, user: "u", host: "h", identityFile: "/k/id", password: "" }, "ls -la");
  check("ssh argv (key): ssh + BatchMode + -i + user@host + command",
    key.cmd === "ssh" && key.args.includes("BatchMode=yes") && key.args.includes("-i") && key.args.includes("/k/id")
      && key.args[key.args.length - 2] === "u@h" && key.args[key.args.length - 1] === "ls -la", key.args);
  const pw = buildSshCommand({ port: 22, user: "u", host: "h", identityFile: "", password: "s3cret-value" }, "ls");
  check("ssh argv (password): sshpass -e, password ONLY in env, never in argv, no BatchMode",
    pw.cmd === "sshpass" && pw.args[0] === "-e" && pw.args[1] === "ssh" && pw.env.SSHPASS === "s3cret-value"
      && !JSON.stringify(pw.args).includes("s3cret-value") && !pw.args.includes("BatchMode=yes"), pw.args);
  {
    const kh = parseSshPeersConfig([{ name: "kh", host: "h", user: "u", identityFile: "/k", knownHostsFile: "/home/x/.ssh/mesh_known_hosts" }]);
    check("ssh cfg: knownHostsFile passes through (default empty)",
      kh.peers.length === 1 && kh.peers[0].knownHostsFile === "/home/x/.ssh/mesh_known_hosts" && peers[0].knownHostsFile === "", kh.peers);
    const khCmd = buildSshCommand({ port: 22, user: "u", host: "h", identityFile: "/k", password: "", knownHostsFile: "/home/x/.ssh/mesh_known_hosts" }, "ls");
    check("ssh argv: UserKnownHostsFile option added when configured",
      khCmd.args.includes("UserKnownHostsFile=/home/x/.ssh/mesh_known_hosts"), khCmd.args);
    const noKhCmd = buildSshCommand({ port: 22, user: "u", host: "h", identityFile: "/k", password: "" }, "ls");
    check("ssh argv: no UserKnownHostsFile when not configured",
      !noKhCmd.args.some((a) => String(a).startsWith("UserKnownHostsFile=")), noKhCmd.args);
  }
  check("uniqueRemoteName: free / -1 / -2 / extension handling",
    uniqueRemoteName([], "a.txt") === "a.txt" && uniqueRemoteName(["a.txt"], "a.txt") === "a-1.txt"
      && uniqueRemoteName(["a.txt", "a-1.txt"], "a.txt") === "a-2.txt" && uniqueRemoteName(["b"], "b") === "b-1");
}

console.log("== ssh peers: core over a fake ssh executor ==");
{
  const HOME = "/home/fake";
  function makeFakeSsh({ execR = { code: 0, out: "SSH_EXEC_OK", err: "" }, prepNames = [], probeCode = 0 } = {}) {
    const calls = [], writes = [];
    const run = async (cmd) => {
      calls.push(cmd);
      if (cmd.includes("__MESH_HOME__")) return { code: probeCode, out: probeCode === 0 ? `__MESH_HOME__${HOME}\n` : "", err: probeCode === 0 ? "" : "refused", timedOut: false };
      if (cmd.includes("__MESH_DIR__")) return { code: 0, out: `__MESH_DIR__${HOME}/paseo-mesh-files\n` + (prepNames.length ? prepNames.join("\n") + "\n" : ""), err: "", timedOut: false };
      if (cmd.startsWith("mv -f -- ")) {
        const match = cmd.match(/^mv -f -- '([^']+)' '([^']+)'$/);
        if (!match) return { code: 1, out: "", err: "bad mv", timedOut: false };
        const write = writes.find((item) => item.path === match[1]);
        if (!write) return { code: 1, out: "", err: "source missing", timedOut: false };
        write.path = match[2];
        return { code: 0, out: "", err: "", timedOut: false };
      }
      if (cmd.startsWith("rm -f -- ")) return { code: 0, out: "", err: "", timedOut: false };
      return { ...execR, timedOut: !!execR.timedOut };
    };
    const write = async (p, buf) => { writes.push({ path: p, buf: Buffer.from(buf) }); return { code: 0, out: "", err: "", timedOut: false }; };
    const writeStream = async (p, size, producer) => {
      const chunks = [];
      let written = 0;
      for (;;) {
        const chunk = await producer();
        if (!chunk) break;
        chunks.push(Buffer.from(chunk));
        written += chunk.length;
      }
      writes.push({ path: p, buf: Buffer.concat(chunks) });
      return { code: written === size ? 0 : 1, size: written, out: "", err: written === size ? "" : "size mismatch", timedOut: false };
    };
    return { run, write, writeStream, calls, writes };
  }
  const makeCore = (peerCfg, fake) => {
    const sent = [];
    const core = createSshPeerCore({ send: (o) => sent.push(o), peer: peerCfg, ssh: fake });
    return { core, sent };
  };
  const basePeer = { id: "ssh-fake", name: "fake", host: "h", user: "u", port: 22, identityFile: "/k", password: "", sandboxDir: "~/paseo-mesh-files" };

  { // old agent tasks must fail closed without running a command remotely
    const fake = makeFakeSsh({});
    const { core, sent } = makeCore(basePeer, fake);
    await core.handleMessage({ type: "dispatch", taskId: "s-d1", prompt: "run an agent" });
    const result = sent.find((message) => message.type === "result" && message.taskId === "s-d1");
    check("ssh dispatch: legacy agent task is rejected without remote shell execution",
      result?.status === "failed" && (result.error || "").includes("云端主 Agent") && fake.calls.length === 0, { result, calls: fake.calls });
    core.shutdown();
  }

  { // probe: home learned, failure -> false
    const fake = makeFakeSsh({});
    const { core } = makeCore(basePeer, fake);
    // DEHARDCODE: before any probe the announced meta carries the raw
    // sandbox config (home unknown); after the probe the ~ expands.
    const before = core.fsMeta();
    check("ssh fsMeta (pre-probe): raw sandbox config, home unknown",
      before.home === "" && before.sep === "/" && before.transferRoot === "~/paseo-mesh-files", before);
    check("ssh core: probe online + $HOME cached", (await core.probe()) === true && core.homeDir === HOME);
    const after = core.fsMeta();
    check("ssh fsMeta (post-probe): sandbox expanded against the learned $HOME",
      after.home === HOME && after.transferRoot === HOME + "/paseo-mesh-files", after);
    const fakeDown = makeFakeSsh({ probeCode: 255 });
    const down = makeCore(basePeer, fakeDown);
    check("ssh core: probe failure -> offline", (await down.core.probe()) === false);
    core.shutdown(); down.core.shutdown();
  }
  { // exec: done / failed by exit code
    const fake = makeFakeSsh({});
    const { core, sent } = makeCore(basePeer, fake);
    await core.handleMessage({ type: "exec", taskId: "s-e1", command: "echo hello" });
    const res = sent.filter((m) => m.type === "result");
    check("ssh core: exec done with remote output, command passed verbatim",
      res.length === 1 && res[0].status === "done" && res[0].result === "SSH_EXEC_OK" && fake.calls.includes("echo hello"), sent);
    core.shutdown();
    const fakeBad = makeFakeSsh({ execR: { code: 3, out: "", err: "no such file" } });
    const bad = makeCore(basePeer, fakeBad);
    await bad.core.handleMessage({ type: "exec", taskId: "s-e2", command: "cat /nope" });
    const resBad = bad.sent.filter((m) => m.type === "result");
    check("ssh core: exec exit!=0 -> failed with exit code",
      resBad.length === 1 && resBad[0].status === "failed" && resBad[0].error === "exit code 3", bad.sent);
    bad.core.shutdown();
  }
  { // file receive: prep dedups the name, bytes stream to a temp path and finalize atomically
    const payload = crypto.randomBytes(200000); // 2 chunks
    const sha = sha256(payload);
    const fake = makeFakeSsh({ prepNames: ["rep.bin"] }); // name already taken remotely
    const { core, sent } = makeCore(basePeer, fake);
    await core.handleMessage({ type: "file_begin", transferId: "s-f1", name: "rep.bin", size: payload.length });
    check("ssh core: file_begin preps the remote sandbox and readies",
      sent.some((m) => m.type === "file_ready" && m.transferId === "s-f1") && fake.calls.some((c) => c.includes("mkdir -p")), sent);
    const c0 = payload.subarray(0, FILE_CHUNK_BYTES), c1 = payload.subarray(FILE_CHUNK_BYTES);
    await core.handleMessage({ type: "file_chunk", transferId: "s-f1", seq: 0, data: c0.toString("base64") });
    await core.handleMessage({ type: "file_chunk", transferId: "s-f1", seq: 1, data: c1.toString("base64") });
    check("ssh core: chunks acked in order", sent.filter((m) => m.type === "file_ack").map((m) => m.seq).join(",") === "0,1", sent);
    await core.handleMessage({ type: "file_end", transferId: "s-f1", sha256: sha });
    const done = sent.find((m) => m.type === "file_done");
    check("ssh core: streamed bytes land at the deduped remote path after finalize",
      fake.writes.length === 1 && fake.writes[0].path === HOME + "/paseo-mesh-files/rep-1.bin"
        && fake.writes[0].buf.equals(payload) && !!done && done.path === fake.writes[0].path, { writes: fake.writes.map((w) => w.path), done });
    core.shutdown();
    // sha mismatch: nothing is written, file_error instead
    const fake2 = makeFakeSsh({});
    const bad = makeCore(basePeer, fake2);
    await bad.core.handleMessage({ type: "file_begin", transferId: "s-f2", name: "x.bin", size: 4 });
    await bad.core.handleMessage({ type: "file_chunk", transferId: "s-f2", seq: 0, data: Buffer.from("data").toString("base64") });
    await bad.core.handleMessage({ type: "file_end", transferId: "s-f2", sha256: "0".repeat(64) });
    check("ssh core: sha256 mismatch -> file_error and temporary remote file is cleaned",
      bad.sent.some((m) => m.type === "file_error") && !fake2.calls.some((c) => c.startsWith("mv -f -- "))
        && fake2.calls.some((c) => c.startsWith("rm -f -- ")), bad.sent);
    bad.core.shutdown();
  }
  { // unsupported surfaces answer cleanly instead of hanging the router
    const fake = makeFakeSsh({});
    const { core, sent } = makeCore(basePeer, fake);
    await core.handleMessage({ type: "file_pull", transferId: "s-p1", path: "x" });
    await core.handleMessage({ type: "fs_req", reqId: "s-q1", op: "list", path: "/" });
    await core.handleMessage({ type: "term_open", sessionId: "s-t1" });
    check("ssh core: file_pull -> file_error (not a source this round)",
      sent.some((m) => m.type === "file_error" && m.transferId === "s-p1"), sent);
    check("ssh core: fs_req -> fs_res ok:false (file manager this round)",
      sent.some((m) => m.type === "fs_res" && m.reqId === "s-q1" && m.ok === false), sent);
    check("ssh core: term_open -> term_error (web terminal this round)",
      sent.some((m) => m.type === "term_error" && m.sessionId === "s-t1"), sent);
    core.shutdown();
  }
}

console.log("== task cancel (LAYER-CANCEL): adapter cores stop real work ==");
{
  // bridge dispatch: wait hangs forever; cancel must stop the agent on
  // the daemon (agent stop) and settle the task as cancelled.
  const fake = makeFakePaseo({ waitBehavior: "hang" });
  const { core, sent } = makeBridge({ paseoFake: fake, sdk: makeFakeSdk() });
  const pDisp = core.handleMessage({ type: "dispatch", taskId: "tc-disp", prompt: "long task" });
  pDisp.catch(() => {});
  await until(() => fake.calls.some((c) => c[0] === "wait"), 4000, "bridge dispatch in flight");
  await core.handleMessage({ type: "cancel", taskId: "tc-disp" });
  check("bridge cancel: daemon agent stop invoked for the tracked agent",
    fake.calls.some((c) => c[0] === "agent" && c[1] === "stop" && c[2] === "agent-1"), fake.calls);
  const resD = sent.find((m) => m.type === "result" && m.taskId === "tc-disp");
  check("bridge cancel: task settled failed/cancelled by user",
    !!resD && resD.status === "failed" && resD.error === "cancelled by user", resD);
  core.shutdown();
}
{
  // bridge exec: capture never shows the marker; cancel must kill the
  // remote terminal and settle promptly (not at the exec deadline).
  const fake = makeFakePaseo({ captureEmpty: true });
  const { core, sent } = makeBridge({ paseoFake: fake, sdk: makeFakeSdk(), execTimeoutMs: 60000 });
  const t0 = Date.now();
  const pExec = core.handleMessage({ type: "exec", taskId: "tc-exec", command: "sleep 999" });
  pExec.catch(() => {});
  await until(() => fake.calls.some((c) => c[0] === "terminal" && c[1] === "capture"), 4000, "bridge exec polling");
  await core.handleMessage({ type: "cancel", taskId: "tc-exec" });
  const settledFast = await until(() => sent.some((m) => m.type === "result" && m.taskId === "tc-exec"), 6000, "bridge exec cancel settle");
  const resE = sent.find((m) => m.type === "result" && m.taskId === "tc-exec");
  check("bridge cancel: remote terminal killed", fake.calls.some((c) => c[0] === "terminal" && c[1] === "kill" && c[2] === "term-1"), fake.calls);
  check("bridge cancel: exec settled cancelled, fast (not the 60s deadline)",
    !!settledFast && !!resE && resE.error === "cancelled by user" && Date.now() - t0 < 20000, resE);
  core.shutdown();
}
{
  // local (protocol) core exec: a real /bin/sh child; cancel must kill
  // its process tree so the result lands immediately, not after 30s.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-cancel-"));
  const sent = [];
  const core = createAdapterCore({ send: (o) => sent.push(o), config: { allowExec: true, filesDir: base } });
  const t0 = Date.now();
  const pExec = core.handleMessage({ type: "exec", taskId: "tc-local", command: "sleep 30" });
  pExec.catch(() => {});
  await new Promise((r) => setTimeout(r, 400));
  await core.handleMessage({ type: "cancel", taskId: "tc-local" });
  const settledFast = await until(() => sent.some((m) => m.type === "result" && m.taskId === "tc-local"), 6000, "local exec cancel settle");
  const resL = sent.find((m) => m.type === "result" && m.taskId === "tc-local");
  check("local cancel: exec child killed, result failed fast (not the 30s sleep)",
    !!settledFast && !!resL && resL.status === "failed" && Date.now() - t0 < 15000, resL);
  core.shutdown();
}
{
  // ssh core: the in-flight ssh child is registered via onSpawn; cancel
  // SIGKILLs it (connection drop kills the remote command).
  let killSig = null;
  const fakeProc = { kill(sig) { killSig = sig; if (fakeProc._res) fakeProc._res(); } };
  const fakeSsh = {
    calls: [],
    async run(cmd, opts = {}) {
      fakeSsh.calls.push(cmd);
      if (opts.onSpawn) opts.onSpawn(fakeProc);
      return new Promise((resolve) => { fakeProc._res = () => resolve({ code: -1, out: "", err: "", timedOut: false }); });
    },
    async write() { return { code: 0, out: "", err: "", timedOut: false }; },
  };
  const sent = [];
  const peerCfg = { id: "ssh-cancel", name: "c", host: "h", user: "u", port: 22, identityFile: "/k", password: "", sandboxDir: "~/paseo-mesh-files" };
  const core = createSshPeerCore({ send: (o) => sent.push(o), peer: peerCfg, ssh: fakeSsh });
  const pExec = core.handleMessage({ type: "exec", taskId: "tc-ssh", command: "sleep 999" });
  pExec.catch(() => {});
  await until(() => fakeSsh.calls.length >= 1, 4000, "ssh exec in flight");
  await core.handleMessage({ type: "cancel", taskId: "tc-ssh" });
  const settled = await until(() => sent.some((m) => m.type === "result" && m.taskId === "tc-ssh"), 4000, "ssh exec cancel settle");
  const resS = sent.find((m) => m.type === "result" && m.taskId === "tc-ssh");
  check("ssh cancel: in-flight ssh child SIGKILLed and the task settled failed",
    killSig === "SIGKILL" && !!settled && !!resS && resS.status === "failed", { killSig, resS });
  core.shutdown();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
