import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "@/lib/i18n";
import { Block, Button, Flexbox, Tabs, Text } from "@lobehub/ui";
import { ChevronRight } from "lucide-react";
import { ClampedText } from "@/components/clamped-text";
import { ConfirmAction } from "@/components/form-tools";
import { CodeBlock, MeshMarkdown } from "@/components/markdown";
import { Modal } from "@/components/page-dialogs";
import { Feedback, Pager, timestampFull } from "@/components/page-tools";
import { RunStatusBadge } from "@/components/run-status-badge";
import type { Mesh } from "@/hooks/use-mesh";
import { usePageActive, usePagePolling } from "@/hooks/use-page-active";
import { useResource } from "@/hooks/use-resource";
import { api } from "@/lib/api";
import { elapsed, LIVE_RUNS, liveElapsed, runHeartbeat, runModeLabel, runTokenUsage, type Run } from "@/lib/runs";

type Step = { id: string; stepNo: number; kind: string; toolName?: string; approval?: string; riskLevel?: string; argsJson?: string; resultJson?: string; outputId?: string; tokensIn: number; tokensOut: number; durationMs: number; created: number };

function token(value = 0) { return value.toLocaleString(i18n.language); }
export function peerName(name: string) { return name === "云端" ? i18n.t("云端") : `@${name}`; }

function stepStatus(step: Step) {
  const approvalKey = ({ denied: "已拒绝", timeout: "超时", blocked: "已拦截", plan_denied: "未执行" } as Record<string, string>)[step.approval ?? ""];
  const approval = approvalKey ? i18n.t(approvalKey) : approvalKey;
  if (approval) return { label: approval, failed: step.approval !== "plan_denied" };
  try {
    const result = JSON.parse(step.resultJson || "null");
    if (result && (result.ok === false || result.error)) return { label: i18n.t("失败"), failed: true };
  } catch {
    if (/"(?:ok"\s*:\s*false|error")/.test(step.resultJson ?? "")) return { label: i18n.t("失败"), failed: true };
  }
  return { label: i18n.t("完成"), failed: false };
}

function pretty(text: string) {
  try { return JSON.stringify(JSON.parse(text), null, 2); }
  catch { return text; }
}

export function RunDetail({ id, subscribe, onClose, onChange }: { id: string; subscribe: Mesh["subscribe"]; onClose: () => void; onChange: () => void }) {
  const { t } = useTranslation();
  const active = usePageActive();
  const resource = useResource<{ run: Run; steps: Step[] }>(`/api/agent-runs/${encodeURIComponent(id)}`);
  const reload = resource.reload;
  const [page, setPage] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [tab, setTab] = useState<string>();
  const [pulse, setPulse] = useState<Run>();
  const baseRun = resource.data?.run;
  const run = useMemo(() => {
    if (!pulse) return baseRun;
    if (!baseRun) return pulse;
    if (pulse.updated <= baseRun.updated) return baseRun;
    return {
      ...baseRun,
      ...pulse,
      finalText: pulse.finalText || baseRun.finalText,
      currentStepSummary: pulse.currentStepSummary || baseRun.currentStepSummary,
      lastProgressSummary: pulse.lastProgressSummary || baseRun.lastProgressSummary,
      heartbeatAt: pulse.heartbeatAt || baseRun.heartbeatAt,
      channelState: pulse.channelState || baseRun.channelState,
      channelAlive: pulse.heartbeatAt ? pulse.channelAlive : baseRun.channelAlive,
      executorAlive: pulse.heartbeatAt ? pulse.executorAlive : baseRun.executorAlive,
      stalled: pulse.stalled ?? baseRun.stalled,
    };
  }, [baseRun, pulse]);
  const steps = [...(resource.data?.steps ?? [])].sort((a, b) => a.stepNo - b.stepNo);
  const live = !!run && LIVE_RUNS.includes(run.status);
  const stepSummary = run
    ? live
      ? (run.currentStepSummary || run.lastProgressSummary)
      : (run.lastProgressSummary && !["等待模型响应", "排队中"].includes(run.lastProgressSummary.trim()) ? run.lastProgressSummary : "")
    : "";
  const finalText = run?.finalText?.trim() || "";
  const duplicateError = !!run?.lastError && finalText === run.lastError.trim();
  const [nowTs, setNowTs] = useState(() => Date.now());
  const displayed = Math.min(page, Math.max(0, Math.ceil(steps.length / 14) - 1));
  // 默认页签只定一次：已完成看最终结果，其余（运行中/已取消/失败等）看步骤明细；用户手动切换后不再干预。
  useEffect(() => {
    if (run && tab === undefined) setTab(run.status === "done" ? "final" : "steps");
  }, [run, tab]);
  useEffect(() => {
    if (!active || !live) return;
    setNowTs(Date.now());
    const timer = setInterval(() => setNowTs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, live]);

  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout>;
    const unsubscribe = subscribe((frame) => {
      const incoming = frame.type === "agent_run" ? frame.run as Run | undefined : undefined;
      if (incoming?.id !== id) return;
      setPulse(incoming);
      clearTimeout(timer);
      timer = setTimeout(reload, 500);
    });
    return () => { unsubscribe(); clearTimeout(timer); };
  }, [active, id, reload, subscribe]);
  usePagePolling(reload, 4500, live);

  return (
    <Modal
      open
      onCancel={() => { if (!confirm) onClose(); }}
      title={t("运行详情")}
      width="min(100vw - 2rem, 48rem)"
      footer={null}
    >
      <Flexbox gap={12}>
        <Text type="secondary" fontSize={12} style={{ wordBreak: "break-all" }}>{run ? `${peerName(run.peerAt)} · ${run.model || t("默认模型")} · ${timestampFull(run.created)}` : id}</Text>
        <Feedback inline error={resource.error} message={resource.loading ? t("正在读取详情…") : undefined} />
        {resource.error && <div><Button htmlType="button" variant="outline" size="small" loading={resource.refreshing} onClick={reload}>{t("重试")}</Button></div>}
        {run && (
          <Flexbox gap={12} style={{ minWidth: 0 }}>
            <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
              <RunStatusBadge status={run.status} />
              <Text type="secondary" fontSize={12}>{runModeLabel(run.mode)}</Text>
              {live && <Button htmlType="button" size="small" variant="outline" style={{ marginLeft: "auto" }} onClick={() => setConfirm(true)}>{t("取消运行")}</Button>}
            </Flexbox>
            {run.instruction && <MeshMarkdown text={run.instruction} />}
            <Block variant="outlined" padding={12}>
              <Flexbox gap={2}>
                <Text fontSize={14}>{t("步骤")} {run.stepNo || 0}/{run.maxSteps || t("不限")} · {runTokenUsage(run)}</Text>
                <Text type="secondary" fontSize={12}>{t("预算")} {run.budgetTokens ? token(run.budgetTokens) : t("不限")} · {elapsed(liveElapsed(run, nowTs))}</Text>
                {stepSummary && <ClampedText text={stepSummary} />}
                {live && <Text type="secondary" fontSize={12}>{runHeartbeat(run)} · {t("上次进展")} {timestampFull(run.lastProgressAt || run.created)} {run.stalled ? t("· 疑似停滞") : ""}</Text>}
                {run.pendingApproval && <ClampedText text={`${t("待审批")} ${run.pendingApproval.summary}`} />}
                {run.pendingXcopy && <Text fontSize={12} style={{ wordBreak: "break-word" }}>{t("跨机复制")} {run.pendingXcopy.done}/{run.pendingXcopy.total} · {run.pendingXcopy.srcAbs}</Text>}
              </Flexbox>
            </Block>
            <Tabs
              activeKey={tab ?? "steps"}
              onChange={setTab}
              items={[
                { key: "steps", label: t("步骤明细{{count}}", { count: steps.length ? ` · ${steps.length}` : "" }), children: (
                  <Flexbox gap={8} style={{ minWidth: 0, paddingTop: 4 }}>
                    {!steps.length && <Text type="secondary" fontSize={14}>{t("暂无步骤")}</Text>}
                    {steps.slice(displayed * 14, (displayed + 1) * 14).map((step) => {
                      const state = stepStatus(step);
                      return (
                        <details key={step.id} className="run-step" style={{ minWidth: 0 }}>
                          <summary>
                            <ChevronRight size={14} className="run-step-chevron" />
                            <Text strong fontSize={13} style={{ minWidth: 0, wordBreak: "break-all" }}>#{step.stepNo} {step.kind === "llm" ? t("模型推理") : step.toolName || t("工具")}</Text>
                            <Text fontSize={12} style={{ marginLeft: "auto", flexShrink: 0, color: state.failed ? "var(--lobe-color-error)" : "var(--lobe-color-success)" }}>{state.label}</Text>
                            <Text type="secondary" fontSize={12} style={{ flexShrink: 0 }}>{elapsed(step.durationMs)}</Text>
                          </summary>
                          <Flexbox gap={8} style={{ minWidth: 0, paddingTop: 8 }}>
                            <Text type="secondary" fontSize={12}>{timestampFull(step.created)} · {t("输入 {{input}} / 输出 {{output}} token{{risk}}", { input: token(step.tokensIn), output: token(step.tokensOut), risk: step.riskLevel ? t(" · 风险 {{level}}", { level: step.riskLevel }) : "" })}</Text>
                            {step.argsJson && <><Text fontSize={12} strong>{t("参数")}</Text><ClampedText code text={pretty(step.argsJson)} /></>}
                            {step.resultJson && <><Text fontSize={12} strong>{t("结果")}</Text><CodeBlock wrap value={pretty(step.resultJson)} /></>}
                          </Flexbox>
                        </details>
                      );
                    })}
                    <Pager page={displayed} count={steps.length} size={14} onPage={setPage} />
                  </Flexbox>
                ) },
                { key: "final", label: t("最终结果"), children: (
                  <Flexbox gap={8} style={{ minWidth: 0, paddingTop: 4 }}>
                    <Feedback inline error={run.lastError} />
                    {finalText && !duplicateError ? (
                      <Block variant="outlined" padding={14} style={{ minWidth: 0 }}>
                        <MeshMarkdown text={run.finalText} />
                      </Block>
                    ) : !run.lastError && <Text type="secondary" fontSize={14}>{t("暂无结果文本")}</Text>}
                  </Flexbox>
                ) },
              ]}
            />
          </Flexbox>
        )}
      </Flexbox>
      {confirm && <ConfirmAction title={t("取消运行")} description={t("终止这次 Agent 运行？")} label={t("确认取消运行")} onClose={() => setConfirm(false)} action={async () => {
        await api(`/api/agent-runs/${encodeURIComponent(id)}/cancel`, "POST", {});
        setPulse(undefined); reload(); onChange();
      }} />}
    </Modal>
  );
}
