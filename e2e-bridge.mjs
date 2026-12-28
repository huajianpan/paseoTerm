// Live E2E for paseo-mesh bridge mode + fs API. Run AFTER deploy + adapter restart.
// Usage: node e2e-bridge.mjs [section]   (default: all)
import fs from "node:fs";
import crypto from "node:crypto";

const BASE = "https://paseo-mesh.example.workers.dev";
const TOK = fs.readFileSync("/home/hatch/workspace/paseo-mesh/.mesh-token", "utf8").trim();
const A = "srv_o8CtnstfictY", B = "srv_iKia7rXG1fnD", MUSE = "srv_yQkgP0HbFzXl";
const H = { "x-mesh-token": TOK, "content-type": "application/json" };
const only = process.argv[2] || "all";
const want = (s) => only === "all" || only === s;
let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log("  ok -", name); }
  else { fail++; console.log("  FAIL -", name, extra === undefined ? "" : JSON.stringify(extra).slice(0, 400)); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, opts = {}) {
  const r = await fetch(BASE + path, { headers: H, ...opts });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function postMessage(text) {
  const { body } = await api("/api/messages", { method: "POST", body: JSON.stringify({ sender: "user", text }) });
  return body;
}
async function waitTask(batchId, peerId, timeoutMs = 200000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const { body } = await api("/api/tasks?limit=100");
    const t = (body.tasks || []).find((x) => x.batchId === batchId && x.peerId === peerId);
    if (t && ["done", "failed", "skipped", "timeout"].includes(t.status)) return t;
    await sleep(4000);
  }
  return null;
}

// ---------- WS helpers (fs_req + transfers, browser-side protocol) ----------
function wsConnect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(BASE.replace("https:", "wss:") + "/ws?token=" + encodeURIComponent(TOK));
    const inbox = [];
    const waiters = [];
    ws.addEventListener("message", (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      inbox.push(m);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(m)) { waiters[i].resolve(m); waiters.splice(i, 1); }
      }
    });
    ws.addEventListener("open", () => resolve({
      ws, inbox,
      send: (o) => ws.send(JSON.stringify(o)),
      waitFor: (pred, timeoutMs = 60000, label = "") => new Promise((res, rej) => {
        const hit = inbox.find(pred);
        if (hit) return res(hit);
        const w = { pred, resolve: res };
        waiters.push(w);
        setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); rej(new Error("waitFor timeout: " + label)); } }, timeoutMs);
      }),
      close: () => { try { ws.close(); } catch {} },
    }));
    ws.addEventListener("error", (e) => reject(new Error("ws error " + (e.message || ""))));
  });
}
let reqSeq = 0;
async function fsReq(client, peerId, op, params = {}, timeoutMs = 60000) {
  const reqId = "e2e_fs_" + (++reqSeq) + "_" + Date.now();
  const p = client.waitFor((m) => m.type === "fs_res" && m.reqId === reqId, timeoutMs, op);
  client.send({ type: "fs_req", reqId, peerId, op, ...params });
  return p;
}
const CHUNK = 196608;
async function uploadToPeer(client, { name, data, targets, transferId }) {
  const sha = crypto.createHash("sha256").update(data).digest("hex");
  client.send({ type: "file_begin", transferId, mode: "upload", name, size: data.length, targets });
  const ready = await client.waitFor((m) => m.type === "file_targets_ready" && m.transferId === transferId, 30000, "targets_ready");
  const active = ready.targets || [];
  if (!active.length) return { ok: false, active, sha, reason: "no active targets" };
  const acked = (pid) => { let a = -1; for (const m of client.inbox) if (m.type === "file_ack" && m.transferId === transferId && m.peerId === pid) a = Math.max(a, m.seq); return a; };
  const total = Math.ceil(data.length / CHUNK);
  let seq = 0; const t0 = Date.now();
  while (seq < total && Date.now() - t0 < 60000) {
    if (active.every((p) => seq <= acked(p) + 4)) {
      client.send({ type: "file_chunk", transferId, seq, data: data.subarray(seq * CHUNK, Math.min(data.length, (seq + 1) * CHUNK)).toString("base64") });
      seq++;
    } else await sleep(25);
  }
  client.send({ type: "file_end", transferId, sha256: sha });
  return { ok: seq >= total, active, sha };
}
async function waitTargetStatus(client, transferId, peerId, timeoutMs = 90000) {
  return client.waitFor((m) => m.type === "file_target_status" && m.transferId === transferId && m.peerId === peerId && ["done", "error", "skipped"].includes(m.status), timeoutMs, "target status " + peerId);
}
async function downloadFromPeer(client, { sourcePeerId, path, transferId }) {
  client.send({ type: "file_begin", transferId, mode: "download", sourcePeerId, path });
  const parts = {}; let meta = null, endSha = null, ackSeq = -1, bytes = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    for (const m of client.inbox) {
      if (m.transferId !== transferId) continue;
      if (m.type === "file_begin" && m.fromPeerId) meta = m;
      else if (m.type === "file_chunk") parts[m.seq] = Buffer.from(m.data, "base64");
      else if (m.type === "file_end") endSha = m.sha256;
      else if (m.type === "file_error") return { ok: false, error: m.error };
    }
    let adv = false;
    while (parts[ackSeq + 1]) { ackSeq++; bytes += parts[ackSeq].length; adv = true; }
    if (adv) client.send({ type: "file_ack", transferId, seq: ackSeq, bytes });
    if (endSha) {
      const n = Object.keys(parts).length;
      const buf = Buffer.concat(Array.from({ length: n }, (_, i) => parts[i]));
      const sha = crypto.createHash("sha256").update(buf).digest("hex");
      if (!meta || sha !== endSha || buf.length !== meta.size) return { ok: false, error: "verify failed", sha, endSha };
      client.send({ type: "file_done", transferId });
      return { ok: true, buf, sha };
    }
    await sleep(30);
  }
  return { ok: false, error: "timeout" };
}

// ---------- (a) presence ----------
if (want("a")) {
  console.log("== (a) presence via bridge ==");
  const { body } = await api("/api/peers");
  for (const p of body.peers || []) console.log("   peer", p.atName, p.serverId, "online =", p.online, "lastSeen =", p.lastSeen);
  const pa = (body.peers || []).find((p) => p.serverId === A);
  const pb = (body.peers || []).find((p) => p.serverId === B);
  const pm = (body.peers || []).find((p) => p.serverId === MUSE);
  check("A online (bridge presence)", !!pa && pa.online === true, pa);
  check("muse online (local adapter)", !!pm && pm.online === true, pm);
  console.log("   NOTE: B online =", pb && pb.online, "(depends on B phone daemon being up)");
}

// ---------- (b) agent dispatch to A ----------
if (want("b")) {
  console.log("== (b) @a agent task ==");
  const d = await postMessage("@a 只回复 BRIDGE_OK");
  const t = d.tasks && d.tasks[0];
  check("task created for A", !!t && t.peerId === A, d.tasks);
  if (t) {
    const done = await waitTask(t.batchId, A);
    console.log("   task:", done && done.status, "| result:", done && String(done.result || done.error || "").slice(0, 200));
    check("A agent task done", !!done && done.status === "done", done && done.status);
    check("A replied BRIDGE_OK", !!done && String(done.result || "").includes("BRIDGE_OK"), done && done.result);
  }
}

// ---------- (c) exec on A ----------
if (want("c")) {
  console.log("== (c) @a /exec ==");
  const d = await postMessage("@a /exec echo BRIDGE_EXEC_OK");
  const t = d.tasks && d.tasks[0];
  check("exec task created for A", !!t && t.peerId === A && t.kind === "exec", d.tasks);
  if (t) {
    const done = await waitTask(t.batchId, A);
    console.log("   task:", done && done.status, "| result:", done && String(done.result || done.error || "").slice(0, 200));
    check("A exec done with marker in output", !!done && done.status === "done" && String(done.result || "").includes("BRIDGE_EXEC_OK"), done);
  }
}

// ---------- (e) local regression ----------
if (want("e")) {
  console.log("== (e) @muse local regression ==");
  const d = await postMessage("@muse 只回复 BRIDGE_LOCAL_OK");
  const t = d.tasks && d.tasks[0];
  if (t) {
    const done = await waitTask(t.batchId, MUSE);
    console.log("   task:", done && done.status, "| result:", done && String(done.result || done.error || "").slice(0, 200));
    check("muse local task done with marker", !!done && done.status === "done" && String(done.result || "").includes("BRIDGE_LOCAL_OK"), done);
  } else check("muse task created", false, d);
}

// ---------- (b2) B graceful ----------
if (want("b2")) {
  console.log("== (b2) @b graceful ==");
  const d = await postMessage("@b 只回复 BRIDGE_B_OK");
  const t = d.tasks && d.tasks[0];
  if (t) {
    const done = await waitTask(t.batchId, B, 200000);
    console.log("   task:", done && done.status, "| error:", done && String(done.error || "").slice(0, 200), "| result:", done && String(done.result || "").slice(0, 120));
    check("B task reached a terminal state (no hang)", !!done, null);
  } else check("B task created", false, d);
}

// ---------- (d) mesh file round-trip to A + fs API checks ----------
if (want("d")) {
  console.log("== (d) files: mesh transfer round-trip + fs API on A ==");
  const client = await wsConnect();
  try {
    const data = crypto.randomBytes(5000);
    const up = await uploadToPeer(client, { name: "bridge-e2e.bin", data, targets: [A], transferId: "e2e_up_a" });
    check("upload to A: target active", up.ok && up.active.includes(A), up);
    const st = await waitTargetStatus(client, "e2e_up_a", A);
    check("upload to A: receiver done", st.status === "done", st);
    const dl = await downloadFromPeer(client, { sourcePeerId: A, path: "bridge-e2e.bin", transferId: "e2e_dl_a" });
    check("download from A: sha256 identical", dl.ok && dl.sha === up.sha, dl.ok ? dl.sha : dl);
    const lst = await fsReq(client, A, "list", { path: "E:\\ubuntu\\app" });
    check("fs list A E:\\ubuntu\\app ok", lst.ok === true && Array.isArray(lst.entries) && lst.entries.length > 0, lst);
    if (lst.ok) console.log("   entries:", lst.entries.slice(0, 8).map((e) => e.name + "(" + e.kind + ")").join(", "));
    check("fs list sees the uploaded file on A", lst.ok && lst.entries.some((e) => e.name === "bridge-e2e.bin"), lst.ok && lst.entries.map((e) => e.name));
    const scratch = "E:\\ubuntu\\app\\bridge-scratch.txt";
    const c1 = await fsReq(client, A, "create", { parentPath: "E:\\ubuntu\\app", name: "bridge-scratch.txt", kind: "file" });
    check("fs create scratch on A", c1.ok === true, c1);
    const w1 = await fsReq(client, A, "write", { path: scratch, content: "BRIDGE_FS_HELLO" });
    check("fs write scratch", w1.ok === true, w1);
    const r1 = await fsReq(client, A, "read", { path: scratch });
    const txt = r1.ok ? Buffer.from(r1.contentB64 || "", "base64").toString("utf8") : "";
    check("fs read scratch content matches", r1.ok === true && txt === "BRIDGE_FS_HELLO", { ok: r1.ok, txt });
    const rn = await fsReq(client, A, "rename", { path: scratch, name: "bridge-scratch2.txt" });
    check("fs rename scratch", rn.ok === true, rn);
    const dp = await fsReq(client, A, "duplicate", { path: "E:\\ubuntu\\app\\bridge-scratch2.txt" });
    check("fs duplicate scratch", dp.ok === true, dp);
    console.log("   duplicate result:", JSON.stringify(dp).slice(0, 220));
    const lst2 = await fsReq(client, A, "list", { path: "E:\\ubuntu\\app" });
    const names = lst2.ok ? lst2.entries.map((e) => e.name) : [];
    const dupName = names.find((n) => n.startsWith("bridge-scratch2") && n !== "bridge-scratch2.txt");
    console.log("   dir after duplicate:", names.filter((n) => n.startsWith("bridge-scratch")).join(", "));
    check("fs duplicate created a copy in the dir", !!dupName, names.filter((n) => n.includes("scratch")));
    const d1 = await fsReq(client, A, "delete", { path: "E:\\ubuntu\\app\\bridge-scratch2.txt" });
    check("fs delete renamed scratch", d1.ok === true, d1);
    if (dupName) {
      const d2 = await fsReq(client, A, "delete", { path: "E:\\ubuntu\\app\\" + dupName });
      check("fs delete duplicate copy", d2.ok === true, d2);
    }
    const d3 = await fsReq(client, A, "delete", { path: "E:\\ubuntu\\app\\bridge-e2e.bin" });
    check("fs delete uploaded e2e file (cleanup)", d3.ok === true, d3);
    const textEntry = (lst.ok ? lst.entries : []).find((e) => e.kind === "file" && /\.(md|txt|json)$/i.test(e.name));
    if (textEntry) {
      const rp = await fsReq(client, A, "read", { path: "E:\\ubuntu\\app\\" + textEntry.name, maxBytes: 65536 });
      console.log("   preview of", textEntry.name, ": ok =", rp.ok, "mime =", rp.mime, "kind =", rp.kind, "size =", rp.size);
      check("fs preview read of real text file " + textEntry.name, rp.ok === true && (rp.kind === "text" || /text|json/.test(String(rp.mime || ""))), rp.ok ? rp.mime : rp);
    } else console.log("   NOTE: no pre-existing text file in A app dir to preview (scratch read already covers read/preview)");
    const lm = await fsReq(client, MUSE, "list", { path: "/home/hatch/workspace/paseo-mesh" });
    check("fs list on @muse (local daemon) ok", lm.ok === true && (lm.entries || []).some((e) => e.name === "worker"), lm.ok ? (lm.entries || []).length : lm);
    const xdata = crypto.randomBytes(120000);
    const xsha = crypto.createHash("sha256").update(xdata).digest("hex");
    const xw = await fsReq(client, A, "write", { path: "E:\\ubuntu\\app\\bridge-xcopy.bin", contentB64: xdata.toString("base64") });
    check("fs write xcopy source on A (binary base64)", xw.ok === true, xw);
    client.send({ type: "file_begin", transferId: "e2e_xcopy", mode: "peer", sourcePeerId: A, path: "bridge-xcopy.bin", targets: [MUSE] });
    const xst = await waitTargetStatus(client, "e2e_xcopy", MUSE, 120000).catch((e) => ({ status: "wait-error", error: String(e) }));
    check("cross-machine copy A->muse: receiver done", xst.status === "done", xst);
    const landed = "/home/hatch/paseo-mesh-files/bridge-xcopy.bin";
    const landedOk = fs.existsSync(landed) && crypto.createHash("sha256").update(fs.readFileSync(landed)).digest("hex") === xsha;
    check("cross-machine copy: landed on muse with identical sha256", landedOk, landed);
    const xd = await fsReq(client, A, "delete", { path: "E:\\ubuntu\\app\\bridge-xcopy.bin" });
    check("fs delete xcopy source (cleanup)", xd.ok === true, xd);
    if (fs.existsSync(landed)) fs.unlinkSync(landed);
  } finally { client.close(); }
}

console.log(`\nE2E: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
