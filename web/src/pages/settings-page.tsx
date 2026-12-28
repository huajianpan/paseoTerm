import { useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Flexbox, Tabs } from "@lobehub/ui";
import { PageHeading } from "@/components/page-tools";
import type { Peer, Role } from "@/hooks/use-peers";
import { AgentPanel } from "@/pages/settings/agent-panel";
import { AgentDocumentsPanel } from "@/pages/settings/agent-documents-panel";
import { CatalogPanel } from "@/pages/settings/catalog-panel";
import { CronPanel } from "@/pages/settings/cron-panel";
import { SystemPanel } from "@/pages/settings/system-panel";

// 设备管理已移入侧边抽屉菜单的「设备」页（用户 2026-12-03 定规），设置页不再设设备页签。
// 服务/配置备份/平台能力并入系统设置（用户 2026-12-06 定规）；旧页签参数映射到系统设置对应子页签。
const panels = [
  ["agent", "Agent"], ["cron", "定时任务"], ["snippets", "代码片段"], ["system", "系统设置"],
] as const;
const aliases: Record<string, { tab: string; sub: string }> = {
  services: { tab: "system", sub: "service" },
  backup: { tab: "system", sub: "data" },
  platform: { tab: "system", sub: "platform" },
};
const AGENT_SUBS = ["endpoints", "runtime", "documents", "skills", "servers"] as const;
const SYSTEM_SUBS = ["appearance", "terminal", "data", "service", "platform"] as const;
const SYSTEM_SUB_ALIASES: Record<string, string> = { services: "service", backup: "data" };

export default function SettingsPage({ peers, refresh }: { peers: Peer[]; roles: Role[]; refresh: () => void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useSearchParams();
  const selected = query.get("tab");
  const rawSub = query.get("sub");
  const alias = selected ? aliases[selected] : undefined;
  const resolved = alias?.tab ?? selected;
  const tab = panels.some(([key]) => key === resolved) ? resolved! : "agent";
  const agentSub = rawSub && (AGENT_SUBS as readonly string[]).includes(rawSub) ? rawSub : "endpoints";
  const mappedSystemSub = rawSub ? (SYSTEM_SUB_ALIASES[rawSub] ?? rawSub) : alias?.sub;
  const systemSub = mappedSystemSub && (SYSTEM_SUBS as readonly string[]).includes(mappedSystemSub) ? mappedSystemSub : "appearance";

  function selectTab(next: string) {
    setQuery(next === "agent" ? {} : { tab: next });
  }
  function selectAgentSub(sub: string) {
    setQuery(sub === "endpoints" ? {} : { tab: "agent", sub });
  }
  function selectSystemSub(sub: string) {
    setQuery(sub === "appearance" ? { tab: "system" } : { tab: "system", sub });
  }

  return (
    <Flexbox gap={12} className="mesh-page-pad mesh-settings-page">
      <PageHeading title={t("设置")} />
      <Tabs
        activeKey={tab}
        onChange={selectTab}
        items={[
          { key: "agent", label: "Agent", children: (
            <Tabs
              activeKey={agentSub}
              onChange={selectAgentSub}
              items={[
                { key: "endpoints", label: t("端点与模型"), children: <AgentPanel view="endpoints" onChange={refresh} /> },
                { key: "runtime", label: t("运行设置"), children: <AgentPanel view="runtime" onChange={refresh} /> },
                { key: "documents", label: t("Agent 文档"), children: <AgentDocumentsPanel /> },
                { key: "skills", label: t("SKILL技能"), children: <CatalogPanel mode="skills" /> },
                { key: "servers", label: t("MCP 服务器"), children: <CatalogPanel mode="servers" /> },
              ]}
            />
          ) },
          { key: "cron", label: t("定时任务"), children: <CronPanel peers={peers} /> },
          { key: "snippets", label: t("代码片段"), children: <CatalogPanel mode="snippets" /> },
          { key: "system", label: t("系统设置"), children: <SystemPanel active={tab === "system"} subTab={systemSub} onSubTabChange={selectSystemSub} onChange={refresh} /> },
        ]}
      />
    </Flexbox>
  );
}
