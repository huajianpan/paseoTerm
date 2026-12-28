import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { AutoComplete, Block, Button, Checkbox, Flexbox, Input, Text, TextArea } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { ChevronDown } from "lucide-react";
import { Choice, Field, HelpTip, MODE_OPTIONS } from "@/components/form-tools";
import { CopyButton } from "@/components/markdown";
import { PeerLabel } from "@/components/device-picker";
import { Feedback, Pager } from "@/components/page-tools";
import i18n from "@/lib/i18n";
import { formatFull } from "@/lib/time";
import type { Peer } from "@/hooks/use-peers";
import { useAction } from "@/hooks/use-resource";
import { api, errorMessage } from "@/lib/api";
import { CRON_VARIABLES, parseCron, cronBuilder } from "../../../../worker/cron-rules.js";

export type Schedule = { type: string; timezone: string; expression?: string; local?: string };
export type CronDefaults = { mode: string; timeoutSeconds: number; retryCount: number; retryDelaySeconds: number };
export type CronJob = CronDefaults & {
  id: string; name: string; peerId: string; peerIds: string[]; kind: "command" | "agent"; schedule: Schedule; enabled: boolean;
  nextAt: number; lastStatus?: string; activeStatus?: string; command?: string; cwd?: string; prompt?: string;
  notification?: { when: string; method: string; format: string; template: string; hasUrl: boolean; headerCount: number } | null;
};

type ScheduleBuilder = { frequency: string; every: string; minute: string; time: string; date: string; days: number[] };
const frequencies = [
  { value: "minute", label: "每隔几分钟" }, { value: "hour", label: "每小时" }, { value: "day", label: "每日" },
  { value: "week", label: "每周" }, { value: "month", label: "每月" }, { value: "advanced", label: "高级表达式" },
];
export const CRON_REASONS: Record<string, string> = {
  hard_blocked: "触发硬拦截",
  misfire: "错过执行窗口",
  overlap: "上次运行尚未结束",
  retry_pending: "已有待重试计划",
  device_scope: "超出设备范围",
  peer_missing: "目标节点不存在",
  execution_timeout: "执行超时",
  approval_timeout: "审批超时",
  execution_error: "执行出错",
  dispatch_error: "派发失败",
  interrupted_before_dispatch: "派发前中断",
  definition_changed: "任务定义已变更",
  edited: "任务已编辑",
  paused: "任务已暂停",
  deleted: "任务已删除",
  test_only: "仅测试通知",
  webhook_timeout: "Webhook 超时",
  destination_unavailable: "通知地址不可用",
  template_error: "通知模板渲染失败",
  http_error: "HTTP 状态异常",
  network_error: "网络错误",
  delivery_unknown: "投递状态未知",
};
const TIMEZONES = ["Asia/Shanghai", "UTC", "Asia/Tokyo", "America/Los_Angeles", "America/New_York", "Europe/London"];
const builderDefaults: Omit<ScheduleBuilder, "frequency"> = { every: "2", minute: "0", time: "09:00", date: "1", days: [0] };
const jobDefaults = { mode: "inherit", timeoutSeconds: 300, retryCount: 0, retryDelaySeconds: 60 };

function parseBuilder(expression: string): ScheduleBuilder {
  try {
    const parsed = cronBuilder(parseCron(expression));
    if (!parsed) return { ...builderDefaults, frequency: "advanced" };
    return {
      frequency: parsed.frequency,
      every: parsed.every !== undefined ? String(parsed.every) : builderDefaults.every,
      minute: parsed.minute !== undefined ? String(parsed.minute) : builderDefaults.minute,
      time: parsed.time ?? builderDefaults.time,
      date: parsed.date !== undefined ? String(parsed.date) : builderDefaults.date,
      days: parsed.weekdays ?? builderDefaults.days,
    };
  }
  catch { return { ...builderDefaults, frequency: "advanced" }; }
}

function toExpression(builder: ScheduleBuilder) {
  const [hour, minute] = builder.time.split(":").map(Number);
  if (builder.frequency === "minute") {
    const every = Number(builder.every);
    if (!builder.every.trim() || !Number.isInteger(every) || every < 1 || every > 59) return "";
    return every === 1 ? "* * * * *" : `*/${every} * * * *`;
  }
  if (builder.frequency === "hour") {
    const min = Number(builder.minute);
    if (!builder.minute.trim() || !Number.isInteger(min) || min < 0 || min > 59) return "";
    return `${min} * * * *`;
  }
  if (!builder.time || !Number.isInteger(hour) || !Number.isInteger(minute)) return "";
  if (builder.frequency === "day") return `${minute} ${hour} * * *`;
  if (builder.frequency === "week") return builder.days.length ? `${minute} ${hour} * * ${builder.days.join(",")}` : "";
  if (builder.frequency === "month") {
    const day = Number(builder.date);
    if (!builder.date.trim() || !Number.isInteger(day) || day < 1 || day > 31) return "";
    return `${minute} ${hour} ${day} * *`;
  }
  return "";
}

export function zonedTime(value: number | null | undefined, timezone?: string) {
  if (!value) return "—";
  try { return new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language || "zh-CN", { dateStyle: "short", timeStyle: "medium", timeZone: timezone }).format(value); }
  catch { return formatFull(value); }
}

function Targets({ peers, selected, onChange, optional }: { peers: Peer[]; selected: string[]; onChange: (selected: string[]) => void; optional?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const filtered = peers.filter((peer) => `${peer.name} @${peer.atName}`.toLowerCase().includes(search.trim().toLowerCase()));
  const displayed = Math.min(page, Math.max(0, Math.ceil(filtered.length / 10) - 1));
  const missing = selected.filter((id) => !peers.some((peer) => peer.serverId === id));
  const summary = selected.map((id) => peers.find((peer) => peer.serverId === id)).filter((peer) => !!peer)
    .map((peer) => `@${peer.atName}`).join(", ");
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => { if (boxRef.current && !boxRef.current.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onPointer); document.removeEventListener("keydown", onKey); };
  }, [open ]);
  const toggle = (peer: Peer, checked: boolean) => onChange(checked ? [...selected, peer.serverId] : selected.filter((id) => id !== peer.serverId));
  return (
    <Flexbox gap={4}>
      <Flexbox horizontal align="center" gap={6}>
        <Text fontSize={14} strong>{t("目标节点")}{optional ? t("（可不选）") : ""} · {t("已选 {{count}}", { count: selected.length })}</Text>
        {optional && <HelpTip label={t("目标节点")} help={t("不选节点时，任务触发后由云端 Agent 根据提示词自行判断要操作哪台设备。")} />}
      </Flexbox>
      <div ref={boxRef} style={{ position: "relative" }}>
        <Input
          readOnly
          aria-label={t("目标节点")}
          value={summary}
          placeholder={optional ? t("点击选择目标节点（可多选）；不选则由云端 Agent 按提示词判断目标") : t("点击选择目标节点（可多选）")}
          suffix={<ChevronDown size={16} style={{ flexShrink: 0, transform: open ? "rotate(180deg)" : undefined, transition: "transform .15s" }} />}
          style={{ cursor: "pointer" }}
          onClick={() => setOpen((value) => !value)}
        />
        {open && (
          <Block variant="outlined" padding={12} style={{ position: "absolute", insetInline: 0, top: "calc(100% + 4px)", zIndex: 40, background: "var(--lobe-color-bg-container)", boxShadow: "0 6px 16px rgb(0 0 0 / 14%)" }}>
            <Flexbox gap={8}>
              <Input aria-label={t("筛选目标节点")} placeholder={t("筛选目标节点")} value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} />
              <Flexbox horizontal gap={4} style={{ flexWrap: "wrap" }}>
                <Button htmlType="button" size="small" variant="ghost" disabled={!peers.length} onClick={() => onChange(peers.map((peer) => peer.serverId).slice(0, 256))}>{t("全选")}</Button>
                <Button htmlType="button" size="small" variant="ghost" disabled={!filtered.length} onClick={() => onChange([...new Set([...selected, ...filtered.map((peer) => peer.serverId)])].slice(0, 256))}>{t("全选匹配")}</Button>
                <Button htmlType="button" size="small" variant="ghost" onClick={() => onChange([])}>{t("清空")}</Button>
                <Button htmlType="button" size="small" variant="ghost" onClick={() => setOpen(false)}>{t("完成")}</Button>
              </Flexbox>
              <div className="form-grid">
                {filtered.slice(displayed * 10, (displayed + 1) * 10).map((peer) => (
                  <Flexbox key={peer.serverId} horizontal align="center" gap={8} style={{ minHeight: 40 }}>
                    <Checkbox checked={selected.includes(peer.serverId)} disabled={selected.length >= 256 && !selected.includes(peer.serverId)} onChange={(checked) => toggle(peer, checked)} />
                    <span style={{ flex: 1, minWidth: 0 }}><PeerLabel peer={peer} /></span>
                  </Flexbox>
                ))}
              </div>
              {!filtered.length && <Text type="secondary" fontSize={12}>{t("没有匹配的节点")}</Text>}
              <Pager page={displayed} count={filtered.length} size={10} onPage={setPage} />
            </Flexbox>
          </Block>
        )}
      </div>
      {missing.length > 0 && (
        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
          <Feedback inline error={t("{{count}} 个原目标已移除", { count: missing.length })} />
          <Button htmlType="button" size="small" variant="outline" onClick={() => onChange(selected.filter((id) => !missing.includes(id)))}>{t("移除无效节点")}</Button>
        </Flexbox>
      )}
    </Flexbox>
  );
}

export function CronEditor({ job, defaults, peers, onClose, onSaved }: { job?: CronJob; defaults?: CronDefaults; peers: Peer[]; onClose: () => void; onSaved: () => void }) {
  const { t, i18n: tr } = useTranslation();
  const dayNames = [0, 1, 2, 3, 4, 5, 6].map((index) => new Intl.DateTimeFormat(tr.language, { weekday: "short" }).format(new Date(2023, 0, 1 + index)));
  const field = useId();
  const result = useAction();
  const test = useAction();
  const [kind, setKind] = useState(job?.kind ?? "command");
  const [targets, setTargets] = useState(job?.peerIds ?? (job?.peerId ? [job.peerId] : []));
  const [command, setCommand] = useState(job?.command ?? "");
  const [cwd, setCwd] = useState(job?.cwd ?? "");
  const [prompt, setPrompt] = useState(job?.prompt ?? "");
  const settings = { ...jobDefaults, ...defaults, ...job };
  const [mode, setMode] = useState(settings.mode);
  const [schedule, setSchedule] = useState<Schedule>(job?.schedule ?? { type: "cron", timezone: "Asia/Shanghai", expression: "0 9 * * *", local: "" });
  const [builder, setBuilder] = useState(() => parseBuilder(schedule.expression || "0 9 * * *"));
  const [preview, setPreview] = useState<{ times: number[]; error?: string }>();
  const [when, setWhen] = useState(job?.notification?.when ?? "none");
  const [method, setMethod] = useState(job?.notification?.method ?? "POST");
  const [format, setFormat] = useState(job?.notification?.format ?? "json");
  const [replaceHeaders, setReplaceHeaders] = useState(!job?.notification?.headerCount);
  const [headers, setHeaders] = useState<string[]>([]);
  const [variables, setVariables] = useState<"common" | "command" | "agent">();

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api<{ times: number[] }>("/api/cron/preview", "POST", schedule, controller.signal)
        .then((data) => { if (!controller.signal.aborted) setPreview(data); })
        .catch((failure) => { if (!controller.signal.aborted) setPreview({ times: [], error: errorMessage(failure) }); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [schedule]);

  function updateBuilder(part: Partial<ScheduleBuilder>) {
    const next = { ...builder, ...part };
    setBuilder(next);
    if (next.frequency !== "advanced") {
      const expr = toExpression(next);
      if (expr) setSchedule((cur) => ({ ...cur, expression: expr }));
    }
  }

  function clampBuilderField(key: "every" | "minute" | "date", min: number, max: number, fallback: string) {
    const raw = builder[key].trim();
    const num = Number(raw);
    const clamped = !raw || !Number.isFinite(num) ? fallback : String(Math.min(max, Math.max(min, Math.round(num))));
    if (clamped !== builder[key]) updateBuilder({ [key]: clamped });
  }

  function notice(fields: FormData) {
    if (when === "none") return null;
    return { type: "webhook", when, url: fields.get("url"), method, format, template: fields.get("template"),
      ...(replaceHeaders ? { headers: headers.map((id) => ({ name: fields.get(`header-name-${id}`), value: fields.get(`header-value-${id}`) })).filter((pair) => pair.name || pair.value) } : {}),
    };
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    if (targets.some((id) => !peers.some((peer) => peer.serverId === id))) { result.setError(t("有目标节点已不存在，请先移除无效节点")); return; }
    if (kind === "command" && !targets.length) { result.setError(t("固定命令任务请至少选择一个目标节点")); return; }
    if (!schedule.timezone.trim()) { result.setError(t("请填写任务时区")); return; }
    void result.perform(async () => {
      await api(job ? `/api/cron/jobs/${encodeURIComponent(job.id)}` : "/api/cron/jobs", job ? "PUT" : "POST", {
        name: fields.get("name"), peerIds: targets, peerId: targets[0] ?? "", kind,
        command: kind === "command" ? command : "",
        cwd: kind === "command" ? cwd : "",
        prompt: kind === "agent" ? prompt : "",
        mode,
        schedule: { ...schedule, timezone: schedule.timezone.trim() },
        timeoutSeconds: Number(fields.get("timeoutSeconds")), retryCount: Number(fields.get("retryCount")), retryDelaySeconds: Number(fields.get("retryDelaySeconds")),
        notification: notice(fields),
      });
      onSaved();
    });
  }

  return (
    <Modal
      open
      onCancel={() => { if (!result.busy && !test.busy) onClose(); }}
      title={(
        <Flexbox horizontal align="center" gap={6}>
          <span>{job ? t("编辑定时任务") : t("新建定时任务")}</span>
          <HelpTip label={t("定时任务")} help={t("选择节点、调度时间和通知条件。")} />
        </Flexbox>
      )}
      width="min(100vw - 2rem, 48rem)"
      footer={null}
    >
      <form onSubmit={save}>
        <Flexbox gap={12}>
          <Field label={t("任务名")} htmlFor={`${field}-name`}><Input id={`${field}-name`} name="name" required maxLength={100} defaultValue={job?.name} /></Field>
          <Field label={t("任务类型")} htmlFor={`${field}-kind`}><Choice id={`${field}-kind`} value={kind} onChange={(value) => setKind(value as CronJob["kind"])} options={[{ value: "command", label: t("固定命令") }, { value: "agent", label: t("主 Agent") }]} /></Field>
          <Targets peers={peers} selected={targets} onChange={setTargets} optional={kind === "agent"} />
          {kind === "command" ? (
            <div className="form-grid">
              <Field label={t("命令")} htmlFor={`${field}-command`}><Input id={`${field}-command`} name="command" value={command} onChange={(event) => setCommand(event.target.value)} required maxLength={8000} spellCheck={false} /></Field>
              <Field label={t("工作目录")} htmlFor={`${field}-cwd`}><Input id={`${field}-cwd`} name="cwd" value={cwd} onChange={(event) => setCwd(event.target.value)} maxLength={1024} placeholder={t("绝对路径，留空用节点默认目录")} /></Field>
            </div>
          ) : (
            <>
              <Field label={t("Agent 提示词")} htmlFor={`${field}-prompt`}><TextArea id={`${field}-prompt`} name="prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} required maxLength={8000} autoSize={{ minRows: 3, maxRows: 6 }} /></Field>
              <Field label={t("权限模式")} htmlFor={`${field}-mode`} help={t("定时任务无人值守：没人能点审批，选「询问」（含继承到全局询问）会在运行时按「自主」执行——风险阈值内自动通过、超阈值拒绝，硬拦截不变。")}><Choice id={`${field}-mode`} value={mode} onChange={setMode} options={[{ value: "inherit", label: t("继承全局设置") }, ...MODE_OPTIONS.filter((option) => option.value !== "ask").map((option) => ({ ...option, label: t(option.label) })), ...(mode === "ask" ? [{ value: "ask", label: t("询问（历史值，运行时按自主执行）") }] : [])]} /></Field>
            </>
          )}
          <Block variant="outlined" padding={12}>
            <Flexbox gap={12}>
              <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("调度")}</Text>
              <div className="form-grid">
                <Field label={t("调度方式")} htmlFor={`${field}-schedule`}><Choice id={`${field}-schedule`} value={schedule.type} onChange={(type) => setSchedule({ ...schedule, type })} options={[{ value: "cron", label: t("周期循环") }, { value: "once", label: t("固定时间 · 单次") }]} /></Field>
                <Field label={t("任务时区")} htmlFor={`${field}-zone`}>
                  <AutoComplete
                    id={`${field}-zone`}
                    value={schedule.timezone}
                    onChange={(timezone) => setSchedule({ ...schedule, timezone })}
                    options={TIMEZONES}
                    placeholder="Asia/Shanghai"
                    style={{ width: "100%" }}
                  />
                </Field>
              </div>
              {schedule.type === "once" ? (
                <Field label={t("执行日期与时间")} htmlFor={`${field}-once`} help={t("使用任务时区。若当地时间重复，单次计划取较早的时点。")}><Input id={`${field}-once`} type="datetime-local" required value={schedule.local ?? ""} onChange={(event) => setSchedule({ ...schedule, local: event.target.value })} /></Field>
              ) : (
                <>
                  <div className="form-grid">
                    <Field label={t("频率")} htmlFor={`${field}-frequency`}><Choice id={`${field}-frequency`} value={builder.frequency} onChange={(frequency) => updateBuilder({ frequency })} options={frequencies.map((option) => ({ ...option, label: t(option.label) }))} /></Field>
                    {builder.frequency === "minute" && <Field label={t("分钟间隔")} htmlFor={`${field}-every`}><Input id={`${field}-every`} type="number" min={1} max={59} value={builder.every} onChange={(event) => updateBuilder({ every: event.target.value })} onBlur={() => clampBuilderField("every", 1, 59, "2")} /></Field>}
                    {builder.frequency === "hour" && <Field label={t("第几分钟")} htmlFor={`${field}-minute`}><Input id={`${field}-minute`} type="number" min={0} max={59} value={builder.minute} onChange={(event) => updateBuilder({ minute: event.target.value })} onBlur={() => clampBuilderField("minute", 0, 59, "0")} /></Field>}
                    {["day", "week", "month"].includes(builder.frequency) && <Field label={t("执行时间")} htmlFor={`${field}-time`}><Input id={`${field}-time`} type="time" value={builder.time} onChange={(event) => updateBuilder({ time: event.target.value })} /></Field>}
                    {builder.frequency === "month" && <Field label={t("每月第几天")} htmlFor={`${field}-date`}><Input id={`${field}-date`} type="number" min={1} max={31} value={builder.date} onChange={(event) => updateBuilder({ date: event.target.value })} onBlur={() => clampBuilderField("date", 1, 31, "1")} /></Field>}
                  </div>
                  {builder.frequency === "week" && (
                    <Flexbox horizontal gap={12} style={{ flexWrap: "wrap" }}>
                      {dayNames.map((day, index) => (
                        <Flexbox key={index} horizontal align="center" gap={4} style={{ minHeight: 40 }}>
                          <Checkbox checked={builder.days.includes(index)} onChange={(checked) => updateBuilder({ days: checked ? [...builder.days, index].sort((left, right) => left - right) : builder.days.filter((value) => value !== index) })} />
                          <Text fontSize={14}>{day}</Text>
                        </Flexbox>
                      ))}
                    </Flexbox>
                  )}
                  <Field label={t("cron 表达式")} htmlFor={`${field}-expression`} help={t("分钟 · 小时 · 日期 · 月份 · 星期")}><Input id={`${field}-expression`} required maxLength={160} style={{ fontFamily: "Menlo, Consolas, monospace" }} value={schedule.expression ?? ""} onChange={(event) => {
                    const expression = event.target.value;
                    setBuilder(parseBuilder(expression)); setSchedule({ ...schedule, expression });
                  }} /></Field>
                </>
              )}
              <Flexbox gap={2}>
                <Text fontSize={12} strong>{t("接下来的执行时间")}</Text>
                {preview?.error ? <Feedback inline error={preview.error} /> : preview?.times.length ? (
                  <ol style={{ margin: 0, paddingInlineStart: 18 }}>
                    {preview.times.map((stamp) => <li key={stamp}><Text type="secondary" fontSize={12}>{zonedTime(stamp, schedule.timezone)} · {schedule.timezone}</Text></li>)}
                  </ol>
                ) : <Text type="secondary" fontSize={12}>{preview ? t("执行时间已过") : t("正在计算…")}</Text>}
              </Flexbox>
            </Flexbox>
          </Block>
          <div className="form-grid-3">
            {([["timeoutSeconds", "超时（秒）", 5, 86400], ["retryCount", "重试次数", 0, 10], ["retryDelaySeconds", "重试间隔（秒）", 5, 86400]] as const).map(([key, label, min, max]) => (
              <Field key={key} label={t(label)} htmlFor={`${field}-${key}`}><Input id={`${field}-${key}`} name={key} type="number" min={min} max={max} defaultValue={settings[key]} required /></Field>
            ))}
          </div>
          <Block variant="outlined" padding={12}>
            <Flexbox gap={12}>
              <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("通知")}</Text>
              <Field label={t("触发条件")} htmlFor={`${field}-when`}><Choice id={`${field}-when`} value={when} onChange={setWhen} options={[{ value: "none", label: t("不通知") }, { value: "failure", label: t("失败或超时") }, { value: "success", label: t("仅成功") }, { value: "always", label: t("成功、失败或超时") }]} /></Field>
              {when !== "none" && (
                <Flexbox gap={12}>
                  <Field label={t("通道")} htmlFor={`${field}-channel`}><Choice id={`${field}-channel`} value="webhook" onChange={() => {}} options={[{ value: "webhook", label: "Webhook" }, { value: "resend", label: t("Resend 邮件（未开放）"), disabled: true }, { value: "feishu", label: t("飞书（未开放）"), disabled: true }, { value: "wecom", label: t("企业微信（未开放）"), disabled: true }]} /></Field>
                  <Field label="Webhook URL" htmlFor={`${field}-url`} help={t("建议使用 HTTPS。地址加密保存。")}><Input id={`${field}-url`} name="url" type="password" inputMode="url" autoComplete="off" maxLength={2048} placeholder={job?.notification?.hasUrl ? t("留空保留已保存的地址") : "https://…"} /></Field>
                  <div className="form-grid">
                    <Field label={t("请求方法")} htmlFor={`${field}-method`}><Choice id={`${field}-method`} value={method} onChange={setMethod} options={["POST", "PUT", "PATCH"].map((value) => ({ value, label: value }))} /></Field>
                    <Field label={t("正文格式")} htmlFor={`${field}-format`}><Choice id={`${field}-format`} value={format} onChange={setFormat} options={[{ value: "json", label: "JSON" }, { value: "text", label: t("纯文本") }]} /></Field>
                  </div>
                  {!!job?.notification?.headerCount && (
                    <Flexbox horizontal align="center" gap={8} style={{ minHeight: 40, flexWrap: "wrap" }}>
                      <Checkbox checked={replaceHeaders} onChange={(checked) => setReplaceHeaders(checked)} />
                      <Text fontSize={14}>{t("替换已保存的请求头")}</Text>
                      <Text type="secondary" fontSize={12}>{t("当前已保存 {{count}} 个请求头", { count: job.notification.headerCount })}</Text>
                    </Flexbox>
                  )}
                  {replaceHeaders && (
                    <Flexbox gap={8}>
                      {headers.map((id, index) => (
                        <Flexbox key={id} horizontal gap={8} style={{ flexWrap: "wrap" }}>
                          <Input name={`header-name-${id}`} placeholder={t("名称")} aria-label={t("请求头 {{n}} 名称", { n: index + 1 })} maxLength={100} style={{ flex: "1 1 8rem", minWidth: 120 }} />
                          <Input name={`header-value-${id}`} placeholder={t("值")} aria-label={t("请求头 {{n}} 值", { n: index + 1 })} type="password" maxLength={4096} autoComplete="off" style={{ flex: "1 1 8rem", minWidth: 120 }} />
                          <Button htmlType="button" size="small" variant="ghost" onClick={() => setHeaders((current) => current.filter((entry) => entry !== id))}>{t("移除")}</Button>
                        </Flexbox>
                      ))}
                      <div><Button htmlType="button" size="small" variant="outline" disabled={headers.length >= 20} onClick={() => setHeaders([...headers, crypto.randomUUID()])}>{t("添加请求头")}</Button></div>
                    </Flexbox>
                  )}
                  <Field label={t("正文模板")} htmlFor={`${field}-template`} help={t("JSON 字符串内的变量会转义，独立变量保留值类型。")}><TextArea id={`${field}-template`} name="template" defaultValue={job?.notification?.template ?? '{"job": "{{job.name}}", "status": "{{run.status}}"}'} autoSize={{ minRows: 4, maxRows: 8 }} maxLength={12000} required style={{ fontFamily: "Menlo, Consolas, monospace" }} /></Field>
                  <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
                    <Button htmlType="button" size="small" variant="outline" onClick={() => setVariables(variables === "common" ? undefined : "common")}>{t("通用变量")}</Button>
                    <Button htmlType="button" size="small" variant="outline" onClick={() => setVariables(variables === kind ? undefined : kind)}>{t("任务类型变量")}</Button>
                    <Button htmlType="button" size="small" variant="outline" disabled={test.busy || result.busy} onClick={(event) => {
                      const form = (event.currentTarget as HTMLButtonElement).form;
                      if (!form) return;
                      const fields = new FormData(form);
                      void test.perform(async () => {
                        const answer = await api<{ status: string; reason?: string; http?: number }>("/api/cron/test", "POST", { jobId: job?.id, kind, name: fields.get("name"), peerId: targets[0] ?? "", notification: notice(fields) });
                        if (answer.status !== "sent") throw new Error(t("发送失败 · {{reason}}{{http}}", { reason: answer.reason ? t(CRON_REASONS[answer.reason] ?? answer.reason) : t("未知原因"), http: answer.http ? ` · HTTP ${answer.http}` : "" }));
                      }, t("测试通知已发送"));
                    }}>{t("发送测试通知")}</Button>
                  </Flexbox>
                  {variables && (
                    <Block variant="outlined" padding={8} style={{ maxHeight: 176, overflowY: "auto" }}>
                      {CRON_VARIABLES[variables].map(([name, description]) => (
                        <Flexbox key={name} horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                          <CopyButton value={`{{${name}}}`}><code>{`{{${name}}}`}</code></CopyButton>
                          <Text fontSize={12}>{t(description)}</Text>
                        </Flexbox>
                      ))}
                    </Block>
                  )}
                  <Feedback error={test.error} message={test.message} />
                </Flexbox>
              )}
            </Flexbox>
          </Block>
          <Feedback inline error={result.error} />
          <Flexbox horizontal justify="flex-end" gap={8} style={{ flexWrap: "wrap" }}>
            <Button htmlType="button" variant="outline" onClick={onClose} disabled={result.busy || test.busy}>{t("取消")}</Button>
            <Button htmlType="submit" variant="primary" loading={result.busy} disabled={result.busy || test.busy}>{result.busy ? t("保存中…") : t("保存任务")}</Button>
          </Flexbox>
        </Flexbox>
      </form>
    </Modal>
  );
}
