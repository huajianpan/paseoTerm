import { DatabaseSync } from "node:sqlite";
import { agentRunViews, MeshRoom, normalizeLlmSettings, SCHEMA } from "./worker/worker.js";

export function memoryD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SCHEMA);
  const stats = { reads: 0, writes: 0 };
  const db = {
    stats,
    sqlite,
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async run() {
              stats.writes++;
              return { meta: sqlite.prepare(sql).run(...values) };
            },
            async all() {
              stats.reads++;
              return { results: sqlite.prepare(sql).all(...values) };
            },
            async first() {
              stats.reads++;
              return sqlite.prepare(sql).get(...values) || null;
            },
          };
        },
      };
    },
  };
  return db;
}

function addPeer(db, id, atName) {
  db.sqlite.prepare("INSERT INTO peers (server_id, name, at_name, kind) VALUES (?, ?, ?, 'paseo')").run(id, atName, atName);
}

function addRun(db, { id, peerId, taskId, created, summary = "", queue = [], stepCreated = null }) {
  db.sqlite.prepare(`INSERT INTO agent_runs
    (id, task_id, peer_id, status, step_no, queue_json, tokens_in, tokens_out, budget_tokens, max_steps, deadline, lease_until, created, updated)
    VALUES (?, ?, ?, 'running', 4, ?, 130, 70, 0, 0, 0, ?, ?, ?)`)
    .run(id, taskId, peerId, JSON.stringify(queue), Date.now() + 600000, created, created);
  if (stepCreated !== null) {
    db.sqlite.prepare(`INSERT INTO agent_steps
      (id, run_id, step_no, kind, tool_name, result_json, tokens_in, tokens_out, created)
      VALUES (?, ?, 3, 'tool', 'exec', ?, 80, 50, ?)`)
      .run(id + "-step", id, JSON.stringify({ stdout: summary }), stepCreated);
  }
}

function addTask(db, id, peerId, status, created) {
  db.sqlite.prepare(`INSERT INTO tasks (id, batch_id, peer_id, kind, prompt, status, created, updated)
    VALUES (?, 'batch_heartbeat', ?, 'agent', 'queued follow-up', ?, ?, ?)`)
    .run(id, peerId, status, created, created);
}

export async function runHeartbeatPins(check) {
  const db = memoryD1();
  const env = { DB: db };
  const alarmWrites = { count: 0 };
  const room = new MeshRoom({ storage: { async setAlarm() { alarmWrites.count++; } } }, env);
  const pushes = [];
  room.broadcastChat = (data) => pushes.push(data);
  const at = Date.now();
  const peerId = "srv_heartbeat";
  const runId = "run_heartbeat";
  const taskId = "task_heartbeat";
  addPeer(db, peerId, "heartbeat-peer");
  room.paseoPeersCache = { at, rows: [{ id: peerId }] };
  room.paseoClients.set(peerId, { client: { isConnected: () => true } });
  addRun(db, {
    id: runId, peerId, taskId, created: at - 24 * 60000,
    summary: "last tool output", queue: [{ name: "exec", arguments: "sleep 1800" }],
    stepCreated: at - 19 * 60000,
  });
  addTask(db, taskId, peerId, "running", at - 24 * 60000);
  addTask(db, "task_heartbeat_queued", peerId, "queued", at - 23 * 60000);
  addTask(db, "task_heartbeat_done", peerId, "done", at - 22 * 60000);
  room.agentSteppers.set(runId, {});

  check("HEARTBEAT settings default and clamp", normalizeLlmSettings(null).stall_threshold_min === 20
    && normalizeLlmSettings({ stall_threshold_min: 0 }).stall_threshold_min === 1
    && normalizeLlmSettings({ stall_threshold_min: 1441 }).stall_threshold_min === 1440);

  const writesBefore = db.stats.writes;
  const readsBefore = db.stats.reads;
  await room.agentSweep();
  const healthySweepReads = db.stats.reads - readsBefore;
  const healthyPush = pushes.filter((item) => item.type === "agent_run" && item.run.id === runId).at(-1)?.run;
  const initialView = await agentRunViews(env, [db.sqlite.prepare("SELECT * FROM agent_runs WHERE id = ?").get(runId)], [{ serverId: peerId, atName: "heartbeat-peer" }]);
  check("HEARTBEAT progress fields use the latest step, while a live heartbeat does not advance progress",
    healthyPush?.heartbeatAt >= at && healthyPush?.channelAlive === true
      && healthyPush?.executorAlive === true && healthyPush?.channelState === "connected"
      && healthyPush?.lastProgressAt === at - 19 * 60000
      && initialView[0].lastProgressAt === at - 19 * 60000
      && initialView[0].stepNo === 4 && initialView[0].maxSteps === 0
      && initialView[0].tokensIn + initialView[0].tokensOut === 200
      && initialView[0].currentStepSummary.includes("sleep 1800"));
  check("HEARTBEAT healthy sweep adds no D1 writes and leaves the existing alarm untouched",
    db.stats.writes === writesBefore && alarmWrites.count === 0 && db.stats.reads > readsBefore);
  check("HEARTBEAT active 120-second sweep adds four D1 reads per tick", healthySweepReads === 4);

  db.sqlite.prepare("UPDATE agent_steps SET created = ? WHERE id = ?").run(at - 21 * 60000, runId + "-step");
  const readsBeforeReport = db.stats.reads;
  const writesBeforeReport = db.stats.writes;
  await room.agentSweep();
  const reportSweepReads = db.stats.reads - readsBeforeReport;
  const firstMessage = db.sqlite.prepare("SELECT * FROM messages WHERE client_id LIKE ?").get("heartbeat-stall:" + runId + ":%");
  check("HEARTBEAT threshold reports a long step, names the queued blocker, and never cancels it",
    !!firstMessage && firstMessage.text.includes("疑似卡死") && firstMessage.text.includes("第 4 步")
      && firstMessage.text.includes("heartbeat-peer") && firstMessage.text.includes("无新步骤推进 21 分钟")
      && firstMessage.text.includes("后面 1 个任务在排队") && firstMessage.text.includes("执行器心跳正常")
      && firstMessage.text.includes("不会自动中止")
      && db.stats.writes === writesBeforeReport + 1 && reportSweepReads === 9
      && db.sqlite.prepare("SELECT status FROM agent_runs WHERE id = ?").get(runId).status === "running");

  const writesAfterFirstReport = db.stats.writes;
  const readsBeforeRepeatedStall = db.stats.reads;
  await room.agentSweep();
  const repeatedStallReads = db.stats.reads - readsBeforeRepeatedStall;
  const reportCountAfterRepeat = db.sqlite.prepare("SELECT COUNT(*) AS n FROM messages WHERE client_id LIKE ?").get("heartbeat-stall:" + runId + ":%").n;
  check("HEARTBEAT repeated stalled sweeps add one D1 read, no report, and no writes",
    reportCountAfterRepeat === 1 && db.stats.writes === writesAfterFirstReport && repeatedStallReads === 5);

  const recoveredAt = Date.now();
  db.sqlite.prepare(`INSERT INTO agent_steps
    (id, run_id, step_no, kind, tool_name, result_json, tokens_in, tokens_out, created)
    VALUES (?, ?, 5, 'tool', 'exec', '{"stdout":"new step output"}', 90, 55, ?)`)
    .run(runId + "-step2", runId, recoveredAt);
  await room.agentSweep();
  const recovered = await agentRunViews(env, [db.sqlite.prepare("SELECT * FROM agent_runs WHERE id = ?").get(runId)], [{ serverId: peerId, atName: "heartbeat-peer" }]);
  check("HEARTBEAT new step output clears the stalled flag", recovered[0].stalled === false);

  db.sqlite.prepare("UPDATE agent_steps SET created = ? WHERE id = ?").run(Date.now() - 21 * 60000, runId + "-step2");
  await room.agentSweep();
  const reports = db.sqlite.prepare("SELECT text FROM messages WHERE client_id LIKE ?").all("heartbeat-stall:" + runId + ":%");
  check("HEARTBEAT a later stall reports once again with its episode number", reports.length === 2 && reports.some((message) => message.text.includes("第 2 次")));

  const deadPeerId = "srv_heartbeat_dead";
  const deadRunId = "run_heartbeat_dead";
  addPeer(db, deadPeerId, "dead-peer");
  room.paseoPeersCache.rows.push({ id: deadPeerId });
  room.paseoClients.set(deadPeerId, { client: { isConnected: () => false } });
  addRun(db, { id: deadRunId, peerId: deadPeerId, taskId: "task_heartbeat_dead", created: Date.now() - 22 * 60000 });
  addTask(db, "task_heartbeat_dead", deadPeerId, "running", Date.now() - 22 * 60000);
  room.agentSteppers.set(deadRunId, {});
  await room.agentSweep();
  const deadMessage = db.sqlite.prepare("SELECT text FROM messages WHERE client_id LIKE ?").get("heartbeat-stall:" + deadRunId + ":%");
  check("HEARTBEAT remote channel loss is distinct from a live executor heartbeat", !!deadMessage
    && deadMessage.text.includes("paseoTerm 执行器心跳正常") && deadMessage.text.includes("目标执行通道当前不可用")
    && deadMessage.text.includes("升级了自己所在的 daemon"));

  db.sqlite.close();
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  let passed = 0;
  let failed = 0;
  await runHeartbeatPins((label, ok, extra) => {
    if (ok) passed++;
    else failed++;
    console.log((ok ? "ok - " : "FAIL - ") + label, extra || "");
  });
  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = Number(failed > 0);
}
