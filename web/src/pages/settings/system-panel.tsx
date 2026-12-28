import { useEffect, useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Block, Button, Flexbox, Input, Switch, Tabs, Text } from "@lobehub/ui";
import { Field, HelpTip } from "@/components/form-tools";
import { Feedback } from "@/components/page-tools";
import { useAction, useResource } from "@/hooks/use-resource";
import { api } from "@/lib/api";
import { requestTransferNotify, setTransferNotifyEnabled, transferNotifyEnabled, transferNotifyPermission } from "@/lib/transfer-notify";
import { AvatarPanel } from "@/pages/settings/avatar-panel";
import { BackupPanel } from "@/components/backup-panel";
import { D1KeepPanel } from "@/pages/settings/d1-keep-panel";
import { PlatformPanel } from "@/pages/settings/platform-panel";
import { ServicePanel } from "@/pages/settings/service-panel";
import { TerminalHintSetsPanel } from "@/pages/settings/terminal-hints-panel";

type Settings = { convIdleDays?: number; convLastSweep?: string };

function ConversationCleanup() {
  const { t } = useTranslation();
  const field = useId();
  const resource = useResource<{ settings: Settings }>("/api/llm/settings");
  const action = useAction();
  const [days, setDays] = useState("30");

  useEffect(() => {
    if (resource.data) setDays(String(resource.data.settings.convIdleDays ?? 30));
  }, [resource.data]);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = Number(days);
    if (!Number.isInteger(value) || value < 0 || value > 3650) {
      action.setError(t("闲置天数需为 0–3650 的整数"));
      return;
    }
    void action.perform(async () => {
      const { settings } = await api<{ settings: Settings }>("/api/llm/settings", "PUT", { convIdleDays: value });
      resource.setData({ settings });
    }, t("会话清理设置已保存"));
  }

  return (
    <Block variant="outlined" padding={16}>
      <form onSubmit={save}>
        <Flexbox gap={12}>
          <Flexbox horizontal align="center" gap={6}>
            <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("会话自动清理")}</Text>
            <HelpTip label={t("会话自动清理")} help={t("闲置天数按用户最后一次在该会话发消息计算；0 表示关闭自动清理。")} />
          </Flexbox>
          <Field label={t("闲置天数")} htmlFor={`${field}-days`} help={t("推荐 30 天，给回访留出一个月。调小会更早清理闲置会话，调大会延长保留，0 关闭。主聊天与置顶会话始终保留，归档会话照常计算闲置时间。")}>
            <Input id={`${field}-days`} type="number" min={0} max={3650} step="1" required value={days}
              onChange={(event) => setDays(event.target.value)} disabled={action.busy || resource.loading} />
          </Field>
          {resource.data?.settings.convLastSweep && (
            <Text type="secondary" fontSize={12}>{t("上次巡检：{{date}}（UTC）", { date: resource.data.settings.convLastSweep })}</Text>
          )}
          <Feedback inline error={resource.error || undefined} />
          <Feedback error={action.error || undefined} message={action.message} />
          <div>
            <Button htmlType="submit" variant="primary" loading={action.busy} disabled={action.busy || resource.loading}>
              {action.busy ? t("保存中…") : t("保存清理设置")}
            </Button>
          </div>
        </Flexbox>
      </form>
    </Block>
  );
}


function TransferNotifySetting() {
  const { t } = useTranslation();
  const [on, setOn] = useState(() => transferNotifyEnabled());
  const [permission, setPermission] = useState(() => transferNotifyPermission());
  return (
    <Block variant="outlined" padding={16}>
      <Flexbox gap={8}>
        <Flexbox horizontal align="center" justify="space-between" gap={8}>
          <Flexbox horizontal align="center" gap={6}>
            <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("传输桌面通知")}</Text>
            <HelpTip label={t("传输桌面通知")} help={t("文件传输完成或失败时发送桌面通知（本机浏览器偏好）。")} />
          </Flexbox>
          <Switch checked={on} aria-label={t("传输桌面通知")} onChange={(value) => { setOn(value); setTransferNotifyEnabled(value); if (value) void requestTransferNotify().then(setPermission); }} />
        </Flexbox>
        {on && permission === "default" && (
          <div><Button htmlType="button" size="small" variant="outline" onClick={() => void requestTransferNotify().then(setPermission)}>{t("授权通知")}</Button></div>
        )}
        {on && permission === "denied" && <Text type="secondary" fontSize={12}>{t("浏览器已拒绝通知，请在站点设置中允许")}</Text>}
        {permission === "unsupported" && <Text type="secondary" fontSize={12}>{t("当前浏览器不支持桌面通知")}</Text>}
      </Flexbox>
    </Block>
  );
}

/* 系统设置双层 tab（2026-12-09，与 Agent 一致）：外观与会话 / 终端 / 数据与存储 / 服务访问 / 应用与平台 */
export function SystemPanel({ active, subTab = "appearance", onSubTabChange, onChange }: {
  active: boolean; subTab?: string; onSubTabChange?: (next: string) => void; onChange: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Tabs
      activeKey={subTab}
      onChange={onSubTabChange}
      items={[
        { key: "appearance", label: t("外观与会话"), children: (
          <Flexbox gap={16}><AvatarPanel /><ConversationCleanup /><TransferNotifySetting /></Flexbox>
        ) },
        { key: "terminal", label: t("终端"), children: <TerminalHintSetsPanel /> },
        { key: "data", label: t("数据与存储"), children: (
          <Flexbox gap={16}>
            <D1KeepPanel active={active && subTab === "data"} />
            <Block variant="outlined" padding={16}><BackupPanel onChange={onChange} /></Block>
          </Flexbox>
        ) },
        { key: "service", label: t("服务访问"), children: <ServicePanel /> },
        { key: "platform", label: t("应用与平台"), children: <PlatformPanel /> },
      ]}
    />
  );
}
