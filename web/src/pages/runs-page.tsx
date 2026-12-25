import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "@/lib/i18n";
import { useSearchParams } from "react-router-dom";
import { Block, Button, Flexbox, Input, Text } from "@lobehub/ui";
import { RotateCw } from "lucide-react";
import { Choice } from "@/components/form-tools";
import { Feedback, PageHeading, Pager, timestamp } from "@/components/page-tools";
import { RunStatusBadge } from "@/components/run-status-badge";
import type { Mesh } from "@/hooks/use-mesh";
import { usePageActive, usePagePolling } from "@/hooks/use-page-active";
import { useResource } from "@/hooks/use-resource";
import { LIVE_RUNS, plainTitle, runState, runTokenUsage, type Run } from "@/lib/runs";
import { peerName, RunDetail } from "@/components/run-detail";

export default function RunsPage({ mesh }: { mesh: Mesh }) {
  const { t } = useTranslation();
  const active = usePageActive();
  const [query, setQuery] = useSearchParams();
  const selected = query.get("run") ?? "";
  const [status, setStatus] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const resource = useResource<{ runs: Run[] }>("/api/agent-runs?limit=50&brief=1");
  const reload = resource.reload;
  const { subscribe, generation } = mesh;
  const lastGeneration = useRef(generation);

  useEffect(() => {
    if (!active) return;
    if (lastGeneration.current && lastGeneration.current !== generation) reload();
    lastGeneration.current = generation;
    let timer: ReturnType<typeof setTimeout>;
    const unsubscribe = subscribe((frame) => {
      if (frame.type === "agent_run" || frame.type === "task") {
        clearTimeout(timer);
        timer = setTimeout(reload, 650);
      }
    });
    return () => { unsubscribe(); clearTimeout(timer); };
  }, [active, generation, reload, subscribe]);
  usePagePolling(reload, 12000);

  const runs = resource.data?.runs ?? [];
  const states = [...new Set(runs.map((run) => run.status))];
  const needle = search.trim().toLowerCase();
  const filtered = runs.filter((run) => (!status || (status === "live" ? LIVE_RUNS.includes(run.status) : status === run.status))
    && (!needle || `${run.instruction} ${run.model} ${run.id}`.toLowerCase().includes(needle)));
  const displayed = Math.min(page, Math.max(0, Math.ceil(filtered.length / 15) - 1));

  return (
    <Flexbox gap={12} className="mesh-page-pad">
      <PageHeading title={t("运行")}><Button htmlType="button" variant="outline" icon={<RotateCw size={15} style={resource.refreshing ? { animation: "spin 1s linear infinite" } : undefined} />} onClick={reload}>{t("刷新")}</Button></PageHeading>
      <Flexbox gap={8} className="runs-filters">
        <Input aria-label={t("筛选运行记录")} placeholder={t("筛选指令、模型或运行 ID")} value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} />
        <Choice label={t("运行状态")} value={status} onChange={(next) => { setStatus(next); setPage(0); }} options={[{ value: "", label: t("全部状态") }, { value: "live", label: t("进行中") }, ...states.map((value) => ({ value, label: runState(value).label }))]} />
      </Flexbox>
      <Feedback inline error={resource.error} message={resource.loading ? t("正在读取运行记录…") : undefined} />
      {!filtered.length && !resource.loading && <Text type="secondary" fontSize={14}>{t("暂无匹配的运行记录")}</Text>}
      {filtered.slice(displayed * 15, (displayed + 1) * 15).map((run) => (
        <Block key={run.id} variant="outlined" padding={12}>
          <Flexbox horizontal align="center" gap={12} style={{ flexWrap: "wrap" }}>
            <Flexbox gap={2} style={{ flex: 1, minWidth: 0 }}>
              <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                <Text strong fontSize={14}>{peerName(run.peerAt)}</Text>
                <RunStatusBadge status={run.status} />
                <Text type="secondary" fontSize={12}>{timestamp(run.created)}</Text>
              </Flexbox>
              <Text fontSize={14} ellipsis={{ rows: 2 }} title={run.instruction}>{plainTitle(run.instruction) || t("（无指令）")}</Text>
              <Text type="secondary" fontSize={12}>{t("{{step}} 步", { step: run.stepNo || 0 })} · {runTokenUsage(run)}</Text>
            </Flexbox>
            <Button htmlType="button" variant="outline" size="small" onClick={() => setQuery({ run: run.id })}>{t("详情")}</Button>
          </Flexbox>
        </Block>
      ))}
      <Pager page={displayed} count={filtered.length} size={15} onPage={setPage} />
      {selected && <RunDetail key={selected} id={selected} subscribe={subscribe} onClose={() => setQuery({})} onChange={reload} />}
    </Flexbox>
  );
}
