// Standalone SVC1 pins (the full harness currently crashes mid-run on
// pre-existing failures; these pins verify the SVC1 round on their own).
import worker, {
  createMemoryDB, ensureInit, _resetInit, SEED_PEERS, markPeerOnline,
  _svcForTests, _svcPortsForTests,
} from "./worker/worker.js";

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("  ok -", name); }
  else { fail++; console.log("  FAIL -", name, extra === undefined ? "" : JSON.stringify(extra)); }
}

const ROOMS = {
  idFromName: (n) => n,
  get: () => ({ fetch: async () => Response.json({ error: "n/a" }, 404) }),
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
await ensureInit(env);
for (const p of SEED_PEERS) await markPeerOnline(env, p.server_id, true);

const { resolveSvcVisibility, resolveSvcForward } = _svcForTests;
const on = { autoForward: true, autoPublic: true };
const off = { autoForward: false, autoPublic: false };
check("service public beats peer private + global off",
  resolveSvcVisibility({ visibility: "public" }, { svc_public: "private" }, off).isPublic === true
  && resolveSvcVisibility({ visibility: "public" }, { svc_public: "private" }, off).source === "service");
check("service private beats peer public + global on",
  resolveSvcVisibility({ visibility: "private" }, { svc_public: "public" }, on).isPublic === false);
check("inherit falls to peer",
  resolveSvcVisibility({ visibility: "inherit" }, { svc_public: "public" }, off).isPublic === true
  && resolveSvcVisibility({ visibility: "inherit" }, { svc_public: "private" }, on).source === "peer");
check("inherit+inherit falls to global",
  resolveSvcVisibility({ visibility: "inherit" }, { svc_public: "inherit" }, on).isPublic === true
  && resolveSvcVisibility({}, {}, off).isPublic === false
  && resolveSvcVisibility({}, {}, off).source === "global");
check("forward: peer beats global",
  resolveSvcForward({ svc_forward: "on" }, off) === true
  && resolveSvcForward({ svc_forward: "off" }, on) === false
  && resolveSvcForward({ svc_forward: "inherit" }, on) === true
  && resolveSvcForward({}, off) === false);

const { parseSvcPorts, parseSvcHttp, svcHttpCmdPosix, svcHttpCmdWin, SVC_PORTS_CMD_POSIX } = _svcPortsForTests;
const ssOut = "__SVC_PORTS_BEGIN__\nLISTEN 0 4096 127.0.0.1:6080 0.0.0.0:* users:((\"websockify\",pid=11,fd=3))\nLISTEN 0 511 0.0.0.0:3000 0.0.0.0:* users:((\"node\",pid=12,fd=4))\nLISTEN 0 4096 [::]:22 [::]:* users:((\"sshd\",pid=13,fd=5))\n__SVC_PORTS_END__";
const ssParsed = parseSvcPorts(ssOut, false);
check("ss parse", ssParsed.length === 3 && ssParsed[0].port === 22 && ssParsed[1].process === "node" && ssParsed[2].port === 6080, ssParsed);
const nsParsed = parseSvcPorts("tcp 0 0 0.0.0.0:22 0.0.0.0:* LISTEN 1234/sshd\ntcp 0 0 127.0.0.1:6379 0.0.0.0:* LISTEN 2345/redis-server", false);
check("netstat parse", nsParsed.length === 2 && nsParsed[1].process === "redis-server", nsParsed);
const winParsed = parseSvcPorts("  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1100\n  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       2200\n  TCP    127.0.0.1:9000         127.0.0.1:51000        ESTABLISHED     2200", true);
check("windows parse", winParsed.length === 2 && winParsed[1].port === 8080 && winParsed[1].process === "PID 2200", winParsed);
const winNamed = parseSvcPorts("  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       2200\n\"node.exe\",\"2200\",\"Console\",\"1\",\"50,000 K\"", true);
check("windows tasklist name", winNamed.length === 1 && winNamed[0].process === "node", winNamed);
const lsofParsed = parseSvcPorts("COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nnginx 123 root 6u IPv4 0x1 0t0 TCP *:80 (LISTEN)\nnode 456 user 20u IPv6 0x2 0t0 TCP [::1]:3001 (LISTEN)\nsshd 789 root 3u IPv4 0x3 0t0 TCP 127.0.0.1:22 (LISTEN)", false);
check("lsof parse", lsofParsed.length === 3 && lsofParsed[0].process === "sshd" && lsofParsed[1].process === "nginx" && lsofParsed[2].process === "node", lsofParsed);
const merged = parseSvcPorts("LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nnginx 123 root 6u IPv4 0x1 0t0 TCP *:80 (LISTEN)", false);
check("ss blank + lsof name merge", merged.length === 1 && merged[0].process === "nginx", merged);
const httpMap = parseSvcHttp("__SVC_HTTP_BEGIN\n6080 http 200\n6767 http 404\n8443 https 200\n5901 tcp -\n__SVC_HTTP_END");
check("svc http parse", !!httpMap && httpMap.get(6080)?.kind === "http" && httpMap.get(6080)?.detail === "200"
  && httpMap.get(6767)?.detail === "404" && httpMap.get(8443)?.kind === "https" && httpMap.get(5901)?.kind === "tcp", httpMap && [...httpMap.entries()]);
check("svc http parse: markerless output still parses, garbage yields null", parseSvcHttp("6080 http 200")?.get(6080)?.kind === "http" && parseSvcHttp("no results here") === null);
check("svc http commands carry markers and ports", svcHttpCmdPosix([6080, 6767]).includes("__SVC_HTTP") && svcHttpCmdPosix([6080, 6767]).includes("6080")
  && svcHttpCmdWin([6080]).includes("powershell") && svcHttpCmdWin([6080]).includes("6080"));
// sudo on a TTY can hang in PAM despite -n and swallow the exec
// done-marker; it may only run under timeout with stdin closed.
check("svc ports sudo/lsof only under timeout", SVC_PORTS_CMD_POSIX.includes("timeout 3 sudo -n ss -tlnp </dev/null")
  && SVC_PORTS_CMD_POSIX.includes("timeout 5 lsof") && !/(^|[(;]\s*)sudo /.test(SVC_PORTS_CMD_POSIX));

const peerId = SEED_PEERS[0].server_id;
const putSettings = await call("/api/services/settings", { method: "PUT", token: "test-token-123", body: { autoForward: false, autoPublic: false } });
check("settings PUT", putSettings.status === 200, putSettings.status);
const gotSettings = await (await call("/api/services/settings", { token: "test-token-123" })).json();
check("settings GET reflects", gotSettings.settings && gotSettings.settings.autoPublic === false, gotSettings);
const created = await call(`/api/peers/${peerId}/services`, { method: "POST", token: "test-token-123", body: { name: "svc1-pin", port: 18080, path: "/", visibility: "inherit" } });
check("service create", created.status === 201, created.status);
const list1 = await (await call(`/api/peers/${peerId}/services`, { token: "test-token-123" })).json();
const svc1 = list1.services.find((s) => s.name === "svc1-pin");
check("inherit resolves private from global", !!svc1 && (svc1.isPublic === 0 || svc1.isPublic === false) && svc1.visibilitySource === "global", svc1);
check("GET carries svcPeer + svcSettings", !!list1.svcPeer && !!list1.svcSettings && Array.isArray(list1.candidates), list1.svcPeer);
const patchPeer = await call(`/api/peers/${peerId}`, { method: "PATCH", token: "test-token-123", body: { svcPublic: "public" } });
check("peer override PATCH", patchPeer.status === 200, patchPeer.status);
const list2 = await (await call(`/api/peers/${peerId}/services`, { token: "test-token-123" })).json();
const svc2 = list2.services.find((s) => s.name === "svc1-pin");
check("peer override -> public (source=peer)", !!svc2 && (svc2.isPublic === 1 || svc2.isPublic === true) && svc2.visibilitySource === "peer", svc2);
const gateOpen = await call(`/svc/${peerId}/18080/`);
check("gate: public resolved -> not 401", gateOpen.status !== 401, gateOpen.status);
await call(`/api/peers/${peerId}/services?name=${encodeURIComponent("svc1-pin")}`, { method: "PATCH", token: "test-token-123", body: { name: "svc1-pin", port: 18080, path: "/", visibility: "private" } });
const list3 = await (await call(`/api/peers/${peerId}/services`, { token: "test-token-123" })).json();
const svc3 = list3.services.find((s) => s.name === "svc1-pin");
check("explicit private beats peer public (source=service)", !!svc3 && (svc3.isPublic === 0 || svc3.isPublic === false) && svc3.visibilitySource === "service", svc3);
const gateClosed = await call(`/svc/${peerId}/18080/`);
check("gate: private resolved -> 401", gateClosed.status === 401, gateClosed.status);

console.log(`\nSVC1 standalone: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
