import { useEffect, useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Block, Button, Flexbox, Input, Text } from "@lobehub/ui";
import { Field, HelpTip } from "@/components/form-tools";
import { Feedback } from "@/components/page-tools";
import { useAction, useResource } from "@/hooks/use-resource";
import { usePagePolling } from "@/hooks/use-page-active";
import { api } from "@/lib/api";
import { D1CleanupDialog } from "@/pages/settings/d1-cleanup-dialog";

type SettingField = { key: string; label: string; help: string; defaultValue: number; max: number };
type SettingsResponse = { settings: Record<string, unknown>; d1KeepFields: SettingField[]; d1CleanupHelp: string };
type Level = "ok" | "warning" | "critical" | "unavailable";
type Usage = {
  day: string;
  read: number | null;
  written: number | null;
  readLimit: number;
  writeLimit: number;
  readLevel: Level;
  writeLevel: Level;
  source: "live" | "snapshot" | "unavailable";
};

function UsageRows({ label, count, limit, level }: { label: string; count: number | null; limit: number; level: Level }) {
  const { t, i18n } = useTranslation();
  if (count === null) return null;
  const format = new Intl.NumberFormat(i18n.language);
  const text = `${label} ${format.format(count)} / ${format.format(limit)}`;
  if (level === "critical") return <Alert type="error" title={`${t("严重告警")} · ${text}`} showIcon />;
  if (level === "warning") return <Alert type="warning" title={`${t("额度提醒")} · ${text}`} showIcon />;
  return <Text fontSize={13}>{text}{level === "unavailable" && ` · ${t("告警阈值暂不可用")}`}</Text>;
}

export function D1KeepPanel({ active }: { active: boolean }) {
  const { t } = useTranslation();
  const formId = useId();
  const resource = useResource<SettingsResponse>(active ? "/api/llm/settings" : null);
  const usage = useResource<Usage>(active ? "/api/d1/usage" : null);
  const refreshUsage = usage.reload;
  const action = useAction();
  const [values, setValues] = useState<Record<string, string>>({});
  const [cleanup, setCleanup] = useState(false);
  const fields = resource.data?.d1KeepFields ?? [];
  const retentionFields = fields.filter(({ key }) => !key.endsWith("Rows"));
  const quotaFields = fields.filter(({ key }) => key.endsWith("Rows"));

  useEffect(() => {
    const data = resource.data;
    if (!data?.d1KeepFields) return;
    setValues(Object.fromEntries(data.d1KeepFields.map(({ key, defaultValue }) => [key, String(data.settings[key] ?? defaultValue)])));
  }, [resource.data]);

  usePagePolling(refreshUsage, 60_000, active);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const updates: Record<string, number> = {};
    for (const { key, label, max } of fields) {
      const value = Number(values[key]);
      if (!values[key]?.trim() || !Number.isSafeInteger(value) || value < 0 || value > max) {
        action.setError(t("{{label}}需为 0–{{max}} 的整数", { label: t(label), max }));
        return;
      }
      updates[key] = value;
    }
    if (updates.d1ReadWarnRows > 0 && updates.d1ReadCriticalRows > 0 && updates.d1ReadWarnRows > updates.d1ReadCriticalRows) {
      action.setError(t("D1 读行提醒阈值不能高于严重告警阈值"));
      return;
    }
    if (updates.d1WriteWarnRows > 0 && updates.d1WriteCriticalRows > 0 && updates.d1WriteWarnRows > updates.d1WriteCriticalRows) {
      action.setError(t("D1 写行提醒阈值不能高于严重告警阈值"));
      return;
    }
    void action.perform(async () => {
      const { settings } = await api<Pick<SettingsResponse, "settings">>("/api/llm/settings", "PUT", updates);
      if (resource.data) resource.setData({ ...resource.data, settings });
      refreshUsage();
    }, t("D1 设置已保存"));
  }

  return (
    <Block variant="outlined" padding={16}>
      <Flexbox gap={12}>
        <Flexbox horizontal align="center" gap={6}>
          <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("D1 保留与用量")}</Text>
          <HelpTip label={t("D1 保留与用量")} help={t("保留期在下次每小时清理时采用。正式 Cron 日志保留期可在定时任务设置调整。")} />
        </Flexbox>
        <div aria-live="polite">
          {usage.data?.source && usage.data.source !== "unavailable" ? (
            <Flexbox gap={6}>
              <Text type="secondary" fontSize={13}>{t("{{day}}（UTC）平台估算", { day: usage.data.day })}{usage.data.source === "snapshot" && ` · ${t("最近落库快照")}`}</Text>
              <UsageRows label={t("读行")} count={usage.data.read} limit={usage.data.readLimit} level={usage.data.readLevel} />
              <UsageRows label={t("写行")} count={usage.data.written} limit={usage.data.writeLimit} level={usage.data.writeLevel} />
            </Flexbox>
          ) : <Text type="secondary" fontSize={13}>{usage.loading ? t("正在读取 D1 用量…") : t("当前没有 D1 用量数据")}</Text>}
        </div>
        <Feedback inline error={usage.error || undefined} />
        <Flexbox horizontal gap={8} align="center" style={{ flexWrap: "wrap" }}>
          <Button htmlType="button" variant="outline" loading={usage.refreshing} onClick={refreshUsage}>{t("刷新用量")}</Button>
          {resource.data?.d1CleanupHelp && (
            <Flexbox horizontal align="center" gap={4}>
              <Button htmlType="button" variant="outline" onClick={() => setCleanup(true)}>{t("立即清理")}</Button>
              <HelpTip label={t("立即清理")} help={t(resource.data.d1CleanupHelp)} />
            </Flexbox>
          )}
        </Flexbox>
        <form onSubmit={save}>
          <Flexbox gap={16}>
            {!!retentionFields.length && (
              <Flexbox gap={10}>
                <Text as="h4" fontSize={13} strong style={{ margin: 0 }}>{t("数据保留策略")}</Text>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: 12 }}>
                  {retentionFields.map(({ key, label, help, max }) => (
                    <Field key={key} label={t(label)} help={t(help)} htmlFor={`${formId}-${key}`}>
                      <Input id={`${formId}-${key}`} type="number" min={0} max={max} step="1" required
                        value={values[key] ?? ""} onChange={(event) => setValues({ ...values, [key]: event.target.value })}
                        disabled={action.busy || resource.loading} />
                    </Field>
                  ))}
                </div>
              </Flexbox>
            )}
            {!!quotaFields.length && (
              <Flexbox gap={10} style={{ borderTop: "1px solid var(--lobe-color-border)", paddingTop: 12 }}>
                <Text as="h4" fontSize={13} strong style={{ margin: 0 }}>{t("每日用量告警阈值")}</Text>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: 12 }}>
                  {quotaFields.map(({ key, label, help, max }) => (
                    <Field key={key} label={t(label)} help={t(help)} htmlFor={`${formId}-${key}`}>
                      <Input id={`${formId}-${key}`} type="number" min={0} max={max} step="1" required
                        value={values[key] ?? ""} onChange={(event) => setValues({ ...values, [key]: event.target.value })}
                        disabled={action.busy || resource.loading} />
                    </Field>
                  ))}
                </div>
              </Flexbox>
            )}
            <Feedback inline error={resource.error || undefined} />
            <Feedback error={action.error || undefined} message={action.message} />
            <div><Button htmlType="submit" variant="primary" loading={action.busy} disabled={resource.loading || action.busy || !fields.length}>{t("保存 D1 设置")}</Button></div>
          </Flexbox>
        </form>
        {cleanup && <D1CleanupDialog onClose={() => setCleanup(false)} onChanged={refreshUsage} />}
      </Flexbox>
    </Block>
  );
}
