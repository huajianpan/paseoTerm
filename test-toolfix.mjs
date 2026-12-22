// TOOLFIX pins: JSON-stringified array/object tool arguments are accepted
// only when they parse to the schema-declared root type. Existing peer,
// path, command-risk and cron validators remain the final authority.
import crypto from "node:crypto";
import {
  MeshRoom, createMemoryDB, ensureInit, _resetInit, markPeerOnline,
  encryptCloudSshKey, _setCloudSshEngineForTests,
  CLOUD_ROLE_ID, CLOUD_ROLE_TOOLS, CLOUD_TOOL_JSON_CONTAINERS,
  normalizeSchemaContainerArgs, parseAgentArgs, validatePlatformToolArgs,
} from "./worker/worker.js";

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("  ok -", name); }
  else { fail++; console.log("  FAIL -", name, extra === undefined ? "" : JSON.stringify(extra)); }
}

function containerParams() {
  const found = {};
  for (const tool of CLOUD_ROLE_TOOLS) {
    const props = tool.function.parameters.properties || {};
    for (const [name, schema] of Object.entries(props)) {
      const types = Array.isArray(schema.anyOf) ? schema.anyOf.map((part) => part.type) : [schema.type];
      const type = types.find((item) => item === "array" || item === "object");
      if (type) (found[tool.function.name] ||= {})[name] = type;
    }
  }
  return found;
}

function stable(value) {
  return JSON.stringify(Object.fromEntries(Object.entries(value).sort().map(([tool, params]) => [tool, Object.fromEntries(Object.entries(params).sort())])));
}

console.log("== TOOLFIX: schema audit and JSON-container coercion ==");
{
  const schemaContainers = containerParams();
  const tolerantContainers = JSON.parse(JSON.stringify(CLOUD_TOOL_JSON_CONTAINERS));
  check("TOOLFIX: every array/object cloud-tool parameter is covered by the shared coercion map",
    stable(schemaContainers) === stable(tolerantContainers), { schemaContainers, tolerantContainers });

  const advertised = Object.entries(CLOUD_TOOL_JSON_CONTAINERS).every(([toolName, params]) => {
    const tool = CLOUD_ROLE_TOOLS.find((item) => item.function.name === toolName);
    return tool && tool.function.description.includes("不要传 JSON 字符串")
      && Object.keys(params).every((param) => tool.function.parameters.properties[param].description.includes("不要传 JSON 字符串"));
  });
  check("TOOLFIX: every tolerant parameter advertises that callers must pass the container itself",
    advertised);

  const wrongRoots = [
    ["copy_to_peer", { source_peer_id: "source", source_path: "a.txt", targets: '{"peer_id":"target","dest_dir":"in"}' }],
    ["http_fetch", { url: "https://api.test/", headers: '["X-Test"]' }],
    ["platform_cron", { action: "create", name: "pin", kind: "agent", peerIds: '{"id":"source"}', schedule: "{}", prompt: "pwd" }],
    ["platform_cron", { action: "create", name: "pin", kind: "agent", peerIds: '["source"]', schedule: "[]", prompt: "pwd" }],
  ];
  check("TOOLFIX: JSON strings with the wrong root type still fail the original bad_args validation",
    wrongRoots.every(([name, args]) => !!validatePlatformToolArgs(name, args)));

  const mcpSchema = {
    type: "object",
    properties: {
      items: { type: "array", items: { type: "string" } },
      options: { type: "object" },
      mixed: { anyOf: [{ type: "string" }, { type: "array" }] },
    },
  };
  const mcpArgs = normalizeSchemaContainerArgs(mcpSchema, {
    items: '["a","b"]', options: '{"x":1}', mixed: '["c"]',
  });
  check("TOOLFIX: dynamic MCP schemas use the same helper for top-level array/object parameters",
    Array.isArray(mcpArgs.items) && mcpArgs.items.join(",") === "a,b"
      && mcpArgs.options?.x === 1 && Array.isArray(mcpArgs.mixed) && mcpArgs.mixed[0] === "c");
}

const MASTER = Buffer.from(crypto.randomBytes(32)).toString("base64");
const env = { DB: createMemoryDB(), MESH_TOKEN: "TOOLFIX_TEST_TOKEN", SSH_MASTER_KEY: MASTER };
_resetInit();
await ensureInit(env);
const peers = [
  { id: "srv_toolfix_source", at: "source", host: "source.test", home: "/home/source" },
  { id: "srv_toolfix_target", at: "target", host: "target.test", home: "/home/target" },
];
for (const peer of peers) {
  const enc = await encryptCloudSshKey(MASTER, "FAKE-TOOLFIX-KEY");
  await env.DB.prepare("INSERT OR IGNORE INTO peers (server_id, name, at_name, relay, providers, groups_json, note, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(peer.id, peer.at + "peer", peer.at, "", "[]", "[]", "TOOLFIX pin peer", "ssh").run();
  await markPeerOnline(env, peer.id, true);
  await env.DB.prepare("INSERT OR REPLACE INTO ssh_cloud_peers (id, name, at_name, host, port, user, sandbox_dir, fingerprint, key_enc, key_iv, enabled, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(peer.id, peer.at, peer.at, peer.host, 22, "tester", "~/paseo-mesh-files", "SHA256:toolfix", enc.keyEnc, enc.keyIv, 1, Date.now()).run();
}
const execCalls = [];
_setCloudSshEngineForTests({
  async exec(cfg, command) {
    execCalls.push({ host: cfg.host, command });
    return { exitCode: 0, stdout: "ok:" + cfg.host, stderr: "", error: "", timedOut: false };
  },
  async fsHome(cfg) {
    return { home: cfg.host === "source.test" ? "/home/source" : "/home/target" };
  },
  async fsList(cfg, abs) {
    if (cfg.host === "source.test" && abs === "/home/source") {
      return { entries: [{ name: "a.txt", type: "file", size: 5 }] };
    }
    return { entries: [] };
  },
});

const room = new MeshRoom({}, env);
const run = { id: "toolfix-pin-run", peer_id: CLOUD_ROLE_ID, batch_id: "toolfix-pin-batch", instruction: "pwd", step_no: 0, mode: "auto" };
const settings = { agent_exec_tool_timeout_max_s: 30, agent_result_cap_chars: 64000, redact_tool_results: true };
try {
  console.log("== TOOLFIX: run_on_peers and copy_to_peer execution ==");
  const stringifiedCall = {
    name: "run_on_peers",
    arguments: JSON.stringify({ command: "pwd", targets: JSON.stringify(["@source", "target"]) }),
  };
  const parsed = parseAgentArgs(stringifiedCall);
  const fanout = await room.agentExecTool(run, "run_on_peers", parsed, settings);
  check("TOOLFIX: run_on_peers accepts a JSON-stringified target array from the model call and executes it",
    Array.isArray(parsed.targets) && validatePlatformToolArgs("run_on_peers", parsed) === ""
      && fanout.ok === true && fanout.succeeded === 2 && fanout.failed === 0
      && fanout.results.map((item) => item.peer).sort().join(",") === "@source,@target"
      && execCalls.map((item) => item.host).sort().join(",") === "source.test,target.test",
    { parsed, fanout, execCalls });

  const invalidTargets = [
    '["@source", 7]',
    '["@source"',
    '{"targets":["@source"]}',
    '"online"',
    "@source",
    "[]",
  ];
  const beforeInvalid = execCalls.length;
  const invalidResults = [];
  for (const targets of invalidTargets) {
    const invalidCall = parseAgentArgs({
      name: "run_on_peers",
      arguments: JSON.stringify({ command: "pwd", targets }),
    });
    invalidResults.push(await room.agentExecTool(run, "run_on_peers", invalidCall, settings));
  }
  check("TOOLFIX: malformed JSON, wrong element types and a bare single target remain bad_args with no execution",
    invalidTargets.every((targets) => !!validatePlatformToolArgs("run_on_peers", { command: "pwd", targets }))
      && invalidResults.every((result) => result.ok === false && result.error_kind === "bad_args" && /targets/.test(result.error))
      && execCalls.length === beforeInvalid,
    { invalidResults, calls: execCalls.slice(beforeInvalid) });

  const copyArgs = {
    source_peer_id: peers[0].id,
    source_path: "a.txt",
    targets: JSON.stringify([{ peer_id: peers[1].id, dest_dir: "in" }]),
  };
  const copyPrecheck = await room.agentXCopyPrecheck(run, copyArgs);
  check("TOOLFIX: copy_to_peer accepts a JSON-stringified targets array and resolves every destination",
    validatePlatformToolArgs("copy_to_peer", copyArgs) === ""
      && copyPrecheck.resolved?.srcAbs === "/home/source/a.txt"
      && copyPrecheck.resolved?.legs?.length === 1
      && copyPrecheck.resolved.legs[0].destDir === "/home/target/in",
    copyPrecheck);

  console.log("== TOOLFIX: platform tool execution ==");
  const originalFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url: String(url), headers: new Headers(init.headers) });
    return Response.json({ ok: true }, { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const httpArgs = { url: "https://api.test/stringified", headers: JSON.stringify({ "X-Stringified": "yes" }) };
    const http = await room.agentExecTool(run, "http_fetch", httpArgs, settings);
    check("TOOLFIX: http_fetch accepts a JSON-stringified headers object and forwards it",
      validatePlatformToolArgs("http_fetch", httpArgs) === ""
        && http.ok === true && fetchCalls.length === 1
        && fetchCalls[0].headers.get("x-stringified") === "yes",
      { http, fetchCalls });
  } finally {
    globalThis.fetch = originalFetch;
  }

  let cronRequest = null;
  room.cron = {
    async fetch(request, url) {
      cronRequest = { method: request.method, path: url.pathname, body: await request.json() };
      return Response.json({ ok: true, job: { id: "cronjob_11111111-1111-4111-8111-111111111111" } });
    },
  };
  const cronArgs = {
    action: "create", name: "toolfix-pin", kind: "agent",
    peerIds: JSON.stringify([peers[0].id]),
    schedule: JSON.stringify({ type: "cron", expression: "0 9 * * *" }),
    prompt: "检查版本",
  };
  const cron = await room.agentExecTool(run, "platform_cron", cronArgs, settings);
  check("TOOLFIX: platform_cron accepts stringified peerIds and schedule, preserving the default timezone",
    validatePlatformToolArgs("platform_cron", cronArgs) === ""
      && cron.ok === true && cronRequest?.method === "POST" && cronRequest.path === "/internal/cron/jobs"
      && Array.isArray(cronRequest.body.peerIds) && cronRequest.body.peerIds[0] === peers[0].id
      && cronRequest.body.schedule.type === "cron" && cronRequest.body.schedule.timezone === "Asia/Shanghai",
    { cron, cronRequest });
} finally {
  _setCloudSshEngineForTests(null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
