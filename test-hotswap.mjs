import fs from "node:fs";
import { pathToFileURL } from "node:url";
import worker, { BUILD_VERSION, MeshRoom, CLOUD_ALARM_MS } from "./worker/worker.js";

const REGULAR_KEY = "cronmod:regularAt";

function makeRoom({ env = {}, regularAt = Date.now() - 1, loopbackVersion = null } = {}) {
  const values = new Map([[REGULAR_KEY, regularAt]]);
  const aborts = [];
  let alarmAt = regularAt;
  let alarmSets = 0;
  const storage = {
    async getAlarm() { return alarmAt; },
    async setAlarm(at) { alarmAt = at; alarmSets++; },
    async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
    async transaction(operation) { return operation(storage); },
  };
  const state = {
    storage,
    abort(message, options) { aborts.push({ message, options }); },
    waitUntil() {},
  };
  if (loopbackVersion !== null) {
    state.exports = {
      default: {
        async fetch(request) {
          if (new Headers(request.headers).get("x-mesh-token") !== "hotswap-test-token") {
            return new Response("unauthorized", { status: 401 });
          }
          return new Response(loopbackVersion, { status: 200 });
        },
      },
    };
  }
  const room = new MeshRoom(state, {
    MESH_TOKEN: "hotswap-test-token",
    WORKER_ORIGIN: "https://mesh.test",
    ...env,
  });
  return { room, state, values, aborts, alarm: () => alarmAt, alarmSets: () => alarmSets };
}

async function withVersion(version, work) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    calls.push({ url: String(input), headers: new Headers(init.headers || {}) });
    return new Response(version, { status: 200, headers: { "content-type": "text/plain" } });
  };
  try {
    return await work(calls);
  } finally {
    globalThis.fetch = original;
  }
}

export async function runHotswapPins(check) {
  const token = "hotswap-endpoint-token";
  const endpoint = "https://mesh.test/internal/build-version";
  const ctx = {};
  const good = await worker.fetch(new Request(endpoint, { headers: { "x-mesh-token": token } }), { MESH_TOKEN: token }, ctx);
  const goodBody = await good.text();
  const unauthorized = await worker.fetch(new Request(endpoint), { MESH_TOKEN: token }, ctx);
  const wrongMethod = await worker.fetch(new Request(endpoint, { method: "POST", headers: { "x-mesh-token": token } }), { MESH_TOKEN: token }, ctx);
  check("HOTSWAP endpoint: authenticated GET returns exactly the build version string",
    good.status === 200 && goodBody === BUILD_VERSION && !goodBody.includes("\n")
      && good.headers.get("cache-control") === "no-store");
  check("HOTSWAP endpoint: unauthenticated and non-GET callers never receive the version",
    unauthorized.status === 401 && wrongMethod.status === 405
      && !(await unauthorized.text()).includes(BUILD_VERSION) && !(await wrongMethod.text()).includes(BUILD_VERSION));

  {
    const { room, aborts } = makeRoom();
    let seen = [];
    const result = await withVersion(BUILD_VERSION, (calls) => {
      seen = calls;
      return room.checkBuildVersionAndMaybeAbort();
    });
    check("HOTSWAP version check: equal versions leave the room running",
      result.status === "current" && aborts.length === 0
        && seen.length === 1 && seen[0].url === "https://mesh.test/internal/build-version"
        && seen[0].headers.get("x-mesh-token") === "hotswap-test-token");
  }

  {
    const { room } = makeRoom();
    const response = await room.fetch(new Request("https://mesh-room/internal/wsauto-status"));
    const status = await response.json();
    check("HOTSWAP probe: the existing room diagnostic exposes the running DO build version",
      response.status === 200 && status.gen === "wsauto1" && status.buildVersion === BUILD_VERSION);
  }

  {
    const { room, aborts } = makeRoom({ env: { WORKER_ORIGIN: "" }, loopbackVersion: "20261202T120000Z-loopback" });
    const result = await room.checkBuildVersionAndMaybeAbort();
    check("HOTSWAP version check: loopback Worker entrypoint is the no-public-origin fallback",
      result.status === "aborted" && aborts.length === 1 && result.newVersion === "20261202T120000Z-loopback");
  }

  {
    const { room, aborts } = makeRoom();
    const logs = [];
    const originalLog = console.log;
    console.log = (...args) => logs.push(args.join(" "));
    let result;
    try {
      result = await withVersion("20261202T120000Z-next", () => room.checkBuildVersionAndMaybeAbort());
    } finally {
      console.log = originalLog;
    }
    check("HOTSWAP version check: a stale idle room logs old -> new and aborts once",
      result.status === "aborted" && aborts.length === 1
        && aborts[0].message.includes(BUILD_VERSION) && aborts[0].message.includes("20261202T120000Z-next")
        && aborts[0].options?.retryAlarm === false
        && logs.some((line) => line.includes(BUILD_VERSION) && line.includes("20261202T120000Z-next")));
  }

  const busyCases = [
    ["agent run", (room) => room.agentSteppers.set("run_1", {})],
    ["task", (room) => room.taskAborters.set("task_1", async () => {})],
    ["file transfer", (room) => room.transfers.set("transfer_1", {})],
    ["xcopy", (room) => room.xcopyRuns.add("run_xcopy")],
    ["cron run", (room) => room.cron.executing.add("cron_run_1")],
    ["cron notification", (room) => room.cron.delivering.add("cron_notice_1")],
  ];
  for (const [label, markBusy] of busyCases) {
    const { room, aborts } = makeRoom();
    markBusy(room);
    const result = await withVersion("20261202T120000Z-next", () => room.checkBuildVersionAndMaybeAbort());
    check("HOTSWAP version check: stale room defers while busy with " + label,
      result.status === "deferred" && aborts.length === 0 && result.busy.length > 0);
  }

  {
    const { room, aborts, alarm } = makeRoom();
    room.cron.pulse = async () => {};
    room.cloudPresenceSweep = async () => {};
    room.paseoPresenceSweep = async () => {};
    room.agentSweep = async () => {};
    await withVersion("20261202T120000Z-next", () => room.alarm());
    check("HOTSWAP alarm cadence: a stale idle room aborts after its regular sweep and keeps the next alarm",
      aborts.length === 1 && alarm() - Date.now() >= CLOUD_ALARM_MS - 5000);
  }

  {
    const { room, aborts, alarm } = makeRoom();
    room.transfers.set("transfer_1", {});
    room.cron.pulse = async () => {};
    room.cloudPresenceSweep = async () => {};
    room.paseoPresenceSweep = async () => {};
    room.agentSweep = async () => {};
    await withVersion("20261202T120000Z-next", () => room.alarm());
    check("HOTSWAP alarm cadence: a busy stale room skips abort and retries on the next 120-second alarm",
      aborts.length === 0 && alarm() - Date.now() >= CLOUD_ALARM_MS - 5000
        && alarm() - Date.now() <= CLOUD_ALARM_MS + 5000);
  }

  {
    const source = fs.readFileSync(new URL("./worker/worker.js", import.meta.url), "utf8");
    const deploy = fs.readFileSync(new URL("./deploy/deploy.py", import.meta.url), "utf8");
    check("HOTSWAP deploy: worker carries one replaceable BUILD_VERSION constant",
      (source.match(/__BUILD_VERSION_START__/g) || []).length === 1
        && source.includes("export const BUILD_VERSION = /*__BUILD_VERSION_START__*/"));
    check("HOTSWAP deploy: package step injects a unique timestamp + git hash + dirty build version",
      deploy.includes("def make_build_version(") && deploy.includes('"rev-parse", "--short=7", "HEAD"')
        && deploy.includes('"status", "--porcelain"') && deploy.includes('strftime("%Y%m%dT%H%M%S%fZ")')
        && deploy.includes('"-dirty"') && deploy.includes("code = inject_build_version(code, build_version)")
        && deploy.includes("BUILD_VERSION_RE.subn") && deploy.includes('"WORKER_ORIGIN"')
        && deploy.includes('"enable_ctx_exports"')
        && deploy.includes('"--print-build-version"'));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let passed = 0;
  let failed = 0;
  await runHotswapPins((label, ok, extra) => {
    if (ok) passed++;
    else failed++;
    console.log((ok ? "ok - " : "FAIL - ") + label, extra === undefined ? "" : JSON.stringify(extra));
  });
  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = Number(failed > 0);
}
