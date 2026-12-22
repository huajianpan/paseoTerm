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
// 服务/配置备份/平台能力并入系统设置（用户 2026-12-06 定规）；旧页签参数映射到系统设置。
const panels = [
  ["agent", "Agent"], ["cron", "定时任务"], ["snippets", "代码片段"], ["system", "系统设置"],
] as const;
const aliases: Record<string, string> = { services: "system", backup: "system", platform: "system" };

export default function SettingsPage({ peers, refresh }: { peers: Peer[]; roles: Role[]; refresh: () => void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useSearchParams();
  const selected = query.get("tab");
  const resolved = selected ? aliases[selected] ?? selected : null;
  const tab = panels.some(([key]) => key === resolved) ? resolved! : "agent";
  return (
    <Flexbox gap={12} className="mesh-page-pad mesh-settings-page">
      <PageHeading title={t("设置")} />
      <Tabs
        activeKey={tab}
        onChange={(value) => setQuery(value === "agent" ? {} : { tab: value })}
        items={[
          { key: "agent", label: "Agent", children: (
            <Tabs
              defaultActiveKey="endpoints"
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
          { key: "system", label: t("系统设置"), children: <SystemPanel active={tab === "system"} onChange={refresh} /> },
        ]}
      />
    </Flexbox>
  );
}
