import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import worker, { MeshRoom, SCHEMA, _resetInit, decryptCloudSshKey, encryptCloudSshKey } from "./worker/worker.js";
import { CRON_GEN, CRON_REGULAR_KEY, CRON_WAKE_KEY, CronJobs } from "./worker/cron-jobs.js";
import { CRON_DAY, cronDecision, cronExample, cronPreview, cronWebhookHeaders, cronWebhookUrl, renderCronTemplate } from "./worker/cron-rules.js";

const at = (value) => Date.parse(value);
const iso = (value) => new Date(value).toISOString();
const schedule = (expression, timezone = "UTC") => ({ type: "cron", expression, timezone });
const occurrences = (expression, after, timezone, count = 1) => cronPreview(schedule(expression, timezone), at(after), count).times.map(iso);

export function sqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SCHEMA);
  const wrap = (sql, params = []) => ({
    bind: (...values) => wrap(sql, values),
    run: () => {
      const result = sqlite.prepare(sql).run(...params);
      return { meta: { changes: result.changes } };
    },
    all: () => ({ results: sqlite.prepare(sql).all(...params) }),
    first: () => sqlite.prepare(sql).get(...params) ?? null,
  });
  return {
    sqlite,
    prepare: wrap,
    batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const reply = statements.map((statement) => statement.run());
        sqlite.exec("COMMIT");
        return reply;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

if (process.env.NODE_TEST_CONTEXT) {
  test("month-end schedules skip nonexistent days", () => {
    assert.deepEqual(occurrences("0 9 31 * *", "2026-01-31T09:00:00Z", "UTC", 3), [
      "2026-03-31T09:00:00.000Z", "2026-05-31T09:00:00.000Z", "2026-07-31T09:00:00.000Z",
    ]);
  });

  test("Feb 29 uses leap year and skips the 2100 century", () => {
    assert.deepEqual(occurrences("0 0 29 FEB *", "2028-02-29T00:00:00Z", "UTC"), ["2032-02-29T00:00:00.000Z"]);
    assert.deepEqual(occurrences("0 0 29 2 *", "2096-03-01T00:00:00Z", "UTC"), ["2104-02-29T00:00:00.000Z"]);
  });

  test("weekday names, ranges, numbers, and Sunday aliases agree", () => {
    const after = "2026-11-26T00:00:00Z";
    const preview = occurrences("30 6 * * SUN,MON-FRI", after, "UTC", 5);
    assert.deepEqual(preview, occurrences("30 6 * * 7,1-5", after, "UTC", 5));
    assert.deepEqual(preview, occurrences("30 6 * * 0,1,2,3,4,5", after, "UTC", 5));
    assert.deepEqual(cronPreview(schedule("30 6 * * MON-FRI"), at(after)).builder, { frequency: "week", time: "06:30", weekdays: [1, 2, 3, 4, 5] });
  });

  test("cron day of month and day of week use OR when both restricted", () => {
    assert.deepEqual(occurrences("0 9 1 * MON", "2026-11-25T00:00:00Z", "UTC", 2), ["2026-11-30T09:00:00.000Z", "2026-12-01T09:00:00.000Z"]);
    assert.equal(cronPreview(schedule("0 9 1 * MON")).builder, null);
    assert.deepEqual(cronPreview(schedule("*/2 * * * *")).builder, { frequency: "minute", every: 2 });
  });

  test("IANA time zones convert wall times including non-hour offsets", () => {
    assert.deepEqual(occurrences("0 9 * * *", "2026-11-29T00:30:00Z", "Asia/Shanghai"), ["2026-11-29T01:00:00.000Z"]);
    assert.deepEqual(occurrences("0 9 * * *", "2026-11-29T00:30:00Z", "Asia/Kathmandu"), ["2026-11-29T03:15:00.000Z"]);
    assert.deepEqual(occurrences("0 9 * * *", "2026-11-29T00:30:00Z", "America/New_York"), ["2026-11-29T14:00:00.000Z"]);
  });

  test("DST gaps are skipped and repeated wall minutes have two distinct instants", () => {
    assert.deepEqual(occurrences("30 2 * * *", "2026-03-08T00:00:00Z", "America/New_York"), ["2026-03-09T06:30:00.000Z"]);
    assert.deepEqual(occurrences("30 1 * * *", "2026-11-01T00:00:00Z", "America/New_York", 2), ["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]);
    const once = cronPreview({ type: "once", local: "2026-11-01T01:30", timezone: "America/New_York" }, at("2026-10-31T00:00:00Z"));
    assert.equal(iso(once.times[0]), "2026-11-01T05:30:00.000Z");
    assert.throws(() => cronPreview({ type: "once", local: "2026-03-08T02:30", timezone: "America/New_York" }), /不存在/);
  });

  test("invalid field counts, values, empty occurrences, steps, and zones report errors", () => {
    for (const expression of ["@daily", "* * * *", "61 0 * * *", "0 25 * * *", "0 0 31 FEB *", "*/0 * * * *", "* * * * 8", "0 9 * * FRI-MON", "0 9 * * MON,", "0 9 * * LUN"]) {
      assert.throws(() => cronPreview(schedule(expression)), /cron|没有匹配/, expression);
    }
    assert.throws(() => cronPreview(schedule("* * * * *", "Asia/Nowhere")), /IANA/);
  });

  test("misfire and overlap decisions differentiate active and pending retries", () => {
    const base = { plannedAt: 10_000, graceMs: 60_000, trigger: "scheduled" };
    assert.equal(cronDecision({ ...base, now: 69_999 }), "run");
    assert.equal(cronDecision({ ...base, now: 70_000, active: "running" }), "misfire");
    assert.equal(cronDecision({ ...base, now: 10_000, active: "running" }), "overlap");
    assert.equal(cronDecision({ ...base, now: 10_000, active: "pending" }), "retry_pending");
    assert.equal(cronDecision({ ...base, now: 90_000, trigger: "manual" }), "run");
  });

  test("text and JSON templates render once and escape embedded strings without introducing keys", () => {
    const attackText = 'a\\b\n","injected":true,"text":"{{job.name}}';
    const values = { ...cronExample("command"), "command.output": attackText, "command.exitCode": 17 };
    const json = renderCronTemplate('{"text":"pre {{command.output}} post","result":{{command.exitCode}},"output":{{command.output}}}', "json", values);
    assert.deepEqual(JSON.parse(json), { text: `pre ${attackText} post`, result: 17, output: attackText });
    assert.equal(renderCronTemplate("Hello {{command.output}}", "text", values), "Hello " + attackText);
    assert.throws(() => renderCronTemplate("{{agent.result}}", "text", values), /没有模板变量/);
    assert.throws(() => renderCronTemplate('{"text":{{command.output}}', "json", values), /合法 JSON/);
    assert.throws(() => renderCronTemplate('{"text":"\\{{command.output}}"}', "json", values), /反斜杠/);
  });

  test("Webhook endpoints and headers reject private literals, credentials, redirects-by-header and line breaks", () => {
    for (const url of ["file:///etc/passwd", "http://127.0.0.1/path", "http://2130706433", "http://169.254.169.254", "http://[::1]", "https://user:password@example.org", "http://mesh.example/"]) {
      assert.throws(() => cronWebhookUrl(url, "https://mesh.example"), /Webhook/);
    }
    assert.equal(cronWebhookUrl("http://example.org/path"), "http://example.org/path");
    assert.deepEqual(cronWebhookHeaders([{ name: "Authorization", value: "dummy" }]), [["authorization", "dummy"]]);
    assert.throws(() => cronWebhookHeaders([{ name: "Host", value: "example.org" }]), /无效/);
    assert.throws(() => cronWebhookHeaders([{ name: "X-Test", value: "hello\nAuthorization: dummy" }]), /无效/);
    assert.throws(() => cronWebhookHeaders([{ name: "X-Test", value: "first" }, { name: "x-test", value: "second" }]), /重复/);
  });

  function fixture() {
    const DB = sqliteD1();
    const key = Buffer.alloc(32, 9).toString("base64");
    const background = new Set();
    const states = new Map();
    const starts = [];
    const stops = [];
    const deliveries = [];
    const alarms = [];
    const options = { startError: null, responseCode: 204 };
    const peer = { serverId: "peer-test", name: "muse", online: true, cloud: { enabled: true } };
    const peers = new Map([[peer.serverId, peer]]);
    const ops = {
      peer: async (id) => peers.get(id) ?? null,
      hardBlocked: (command) => command === "blocked-op",
      validCwd: (_, cwd) => cwd.startsWith("/"),
      seal: (text) => encryptCloudSshKey(key, text),
      open: (blob) => decryptCloudSshKey(key, blob.keyEnc, blob.keyIv),
      arm: (stamp) => alarms.push(stamp),
      alarmInfo: async () => ({ cronWakeAt: alarms.at(-1) }),
      background(work) { background.add(work); work.finally(() => background.delete(work)); },
      start: async (row, spec) => {
        starts.push({ row, spec });
        if (options.startError) return { reason: options.startError };
        if (!peers.get(row.peer_id)?.online) return { reason: "peer_offline" };
        states.set(row.id, { task_status: "running" });
      },
      observe: async (row) => states.get(row.id) ?? {},
      stop: async (row, reason) => {
        stops.push(reason);
        const result = { ...states.get(row.id), task_status: "timeout", task_ended: row.deadline };
        states.set(row.id, result);
        return result;
      },
      fetch: async (url, init) => {
        deliveries.push({ url, ...init });
        return new Response(null, { status: options.responseCode });
      },
    };
    const cron = new CronJobs({ DB }, ops);
    const settle = async () => { while (background.size) await Promise.all(background); };
    const request = async (path, method = "GET", body) => {
      const url = new URL("https://room.test/internal/cron" + path);
      const response = await cron.fetch(new Request(url, {
        method, headers: { "x-cron-origin": "https://mesh.example" }, body: body ? JSON.stringify(body) : undefined,
      }), url);
      return { status: response.status, body: await response.json() };
    };
    const create = async (values = {}) => {
      const result = await request("/jobs", "POST", { name: "Demo", kind: "command", command: "echo hi", peerId: peer.serverId, schedule: schedule("*/2 * * * *"), ...values });
      assert.equal(result.status, 201, JSON.stringify(result.body));
      return result.body.job;
    };
    return { DB, cron, create, request, states, starts, stops, settle, deliveries, alarms, options, peer, peers };
  }

  test("durable claims advance schedule atomically and one running execution blocks new ones", async () => {
    const { cron, create, request, starts, states, settle } = fixture();
    const job = await create();
    await cron.pulse(false, job.nextAt);
    await settle();
    const [execution] = starts;
    const manual = (await request(`/jobs/${job.id}/run`, "POST", {})).body.log;
    assert.equal(manual.reason, "overlap");
    states.set(execution.row.id, { task_status: "done", task_ended: job.nextAt + 500, output: "hi" });
    await cron.pulse(false, job.nextAt + 1000);
    const list = (await request(`/logs?job=${job.id}`)).body.logs;
    assert.equal(list.length, 2);
    assert.equal(list.find((log) => log.trigger === "scheduled").exitCode, 0);
    assert.equal(list.find((log) => log.trigger === "manual").status, "skipped");
    assert.equal((await request("")).body.jobs[0].nextAt, job.nextAt + 120_000);
  });

  test("multi-peer due slots create one independently filtered run per selected node", async () => {
    const { cron, create, request, starts, settle, peer, peers } = fixture();
    const second = { serverId: "peer-two", name: "beta", online: true, cloud: { enabled: true } };
    peers.set(second.serverId, second);
    const job = await create({ peerIds: [peer.serverId, second.serverId] });
    assert.deepEqual(job.peerIds, [peer.serverId, second.serverId]);
    assert.equal(job.peerId, peer.serverId);
    await cron.pulse(false, job.nextAt);
    await settle();
    assert.deepEqual(starts.map(({ row }) => row.peer_id).sort(), [peer.serverId, second.serverId].sort());
    const rows = (await request(`/logs?job=${job.id}`)).body.logs;
    assert.deepEqual(rows.map((row) => row.peerId).sort(), [peer.serverId, second.serverId].sort());
    const filtered = (await request(`/logs?job=${job.id}&peer=${second.serverId}`)).body.logs;
    assert.deepEqual(filtered.map((row) => row.peerId), [second.serverId]);
  });

  test("legacy single-peer rows remain readable and execute through the compatibility field", async () => {
    const { DB, cron, create, request, peer } = fixture();
    const job = await create({ enabled: false });
    const spec = JSON.parse(DB.sqlite.prepare("SELECT spec_json FROM cron_jobs WHERE id = ?").get(job.id).spec_json);
    delete spec.peerIds;
    DB.sqlite.prepare("UPDATE cron_jobs SET spec_json = ? WHERE id = ?").run(JSON.stringify(spec), job.id);
    const listed = (await request("" )).body.jobs.find((entry) => entry.id === job.id);
    assert.equal(listed.peerId, peer.serverId);
    assert.deepEqual(listed.peerIds, [peer.serverId]);
    const result = (await request(`/jobs/${job.id}/run`, "POST", {})).body;
    assert.equal(result.logs.length, 1);
    assert.equal(result.logs[0].peerId, peer.serverId);
    assert.equal(result.log.id, result.logs[0].id);
  });

  test("saving a job with no selected peers is rejected without creating a row", async () => {
    const { DB, request } = fixture();
    const result = await request("/jobs", "POST", {
      name: "No targets", kind: "command", command: "echo hi", peerIds: [], schedule: schedule("*/2 * * * *"),
    });
    assert.equal(result.status, 400);
    assert.match(result.body.message, /至少选择一个/);
    assert.equal(DB.sqlite.prepare("SELECT count(*) AS count FROM cron_jobs").get().count, 0);
  });

  test("one offline target fails only its own run while the other target completes", async () => {
    const { cron, create, request, states, settle, peer, peers } = fixture();
    const second = { serverId: "peer-offline", name: "offline", online: false, cloud: { enabled: true } };
    peers.set(second.serverId, second);
    const job = await create({ enabled: false, peerIds: [peer.serverId, second.serverId] });
    const response = (await request(`/jobs/${job.id}/run`, "POST", {})).body;
    await settle();
    const onlineRun = response.logs.find((row) => row.peerId === peer.serverId);
    const offlineRun = response.logs.find((row) => row.peerId === second.serverId);
    assert.equal((await request(`/logs?job=${job.id}&peer=${second.serverId}`)).body.logs[0].reason, "peer_offline");
    assert.equal((await request(`/logs?job=${job.id}&peer=${second.serverId}`)).body.logs[0].status, "failed");
    states.set(onlineRun.id, { task_status: "done", task_ended: Date.now(), output: "online", exit_code: 0 });
    await cron.pulse(false, Date.now());
    const logs = (await request(`/logs?job=${job.id}`)).body.logs;
    assert.equal(logs.find((row) => row.id === onlineRun.id).status, "success");
    assert.equal(logs.find((row) => row.id === offlineRun.id).status, "failed");
    assert.equal(logs.find((row) => row.id === offlineRun.id).reason, "peer_offline");
  });

  test("database startup replaces the legacy job-wide active index", async () => {
    const DB = sqliteD1();
    DB.sqlite.exec("DROP INDEX idx_cron_runs_active_peer");
    DB.sqlite.exec("CREATE UNIQUE INDEX idx_cron_runs_active ON cron_runs(job_id) WHERE status IN ('running','pending')");
    _resetInit();
    const response = await worker.fetch(new Request("https://mesh.example/api/peers", { headers: { "x-mesh-token": "unit-test-key" } }), {
      DB, MESH_TOKEN: "unit-test-key",
    });
    assert.equal(response.status, 200);
    const legacy = DB.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_cron_runs_active'").get();
    const current = DB.sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_cron_runs_active_peer'").get();
    assert.equal(legacy, undefined);
    assert.match(current.sql, /ON cron_runs\(job_id, peer_id\)/);
  });

  test("misfire batches skipped slots and one-shot expiry clears the next wake", async (context) => {
    context.mock.method(Date, "now", () => at("2026-11-29T12:34:30Z"));
    const { cron, create, request, starts } = fixture();
    const job = await create();
    const now = job.nextAt + 6 * 60_000 + 2_000;
    await cron.pulse(false, now);
    const once = await create({ schedule: { type: "once", timezone: "UTC", local: new Date(job.nextAt).toISOString().slice(0, 16) } });
    await cron.pulse(false, now);
    const jobs = (await request("")).body.jobs;
    assert.equal(jobs.find((entry) => entry.id === job.id).nextAt, job.nextAt + 8 * 60_000);
    assert.equal(jobs.find((entry) => entry.id === once.id).nextAt, null);
    assert.equal(starts.length, 0);
    const logs = (await request("/logs")).body.logs;
    assert.equal(logs.length, 2);
    assert.ok(logs.every((log) => log.status === "skipped" && log.reason === "misfire" && log.startedAt === null));
  });

  test("offline failure is logged and pauses cancel scheduled retries whilst preserving history", async () => {
    const { cron, create, request, starts, settle, options } = fixture();
    const job = await create({ retryCount: 2, retryDelaySeconds: 5 });
    options.startError = "peer_offline";
    await request(`/jobs/${job.id}/run`, "POST", {});
    await settle();
    const retry = (await request(`/logs?job=${job.id}`)).body.logs[0];
    assert.equal(retry.status, "pending");
    assert.equal(retry.attempt, 2);
    await request(`/jobs/${job.id}/toggle`, "POST", { enabled: false });
    await cron.pulse(false, retry.plannedAt + 100);
    const logs = (await request(`/logs?job=${job.id}`)).body.logs;
    assert.equal(logs[0].status, "cancelled");
    assert.equal(logs[0].reason, "paused");
    assert.equal(logs[1].reason, "peer_offline");
    assert.equal(starts.length, 1);
    assert.equal((await request(`/jobs/${job.id}`, "DELETE")).status, 200);
    assert.equal((await request(`/logs?job=${job.id}`)).body.logs.length, 2);
  });

  test("a due retry keeps its trigger and stops after the configured retry count", async (context) => {
    context.mock.method(Date, "now", () => at("2026-11-29T12:34:30Z"));
    const { cron, create, request, starts, settle, options } = fixture();
    const job = await create({ retryCount: 1, retryDelaySeconds: 5 });
    options.startError = "peer_offline";
    await request(`/jobs/${job.id}/run`, "POST", {});
    await settle();
    const retry = (await request(`/logs?job=${job.id}`)).body.logs[0];
    await cron.pulse(false, retry.plannedAt);
    await settle();
    assert.deepEqual(starts.map((entry) => entry.row.trigger), ["manual", "retry"]);
    assert.deepEqual((await request(`/logs?job=${job.id}`)).body.logs.map((log) => log.status), ["failed", "failed"]);
  });

  test("agent approval expiry actively stops the linked task and keeps its run id", async (context) => {
    context.mock.method(Date, "now", () => at("2026-11-29T12:34:30Z"));
    const { cron, create, request, starts, states, settle, stops } = fixture();
    const job = await create({ kind: "agent", prompt: "Reply only OK", mode: "ask" });
    await request(`/jobs/${job.id}/run`, "POST", {});
    await settle();
    const [{ row, spec }] = starts;
    assert.equal(spec.mode, "ask");
    states.set(row.id, { task_status: "running", run_id: "run_fixture", pending_approval: { expiresAt: row.started_at + 5000 } });
    await cron.pulse(false, row.started_at + 5000);
    await settle();
    const [log] = (await request(`/logs?job=${job.id}`)).body.logs;
    assert.deepEqual(stops, ["approval_timeout"]);
    assert.equal(log.status, "timeout");
    assert.equal(log.reason, "approval_timeout");
    assert.equal(log.runId, "run_fixture");
  });

  test("D1 retention prunes bounded batches and leaves recent or in-flight delivery rows", async () => {
    const { DB, cron, create, request } = fixture();
    const job = await create();
    const insert = DB.sqlite.prepare(`INSERT INTO cron_runs (id, job_id, job_name, kind, origin, revision, trigger, planned_at, attempt, status, ended_at, notification_status)
      VALUES (?, ?, 'fixture', 'command', '', 1, 'manual', ?, 1, 'success', ?, ?)`);
    const now = Date.now();
    const old = now - 35 * CRON_DAY;
    for (let index = 0; index < 205; index++) insert.run(`old-${index}`, job.id, old, old, "not_requested");
    insert.run("old-pending", job.id, old, old, "sending");
    insert.run("fresh", job.id, now, now, "not_requested");
    assert.equal(await cron.prune(now, 30), 200);
    assert.equal(await cron.prune(now, 30), 5);
    assert.deepEqual(DB.sqlite.prepare("SELECT id FROM cron_runs ORDER BY id").all().map((row) => row.id), ["fresh", "old-pending"]);
    const { body } = await request("/settings", "PUT", { retentionDays: 7, outputChars: 125 });
    assert.equal(body.settings.retentionDays, 7);
    assert.equal(body.settings.outputChars, 125);
  });

  test("Webhook delivery captures failure without changing command success, and keeps credentials encrypted", async () => {
    const { DB, cron, create, request, starts, states, settle, deliveries, options } = fixture();
    const notification = { type: "webhook", when: "always", method: "PUT", format: "json", template: '{"result":{{command.output}}}',
      url: "https://receiver.example/opaque-fixture", headers: [{ name: "Authorization", value: "fixture-opaque-header" }] };
    const job = await create({ notification });
    const publicValue = JSON.stringify(job);
    const stored = DB.sqlite.prepare("SELECT spec_json FROM cron_jobs").get().spec_json;
    for (const value of [publicValue, stored]) assert.doesNotMatch(value, /opaque-fixture|opaque-header/);
    assert.equal(job.notification.headerCount, 1);
    await request(`/jobs/${job.id}/run`, "POST", {});
    await settle();
    const [{ row }] = starts;
    states.set(row.id, { task_status: "done", task_ended: row.started_at + 500, output: 'hi "friend"\n' });
    options.responseCode = 503;
    await cron.pulse(false, row.started_at + 1000);
    await settle();
    const [log] = (await request(`/logs?job=${job.id}`)).body.logs;
    assert.equal(log.status, "success");
    assert.equal(log.notificationStatus, "failed");
    assert.equal(log.notificationHttp, 503);
    assert.equal(log.notificationReason, "http_error");
    assert.equal(deliveries[0].redirect, "manual");
    assert.equal(deliveries[0].headers.get("authorization"), "fixture-opaque-header");
    assert.deepEqual(JSON.parse(deliveries[0].body), { result: 'hi "friend"\n' });
    options.responseCode = 204;
    const result = await request("/test", "POST", { jobId: job.id, kind: "command", notification: job.notification });
    assert.equal(result.body.status, "sent");
    assert.deepEqual(JSON.parse(deliveries[1].body), { result: "Hello" });
  });

  test("hard-blocked saves are auditable without retaining the rejected command", async () => {
    const { request, DB } = fixture();
    const result = await request("/jobs", "POST", { name: "Rejected", kind: "command", command: "blocked-op", peerId: "peer-test", schedule: schedule("* * * * *") });
    assert.equal(result.status, 422);
    const [validation] = (await request("/logs")).body.logs;
    assert.equal(validation.trigger, "validation");
    assert.equal(validation.reason, "hard_blocked");
    assert.doesNotMatch(JSON.stringify(DB.sqlite.prepare("SELECT * FROM cron_runs").get()), /blocked-op/);
  });

  test("keyset pagination uses a stable tie breaker and supports task filters", async () => {
    const { request, create } = fixture();
    const job = await create({ enabled: false });
    for (let index = 0; index < 27; index++) await request(`/jobs/${job.id}/run`, "POST", {});
    const first = (await request(`/logs?job=${job.id}`)).body;
    const second = (await request(`/logs?job=${job.id}&cursor=${first.nextCursor}`)).body;
    assert.equal(first.logs.length, 25);
    assert.equal(second.logs.length, 2);
    assert.equal(new Set([...first.logs, ...second.logs].map((log) => log.id)).size, 27);
    assert.equal(second.nextCursor, null);
  });

  test("the Worker authenticates Cron APIs and the room keeps the existing regular and recovery alarms", async () => {
    const DB = sqliteD1();
    const entries = new Map();
    let alarmAt = Date.now() + 100_000;
    const storage = {
      get: async (key) => entries.get(key), put: async (key, value) => entries.set(key, value), delete: async (key) => entries.delete(key),
      getAlarm: async () => alarmAt, setAlarm: async (stamp) => { alarmAt = stamp; }, transaction: async (operation) => operation(storage),
    };
    const env = { DB, MESH_TOKEN: "unit-test-key" };
    const room = new MeshRoom({ storage }, env);
    env.ROOMS = { idFromName: () => "main", get: () => ({ fetch: (url, init) => room.fetch(new Request(url, { ...init, duplex: "half" })) }) };
    const url = "https://mesh.example/api/cron/diagnostics";
    _resetInit();
    assert.equal((await worker.fetch(new Request(url), env)).status, 401);
    const response = await worker.fetch(new Request(url, { headers: { "x-mesh-token": env.MESH_TOKEN } }), env);
    assert.equal((await response.json()).gen, CRON_GEN);
    const regular = alarmAt;
    const cronTime = Date.now() + 5_000;
    const recovery = Date.now() + 10_000;
    await room.armCronAlarm(cronTime);
    await room.armXCopyRecovery(recovery);
    assert.equal(entries.get(CRON_REGULAR_KEY), regular);
    assert.equal(entries.get(CRON_WAKE_KEY), cronTime);
    assert.equal(alarmAt, cronTime);
    await room.armCronAlarm(null);
    assert.equal(alarmAt, recovery);
  });

  test("the real room rechecks the hard block before dispatch even if a stored definition changes", async () => {
    const DB = sqliteD1();
    DB.sqlite.prepare("INSERT INTO peers (server_id, name, at_name, online, last_seen) VALUES ('pin-peer', 'muse', 'muse', 1, ?)").run(Date.now());
    const work = [];
    const room = new MeshRoom({ waitUntil: (pending) => work.push(pending) }, { DB });
    const dispatches = [];
    room.dispatchTask = (...args) => dispatches.push(args);
    const job = await room.cron.saveJob({ name: "Hard block pin", kind: "command", command: "echo demo", peerId: "pin-peer",
      schedule: schedule("10 11 * * *"), enabled: false }, null, "https://mesh.example");
    const row = await room.cron.requireJob(job.id);
    const spec = JSON.parse(row.spec_json);
    spec.command = "echo .mesh-token";
    DB.sqlite.prepare("UPDATE cron_jobs SET spec_json = ? WHERE id = ?").run(JSON.stringify(spec), job.id);
    await room.cron.claim(await room.cron.requireJob(job.id), "manual", Date.now(), await room.cron.settings());
    await Promise.all(work);
    assert.deepEqual(dispatches, []);
    assert.equal(DB.sqlite.prepare("SELECT count(*) AS count FROM tasks").get().count, 0);
    const history = await room.cron.logs(new URL("https://mesh.example/api/cron/logs"));
    assert.deepEqual(history.logs.map(({ trigger, status, reason }) => [trigger, status, reason]), [["manual", "failed", "hard_blocked"]]);
  });
}
