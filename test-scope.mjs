import worker, {
  CLOUD_ROLE_ID, MeshRoom, _resetInit, createAgentRun, ensureInit, normalizeLlmSettings,
} from "./worker/worker.js";
import { HTTP_UNAVAILABLE, PEER_UNKNOWN, SCOPED_TOOL_DENIED } from "./worker/device-scope.js";
import { memoryD1 } from "./test-heartbeat.mjs";

export async function runScopePins(check) {
  console.log("== SCOPE: conversation device access ==");
  const DB = memoryD1();
  const prepare = DB.prepare;
  DB.prepare = (sql) => {
    const statement = prepare(sql);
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
  const frames = [], pending = [], commands = [], fileConnections = [], shellDispatches = [], fetches = [], modelCalls = [];
  const waitUntil = (work) => pending.push(work);
  const flush = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
  const env = { DB, MESH_TOKEN: crypto.randomUUID(), WORKER_ORIGIN: "https://platform.scope.test" };
  const room = new MeshRoom({ storage: { async setAlarm() {}, async get() {}, async put() {}, async delete() {} }, waitUntil }, env);
  env.ROOMS = {
    idFromName: (key) => key,
    get: () => ({ fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body);
      if (path === "/internal/broadcast") frames.push(body);
      if (path === "/internal/dispatch") return Response.json(await room.dispatchTask(body.peerId, body.payload, body.conversationId));
      return Response.json({ ok: true });
    } }),
  };
  const api = (path, body, method = body ? "POST" : "GET", auth = env.MESH_TOKEN) => worker.fetch(new Request(`${env.WORKER_ORIGIN}${path}`, {
    method, headers: { "x-mesh-token": auth, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }), env, { waitUntil });
  const save = (deviceScope, id = "scope-test") => api(`/api/conversations/${id}`, { deviceScope }, "PATCH");
  const scopedRun = { id: "scoped", peer_id: CLOUD_ROLE_ID, conversation_id: "scope-test", mode: "bypass" };
  const execute = (name, args, run = scopedRun) => room.agentExecTool(run, name, args);
  const readRun = (id) => DB.sqlite.prepare("SELECT * FROM agent_runs WHERE id = ?").get(id);
  const eventCount = (kind) => DB.sqlite.prepare("SELECT COUNT(*) AS count FROM messages WHERE kind = ?").get(kind).count;
  const toolResult = (id) => JSON.parse(DB.sqlite.prepare("SELECT result_json FROM agent_steps WHERE run_id = ? AND kind = 'tool' ORDER BY created DESC LIMIT 1").get(id)?.result_json || "null");
  const same = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);
  const scope = ["srv_visible", "srv_visible_offline"];
  const command = "printf scope-check";
  const agentArgs = { command, targets: ["@visible"] };
  const origFetch = globalThis.fetch;
  const endpoint = { id: "scope-model", base_url: "https://model.scope.test/v1", default_model: "local", max_retries: 0 };
  const mockRun = async (name, args, mode = "ask") => {
    const run = await createAgentRun(env, { conversationId: "scope-test", mode, endpoint, model: "local", settings: normalizeLlmSettings(null), instruction: "作用域测试" });
    DB.sqlite.prepare("UPDATE agent_runs SET queue_json = ? WHERE id = ?").run(JSON.stringify([{ id: `tool-${run.id}`, name, arguments: JSON.stringify(args) }]), run.id);
    await room.stepAgentRun(run.id);
    return readRun(run.id);
  };

  try {
    DB.sqlite.exec("ALTER TABLE conversations DROP COLUMN device_scope");
    _resetInit();
    await ensureInit(env);
    check("SCOPE migrates an existing conversation table and leaves main unrestricted", DB.sqlite.prepare("SELECT device_scope FROM conversations WHERE id = 'main'").get()?.device_scope === null);
    const stamp = Date.now();
    DB.sqlite.exec("INSERT INTO conversations (id, title) VALUES ('scope-test','测试会话'),('scope-other','其他会话')");
    const addPeer = DB.sqlite.prepare("INSERT INTO peers (server_id, name, at_name, ssh_host, groups_json, online, last_seen) VALUES (?, ?, ?, ?, '[\"both\"]', ?, ?)");
    addPeer.run("srv_visible", "Visible", "visible", "", 1, stamp);
    addPeer.run("srv_hidden", "Hidden Host", "hidden", "protected.scope.test", 1, stamp);
    addPeer.run("srv_visible_offline", "Visible offline", "visible-offline", "", 0, stamp);
    addPeer.run("srv_hidden_offline", "Hidden offline", "hidden-offline", "2606:4700:4700::1111", 0, stamp);
    DB.sqlite.prepare("INSERT INTO paseo_cloud_peers (id, home) VALUES (?, '/fixture')").run("srv_visible");
    DB.sqlite.prepare("INSERT INTO paseo_cloud_peers (id, home) VALUES (?, '/fixture')").run("srv_hidden_offline");
    DB.sqlite.prepare("INSERT INTO paseo_cloud_peers (id, home) VALUES (?, '/fixture')").run("srv_visible_offline");
    DB.sqlite.prepare("INSERT INTO ssh_cloud_peers (id, name, at_name, host, user) VALUES (?, ?, ?, ?, ?)").run("srv_hidden", "Hidden Host", "hidden", "8.8.4.4", "fixture");
    DB.sqlite.prepare("INSERT INTO llm_endpoints (id, name, base_url, default_model, max_retries, is_default) VALUES (?, 'Scope model', ?, ?, 0, 1)").run(endpoint.id, endpoint.base_url, endpoint.default_model);
    DB.sqlite.prepare("INSERT INTO mcp_servers (id,name,url,enabled,created_at,updated_at) VALUES ('scope-mcp','fixture','https://mcp.scope.test',1,?,?)").run(stamp, stamp);
    check("SCOPE update requires authentication", (await api("/api/conversations/scope-test", { deviceScope: [] }, "PATCH", "")).status === 401);
    const frameStart = frames.length;
    const update = await save([...scope, scope[0]]);
    const listed = await api("/api/conversations").then((response) => response.json());
    check("SCOPE persists a deduplicated allowlist and broadcasts the conversation update", update.ok
      && same((await update.json()).conversation?.deviceScope, scope)
      && same(listed.conversations.find((item) => item.id === "scope-test")?.deviceScope, scope)
      && frames.slice(frameStart).some(({ type }) => type === "conversations"));
    check("SCOPE rejects malformed and unregistered settings", (await save("all")).status === 400 && (await save(["srv_missing"])).status === 400);
    DB.sqlite.prepare("INSERT INTO messages (id, ts, sender, text, conversation_id) VALUES ('scope-fork', ?, 'user', '分支测试', 'scope-test')").run(stamp);
    const fork = await api("/api/messages/fork", { messageId: "scope-fork", conversationId: "scope-test" });
    check("SCOPE fork inherits the allowlist", fork.ok && same((await fork.json()).conversation?.deviceScope, scope));

    room.agentExecCommandOnPeer = async (id) => { commands.push(id); return { ok: true, stdout: "fixture" }; };
    room.cloudPeerConfig = async (id) => { fileConnections.push(id); return null; };
    room.paseoPeerConfig = async (id) => { fileConnections.push(id); return null; };
    room.adapters.set("srv_visible", { send: (frame) => shellDispatches.push(JSON.parse(frame)) });
    room.adapters.set("srv_hidden", { send: (frame) => shellDispatches.push(JSON.parse(frame)) });
    for (const target of ["srv_hidden", "@hidden", "Hidden Host", "srv_missing"]) {
      const result = await execute("run_on_peers", { command, targets: ["@visible", target] });
      check(`SCOPE explicit fan-out rejects the entire order for ${target}`, same(result, PEER_UNKNOWN) && commands.length === 0);
    }
    addPeer.run("srv_new", "New Device", "new-device", "", 1, stamp);
    const online = await execute("run_on_peers", { command, targets: "online" });
    const offline = await execute("run_on_peers", { command, targets: ["visible-offline"] });
    check("SCOPE online fan-out only sees allowed online peers and offline replies identify only allowed peers", online.ok
      && same(commands, ["srv_visible"]) && offline.results?.[0]?.peer_id === "srv_visible_offline");
    commands.length = 0;
    for (const marker of ["protected.scope.test", "8.8.4.4", "@hidden", "srv_hidden", "/svc/hidden/8080/"]) {
      check(`SCOPE rejects a command containing the registered marker ${marker}`, same(await execute("run_on_peers", { ...agentArgs, command: `printf '%s' '${marker}'` }), PEER_UNKNOWN)
        && commands.length === 0);
    }
    for (const name of ["list_dir", "read_file", "write_file"]) {
      const hidden = await execute(name, { peer_id: "@hidden", path: "/fixture", content: "fixture" });
      const absent = await execute(name, { peer_id: "srv_missing", path: "/fixture", content: "fixture" });
      check(`SCOPE ${name} refuses before opening any file channel`, same(hidden, absent) && same(hidden, PEER_UNKNOWN) && fileConnections.length === 0);
    }
    const copy = (source, ...targets) => ({ source_peer_id: source, source_path: "/fixture/demo", targets: targets.map((peer_id) => ({ peer_id, dest_dir: "/fixture" })) });
    for (const request of [copy("@hidden", "@visible"), copy("@visible", "@visible-offline", "@hidden")]) {
      const result = await room.agentXCopyPrecheck(scopedRun, request);
      check(`SCOPE copy rejects ${request.source_peer_id === "@hidden" ? "the source" : "one excluded destination"} before any preflight reads`, same(result.error, PEER_UNKNOWN) && !fileConnections.length);
    }

    const putService = DB.sqlite.prepare("INSERT INTO peer_services (peer_id, name, port, path, created) VALUES (?, 'fixture', 8080, '/', ?)");
    const putSample = DB.sqlite.prepare("INSERT INTO monitor_samples (peer_id, ts, cpu) VALUES (?, ?, 95)");
    const putAlert = DB.sqlite.prepare("INSERT INTO monitor_alerts (id, peer_id, peer_name, metric, value, threshold, ts) VALUES (?, ?, ?, 'cpu', 95, 90, ?)");
    for (const id of ["srv_visible", "srv_hidden"]) {
      putService.run(id, stamp); putSample.run(id, stamp); putAlert.run(id, id, id, stamp);
    }
    DB.sqlite.prepare("INSERT INTO monitor_config (id, json, updated) VALUES (1, ?, ?)").run(JSON.stringify({ enabled: true, peerIds: ["srv_visible", "srv_hidden"] }), stamp);
    const query = (action) => execute("platform_query", { action });
    check("SCOPE platform_query peers includes only allowed peers and the cloud role", same((await query("peers")).peers?.map((peer) => peer.id).sort(), [...scope, CLOUD_ROLE_ID].sort()));
    check("SCOPE platform_query services filters joined peers", same((await query("services")).services?.map((item) => item.peer_id), ["srv_visible"]));
    const monitor = await query("monitor");
    check("SCOPE monitor summary filters samples and alerts before truncation", same(monitor.peers?.map((item) => item.peerId), ["srv_visible"])
      && same(monitor.alerts?.map((item) => item.peerId), ["srv_visible"]));
    for (const action of ["conversations", "usage", "settings", "tasks", "runs", "approvals"]) {
      check(`SCOPE global platform query ${action} is unavailable`, same(await query(action), SCOPED_TOOL_DENIED));
    }
    const service = (action, peerId = "srv_hidden") => execute("platform_service", { action, peerId, name: "fixture", port: 8081, path: "/" });
    check("SCOPE service list filters and add/delete/probe reject hidden targets", same((await service("list")).services?.map((item) => item.peer_id), ["srv_visible"])
      && same(await service("add"), PEER_UNKNOWN) && same(await service("delete"), PEER_UNKNOWN) && same(await service("probe"), PEER_UNKNOWN)
      && DB.sqlite.prepare("SELECT COUNT(*) AS count FROM peer_services WHERE peer_id = 'srv_hidden'").get().count === 1);
    check("SCOPE backup export and import generate no platform action", same(await execute("platform_backup", { action: "export" }), SCOPED_TOOL_DENIED)
      && same(await execute("platform_backup", { action: "import" }), SCOPED_TOOL_DENIED) && eventCount("platform_action") === 0);

    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      if (url.hostname === "model.scope.test") {
        modelCalls.push(JSON.parse(options.body));
        return Response.json({ choices: [{ message: { content: "本地模型回复" } }] });
      }
      fetches.push(url.href);
      if (url.pathname === "/redirect") return new Response(null, { status: 302, headers: { location: "https://mirror.scope.test/svc/srv_hidden/8080/" } });
      if (url.pathname === "/scope-change") {
        await save(scope);
        return new Response(null, { status: 302, headers: { location: "https://protected.scope.test/" } });
      }
      return new Response("fixture", { headers: { "content-type": "text/plain" } });
    };
    check("SCOPE MCP calls and historical output paging are disabled before any transport", same(await execute("mcp__fixture__noop", {}), SCOPED_TOOL_DENIED)
      && same(await execute("read_tool_output", { output_id: "fixture" }), SCOPED_TOOL_DENIED) && fetches.length === 0);
    const blockedUrls = [
      ["Worker origin", "http://PLATFORM.scope.test.:8080/api/peers"],
      ["service path on a different origin", "https://mirror.scope.test/svc/srv_hidden/8080/"],
      ["encoded service path", "https://mirror.scope.test/svc/%68idden/8080/"],
      ["registered SSH hostname", "https://PrOtEcTeD.scope.test./"],
      ["cloud SSH IPv4", "http://8.8.4.4/"],
      ["hex IPv4", "http://0x08080404/"],
      ["octal IPv4", "http://010.010.04.04/"],
      ["decimal IPv4", "http://134743044/"],
      ["IPv4-mapped IPv6", "http://[::ffff:8.8.4.4]/"],
      ["registered IPv6", "https://[2606:4700:4700:0000:0000:0000:0000:1111]/"],
      ...["localhost", "127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.0.1", "169.254.1.1", "100.64.1.1", "224.0.0.1", "[::1]", "[fd00::1]", "[fe80::1]", "[::ffff:127.0.0.1]"].map((host) => [host, `http://${host}/`]),
    ];
    for (const [kind, url] of blockedUrls) {
      check(`SCOPE http_fetch blocks ${kind} before fetch`, same(await execute("http_fetch", { url }), HTTP_UNAVAILABLE) && fetches.length === 0);
    }
    const redirect = "https://public.scope.test/redirect";
    check("SCOPE http_fetch rechecks the redirect hop before dispatch", same(await execute("http_fetch", { url: redirect }), HTTP_UNAVAILABLE) && same(fetches, [redirect]));
    await save(null);
    const liveRedirect = "https://public.scope.test/scope-change";
    check("SCOPE http_fetch observes a scope change between redirect hops", same(await execute("http_fetch", { url: liveRedirect }), HTTP_UNAVAILABLE) && fetches.at(-1) === liveRedirect);
    check("SCOPE permits ordinary public HTTP under restriction", (await execute("http_fetch", { url: "https://public.scope.test/allowed" })).ok && fetches.at(-1) === "https://public.scope.test/allowed");

    const count = eventCount("approval");
    const deniedRun = await mockRun("run_on_peers", { command, targets: ["@visible", "@hidden"] });
    const deniedCopy = await mockRun("copy_to_peer", copy("@visible", "@hidden"));
    const deniedHttp = await mockRun("http_fetch", { method: "POST", url: "https://platform.scope.test/fixture" });
    check("SCOPE pre-approval rejects fan-out, copy and HTTP writes without an approval card", eventCount("approval") === count
      && same(toolResult(deniedRun.id), PEER_UNKNOWN) && same(toolResult(deniedCopy.id), PEER_UNKNOWN) && same(toolResult(deniedHttp.id), HTTP_UNAVAILABLE));
    const pendingRun = await mockRun("run_on_peers", agentArgs);
    const approval = JSON.parse(pendingRun.pending_approval_json || "null");
    const tightened = await save([]);
    const approved = approval && await api(`/api/agent-runs/${pendingRun.id}/approve`, { approvalId: approval.approvalId, decision: "approved", confirmText: approval.confirmWord });
    await room.stepAgentRun(pendingRun.id);
    check("SCOPE prior approval cannot override a newly tightened scope", pendingRun.status === "awaiting_approval" && tightened.ok
      && approved?.ok && same(toolResult(pendingRun.id), PEER_UNKNOWN) && !commands.length);
    DB.sqlite.prepare("UPDATE agent_runs SET status = 'done' WHERE conversation_id = ?").run("scope-test");
    const empty = await api("/api/messages", { conversationId: "scope-test", text: "你好 @云端" });
    const emptyData = await empty.json();
    const emptyId = DB.sqlite.prepare("SELECT id FROM agent_runs WHERE batch_id = ?").get(emptyData.message?.batchId ?? "")?.id;
    if (emptyId) await room.stepAgentRun(emptyId);
    const emptyModel = modelCalls.at(-1);
    check("SCOPE empty list supports pure cloud chat and hides backup and MCP tool schemas", empty.ok && readRun(emptyId)?.status === "done"
      && emptyModel?.messages[0]?.content.includes("本会话设备范围受限") && !emptyModel?.messages[0]?.content.includes("@visible")
      && !emptyModel?.tools?.some((tool) => tool.function.name === "platform_backup" || tool.function.name.startsWith("mcp__"))
      && !fetches.some((url) => url.includes("mcp.scope.test")) && (await execute("calculate", { expression: "1 + 1" })).ok);

    await save(scope);
    const blockedMention = await api("/api/messages", { text: "@all @hidden /exec printf fixture", conversationId: "scope-test" });
    const manualAgent = await api("/api/agent-runs", { instruction: "查看状态", peerId: "srv_hidden", conversationId: "scope-test" });
    check("SCOPE manual @ and direct agent routing reject mixed/outside targets with Chinese feedback", blockedMention.status === 403
      && (await blockedMention.json()).message.includes("当前会话范围") && manualAgent.status === 404 && shellDispatches.length === 0);
    const manual = await api("/api/messages", { text: "/exec @group:both printf fixture", conversationId: "scope-test" });
    check("SCOPE direct /exec group dispatch uses the intersection", manual.ok && same(shellDispatches.map((item) => item.forPeer), ["srv_visible"]));
    const collective = await api("/api/messages", { text: "查看每台设备的内存", conversationId: "scope-test" });
    const collectiveData = await collective.json();
    const batchId = collectiveData.message?.batchId ?? "";
    const snapshot = JSON.parse(DB.sqlite.prepare("SELECT resolution_json FROM batch_collective_resolutions WHERE batch_id = ?").get(batchId)?.resolution_json || "{}");
    const collectiveId = DB.sqlite.prepare("SELECT id FROM agent_runs WHERE batch_id = ?").get(batchId)?.id;
    await save([]);
    if (collectiveId) await room.stepAgentRun(collectiveId);
    const collectivePrompt = modelCalls.at(-1)?.messages[0]?.content || "";
    const collectiveReply = DB.sqlite.prepare("SELECT text FROM messages WHERE batch_id = ? AND sender <> 'user'").get(batchId)?.text || "";
    check("SCOPE collective pre-resolution is scoped and re-filtered for model roster and reply after tightening", collective.ok
      && same(snapshot.targetIds, ["srv_visible"]) && same(snapshot.skippedOfflineIds, ["srv_visible_offline"])
      && !/@(?:hidden|visible)/.test(collectivePrompt) && !/@(?:hidden|visible)/.test(collectiveReply));

    await save(scope);
    const cronCreate = (name, ids, run = scopedRun) => execute("platform_cron", { action: "create", name, peerIds: ids, kind: "command", command,
      schedule: { type: "cron", expression: "*/5 * * * *", timezone: "UTC" } }, run);
    check("SCOPE cron creation rejects mixed targets without a partial job", same(await cronCreate("blocked job", ["srv_visible", "srv_hidden"]), PEER_UNKNOWN)
      && DB.sqlite.prepare("SELECT COUNT(*) AS count FROM cron_jobs").get().count === 0);
    const visibleJob = await cronCreate("visible job", ["srv_visible"]);
    const foreignJob = await cronCreate("foreign job", ["srv_visible"], { ...scopedRun, conversation_id: "scope-other" });
    await save([...scope, "srv_hidden"]);
    const shrunkJob = await cronCreate("shrunk job", ["srv_visible", "srv_hidden"]);
    await save(scope);
    const jobId = shrunkJob.job?.id;
    const ownerId = visibleJob.job?.id;
    if (jobId && ownerId && foreignJob.job?.id) {
      const cronLog = DB.sqlite.prepare("INSERT INTO cron_runs (id, job_id, job_name, peer_id, peer_name, kind, origin, revision, trigger, planned_at, attempt, status, notification_status) VALUES (?, ?, 'fixture', 'srv_visible', 'Visible', 'command', '', 1, 'manual', ?, 1, 'success', 'not_requested')");
      cronLog.run(`cronlog_${crypto.randomUUID()}`, ownerId, Date.now());
      cronLog.run(`cronlog_${crypto.randomUUID()}`, foreignJob.job.id, Date.now());
      DB.sqlite.prepare("UPDATE cron_jobs SET next_at = ? WHERE id = ?").run(Date.now(), jobId);
      await room.cron.pulse(false);
      await flush();
    }
    const jobs = await execute("platform_cron", { action: "list" });
    const logs = await execute("platform_cron", { action: "logs" });
    check("SCOPE cron list/logs show only current in-scope jobs and their logs", visibleJob.ok && foreignJob.ok && shrunkJob.ok
      && same(jobs.jobs?.map((job) => job.id), [ownerId]) && same(logs.logs?.map((row) => row.jobId), [ownerId]));
    check("SCOPE cron mutation cannot reach an out-of-scope or foreign job", same(await execute("platform_cron", { action: "pause", jobId }), PEER_UNKNOWN)
      && same(await execute("platform_cron", { action: "delete", jobId: foreignJob.job?.id }), PEER_UNKNOWN));
    const skipped = DB.sqlite.prepare("SELECT status, reason FROM cron_runs WHERE job_id = ?").all(jobId ?? "");
    check("SCOPE scheduled cron rechecks all targets, skips and audits before dispatch", skipped.length === 2
      && skipped.every((row) => row.status === "skipped" && row.reason === "device_scope") && shellDispatches.length === 1);

    DB.sqlite.prepare("UPDATE conversations SET device_scope = 'null' WHERE id = ?").run("scope-test");
    check("SCOPE fail-closed for corrupt or missing conversation scopes", same(await execute("run_on_peers", agentArgs), PEER_UNKNOWN)
      && same(await execute("run_on_peers", agentArgs, { ...scopedRun, conversation_id: "absent" }), PEER_UNKNOWN));
    await save(null);
    const allOnline = await execute("run_on_peers", { command, targets: "online" });
    check("SCOPE unset scope preserves fan-out, global queries and HTTP", allOnline.ok && same([...commands].sort(), ["srv_hidden", "srv_new", "srv_visible"])
      && (await query("conversations")).ok && (await execute("http_fetch", { url: "https://protected.scope.test/" })).ok);
  } finally {
    globalThis.fetch = origFetch;
    await flush();
    DB.sqlite.close();
    _resetInit();
  }
}
