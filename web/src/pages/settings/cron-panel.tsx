import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { Block, Button, Flexbox, Input, Tabs, Tag, Text, Tooltip } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { Choice, ConfirmAction, Field, HelpTip } from "@/components/form-tools";
import { CodeBlock } from "@/components/markdown";
import { Feedback, Pager } from "@/components/page-tools";
import { RunStatusBadge } from "@/components/run-status-badge";
import type { Peer } from "@/hooks/use-peers";
import { useAction, useResource } from "@/hooks/use-resource";
import { usePagePolling } from "@/hooks/use-page-active";
import { api } from "@/lib/api";
import { uiMessage } from "@/lib/message";
import { runStatus } from "@/lib/runs";
import { CRON_REASONS, CronEditor, zonedTime, type CronDefaults, type CronJob } from "@/pages/settings/cron-editor";

type Log = {
  id: string; jobName: string; peerName: string; kind: string; trigger: string; status: string; reason?: string; attempt: number;
  plannedAt: number; startedAt: number; endedAt: number; durationMs: number | null; exitCode: number | null; output?: string; truncated: boolean;
  taskId?: string; runId?: string; notificationStatus?: string; notificationReason?: string; notificationHttp?: number;
};
type LogData = { logs: Log[]; nextCursor: string | null; filters: { job_id: string; job_name: string }[]; peerFilters: { peer_id: string; peer_name: string }[] };
type Config = { retentionDays: number; outputChars: number; webhookTimeoutSeconds: number; misfireGraceSeconds: number };
const cronStatuses: Record<string, string> = { ...runStatus, enabled: "已启用", paused: "已暂停", ended: "已结束", pending: "待发送", retry_wait: "待重试", not_requested: "未触发", sent: "已发送", sending: "正在发送" };
const cronReasons = CRON_REASONS;
const triggers: Record<string, string> = { scheduled: "定时", manual: "手动", retry: "重试", test: "测试通知", validation: "校验" };
const configFields = [
  ["retentionDays", "任务日志保留时长（天）", 1, 3650], ["outputChars", "日志摘要上限（字符）", 100, 8000],
  ["webhookTimeoutSeconds", "Webhook 超时（秒）", 1, 30], ["misfireGraceSeconds", "错过执行容忍（秒）", 15, 3600],
] as const;

function CronConfig({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const field = useId();
  const resource = useResource<{ settings: Config }>("/api/cron/settings");
  const result = useAction();
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void result.perform(async () => {
      const saved = await api<{ settings: Config }>("/api/cron/settings", "PUT", Object.fromEntries(configFields.map(([name]) => [name, Number(fields.get(name))])));
      resource.setData(saved);
    }, t("已保存全局设置"));
  }

  return (
    <Modal open onCancel={() => { if (!result.busy) onClose(); }} title={(
      <Flexbox horizontal align="center" gap={6}>
        <span>{t("定时任务全局设置")}</span>
        <HelpTip label={t("定时任务全局设置")} help={t("管理日志保留、Webhook 超时和补跑宽限。")} />
      </Flexbox>
    )} footer={null}>
      <Flexbox gap={12}>
        {resource.data && (
          <form onSubmit={save}>
            <Flexbox gap={12}>
              <div className="form-grid">
                {configFields.map(([name, label, min, max]) => (
                  <Field key={name} label={t(label)} htmlFor={`${field}-${name}`}><Input id={`${field}-${name}`} type="number" name={name} min={min} max={max} required defaultValue={resource.data?.settings[name]} /></Field>
                ))}
              </div>
              <div><Button htmlType="submit" variant="primary" loading={result.busy} disabled={result.busy}>{t("保存设置")}</Button></div>
            </Flexbox>
          </form>
        )}
        <Feedback inline error={resource.error} />
        <Feedback error={result.error} message={result.message} />
      </Flexbox>
    </Modal>
  );
}

function LogCard({ log }: { log: Log }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const notify = log.notificationStatus || "not_requested";
  const status = log.trigger === "test" ? notify : log.status;
  const reasonLabel = (code?: string) => (code ? t(cronReasons[code] ?? code) : "");
  return (
    <Block variant="outlined" padding={12}>
      <Flexbox gap={8}>
        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
          <Text strong fontSize={14}>{log.jobName}</Text>
          <RunStatusBadge status={status} label={t(cronStatuses[status] ?? status)} />
        </Flexbox>
        <Text type="secondary" fontSize={12}>{log.peerName || "—"} · {t(triggers[log.trigger] ?? log.trigger)} · {log.kind === "agent" ? t("主 Agent") : t("命令")} · {t("第 {{n}} 次", { n: log.attempt })}</Text>
        <dl className="log-grid" style={{ margin: 0, fontSize: 12 }}>
          {[[t("计划"), zonedTime(log.plannedAt)], [t("开始"), zonedTime(log.startedAt)], [t("结束"), zonedTime(log.endedAt)], [t("耗时"), log.durationMs == null ? "—" : t("{{s}} 秒", { s: (log.durationMs / 1000).toFixed(2) })]].map(([name, value]) => (
            <div key={name}>
              <dt style={{ color: "var(--lobe-color-text-secondary)" }}>{name}</dt>
              <dd style={{ margin: 0 }}>{value}</dd>
            </div>
          ))}
        </dl>
        {(log.exitCode != null || log.reason || log.truncated) && <Text type="secondary" fontSize={12}>{[log.exitCode == null ? "" : t("退出码 {{code}}", { code: log.exitCode }), reasonLabel(log.reason), log.truncated ? t("输出已截断") : ""].filter(Boolean).join(" · ")}</Text>}
        <Text type="secondary" fontSize={12}>{t("通知")} {t(cronStatuses[notify] ?? notify)}{log.notificationHttp ? ` · HTTP ${log.notificationHttp}` : ""}{log.notificationReason ? ` · ${reasonLabel(log.notificationReason)}` : ""}</Text>
        {log.output && <CodeBlock wrap value={log.output} />}
        {log.taskId && <Text code fontSize={12} style={{ wordBreak: "break-all" }}>Task {log.taskId}</Text>}
        {log.runId && <div><Button htmlType="button" size="small" variant="outline" onClick={() => navigate(`/runs?run=${encodeURIComponent(log.runId!)}`)}>{t("查看 Agent 运行")}</Button></div>}
      </Flexbox>
    </Block>
  );
}

export function CronPanel({ peers }: { peers: Peer[] }) {
  const { t } = useTranslation();
  const [tab, setTab] = useState("jobs");
  const [editing, setEditing] = useState<CronJob | null>();
  const [deleting, setDeleting] = useState<CronJob>();
  const [config, setConfig] = useState(false);
  const [page, setPage] = useState(0);
  const [job, setJob] = useState("");
  const [peer, setPeer] = useState("");
  const [cursors, setCursors] = useState<string[]>([]);
  const [archived, setArchived] = useState<LogData["filters"]>([]);
  const [archivedPeers, setArchivedPeers] = useState<LogData["peerFilters"]>([]);
  const result = useAction();
  const jobs = useResource<{ jobs: CronJob[]; defaults: CronDefaults }>("/api/cron");
  const query = new URLSearchParams();
  if (job) query.set("job", job);
  if (peer) query.set("peer", peer);
  const cursor = cursors.at(-1);
  if (cursor) query.set("cursor", cursor);
  const logs = useResource<LogData>(tab === "logs" ? `/api/cron/logs?${query}` : null);
  const items = jobs.data?.jobs ?? [];
  const displayed = Math.min(page, Math.max(0, Math.ceil(items.length / 12) - 1));
  const reloadJobs = jobs.reload;
  const reloadLogs = logs.reload;

  const refreshVisible = useCallback(() => {
    reloadJobs();
    if (tab === "logs") reloadLogs();
  }, [reloadJobs, reloadLogs, tab]);
  usePagePolling(refreshVisible, 15000);

  useEffect(() => {
    if (!logs.data) return;
    if (!job) setArchived(logs.data.filters);
    if (!peer) setArchivedPeers(logs.data.peerFilters);
  }, [logs.data, job, peer]);

  function refresh() { jobs.reload(); logs.reload(); }
  function action(item: CronJob, name: "run" | "toggle" | "copy") {
    void result.perform(async () => {
      const reply = await api<{ logs?: Log[]; log?: Log }>(`/api/cron/jobs/${encodeURIComponent(item.id)}/${name}`, "POST", name === "toggle" ? { enabled: !item.enabled } : {});
      refresh();
      if (name === "run") {
        const records = reply.logs ?? (reply.log ? [reply.log] : []);
        const running = records.filter((entry) => entry.status === "running").length;
        const skipped = records.filter((entry) => entry.status === "skipped");
        result.setMessage(running
          ? uiMessage("已触发 {{running}} 个节点{{skipped}}", { running, skipped: skipped.length ? uiMessage(" · {{count}} 个节点跳过", { count: skipped.length }) : "" })
          : skipped.length ? uiMessage("本次未执行 · {{reason}}", { reason: skipped[0].reason ? uiMessage(cronReasons[skipped[0].reason] ?? skipped[0].reason) : uiMessage("已跳过") }) : uiMessage("没有可执行的节点"));
      }
    }, name === "copy" ? uiMessage("已复制为暂停的任务") : name === "toggle" ? item.enabled ? uiMessage("已暂停任务") : uiMessage("已启用任务") : "");
  }

  const jobOptions = new Map(items.map((item) => [item.id, item.name]));
  for (const item of archived) if (!jobOptions.has(item.job_id)) jobOptions.set(item.job_id, t("{{name}}（已删除）", { name: item.job_name }));
  if (job && !jobOptions.has(job)) jobOptions.set(job, t("已删除的任务"));
  const peerOptions = new Map(peers.map((item) => [item.serverId, `@${item.atName}`]));
  for (const item of archivedPeers) if (item.peer_id && !peerOptions.has(item.peer_id)) peerOptions.set(item.peer_id, item.peer_name || item.peer_id);
  if (peer && !peerOptions.has(peer)) peerOptions.set(peer, peer);

  return (
    <Flexbox gap={12}>
      <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
        <Button htmlType="button" variant="primary" onClick={() => setEditing(null)}>{t("新建任务")}</Button>
        <Button htmlType="button" variant="outline" loading={jobs.refreshing || logs.refreshing} onClick={refresh}>{t("刷新")}</Button>
        <Button htmlType="button" variant="outline" onClick={() => setConfig(true)}>{t("任务全局设置")}</Button>
      </Flexbox>
      <Feedback inline error={jobs.error || (tab === "logs" ? logs.error : "")} />
      <Feedback message={result.message} error={result.error} />
      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          {
            key: "jobs",
            label: t("任务"),
            children: (
              <Flexbox gap={12}>
                {!items.length && !jobs.error && <Text type="secondary" fontSize={14}>{jobs.loading ? t("正在读取任务…") : t("暂无定时任务")}</Text>}
                {items.slice(displayed * 12, (displayed + 1) * 12).map((item) => {
                  const state = item.enabled ? item.nextAt || item.activeStatus ? "enabled" : "ended" : "paused";
                  const names = (item.peerIds ?? [item.peerId]).map((id) => peers.find((entry) => entry.serverId === id)?.atName ?? t("节点已移除"));
                  return (
                    <Block key={item.id} variant="outlined" padding={12}>
                      <Flexbox gap={8}>
                        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                          <Text strong fontSize={14}>{item.name}</Text>
                          <Tag color="blue">{t(cronStatuses[state] ?? state)}</Tag>
                          {item.activeStatus && <RunStatusBadge status={item.activeStatus} label={t(cronStatuses[item.activeStatus] ?? item.activeStatus)} />}
                        </Flexbox>
                        <Text type="secondary" fontSize={12} ellipsis title={names.join(", ")}>{names.slice(0, 3).map((name) => `@${name}`).join(", ")}{names.length > 3 ? ` +${names.length - 3}` : ""} · {item.kind === "agent" ? t("主 Agent") : t("固定命令")}</Text>
                        <Text fontSize={12} style={{ wordBreak: "break-word" }}>{item.schedule.expression || item.schedule.local} · {item.schedule.timezone} · {t("下次")} {zonedTime(item.nextAt, item.schedule.timezone)} · {t("上次")} {item.lastStatus ? t(cronStatuses[item.lastStatus] ?? item.lastStatus) : "—"}</Text>
                        <Flexbox horizontal gap={4} style={{ flexWrap: "wrap" }}>
                          <Button htmlType="button" size="small" variant="outline" disabled={result.busy} onClick={() => action(item, "run")}>{t("立即执行")}</Button>
                          <Button htmlType="button" size="small" variant="ghost" onClick={() => setEditing(item)}>{t("编辑")}</Button>
                          <Button htmlType="button" size="small" variant="ghost" onClick={() => { setJob(item.id); setCursors([]); setTab("logs"); }}>{t("日志")}</Button>
                          <Button htmlType="button" size="small" variant="ghost" disabled={result.busy} onClick={() => action(item, "toggle")}>{item.enabled ? t("暂停") : t("启用")}</Button>
                          <Button htmlType="button" size="small" variant="ghost" disabled={result.busy} onClick={() => action(item, "copy")}>{t("复制")}</Button>
                          {item.activeStatus === "running" ? (
                            <Tooltip title={t("任务正在运行中，结束后可删除")}>
                              <span style={{ display: "inline-flex" }}>
                                <Button htmlType="button" size="small" variant="ghost" danger disabled>{t("删除")}</Button>
                              </span>
                            </Tooltip>
                          ) : (
                            <Button htmlType="button" size="small" variant="ghost" danger disabled={result.busy} onClick={() => setDeleting(item)}>{t("删除")}</Button>
                          )}
                        </Flexbox>
                      </Flexbox>
                    </Block>
                  );
                })}
                <Pager page={displayed} count={items.length} size={12} onPage={setPage} />
              </Flexbox>
            ),
          },
          {
            key: "logs",
            label: t("执行日志"),
            children: (
              <Flexbox gap={12}>
                <div className="form-grid">
                  <Choice label={t("按任务筛选日志")} value={job} onChange={(value) => { setJob(value); setCursors([]); }} options={[{ value: "", label: t("所有任务") }, ...Array.from(jobOptions, ([value, label]) => ({ value, label }))]} />
                  <Choice label={t("按节点筛选日志")} value={peer} onChange={(value) => { setPeer(value); setCursors([]); }} options={[{ value: "", label: t("所有节点") }, ...Array.from(peerOptions, ([value, label]) => ({ value, label }))]} />
                </div>
                {!logs.data?.logs.length && !logs.error && <Text type="secondary" fontSize={14}>{logs.loading ? t("正在读取日志…") : t("暂无执行日志")}</Text>}
                {logs.data?.logs.map((log) => <LogCard key={log.id} log={log} />)}
                <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
                  <Button htmlType="button" variant="outline" size="small" disabled={!cursors.length} onClick={() => setCursors((items) => items.slice(0, -1))}>{t("上一页")}</Button>
                  <Button htmlType="button" variant="outline" size="small" disabled={!logs.data?.nextCursor} onClick={() => { if (logs.data?.nextCursor && logs.data.nextCursor !== cursor) setCursors((items) => [...items, logs.data!.nextCursor!]); }}>{t("更早日志")}</Button>
                </Flexbox>
              </Flexbox>
            ),
          },
        ]}
      />
      {editing !== undefined && <CronEditor key={editing?.id ?? "new"} job={editing ?? undefined} defaults={jobs.data?.defaults} peers={peers} onClose={() => setEditing(undefined)} onSaved={() => { setEditing(undefined); result.setMessage(uiMessage("已保存任务")); refresh(); }} />}
      {config && <CronConfig onClose={() => setConfig(false)} />}
      {deleting && <ConfirmAction title={t("删除定时任务")} description={t("删除「{{name}}」及其待重试计划？已有执行日志保留至到期。", { name: deleting.name })} onClose={() => setDeleting(undefined)} action={async () => {
        await api(`/api/cron/jobs/${encodeURIComponent(deleting.id)}`, "DELETE"); result.setMessage(uiMessage("已删除任务")); refresh();
      }} />}
    </Flexbox>
  );
}
