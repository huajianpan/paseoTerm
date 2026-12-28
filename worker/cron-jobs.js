import {
  CRON_CHANNELS, CRON_DAY, CRON_JOB_DEFAULTS, CRON_SETTINGS, CronInputError,
  cronDecision, cronExample, cronInt, cronNext, cronPreview, cronWebhookHeaders, cronWebhookUrl, renderCronTemplate,
} from "./cron-rules.js";
import {
  MONITOR_DEFAULTS, MONITOR_METRIC_LABELS, monitorExpression, monitorProbeCommand,
  normalizeMonitorConfig, parseMonitorOutput,
} from "./monitor.js";
import { DeviceScopeError, assertPeerInScope, assertScopedCommand, loadDeviceScope, peerInScope } from "./device-scope.js";

export const CRON_GEN = "cronmod-do-v2-multipeer";
export const CRON_REGULAR_KEY = "cronmod:regularAt";
export const CRON_WAKE_KEY = "cronmod:wakeAt";
const ACTIVE = "status IN ('running','pending')";
const NOTICES = "notification_status IN ('pending','sending')";
const NOTICE_FIELDS = "id, job_id, job_name, peer_name, kind, origin, trigger, planned_at, started_at, ended_at, status, output, exit_code, agent_run_id, snapshot_json, notification_status";
const PAGE_SIZE = 25;
const SWEEP_SIZE = 25;
const PRUNE_SIZE = 200;
const CHECK_INTERVAL = 5_000;
const MONITOR_SUMMARY_LIMIT = 20;
const ACTIVE_TASK = ["queued", "dispatched", "running"];
const JOB_ID = /^cronjob_[0-9a-f-]{36}$/;
const LOG_ID = /^cronlog_[0-9a-f-]{36}$/;
const STATUS_MAP = { done: "success", failed: "failed", timeout: "timeout", cancelled: "cancelled", skipped: "skipped" };
const ISO = (value) => value ? new Date(value).toISOString() : null;
const idFor = (prefix) => prefix + crypto.randomUUID();
export const isCronBatch = (id) => typeof id === "string" && LOG_ID.test(id);
export const MONITOR_LATEST_SAMPLES = `SELECT requested.value AS peerId, peers.name, sample.ts, sample.cpu, sample.mem, sample.disk
  FROM json_each(?) AS requested
  LEFT JOIN peers ON peers.server_id = requested.value
  LEFT JOIN monitor_samples AS sample ON sample.peer_id = requested.value AND sample.ts = (
    SELECT ts FROM monitor_samples WHERE peer_id = requested.value ORDER BY ts DESC LIMIT 1)`;
export const MONITOR_LATEST_ALERTS = `SELECT alert.peer_id AS peerId, alert.peer_name AS peerName, alert.metric, alert.value, alert.threshold, alert.ts
  FROM json_each(?) AS requested_peer CROSS JOIN json_each(?) AS requested_metric
  JOIN monitor_alerts AS alert ON alert.id = (
    SELECT id FROM monitor_alerts WHERE peer_id = requested_peer.value AND metric = requested_metric.value
    ORDER BY ts DESC, id DESC LIMIT 1)
  ORDER BY alert.ts DESC, alert.id DESC`;

function stringInput(value, max, label, optional = false) {
  const text = typeof value === "string" ? value.trim() : "";
  if ((!optional && !text) || text.length > max || text.includes("\0")) throw new CronInputError(`请检查${label}（最多 ${max} 字符）`);
  return text;
}

function settingsInput(input, previous) {
  return {
    retentionDays: cronInt(input.retentionDays, previous.retentionDays, 1, 3650, "日志保留天数"),
    outputChars: cronInt(input.outputChars, previous.outputChars, 100, 8000, "摘要字符上限"),
    webhookTimeoutSeconds: cronInt(input.webhookTimeoutSeconds, previous.webhookTimeoutSeconds, 1, 30, "Webhook 超时秒数"),
    misfireGraceSeconds: cronInt(input.misfireGraceSeconds, previous.misfireGraceSeconds, 15, 3600, "错过执行容忍秒数"),
  };
}

function publicJob(row) {
  const spec = JSON.parse(row.spec_json);
  const peerIds = Array.isArray(spec.peerIds) ? spec.peerIds : [row.peer_id];
  const notice = spec.notification;
  const notification = notice ? {
    type: notice.type, when: notice.when, method: notice.method, format: notice.format, template: notice.template,
    hasUrl: !!notice.urlSecret, headerCount: notice.headerCount,
  } : null;
  return {
    ...spec, peerIds, notification, id: row.id, name: row.name, peerId: peerIds[0] || row.peer_id, kind: row.kind,
    enabled: !!row.enabled, nextAt: row.next_at, updatedAt: row.updated,
    lastStatus: row.last_status || null, activeStatus: row.active_status || null,
  };
}

function publicLog(row) {
  return {
    id: row.id, jobId: row.job_id, jobName: row.job_name, peerId: row.peer_id, peerName: row.peer_name,
    kind: row.kind, trigger: row.trigger, attempt: row.attempt, plannedAt: row.planned_at,
    startedAt: row.started_at, endedAt: row.ended_at, durationMs: row.started_at && row.ended_at ? Math.max(0, row.ended_at - row.started_at) : null,
    status: row.status, reason: row.reason, output: row.output, truncated: !!row.truncated, exitCode: row.exit_code,
    taskId: row.task_id || null, runId: row.agent_run_id || null, notificationStatus: row.notification_status,
    notificationReason: row.notification_reason, notificationHttp: row.notification_http,
  };
}

function wantsNotification(notification, status) {
  if (!notification || !["success", "failed", "timeout"].includes(status)) return false;
  return notification.when === "always" || notification.when === (status === "success" ? "success" : "failure");
}

function templateValues(row, spec) {
  const values = {
    "job.name": row.job_name, "job.id": row.job_id, "job.type": row.kind, "job.timezone": spec.schedule.timezone,
    "run.trigger": row.trigger, "run.plannedAt": ISO(row.planned_at), "run.startedAt": ISO(row.started_at), "run.endedAt": ISO(row.ended_at),
    "run.status": row.status, "run.durationMs": row.ended_at - row.started_at, "peer.name": row.peer_name,
  };
  if (row.kind === "command") {
    return { ...values, "command.text": spec.command, "command.cwd": spec.cwd, "command.exitCode": row.exit_code, "command.output": row.output };
  }
  return {
    ...values, "agent.prompt": spec.prompt, "agent.result": row.output,
    "agent.runUrl": row.agent_run_id && row.origin ? `${row.origin}/#run=${encodeURIComponent(row.agent_run_id)}` : null,
  };
}

function jobPeerIds(job) {
  const stored = JSON.parse(job.spec_json || "{}").peerIds;
  return Array.isArray(stored) ? stored : job.peer_id ? [job.peer_id] : [];
}

export class CronJobs {
  constructor(env, ops) {
    this.env = env;
    this.db = env.DB;
    this.ops = ops;
    this.tail = Promise.resolve();
    this.executing = new Set();
    this.delivering = new Set();
    this.lastTick = null;
    this.lastCleanup = null;
  }

  stmt(sql, ...params) { return this.db.prepare(sql).bind(...params); }
  first(sql, ...params) { return this.stmt(sql, ...params).first(); }
  run(sql, ...params) { return this.stmt(sql, ...params).run(); }
  async all(sql, ...params) { return (await this.stmt(sql, ...params).all()).results || []; }
  batch(statements) { return this.db.batch(statements); }

  serial(operation) {
    const work = this.tail.then(operation);
    this.tail = work.catch(() => {});
    return work;
  }

  async settings() {
    const row = await this.first("SELECT spec_json FROM cron_settings WHERE id = 'global'");
    return row ? { ...CRON_SETTINGS, ...JSON.parse(row.spec_json) } : { ...CRON_SETTINGS };
  }

  async saveSettings(input) {
    const settings = settingsInput(input || {}, await this.settings());
    await this.run("INSERT INTO cron_settings (id, spec_json) VALUES ('global', ?) ON CONFLICT(id) DO UPDATE SET spec_json = excluded.spec_json", JSON.stringify(settings));
    return settings;
  }

  async notification(input, previous, kind, origin) {
    if (!input || input.when === "none") return null;
    const type = input.type ?? "webhook";
    if (!CRON_CHANNELS.includes(type)) throw new CronInputError("通知类型无效");
    if (type !== "webhook") throw new CronInputError("该通知通道尚未启用");
    if (!["success", "failure", "always"].includes(input.when)) throw new CronInputError("请选择通知触发条件");
    const method = input.method ?? "POST";
    const format = input.format ?? "json";
    if (!["POST", "PUT", "PATCH"].includes(method) || !["json", "text"].includes(format)) throw new CronInputError("请求方法或正文格式无效");
    const template = stringInput(input.template, 12_000, "正文模板");
    renderCronTemplate(template, format, cronExample(kind));
    const address = stringInput(input.url, 2048, "Webhook 地址", true);
    const urlSecret = address ? await this.ops.seal(cronWebhookUrl(address, origin)) : previous?.urlSecret;
    if (!urlSecret) throw new CronInputError("填写 Webhook 地址后再继续");
    const replacingHeaders = input.headers !== undefined;
    const headers = replacingHeaders ? cronWebhookHeaders(input.headers) : null;
    const headerSecret = replacingHeaders ? (headers.length ? await this.ops.seal(JSON.stringify(headers)) : null) : previous?.headerSecret ?? null;
    return { type, when: input.when, method, format, template, urlSecret, headerSecret, headerCount: headers?.length ?? previous?.headerCount ?? 0 };
  }

  async checkTargets(conversationId, peerIds, command) {
    const peers = await Promise.all(peerIds.map((id) => this.ops.peer(id)));
    const scope = await loadDeviceScope(this.env, conversationId);
    for (const peer of peers) assertPeerInScope(scope, peer);
    if (command !== undefined) await assertScopedCommand(this.env, scope, command);
  }

  async checkJobAccess(conversationId, job) {
    const scope = await loadDeviceScope(this.env, conversationId);
    if (!job) throw new DeviceScopeError();
    if (scope !== null) {
      if (JSON.parse(job.spec_json).conversationId !== conversationId) throw new DeviceScopeError();
      const peers = await Promise.all(jobPeerIds(job).map((id) => this.ops.peer(id)));
      for (const peer of peers) assertPeerInScope(scope, peer);
    }
  }

  async checkAgentAction(conversationId, args) {
    if (args.action === "create") {
      const ids = Array.isArray(args.peerIds) ? args.peerIds.map((id) => String(id).trim()).filter(Boolean) : [];
      return this.checkTargets(conversationId, ids, args.kind === "command" ? args.command : undefined);
    }
    if (["pause", "resume", "delete"].includes(args.action)) {
      return this.checkJobAccess(conversationId, await this.first("SELECT * FROM cron_jobs WHERE id = ?", args.jobId));
    }
  }

  async saveJob(input, prior, origin, internal = null) {
    const body = input || {};
    const name = stringInput(body.name, 100, "任务名");
    const kind = body.kind;
    if (!["command", "agent"].includes(kind)) throw new CronInputError("请选择命令或 Agent 任务");
    const inputPeerIds = body.peerIds === undefined ? [body.peerId] : body.peerIds;
    if (!Array.isArray(inputPeerIds)) throw new CronInputError("目标节点列表无效");
    const peerIds = [...new Set(inputPeerIds.map((value) => stringInput(value, 128, "目标节点")))];
    // Agent 任务可不选目标节点：到时由云端 Agent 按提示词自行判断目标（无预解析范围）。
    if (!peerIds.length && kind !== "agent") throw new CronInputError("至少选择一个目标节点");
    if (peerIds.length > 256) throw new CronInputError("一次最多选择 256 个目标节点");
    const priorSpec = prior ? JSON.parse(prior.spec_json) : null;
    const conversationId = priorSpec?.conversationId ?? internal?.conversationId;
    const peers = await Promise.all(peerIds.map((id) => this.ops.peer(id)));
    const scope = conversationId === undefined ? null : await loadDeviceScope(this.env, conversationId);
    if (conversationId !== undefined) for (const peer of peers) assertPeerInScope(scope, peer);
    if (peers.some((peer) => !peer)) throw new CronInputError("有目标节点已不存在，请刷新节点列表", 404);
    if (kind === "agent" && peers.some((peer) => !peer.cloud?.enabled)) throw new CronInputError("Agent 定时任务的所有目标都需要云端直连");
    const peerId = peerIds[0] ?? "";
    const peer = peers[0] ?? null;
    const preview = cronPreview(body.schedule);
    const enabled = body.enabled ?? (prior ? !!prior.enabled : true);
    if (typeof enabled !== "boolean") throw new CronInputError("启用状态无效");
    const unchanged = prior && JSON.stringify(priorSpec.schedule) === JSON.stringify(preview.schedule) && !!prior.enabled === enabled;
    if (enabled && !unchanged && !preview.times.length) throw new CronInputError("单次计划须设在未来");
    const spec = {
      peerIds,
      ...(conversationId === undefined ? {} : { conversationId }),
      schedule: preview.schedule,
      timeoutSeconds: cronInt(body.timeoutSeconds, CRON_JOB_DEFAULTS.timeoutSeconds, 5, 86_400, "执行超时秒数"),
      retryCount: cronInt(body.retryCount, CRON_JOB_DEFAULTS.retryCount, 0, 10, "自动重试次数"),
      retryDelaySeconds: cronInt(body.retryDelaySeconds, CRON_JOB_DEFAULTS.retryDelaySeconds, 5, 86_400, "重试间隔秒数"),
    };
    if (kind === "command") {
      spec.command = stringInput(body.command, 8000, "命令");
      if (/[\r\n]/.test(spec.command)) throw new CronInputError("请填写一行命令");
      await assertScopedCommand(this.env, scope, spec.command);
      spec.cwd = stringInput(body.cwd, 1024, "工作目录", true);
      if (spec.cwd && peers.some((target) => !this.ops.validCwd(target, spec.cwd))) throw new CronInputError("请填写所有目标节点均可用的绝对工作目录");
      if (this.ops.hardBlocked(spec.command, spec.cwd)) {
        await this.recordValidation(prior, { name, peerId, peerName: peer.name, kind, origin });
        throw new CronInputError("命令或工作目录触发硬拦截，已写入审计日志", 422);
      }
    } else {
      spec.prompt = stringInput(body.prompt, 8000, "提示词");
      spec.mode = body.mode ?? CRON_JOB_DEFAULTS.mode;
      if (!["inherit", "ask", "plan", "auto", "bypass"].includes(spec.mode)) throw new CronInputError("Agent 权限模式无效");
    }
    if (internal?.monitor === true) spec.monitor = true;
    spec.notification = await this.notification(body.notification, priorSpec?.notification, kind, origin);
    const now = Date.now();
    const job = {
      id: prior?.id ?? idFor("cronjob_"), peer_id: peerId, peer_name: peer?.name ?? "云端", kind, name, origin,
      spec_json: JSON.stringify(spec), enabled: enabled ? 1 : 0, revision: (prior?.revision ?? 0) + 1,
      next_at: enabled ? (unchanged ? prior.next_at : preview.times[0]) : null, created: prior?.created ?? now, updated: now,
    };
    if (prior) {
      await this.batch([
        this.stmt(`UPDATE cron_jobs SET name = ?, peer_id = ?, peer_name = ?, kind = ?, spec_json = ?, enabled = ?,
          next_at = ?, revision = ?, updated = ?, origin = ? WHERE id = ?`, name, peerId, job.peer_name, kind, job.spec_json,
        job.enabled, job.next_at, job.revision, now, origin, job.id),
        this.cancelPending(job.id, now, "edited"),
      ]);
    } else {
      await this.insertJob(job);
    }
    return publicJob(job);
  }

  insertJob(job) {
    return this.run(`INSERT INTO cron_jobs (id, name, peer_id, peer_name, kind, spec_json, enabled, next_at, revision, created, updated, origin)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, job.id, job.name, job.peer_id, job.peer_name, job.kind,
    job.spec_json, job.enabled, job.next_at, job.revision, job.created, job.updated, job.origin);
  }

  cancelPending(jobId, now, reason) {
    return this.stmt(`UPDATE cron_runs SET status = 'cancelled', reason = ?, ended_at = ?, snapshot_json = NULL
      WHERE job_id = ? AND status = 'pending'`, reason, now, jobId);
  }

  async toggle(job, enabled) {
    if (typeof enabled !== "boolean") throw new CronInputError("启用状态无效");
    if (!!job.enabled === enabled) return publicJob(job);
    const now = Date.now();
    const nextAt = enabled ? cronNext(JSON.parse(job.spec_json).schedule, now) : null;
    if (enabled && !nextAt) throw new CronInputError("先把单次计划改为未来的时间");
    const update = this.stmt("UPDATE cron_jobs SET enabled = ?, next_at = ?, revision = revision + 1, updated = ? WHERE id = ?",
      Number(enabled), nextAt, now, job.id);
    if (enabled) await update.run();
    else await this.batch([update, this.cancelPending(job.id, now, "paused")]);
    return publicJob({ ...job, enabled, next_at: nextAt, updated: now });
  }

  async delete(job) {
    if (await this.first("SELECT id FROM cron_runs WHERE job_id = ? AND status = 'running' LIMIT 1", job.id)) {
      throw new CronInputError("任务正在执行，结束后可删除", 409);
    }
    await this.batch([this.cancelPending(job.id, Date.now(), "deleted"), this.stmt("DELETE FROM cron_jobs WHERE id = ?", job.id)]);
  }

  makeRun(job, trigger, plannedAt, now, status, reason = null, attempt = 1) {
    const id = idFor("cronlog_");
    const spec = job.spec_json ? JSON.parse(job.spec_json) : null;
    const started = status === "running";
    return {
      id, job_id: job.id, job_name: job.name, peer_id: job.peer_id, peer_name: job.peer_name, kind: job.kind, origin: job.origin,
      revision: job.revision, trigger, planned_at: plannedAt, attempt, status, reason,
      started_at: started ? now : null, ended_at: status === "skipped" ? now : null,
      deadline: started ? now + spec.timeoutSeconds * 1000 : null, task_id: started ? "task_" + id : null,
      snapshot_json: started || status === "pending" ? job.spec_json : null, notification_status: "not_requested",
    };
  }

  insertRun(row) {
    return this.stmt(`INSERT INTO cron_runs (id, job_id, job_name, peer_id, peer_name, kind, origin, revision, trigger, planned_at,
      attempt, status, reason, started_at, ended_at, deadline, task_id, snapshot_json, notification_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id, row.job_id, row.job_name, row.peer_id, row.peer_name, row.kind, row.origin, row.revision, row.trigger, row.planned_at,
    row.attempt, row.status, row.reason, row.started_at, row.ended_at, row.deadline, row.task_id, row.snapshot_json, row.notification_status);
  }

  recordValidation(prior, { name, peerId, peerName, kind, origin }) {
    const now = Date.now();
    const row = this.makeRun({ id: prior?.id ?? null, name, peer_id: peerId, peer_name: peerName, kind, origin, revision: prior?.revision ?? 0 },
      "validation", now, now, "skipped", "hard_blocked");
    return this.insertRun(row).run();
  }

  async claimTargets(job, trigger, now, settings, peerIds) {
    const plannedAt = trigger === "scheduled" ? job.next_at : now;
    const rows = [];
    for (const peerId of peerIds) {
      const peer = await this.ops.peer(peerId);
      const target = { ...job, peer_id: peerId, peer_name: peer?.name ?? (peerId === job.peer_id ? job.peer_name : peerId) };
      const active = await this.first(`SELECT status FROM cron_runs WHERE job_id = ? AND peer_id = ? AND ${ACTIVE}`, job.id, peerId);
      const crossed = !active && trigger === "scheduled" && await this.first(`SELECT id FROM cron_runs
        WHERE job_id = ? AND peer_id = ? AND started_at <= ? AND ended_at > ? AND trigger IN ('manual','scheduled','retry') LIMIT 1`, job.id, peerId, plannedAt, plannedAt);
      const decision = cronDecision({ plannedAt, now, graceMs: settings.misfireGraceSeconds * 1000, active: active?.status ?? !!crossed, trigger });
      rows.push(this.makeRun(target, trigger, plannedAt, now, decision === "run" ? "running" : "skipped", decision === "run" ? null : decision));
    }
    const statements = rows.map((row) => this.insertRun(row));
    if (trigger === "scheduled") {
      const next = cronNext(JSON.parse(job.spec_json).schedule, rows[0]?.reason === "misfire" ? now : plannedAt);
      statements.push(this.stmt("UPDATE cron_jobs SET next_at = ? WHERE id = ?", next, job.id));
    }
    await this.batch(statements);
    for (const row of rows) if (row.status === "running") this.launch(row, settings);
    return rows;
  }

  async claim(job, trigger, now, settings) {
    const [row] = await this.claimTargets(job, trigger, now, settings, [job.peer_id]);
    return row;
  }

  claimAll(job, trigger, now, settings) {
    const ids = jobPeerIds(job);
    // 无目标的 Agent 任务也要落一行运行记录（peer_id 为空，执行时不带预解析范围）
    return this.claimTargets(job, trigger, now, settings, ids.length ? ids : job.kind === "agent" ? [""] : ids);
  }

  async startRetries(now, settings) {
    const pending = await this.all("SELECT * FROM cron_runs WHERE status = 'pending' AND planned_at <= ? ORDER BY planned_at LIMIT ?", now, SWEEP_SIZE);
    for (const row of pending) {
      const job = await this.first("SELECT enabled, revision FROM cron_jobs WHERE id = ?", row.job_id);
      if (!job?.enabled || job.revision !== row.revision) {
        await this.cancelPending(row.job_id, now, "definition_changed").run();
        continue;
      }
      const spec = JSON.parse(row.snapshot_json);
      const started = { ...row, status: "running", started_at: now, deadline: now + spec.timeoutSeconds * 1000, task_id: "task_" + row.id };
      await this.run("UPDATE cron_runs SET status = 'running', started_at = ?, deadline = ?, task_id = ? WHERE id = ? AND status = 'pending'",
        now, started.deadline, started.task_id, row.id);
      this.launch(started, settings);
    }
  }

  launch(row, settings) {
    this.executing.add(row.id);
    const work = async () => {
      try {
        const outcome = await this.ops.start(row, JSON.parse(row.snapshot_json));
        if (outcome?.reason) {
          const status = outcome.reason === "execution_timeout" ? "timeout" : outcome.reason === "device_scope" ? "skipped" : "failed";
          await this.serial(() => this.finish(row, status, outcome.reason, settings, outcome));
        }
      } catch {
        const task = await this.ops.observe(row).catch(() => null);
        if (!task?.task_status) await this.serial(() => this.finish(row, "failed", "dispatch_error", settings));
      } finally {
        this.executing.delete(row.id);
      }
    };
    this.ops.background(work());
  }

  expire(row, reason, settings) {
    this.executing.add(row.id);
    const work = async () => {
      try {
        const outcome = await this.ops.stop(row, reason);
        if (ACTIVE_TASK.includes(outcome?.task_status)) return;
        const status = STATUS_MAP[outcome?.task_status] ?? "timeout";
        await this.serial(() => this.finish(row, status, status === "timeout" ? reason : null, settings, outcome));
      } finally {
        this.executing.delete(row.id);
      }
    };
    this.ops.background(work());
  }

  async finish(row, status, reason, settings, observed = {}, rearm = true) {
    const spec = JSON.parse(row.snapshot_json);
    const endedAt = Math.max(row.started_at, observed.task_ended ?? Date.now());
    const output = String(observed.output ?? "");
    const codes = row.kind === "command" && /^exit code ([0-9]+)$/.exec(observed.task_error || "");
    const exitCode = row.kind === "command" ? (observed.exit_code ?? row.exit_code ?? (status === "success" ? 0 : codes ? Number(codes[1]) : null)) : null;
    const notify = wantsNotification(spec.notification, status);
    const records = [this.stmt(`UPDATE cron_runs SET status = ?, reason = ?, ended_at = ?, output = ?, truncated = ?,
      exit_code = ?, task_id = ?, agent_run_id = ?, notification_status = ?, snapshot_json = ? WHERE id = ? AND status = 'running'`,
    status, reason, endedAt, output.slice(0, settings.outputChars), Number(output.length > settings.outputChars), exitCode,
    observed.task_status ? row.task_id : null, observed.run_id ?? null, notify ? "pending" : "not_requested", notify ? row.snapshot_json : null, row.id)];
    const retryable = ["failed", "timeout"].includes(status) && reason !== "hard_blocked" && reason !== "peer_missing";
    if (retryable && row.attempt <= spec.retryCount) {
      const current = await this.first("SELECT * FROM cron_jobs WHERE id = ? AND enabled = 1 AND revision = ?", row.job_id, row.revision);
      if (current) records.push(this.insertRun(this.makeRun({ ...current, peer_id: row.peer_id, peer_name: row.peer_name }, "retry", Math.max(Date.now(), endedAt) + spec.retryDelaySeconds * 1000,
        endedAt, "pending", null, row.attempt + 1)));
    }
    await this.batch(records);
    if (rearm) await this.arm();
    if (spec.monitor && row.kind === "command") {
      try { await this.ingestMonitor(row, status, output); } catch { /* monitoring never breaks cron */ }
    }
  }

  // ----- device monitoring (config in monitor_config, samples in monitor_samples) -----

  async monitorConfig() {
    const row = await this.first("SELECT json FROM monitor_config WHERE id = 1").catch(() => null);
    if (!row) return { ...MONITOR_DEFAULTS };
    try { return normalizeMonitorConfig(JSON.parse(row.json), null); } catch { return { ...MONITOR_DEFAULTS }; }
  }

  async saveMonitorConfig(input) {
    const prior = await this.monitorConfig();
    let config;
    try { config = normalizeMonitorConfig(input, prior); }
    catch (error) { throw new CronInputError(error.message || "监控配置无效"); }
    for (const id of config.peerIds) {
      if (!await this.ops.peer(id)) throw new CronInputError("有监控设备已不存在，请刷新设备列表", 404);
    }
    await this.run("INSERT OR REPLACE INTO monitor_config (id, json, updated) VALUES (1, ?, ?)", JSON.stringify(config), Date.now());
    await this.syncMonitorJobs(config);
    await this.arm();
    return config;
  }

  async monitorJobs() {
    const rows = await this.all("SELECT * FROM cron_jobs");
    return rows.filter((row) => { try { return !!JSON.parse(row.spec_json).monitor; } catch { return false; } });
  }

  async syncMonitorJobs(config) {
    const existing = await this.monitorJobs();
    const byPeer = new Map(existing.map((job) => [job.peer_id, job]));
    for (const peerId of config.peerIds) {
      const peer = await this.ops.peer(peerId);
      if (!peer) continue;
      const platform = peer.fsSep === "\\" ? "windows" : "posix";
      const input = {
        name: `监控 · ${peer.name}`.slice(0, 100), kind: "command", peerIds: [peerId],
        command: monitorProbeCommand(platform),
        schedule: { type: "cron", timezone: "UTC", expression: monitorExpression(config.intervalMin) },
        timeoutSeconds: 120, retryCount: 0, retryDelaySeconds: 60,
        enabled: config.enabled, notification: null,
      };
      await this.saveJob(input, byPeer.get(peerId) ?? null, "monitor", { monitor: true });
      byPeer.delete(peerId);
    }
    const now = Date.now();
    for (const job of byPeer.values()) {
      await this.batch([
        this.cancelPending(job.id, now, "deleted"),
        this.stmt("DELETE FROM cron_jobs WHERE id = ?", job.id),
      ]);
    }
  }

  async ingestMonitor(row, status, output) {
    if (status !== "success") return;
    const sample = parseMonitorOutput(output);
    if (!sample) return;
    const now = Date.now();
    const prevSample = await this.first("SELECT * FROM monitor_samples WHERE peer_id = ? ORDER BY ts DESC LIMIT 1", row.peer_id).catch(() => null);
    let rxRate = null, txRate = null;
    const dt = prevSample ? (now - prevSample.ts) / 1000 : 0;
    if (prevSample && dt > 0 && sample.rx !== null && prevSample.rx_c !== null && prevSample.rx_c !== undefined
      && sample.tx !== null && prevSample.tx_c !== null && prevSample.tx_c !== undefined) {
      rxRate = Math.max(0, (sample.rx - prevSample.rx_c) / dt);
      txRate = Math.max(0, (sample.tx - prevSample.tx_c) / dt);
    }
    await this.run(`INSERT OR REPLACE INTO monitor_samples (peer_id, ts, cpu, mem, disk, load1, load5, up_s, rx_rate, tx_rate, rx_c, tx_c)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row.peer_id, now, sample.cpu, sample.mem, sample.disk, sample.load1, sample.load5,
      sample.up !== null ? Math.round(sample.up) : null, rxRate, txRate, sample.rx, sample.tx);
    const config = await this.monitorConfig();
    if (!config.enabled || !config.peerIds.includes(row.peer_id)) return;
    const fired = [];
    for (const metric of ["cpu", "mem", "disk"]) {
      const value = sample[metric];
      const threshold = config.thresholds[metric];
      if (value === null || value === undefined || !(value >= threshold)) continue;
      const last = await this.first("SELECT ts FROM monitor_alerts WHERE peer_id = ? AND metric = ? ORDER BY ts DESC LIMIT 1", row.peer_id, metric).catch(() => null);
      if (last && now - last.ts < config.cooldownMin * 60_000) continue;
      const id = idFor("monalert_");
      await this.run("INSERT INTO monitor_alerts (id, peer_id, peer_name, metric, value, threshold, ts, notified) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
        id, row.peer_id, row.peer_name, metric, value, threshold, now);
      fired.push({ id, metric, value, threshold });
    }
    if (fired.length && config.webhookUrl) {
      const peerName = row.peer_name;
      this.ops.background((async () => {
        let ok = false;
        try {
          const response = await fetch(config.webhookUrl, {
            method: config.webhookMethod, headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "monitor_alert", at: now, peer: { id: row.peer_id, name: peerName },
              alerts: fired.map((alert) => ({ metric: alert.metric, label: MONITOR_METRIC_LABELS[alert.metric], value: alert.value, threshold: alert.threshold })),
              text: fired.map((alert) => `⚠ ${peerName} ${MONITOR_METRIC_LABELS[alert.metric]} ${alert.value}% ≥ 阈值 ${alert.threshold}%`).join("；"),
            }),
          });
          ok = response.ok;
        } catch { ok = false; }
        for (const alert of fired) await this.run("UPDATE monitor_alerts SET notified = ? WHERE id = ?", ok ? 1 : 2, alert.id).catch(() => {});
      })());
    }
  }

  async monitorOverview() {
    const config = await this.monitorConfig();
    const peers = [];
    for (const peerId of config.peerIds) {
      const peer = await this.ops.peer(peerId).catch(() => null);
      const rows = await this.all("SELECT ts, cpu, mem, disk, load1, load5, up_s, rx_rate, tx_rate FROM monitor_samples WHERE peer_id = ? ORDER BY ts DESC LIMIT 120", peerId);
      const series = rows.slice().reverse();
      peers.push({
        peerId, name: peer?.name ?? peerId, atName: peer?.atName ?? peerId, online: !!peer?.online,
        latest: series[series.length - 1] ?? null, series,
      });
    }
    const alerts = await this.all("SELECT id, peer_id AS peerId, peer_name AS peerName, metric, value, threshold, ts, notified FROM monitor_alerts ORDER BY ts DESC LIMIT 20");
    return { config, peers, alerts };
  }

  async monitorSummary(allowedIds = null) {
    const config = await this.monitorConfig();
    const peerIds = JSON.stringify(allowedIds === null ? config.peerIds : config.peerIds.filter((id) => allowedIds.has(id)));
    const [samples, recentAlerts] = await Promise.all([
      this.all(MONITOR_LATEST_SAMPLES, peerIds),
      this.all(MONITOR_LATEST_ALERTS, peerIds, JSON.stringify(Object.keys(MONITOR_METRIC_LABELS))),
    ]);
    const sampleByPeer = new Map(samples.map((sample) => [sample.peerId, sample]));
    const alerts = recentAlerts.filter((alert) => {
      const sample = sampleByPeer.get(alert.peerId);
      const value = sample?.[alert.metric];
      return !Number.isFinite(value) || sample.ts < alert.ts || value >= alert.threshold;
    });
    samples.sort((first, second) => (second.ts ?? -1) - (first.ts ?? -1) || first.peerId.localeCompare(second.peerId));
    return {
      enabled: config.enabled && (allowedIds === null || samples.length > 0),
      peers: samples.slice(0, MONITOR_SUMMARY_LIMIT).map(({ peerId, name, ts, cpu, mem, disk }) => ({
        peerId, name: (name || peerId).slice(0, 80), latest: ts == null ? null : { ts, cpu, mem, disk },
      })),
      alerts: alerts.slice(0, MONITOR_SUMMARY_LIMIT).map((alert) => ({
        ...alert, peerName: (alert.peerName || alert.peerId).slice(0, 80),
      })),
      peersTruncated: samples.length > MONITOR_SUMMARY_LIMIT,
      alertsTruncated: alerts.length > MONITOR_SUMMARY_LIMIT,
    };
  }

  async testMonitorWebhook(input) {
    const config = await this.monitorConfig();
    const url = String(input?.webhookUrl !== undefined ? input.webhookUrl : (config.webhookUrl || "")).trim();
    if (!/^https?:\/\//i.test(url)) throw new CronInputError("请先填写 http(s) 回调地址");
    try {
      const response = await fetch(url, {
        method: ["POST", "PUT"].includes(input?.webhookMethod) ? input.webhookMethod : config.webhookMethod,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "monitor_test", at: Date.now(), text: "PaseoTerm 监控预警回调测试" }),
      });
      return { ok: response.ok, http: response.status };
    } catch { return { ok: false, http: 0 }; }
  }

  async reconcile(now, settings) {
    const live = await this.all("SELECT * FROM cron_runs WHERE status = 'running' ORDER BY deadline");
    for (const row of live) {
      if (this.executing.has(row.id)) continue;
      const observed = await this.ops.observe(row);
      const approval = observed.pending_approval;
      const waiting = !!approval && !approval.decision;
      if (observed.task_status && !ACTIVE_TASK.includes(observed.task_status)) {
        const timedOut = observed.task_status === "timeout" || /(?:task|exec) timed out/i.test(observed.task_error || "")
          || (observed.task_status !== "cancelled" && observed.task_ended > row.deadline);
        const status = timedOut ? "timeout" : STATUS_MAP[observed.task_status] ?? "failed";
        const reason = timedOut ? (waiting || observed.task_error === "定时任务等待审批超时" ? "approval_timeout" : "execution_timeout")
          : status === "failed" ? "execution_error" : null;
        await this.finish(row, status, reason, settings, observed, false);
      } else if (!observed.task_status) {
        await this.finish(row, "failed", "interrupted_before_dispatch", settings, {}, false);
      } else if (now >= row.deadline || (observed.run_deadline > 0 && now >= observed.run_deadline)
        || (waiting && approval.expiresAt > 0 && now >= approval.expiresAt)) {
        this.expire(row, waiting ? "approval_timeout" : "execution_timeout", settings);
      } else if (observed.run_id && row.agent_run_id !== observed.run_id) {
        await this.run("UPDATE cron_runs SET agent_run_id = ? WHERE id = ?", observed.run_id, row.id);
      }
    }
  }

  async sendNotice(notification, values, origin, timeoutSeconds) {
    let url, headers;
    try {
      url = cronWebhookUrl(await this.ops.open(notification.urlSecret), origin);
      headers = new Headers(notification.headerSecret ? JSON.parse(await this.ops.open(notification.headerSecret)) : []);
    } catch {
      return { status: "failed", reason: "destination_unavailable" };
    }
    let body;
    try { body = renderCronTemplate(notification.template, notification.format, values); }
    catch { return { status: "failed", reason: "template_error" }; }
    if (!headers.has("content-type")) headers.set("content-type", notification.format === "json" ? "application/json" : "text/plain; charset=utf-8");
    const signal = AbortSignal.timeout(timeoutSeconds * 1000);
    try {
      const request = this.ops.fetch || fetch;
      const response = await request(url, { method: notification.method, headers, body, redirect: "manual", signal });
      if (response.body) await response.body.cancel().catch(() => {});
      return { status: response.ok ? "sent" : "failed", reason: response.ok ? null : "http_error", http: response.status };
    } catch {
      return { status: "failed", reason: signal.aborted ? "webhook_timeout" : "network_error" };
    }
  }

  noticeResult(id, result) {
    return this.run(`UPDATE cron_runs SET notification_status = ?, notification_reason = ?, notification_http = ?, notify_until = NULL,
      snapshot_json = NULL WHERE id = ? AND notification_status = 'sending'`, result.status, result.reason, result.http ?? null, id);
  }

  async deliver(now, settings) {
    const notices = await this.all(`SELECT ${NOTICE_FIELDS} FROM (
        SELECT ${NOTICE_FIELDS} FROM cron_runs INDEXED BY idx_cron_runs_notify_pending_order
        WHERE notification_status = 'pending' ORDER BY planned_at, id LIMIT ?
      ) UNION ALL SELECT ${NOTICE_FIELDS} FROM (
        SELECT ${NOTICE_FIELDS} FROM cron_runs INDEXED BY idx_cron_runs_notify
        WHERE ${NOTICES} AND notification_status = 'sending' AND notify_until <= ? ORDER BY planned_at, id LIMIT ?
      ) ORDER BY planned_at, id LIMIT ?`, SWEEP_SIZE, now, SWEEP_SIZE, SWEEP_SIZE);
    for (const row of notices) {
      if (this.delivering.has(row.id)) continue;
      if (row.notification_status === "sending") {
        await this.noticeResult(row.id, { status: "failed", reason: "delivery_unknown" });
        continue;
      }
      const spec = JSON.parse(row.snapshot_json);
      this.delivering.add(row.id);
      const work = async () => {
        try {
          await this.run("UPDATE cron_runs SET notification_status = 'sending', notify_until = ? WHERE id = ?", now + settings.webhookTimeoutSeconds * 1000, row.id);
          const result = await this.sendNotice(spec.notification, templateValues(row, spec), row.origin, settings.webhookTimeoutSeconds);
          await this.noticeResult(row.id, result);
        } finally {
          this.delivering.delete(row.id);
        }
      };
      this.ops.background(work());
    }
  }

  async testNotice(body, origin) {
    const prior = body?.jobId ? await this.requireJob(body.jobId) : null;
    const kind = body?.kind || prior?.kind;
    if (!["command", "agent"].includes(kind)) throw new CronInputError("请选择任务类型");
    const spec = prior ? JSON.parse(prior.spec_json) : null;
    const notice = await this.notification(body.notification, spec?.notification, kind, origin);
    if (!notice) throw new CronInputError("启用 Webhook 通知后再测试");
    const settings = await this.settings();
    const now = Date.now();
    const peer = body.peerId && await this.ops.peer(body.peerId);
    const row = this.makeRun({ id: prior?.id ?? null, name: stringInput(body.name || prior?.name || "通知测试", 100, "任务名"),
      peer_id: peer?.serverId ?? null, peer_name: peer?.name ?? null, kind, origin, revision: prior?.revision ?? 0 }, "test", now, now, "skipped", "test_only");
    await this.batch([this.insertRun(row), this.stmt("UPDATE cron_runs SET notification_status = 'sending', notify_until = ? WHERE id = ?",
      now + settings.webhookTimeoutSeconds * 1000, row.id)]);
    this.delivering.add(row.id);
    try {
      const result = await this.sendNotice(notice, cronExample(kind), origin, settings.webhookTimeoutSeconds);
      await this.noticeResult(row.id, result);
      return { id: row.id, ...result };
    } finally {
      this.delivering.delete(row.id);
    }
  }

  async prune(now, retentionDays) {
    return this.pruneBefore(now, now - retentionDays * CRON_DAY);
  }

  async pruneBefore(now, cutoff) {
    const result = await this.run(`DELETE FROM cron_runs WHERE id IN (SELECT id FROM cron_runs WHERE ended_at < ? AND NOT (${ACTIVE}) AND NOT (${NOTICES})
      ORDER BY ended_at LIMIT ?)`, cutoff, PRUNE_SIZE);
    this.lastCleanup = { at: now, deleted: result.meta?.changes ?? 0 };
    return this.lastCleanup.deleted;
  }

  async arm() {
    const targets = await this.first(`SELECT
      (SELECT next_at FROM cron_jobs WHERE enabled = 1 AND next_at IS NOT NULL ORDER BY next_at LIMIT 1) AS next_job,
      (SELECT planned_at FROM cron_runs WHERE status = 'pending' ORDER BY planned_at LIMIT 1) AS next_retry,
      (SELECT deadline FROM cron_runs WHERE status = 'running' ORDER BY deadline LIMIT 1) AS next_check,
      (SELECT id FROM cron_runs WHERE ${NOTICES} LIMIT 1) AS notify`);
    const now = Date.now();
    const check = targets.next_check == null ? Infinity : targets.next_check > now ? Math.min(targets.next_check, now + CHECK_INTERVAL) : now + CHECK_INTERVAL;
    const candidate = Math.min(targets.next_job ?? Infinity, targets.next_retry ?? Infinity, check, targets.notify ? now + CHECK_INTERVAL : Infinity);
    await this.ops.arm(Number.isFinite(candidate) ? Math.max(now + 50, candidate) : null);
  }

  pulse(regular, now = Date.now()) {
    return this.serial(async () => {
      try {
        const settings = await this.settings();
        await this.reconcile(now, settings);
        await this.startRetries(now, settings);
        const due = await this.all("SELECT * FROM cron_jobs WHERE enabled = 1 AND next_at <= ? ORDER BY next_at LIMIT ?", now, SWEEP_SIZE);
        for (const job of due) await this.claimAll(job, "scheduled", now, settings);
        await this.deliver(now, settings);
        if (regular) await this.prune(now, settings.retentionDays);
        this.lastTick = now;
      } finally {
        await this.arm();
      }
    });
  }

  async requireJob(id) {
    if (!JOB_ID.test(id)) throw new CronInputError("未找到任务", 404);
    const row = await this.first("SELECT * FROM cron_jobs WHERE id = ?", id);
    if (!row) throw new CronInputError("未找到任务", 404);
    return row;
  }

  jobInScope(job, conversationId, allowedPeers) {
    try {
      const spec = JSON.parse(job.spec_json);
      return !spec.monitor && spec.conversationId === conversationId && jobPeerIds(job).every((id) => allowedPeers.has(id));
    } catch { return false; }
  }

  async allowedPeers(scope) {
    const rows = await this.all("SELECT server_id FROM peers");
    return new Set(rows.filter((row) => peerInScope(scope, { serverId: row.server_id })).map((row) => row.server_id));
  }

  async listJobs(conversationId = null, allowedPeers = null) {
    const rows = await this.all(`SELECT cron_jobs.*,
      (SELECT status FROM cron_runs WHERE job_id = cron_jobs.id AND trigger IN ('manual','scheduled','retry')
        AND NOT (${ACTIVE}) ORDER BY planned_at DESC, id DESC LIMIT 1) AS last_status,
      (SELECT status FROM cron_runs WHERE job_id = cron_jobs.id AND ${ACTIVE}) AS active_status
      FROM cron_jobs ORDER BY created DESC, id DESC`);
    return rows.filter((row) => allowedPeers === null ? !JSON.parse(row.spec_json).monitor
      : this.jobInScope(row, conversationId, allowedPeers)).map(publicJob);
  }

  async logs(url, conversationId = null, allowedPeers = null) {
    const where = ["origin <> 'monitor'", "COALESCE(snapshot_json, '') NOT LIKE '%\"monitor\":true%'"];
    const params = [];
    if (allowedPeers !== null) {
      const jobs = await this.all("SELECT id, peer_id, spec_json FROM cron_jobs");
      const ids = jobs.filter((job) => this.jobInScope(job, conversationId, allowedPeers)).map((job) => job.id);
      where.push("job_id IN (SELECT value FROM json_each(?))", "(peer_id = '' OR peer_id IN (SELECT value FROM json_each(?)))");
      params.push(JSON.stringify(ids), JSON.stringify([...allowedPeers]));
    }
    const job = url.searchParams.get("job");
    if (job) {
      if (!JOB_ID.test(job)) throw new CronInputError("任务筛选值无效");
      where.push("job_id = ?");
      params.push(job);
    }
    const peer = url.searchParams.get("peer");
    if (peer) {
      if (peer.length > 128 || peer.includes("\0")) throw new CronInputError("节点筛选值无效");
      where.push("peer_id = ?");
      params.push(peer);
    }
    const cursor = url.searchParams.get("cursor");
    if (cursor) {
      const [time, id, extra] = cursor.split(".");
      if (extra !== undefined || !/^[0-9]{1,15}$/.test(time) || !LOG_ID.test(id)) throw new CronInputError("分页游标无效");
      where.push("(planned_at, id) < (?, ?)");
      params.push(Number(time), id);
    }
    const filter = where.length ? " WHERE " + where.join(" AND ") : "";
    const rows = await this.all("SELECT * FROM cron_runs" + filter + " ORDER BY planned_at DESC, id DESC LIMIT ?", ...params, PAGE_SIZE + 1);
    const extra = rows.length > PAGE_SIZE;
    if (extra) rows.pop();
    const last = rows.at(-1);
    const filters = job || allowedPeers !== null ? [] : await this.all(`SELECT job_id, MAX(job_name) AS job_name FROM cron_runs WHERE job_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM cron_jobs WHERE id = cron_runs.job_id) GROUP BY job_id ORDER BY MAX(planned_at) DESC LIMIT 100`);
    const peerFilters = allowedPeers !== null ? [] : await this.all("SELECT peer_id, MAX(peer_name) AS peer_name FROM cron_runs WHERE peer_id IS NOT NULL GROUP BY peer_id ORDER BY MAX(planned_at) DESC LIMIT 200");
    return { logs: rows.map(publicLog), nextCursor: extra ? `${last.planned_at}.${last.id}` : null, filters, peerFilters };
  }

  async fetch(request, url, conversationId = null) {
    const method = request.method;
    const path = url.pathname;
    const origin = request.headers.get("x-cron-origin") || "";
    const input = () => request.json().catch(() => null);
    const reply = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
    try {
      if (method === "GET" && path === "/internal/monitor") return reply(await this.monitorOverview());
      if (path === "/internal/monitor/config" && method === "PUT") return reply({ config: await this.serial(async () => this.saveMonitorConfig(await input())) });
      if (path === "/internal/monitor/test" && method === "POST") return reply(await this.testMonitorWebhook(await input()));
      if (method === "GET") {
        if (["/internal/cron", "/internal/cron/logs"].includes(path)) {
          const scope = conversationId === null ? null : await loadDeviceScope(this.env, conversationId);
          const peers = scope === null ? null : await this.allowedPeers(scope);
          if (path === "/internal/cron/logs") return reply(await this.logs(url, conversationId, peers));
          return reply({ jobs: await this.listJobs(conversationId, peers), defaults: CRON_JOB_DEFAULTS });
        }
        if (path === "/internal/cron/settings") return reply({ settings: await this.settings() });
        if (path === "/internal/cron/diagnostics") return reply({ gen: CRON_GEN, lastTick: this.lastTick, lastCleanup: this.lastCleanup, ...await this.ops.alarmInfo() });
      }
      if (path === "/internal/cron/preview" && method === "POST") return reply(cronPreview(await input()));
      if (path === "/internal/cron/test" && method === "POST") return reply(await this.testNotice(await input(), origin));
      if (path === "/internal/cron/settings" && method === "PUT") return reply({ settings: await this.serial(async () => this.saveSettings(await input())) });
      return await this.serial(async () => {
        if (path === "/internal/cron/jobs" && method === "POST") {
          const job = await this.saveJob(await input(), null, origin, conversationId === null ? null : { conversationId });
          await this.arm();
          return reply({ job }, 201);
        }
        const match = /^\/internal\/cron\/jobs\/([^/]+)(?:\/(toggle|run|copy))?$/.exec(path);
        if (!match) throw new CronInputError("未找到定时任务接口", 404);
        let prior;
        if (conversationId === null) prior = await this.requireJob(match[1]);
        else {
          prior = await this.first("SELECT * FROM cron_jobs WHERE id = ?", match[1]);
          await this.checkJobAccess(conversationId, prior);
        }
        let result;
        if (method === "PUT" && !match[2]) result = { job: await this.saveJob(await input(), prior, origin) };
        else if (method === "DELETE" && !match[2]) { await this.delete(prior); result = { ok: true }; }
        else if (method === "POST" && match[2] === "toggle") result = { job: await this.toggle(prior, (await input())?.enabled) };
        else if (method === "POST" && match[2] === "run") {
          const logs = (await this.claimAll({ ...prior, origin }, "manual", Date.now(), await this.settings())).map(publicLog);
          result = { log: logs[0] ?? null, logs };
        } else if (method === "POST" && match[2] === "copy") {
          const now = Date.now();
          const copy = { ...prior, id: idFor("cronjob_"), name: prior.name.slice(0, 94) + "（副本）", origin,
            created: now, updated: now, revision: 1, enabled: 0, next_at: null };
          await this.insertJob(copy);
          result = { job: publicJob(copy) };
        } else throw new CronInputError("不支持该操作", 405);
        await this.arm();
        return reply(result);
      });
    } catch (error) {
      if (error instanceof DeviceScopeError) return reply({ error: error.result.error_kind, message: error.result.error }, 404);
      if (error instanceof CronInputError) return reply({ error: "cron_input", message: error.message }, error.status);
      return reply({ error: "cron_unavailable", message: "定时任务暂不可用，请稍后重试" }, 503);
    }
  }
}
