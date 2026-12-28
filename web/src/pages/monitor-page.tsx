import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import i18n from "@/lib/i18n";
import { Alert, Block, Button, Checkbox, Flexbox, Input, Switch, Tag, Text, Tooltip } from "@lobehub/ui";
import { ChevronDown, RotateCw } from "lucide-react";
import { Choice, Field, HelpTip } from "@/components/form-tools";
import { Modal } from "@/components/page-dialogs";
import { Feedback, PageHeading, Pager, timestamp } from "@/components/page-tools";
import { PeerLabel } from "@/components/device-picker";
import { PeerOnlineDot } from "@/components/peer-online-dot";
import type { Peer } from "@/hooks/use-peers";
import { usePageActive, usePagePolling } from "@/hooks/use-page-active";
import { useAction, useResource } from "@/hooks/use-resource";
import { useBusRefresh } from "@/hooks/use-bus-refresh";
import { api } from "@/lib/api";

type Thresholds = { cpu: number; mem: number; disk: number };
type MonitorConfig = {
  enabled: boolean; intervalMin: number; peerIds: string[]; thresholds: Thresholds;
  webhookUrl: string; webhookMethod: string; cooldownMin: number;
};
type Sample = {
  ts: number; cpu: number | null; mem: number | null; disk: number | null;
  load1: number | null; load5: number | null; up_s: number | null; rx_rate: number | null; tx_rate: number | null;
};
type PeerMonitor = { peerId: string; name: string; atName: string; online: boolean; latest: Sample | null; series: Sample[] };
type AlertItem = { id: string; peerId: string; peerName: string; metric: string; value: number; threshold: number; ts: number; notified: number };
type Overview = { config: MonitorConfig; peers: PeerMonitor[]; alerts: AlertItem[] };

const METRIC_LABELS: Record<string, string> = { cpu: "CPU", mem: "内存", disk: "磁盘" };
const MAX_MONITOR_PEERS = 64;

function isNum(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function pct(value: number | null | undefined) {
  return !isNum(value) ? "—" : `${Math.round(value * 10) / 10}%`;
}

function rate(value: number | null | undefined) {
  if (!isNum(value) || value < 0) return "—";
  if (value < 1024) return `${Math.round(value)} B/s`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB/s`;
  return `${(value / 1024 / 1024).toFixed(2)} MB/s`;
}

function uptime(seconds: number | null | undefined) {
  if (!isNum(seconds) || seconds < 0) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return i18n.t("{{days}} 天 {{hours}} 小时", { days, hours });
  if (hours) return i18n.t("{{hours}} 小时 {{minutes}} 分", { hours, minutes });
  return i18n.t("{{minutes}} 分", { minutes });
}

function barColor(value: number | null | undefined, threshold: number) {
  if (!isNum(value)) return "var(--lobe-color-fill-secondary)";
  if (value >= threshold) return "var(--lobe-color-error)";
  if (value >= threshold - 15) return "var(--lobe-color-warning)";
  return "var(--lobe-color-success)";
}

type MetricStats = { max: number; min: number } | null;

function seriesStats(series: Sample[], key: "cpu" | "mem" | "disk"): MetricStats {
  let max = -Infinity, min = Infinity;
  for (const sample of series) {
    const value = sample[key];
    if (!isNum(value)) continue;
    if (value > max) max = value;
    if (value < min) min = value;
  }
  return max === -Infinity ? null : { max, min };
}

function Metric({ label, value, threshold, stats }: { label: string; value: number | null | undefined; threshold: number; stats?: MetricStats }) {
  const { t } = useTranslation();
  const safeVal = isNum(value) ? Math.min(100, Math.max(0, value)) : 0;
  return (
    <Flexbox gap={4} style={{ flex: 1, minWidth: 84 }}>
      <Flexbox horizontal align="baseline" justify="space-between" gap={4}>
        <Text type="secondary" fontSize={12}>{label}</Text>
        <Text strong fontSize={18} style={{ color: barColor(value, threshold) === "var(--lobe-color-fill-secondary)" ? undefined : barColor(value, threshold) }}>{pct(value)}</Text>
      </Flexbox>
      <div style={{ height: 6, borderRadius: 3, background: "var(--lobe-color-fill-secondary)", overflow: "hidden" }}>
        <div style={{ height: "100%", width: `${safeVal}%`, background: barColor(value, threshold), borderRadius: 3, transition: "width .4s" }} />
      </div>
      {stats && <Text type="secondary" fontSize={11}>{t("峰值 {{max}} · 低谷 {{min}}", { max: pct(stats.max), min: pct(stats.min) })}</Text>}
    </Flexbox>
  );
}

const SPARK_KEYS = [
  { key: "cpu", label: "CPU", color: "var(--lobe-color-primary)" },
  { key: "mem", label: "内存", color: "var(--lobe-color-warning)" },
  { key: "disk", label: "磁盘", color: "var(--lobe-color-success)" },
] as const;

function Sparkline({ series }: { series: Sample[] }) {
  const { t } = useTranslation();
  const points = series.filter((sample) => isNum(sample.cpu) || isNum(sample.mem) || isNum(sample.disk));
  if (points.length < 2) return <Text type="secondary" fontSize={12}>{t("趋势数据积累中（至少需要 2 次采样）")}</Text>;
  const width = 300, height = 64, padX = 4, padTop = 10, padBottom = 4;
  const timestamps = points.map((sample) => sample.ts).filter((ts) => Number.isFinite(ts));
  const minTs = timestamps.length ? Math.min(...timestamps) : 0;
  const maxTs = timestamps.length ? Math.max(...timestamps) : 0;
  const spanTs = maxTs - minTs;
  const x = (sample: Sample, index: number) => {
    const ratio = spanTs > 0 && Number.isFinite(sample.ts)
      ? (sample.ts - minTs) / spanTs
      : index / (points.length - 1);
    return padX + ratio * (width - padX * 2);
  };
  const y = (value: number) => height - padBottom - (Math.min(100, Math.max(0, value)) / 100) * (height - padTop - padBottom);
  const lines = SPARK_KEYS.map(({ key, label, color }) => {
    const coords: Array<{ x: number; y: number; value: number }> = [];
    points.forEach((sample, index) => {
      const value = sample[key];
      if (isNum(value)) coords.push({ x: x(sample, index), y: y(value), value });
    });
    if (coords.length < 2) return null;
    const maxPoint = coords.reduce((best, point) => (point.value > best.value ? point : best), coords[0]);
    const lastPoint = coords[coords.length - 1];
    return { key, label, color, polyline: coords.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" "), maxPoint, lastPoint };
  }).filter(Boolean) as Array<{ key: string; label: string; color: string; polyline: string; maxPoint: { x: number; y: number; value: number }; lastPoint: { x: number; y: number; value: number } }>;
  if (!lines.length) return <Text type="secondary" fontSize={12}>{t("趋势数据积累中（至少需要 2 次采样）")}</Text>;
  return (
    <Flexbox gap={2}>
      <div style={{ position: "relative", width: "100%", height: 64 }}>
        <svg viewBox={`0 0 ${width} ${height}`} style={{ width: "100%", height: 64, display: "block" }} preserveAspectRatio="none" aria-hidden>
          {[25, 50, 75].map((level) => (
            <line key={level} x1={0} x2={width} y1={y(level)} y2={y(level)} stroke="var(--lobe-color-border-secondary)" strokeDasharray="3 4" strokeWidth={0.75} vectorEffect="non-scaling-stroke" />
          ))}
          {lines.map(({ key, color, polyline }) => (
            <polyline key={key} points={polyline} fill="none" stroke={color} strokeWidth={1.6} vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
        <span aria-hidden style={{ position: "absolute", left: 2, top: 0, fontSize: 10, lineHeight: 1, color: "var(--lobe-color-text-secondary)", pointerEvents: "none" }}>100%</span>
        <span aria-hidden style={{ position: "absolute", left: 2, bottom: 2, fontSize: 10, lineHeight: 1, color: "var(--lobe-color-text-secondary)", pointerEvents: "none" }}>0</span>
        {lines.map(({ key, color, maxPoint, lastPoint }) => (
          <div key={key} aria-hidden style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
            <span style={{ position: "absolute", left: `${(maxPoint.x / width) * 100}%`, top: `${(maxPoint.y / height) * 100}%`, width: 5, height: 5, borderRadius: "50%", background: color, transform: "translate(-50%, -50%)" }} />
            <span style={{ position: "absolute", left: `${(lastPoint.x / width) * 100}%`, top: `${(lastPoint.y / height) * 100}%`, width: 5, height: 5, borderRadius: "50%", background: color, border: "1px solid var(--lobe-color-bg-container)", transform: "translate(-50%, -50%)" }} />
          </div>
        ))}
      </div>
      <Flexbox horizontal gap={10} style={{ flexWrap: "wrap" }}>
        {lines.map(({ key, label, color }) => {
          const stats = seriesStats(points, key as "cpu" | "mem" | "disk");
          const latest = [...points].reverse().find((sample) => isNum(sample[key as "cpu" | "mem" | "disk"]))?.[key as "cpu" | "mem" | "disk"];
          return (
            <Text key={key} fontSize={11} style={{ color }}>
              {t(label)} {t("当前")} {pct(latest)}{stats ? t(" · 最高 {{max}} · 最低 {{min}}", { max: pct(stats.max), min: pct(stats.min) }) : ""}
            </Text>
          );
        })}
        <Text type="secondary" fontSize={11}>{t("最近 {{count}} 次采样", { count: points.length })}</Text>
      </Flexbox>
    </Flexbox>
  );
}

function PeerCard({ item, thresholds, peer }: { item: PeerMonitor; thresholds: Thresholds; peer?: Peer }) {
  const { t } = useTranslation();
  const latest = item.latest;
  return (
    <Block variant="outlined" padding={14} style={item.online ? undefined : { borderStyle: "dashed", borderColor: "var(--lobe-color-border-secondary)" }}>
      <Flexbox gap={10}>
        <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ flexWrap: "wrap" }}>
          <Flexbox horizontal align="center" gap={8} style={{ minWidth: 0 }}>
            <Text strong fontSize={15}>{item.name}</Text>
            <Text type="secondary" fontSize={12}>@{item.atName}</Text>
            <PeerOnlineDot peer={peer} online={item.online} />
          </Flexbox>
          <Tag color={item.online ? "green" : "default"}>{item.online ? t("在线") : t("离线")}</Tag>
        </Flexbox>
        <Flexbox horizontal gap={14} style={{ flexWrap: "wrap" }}>
          <Metric label="CPU" value={latest?.cpu} threshold={thresholds.cpu} stats={seriesStats(item.series, "cpu")} />
          <Metric label={t("内存")} value={latest?.mem} threshold={thresholds.mem} stats={seriesStats(item.series, "mem")} />
          <Metric label={t("磁盘")} value={latest?.disk} threshold={thresholds.disk} stats={seriesStats(item.series, "disk")} />
        </Flexbox>
        <Sparkline series={item.series} />
        <Flexbox horizontal gap={12} style={{ flexWrap: "wrap" }}>
          <Text type="secondary" fontSize={12}>{t("负载")} {!isNum(latest?.load1) ? "—" : Math.round(latest.load1 * 100) / 100} / {!isNum(latest?.load5) ? "—" : Math.round(latest.load5 * 100) / 100}</Text>
          <Text type="secondary" fontSize={12}>{t("运行")} {uptime(latest?.up_s)}</Text>
          <Text type="secondary" fontSize={12}>↓ {rate(latest?.rx_rate)} · ↑ {rate(latest?.tx_rate)}</Text>
        </Flexbox>
        <Text type="secondary" fontSize={12}>{latest ? t("最后采样 {{time}}", { time: timestamp(latest.ts) }) : t("暂无采样（等待探针首次运行）")}</Text>
      </Flexbox>
    </Block>
  );
}

function DeviceMultiSelect({ peers, selected, onChange }: { peers: Peer[]; selected: string[]; onChange: (next: string[]) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const filtered = peers.filter((peer) => `${peer.name} @${peer.atName}`.toLowerCase().includes(search.trim().toLowerCase()));
  const displayed = Math.min(page, Math.max(0, Math.ceil(filtered.length / 10) - 1));
  const missing = selected.filter((id) => !peers.some((peer) => peer.serverId === id));
  const summary = selected.map((id) => peers.find((peer) => peer.serverId === id)).filter((peer) => !!peer).map((peer) => `@${peer.atName}`).join(", ");
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => { if (boxRef.current && !boxRef.current.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onPointer); document.removeEventListener("keydown", onKey); };
  }, [open ]);
  return (
    <Flexbox gap={6}>
      <div ref={boxRef} style={{ position: "relative" }}>
        <Input
          readOnly aria-label={t("监控设备")} value={summary}
          placeholder={t("点击选择要监控的设备（可多选）")}
          suffix={<ChevronDown size={16} style={{ flexShrink: 0, transform: open ? "rotate(180deg)" : undefined, transition: "transform .15s" }} />}
          style={{ cursor: "pointer" }}
          onClick={() => setOpen((value) => !value)}
        />
        {open && (
          <Block variant="outlined" padding={12} style={{ position: "absolute", insetInline: 0, top: "calc(100% + 4px)", zIndex: 40, background: "var(--lobe-color-bg-container)", boxShadow: "0 6px 16px rgb(0 0 0 / 14%)" }}>
            <Flexbox gap={8}>
              <Input aria-label={t("筛选设备")} placeholder={t("筛选设备")} value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} />
              <Flexbox horizontal gap={4} align="center" style={{ flexWrap: "wrap" }}>
                <Button htmlType="button" size="small" variant="ghost" disabled={!peers.length} onClick={() => onChange(peers.map((peer) => peer.serverId).slice(0, MAX_MONITOR_PEERS))}>{t("全选")}</Button>
                <Button htmlType="button" size="small" variant="ghost" onClick={() => onChange([])}>{t("清空")}</Button>
                <Button htmlType="button" size="small" variant="ghost" onClick={() => setOpen(false)}>{t("完成")}</Button>
                <Text type="secondary" fontSize={12} style={{ marginLeft: "auto" }}>{t("最多 {{max}} 台", { max: MAX_MONITOR_PEERS })}</Text>
              </Flexbox>
              <div className="form-grid">
                {filtered.slice(displayed * 10, (displayed + 1) * 10).map((peer) => {
                  const isSelected = selected.includes(peer.serverId);
                  return (
                    <Flexbox key={peer.serverId} horizontal align="center" gap={8} style={{ minHeight: 40 }}>
                      <Checkbox
                        checked={isSelected}
                        disabled={selected.length >= MAX_MONITOR_PEERS && !isSelected}
                        onChange={(checked) => onChange(checked ? [...selected, peer.serverId].slice(0, MAX_MONITOR_PEERS) : selected.filter((id) => id !== peer.serverId))}
                      />
                      <span style={{ flex: 1, minWidth: 0 }}><PeerLabel peer={peer} /></span>
                    </Flexbox>
                  );
                })}
              </div>
              {!filtered.length && <Text type="secondary" fontSize={12}>{t("没有匹配的设备")}</Text>}
              <Pager page={displayed} count={filtered.length} size={10} onPage={setPage} />
            </Flexbox>
          </Block>
        )}
      </div>
      {missing.length > 0 && (
        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
          <Feedback inline error={t("{{count}} 台已选设备已不存在", { count: missing.length })} />
          <Button htmlType="button" size="small" variant="outline" onClick={() => onChange(selected.filter((id) => !missing.includes(id)))}>{t("移除无效设备")}</Button>
        </Flexbox>
      )}
    </Flexbox>
  );
}

function MonitorSettings({ config, peers, onClose, onSaved }: { config: MonitorConfig; peers: Peer[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const field = useId();
  const save = useAction();
  const test = useAction();
  const [enabled, setEnabled] = useState(config.enabled);
  const [peerIds, setPeerIds] = useState(config.peerIds);
  const [intervalMin, setIntervalMin] = useState(String(config.intervalMin));
  const [thresholds, setThresholds] = useState({
    cpu: String(config.thresholds.cpu),
    mem: String(config.thresholds.mem),
    disk: String(config.thresholds.disk),
  });
  const [webhookUrl, setWebhookUrl] = useState(config.webhookUrl);
  const [webhookMethod, setWebhookMethod] = useState(config.webhookMethod);
  const [cooldownMin, setCooldownMin] = useState(String(config.cooldownMin));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (peerIds.some((id) => !peers.some((peer) => peer.serverId === id))) {
      save.setError(t("有监控设备已不存在，请先移除无效设备"));
      return;
    }
    const parsedThresholds: Thresholds = {
      cpu: Number(thresholds.cpu),
      mem: Number(thresholds.mem),
      disk: Number(thresholds.disk),
    };
    for (const key of ["cpu", "mem", "disk"] as const) {
      if (!thresholds[key].trim() || !Number.isFinite(parsedThresholds[key]) || parsedThresholds[key] < 1 || parsedThresholds[key] > 100) {
        save.setError(t("{{metric}} 预警阈值需在 1–100 之间", { metric: t(METRIC_LABELS[key]) }));
        return;
      }
    }
    const parsedCooldown = cooldownMin.trim() === "" ? 0 : Number(cooldownMin);
    if (!Number.isFinite(parsedCooldown) || parsedCooldown < 0 || parsedCooldown > 1440) {
      save.setError(t("预警冷却需在 0–1440 分钟之间"));
      return;
    }
    void save.perform(async () => {
      await api("/api/monitor/config", "PUT", {
        enabled, peerIds, intervalMin: Number(intervalMin), thresholds: parsedThresholds,
        webhookUrl, webhookMethod, cooldownMin: Math.round(parsedCooldown),
      });
      onSaved();
    });
  }

  const webhookEmpty = !webhookUrl.trim();

  return (
    <Modal open onCancel={() => { if (!save.busy && !test.busy) onClose(); }} title={(
      <Flexbox horizontal align="center" gap={6}>
        <span>{t("监控设置")}</span>
        <HelpTip label={t("监控设置")} help={t("平台按频率在每台设备上运行一次轻量探针（CPU / 内存 / 磁盘 / 负载 / 网络），采样保留 7 天；指标达到阈值时触发预警并回调通知。")} />
      </Flexbox>
    )} width="min(100vw - 2rem, 40rem)" footer={null}>
      <form onSubmit={submit}>
        <Flexbox gap={12}>
          <Flexbox horizontal align="center" gap={8} style={{ minHeight: 40 }}>
            <Switch checked={enabled} onChange={setEnabled} />
            <Text fontSize={14}>{t("开启监控")}</Text>
          </Flexbox>
          <Field label={t("监控设备 · 已选 {{count}} / {{max}}", { count: peerIds.length, max: MAX_MONITOR_PEERS })}><DeviceMultiSelect peers={peers} selected={peerIds} onChange={setPeerIds} /></Field>
          <div className="form-grid">
            <Field label={t("监控频率")} htmlFor={`${field}-interval`}><Choice id={`${field}-interval`} value={intervalMin} onChange={setIntervalMin} options={[1, 5, 15, 30, 60].map((value) => ({ value: String(value), label: value === 60 ? t("每小时") : t("每 {{value}} 分钟", { value }) }))} /></Field>
            <Field label={t("预警冷却（分钟）")} htmlFor={`${field}-cooldown`} help={t("同一设备同一指标在冷却期内只报一次，0 表示每次采样都报。")}><Input id={`${field}-cooldown`} type="number" min={0} max={1440} value={cooldownMin} onChange={(event) => setCooldownMin(event.target.value)} /></Field>
          </div>
          <div className="form-grid-3">
            {(["cpu", "mem", "disk"] as const).map((key) => (
              <Field key={key} label={t("{{metric}} 预警阈值（%）", { metric: t(METRIC_LABELS[key]) })} htmlFor={`${field}-${key}`}>
                <Input id={`${field}-${key}`} type="number" min={1} max={100} required value={thresholds[key]} onChange={(event) => setThresholds({ ...thresholds, [key]: event.target.value })} />
              </Field>
            ))}
          </div>
          <div className="form-grid">
            <Field label={t("预警回调地址（Webhook）")} htmlFor={`${field}-hook`} help={t("触发预警时以 JSON POST 到该地址（含设备、指标、当前值与阈值）；留空则只在看板记录。")}><Input id={`${field}-hook`} inputMode="url" autoComplete="off" maxLength={2048} placeholder="https://…" value={webhookUrl} onChange={(event) => setWebhookUrl(event.target.value)} /></Field>
            <Field label={t("回调方法")} htmlFor={`${field}-method`}><Choice id={`${field}-method`} value={webhookMethod} onChange={setWebhookMethod} options={["POST", "PUT"].map((value) => ({ value, label: value }))} /></Field>
          </div>
          <Feedback error={save.error ?? test.error} message={test.message} />
          <Flexbox horizontal justify="flex-end" gap={8} style={{ flexWrap: "wrap" }}>
            <Button htmlType="submit" variant="primary" style={{ order: 3 }} loading={save.busy} disabled={save.busy || test.busy}>{t("保存设置")}</Button>
            {webhookEmpty ? (
              <Tooltip title={t("请先填写回调地址")}>
                <span style={{ order: 2, display: "inline-flex" }}>
                  <Button htmlType="button" variant="outline" disabled>{t("发送测试回调")}</Button>
                </span>
              </Tooltip>
            ) : (
              <Button htmlType="button" variant="outline" style={{ order: 2 }} loading={test.busy} disabled={test.busy || save.busy} onClick={() => void test.perform(async () => {
                const answer = await api<{ ok: boolean; http: number }>("/api/monitor/test", "POST", { webhookUrl: webhookUrl.trim(), webhookMethod });
                if (!answer.ok) throw new Error(t("回调测试失败{{http}}", { http: answer.http ? ` · HTTP ${answer.http}` : "" }));
              }, t("测试回调已送达"))}>{t("发送测试回调")}</Button>
            )}
            <Button htmlType="button" variant="ghost" style={{ order: 1 }} onClick={onClose} disabled={save.busy || test.busy}>{t("取消")}</Button>
          </Flexbox>
        </Flexbox>
      </form>
    </Modal>
  );
}

export default function MonitorPage({ peers }: { peers: Peer[] }) {
  const { t } = useTranslation();
  const active = usePageActive();
  const overview = useResource<Overview>("/api/monitor");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [spinning, setSpinning] = useState(false);
  const data = overview.data;

  usePagePolling(overview.reload, 30_000);
  useBusRefresh(["peers:changed"], overview.reload);

  useEffect(() => {
    if (!spinning) return;
    if (!active) { setSpinning(false); return; }
    const timer = setTimeout(() => setSpinning(false), 800);
    return () => clearTimeout(timer);
  }, [active, spinning]);

  const manualRefresh = () => {
    setSpinning(true);
    overview.reload();
  };

  return (
    <Flexbox gap={14} className="mesh-page-pad">
      <PageHeading title={t("监控")}>
        <Flexbox horizontal gap={8}>
          <Button htmlType="button" variant="outline" icon={<RotateCw size={15} style={spinning || overview.refreshing ? { animation: "spin 1s linear infinite" } : undefined} />} onClick={manualRefresh}>{t("刷新")}</Button>
          {data && <Button htmlType="button" variant="primary" onClick={() => setSettingsOpen(true)}>{t("监控设置")}</Button>}
        </Flexbox>
      </PageHeading>
      <Feedback inline error={overview.error} />
      {!data && !overview.error && <Text type="secondary" fontSize={14}>{t("正在加载监控数据…")}</Text>}
      {data && (
        <>
          {!data.config.enabled && (
            <Alert type="warning" showIcon title={t("监控已关闭")} description={t("当前不会采集新采样或触发预警，以下展示历史数据；可在「监控设置」中重新开启。")} />
          )}
          <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
            <Tag color={data.config.enabled ? "green" : "default"}>{data.config.enabled ? t("监控中") : t("未开启")}</Tag>
            <Text type="secondary" fontSize={13}>
              {data.config.enabled
                ? t("每 {{interval}}采样 · {{count}} 台设备 · 阈值 CPU {{cpu}}% / 内存 {{mem}}% / 磁盘 {{disk}}%", { interval: data.config.intervalMin === 60 ? t("小时") : t("{{value}} 分钟", { value: data.config.intervalMin }), count: data.config.peerIds.length, cpu: data.config.thresholds.cpu, mem: data.config.thresholds.mem, disk: data.config.thresholds.disk })
                : t("在「监控设置」中开启监控并选择设备")}</Text>
          </Flexbox>
          {!data.config.peerIds.length ? (
            <Block variant="outlined" padding={16}>
              <Text fontSize={14}>{t("还没有选择监控设备。点右上角「监控设置」，勾选设备并开启监控即可。")}</Text>
            </Block>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(330px, 100%), 1fr))", gap: 12 }}>
              {data.peers.map((item) => <PeerCard key={item.peerId} item={item} thresholds={data.config.thresholds} peer={peers.find((peer) => peer.serverId === item.peerId)} />)}
            </div>
          )}
          <Block variant="outlined" padding={14}>
            <Flexbox gap={8}>
              <Flexbox horizontal align="center" gap={8}>
                <Text as="h2" fontSize={15} strong style={{ margin: 0 }}>{t("预警记录")}</Text>
                <Tag>{t("最近 20 条预警")}</Tag>
              </Flexbox>
              {!data.alerts.length && <Text type="secondary" fontSize={13}>{t("暂无预警")}</Text>}
              {data.alerts.map((alert) => (
                <Flexbox key={alert.id} horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                  <Tag color="red">{t(METRIC_LABELS[alert.metric] ?? alert.metric)} {isNum(alert.value) ? `${Math.round(alert.value * 10) / 10}%` : "—"}</Tag>
                  <Text fontSize={13}>{alert.peerName} · {t("阈值")} {alert.threshold}%</Text>
                  <Text type="secondary" fontSize={12}>{timestamp(alert.ts)}</Text>
                  <Text type="secondary" fontSize={12}>{alert.notified === 1 ? t("已回调") : alert.notified === 2 ? t("回调失败") : t("未回调")}</Text>
                </Flexbox>
              ))}
            </Flexbox>
          </Block>
        </>
      )}
      {settingsOpen && data && (
        <MonitorSettings
          config={data.config}
          peers={peers}
          onClose={() => setSettingsOpen(false)}
          onSaved={() => { setSettingsOpen(false); overview.reload(); }}
        />
      )}
    </Flexbox>
  );
}
