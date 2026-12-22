import { Block, Button, Flexbox, Input, Switch, Text } from "@lobehub/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Field } from "@/components/form-tools";
import { Feedback } from "@/components/page-tools";
import { useAction, useResource } from "@/hooks/use-resource";
import { api } from "@/lib/api";

type SvcSettings = { autoForward: boolean; autoPublic: boolean; serviceDomains: string[]; platformDomain: string };
type SvcDraft = SvcSettings;

function SettingRow({ label, help, checked, onChange }: { label: string; help: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <Flexbox gap={4}>
      <Flexbox horizontal align="center" gap={8} style={{ minHeight: 40 }}>
        <Switch checked={checked} onChange={onChange} />
        <Text fontSize={14}>{label}</Text>
      </Flexbox>
      <Text type="secondary" fontSize={12}>{help}</Text>
    </Flexbox>
  );
}

export function ServicePanel() {
  const { t } = useTranslation();
  const resource = useResource<{ settings: SvcSettings }>("/api/services/settings");
  const save = useAction();
  const [draft, setDraft] = useState<SvcDraft | null>(null);
  const settings = resource.data?.settings ?? null;
  const current = draft ?? settings;
  const update = (patch: Partial<SvcDraft>) => {
    if (!current) return;
    setDraft({ ...current, ...patch });
  };

  return (
    <Block variant="outlined" padding={16}>
      <Flexbox gap={12}>
        <Text as="h2" fontSize={15} strong style={{ margin: 0 }}>{t("服务全局设置")}</Text>
        <Text type="secondary" fontSize={13}>
          {t("转发不需要登记：登录状态下，经 /svc/设备/端口 可以直接打开任何监听端口。端口清单在打开服务页时自动探测一次，也可手动刷新，不做后台定期扫描。对未登录访客，端口默认打不开，只有被判定为「公开」的才行——公开与否按三层解析：端口自己的设置优先，其次设备覆盖，最后是这里的全局默认。")}
        </Text>
        <Feedback error={resource.error ?? save.error} message={save.message} />
        {!current && !resource.error && <Text type="secondary" fontSize={13}>{t("正在加载…")}</Text>}
        {current && (
          <>
            <SettingRow
              label={t("自动公开（未单独设置的端口默认公开）")}
              help={t("决定没有单独设置的端口对未登录访客是否可见：开启 = 默认公开，这类端口未登录也能打开（等于设备上所有监听端口都对外）；关闭 = 默认私密，必须登录。端口自己的设置和设备覆盖优先于这里。")}
              checked={current.autoPublic}
              onChange={(value) => update({ autoPublic: value })}
            />
            <Field
              label={t("平台主域名")}
              htmlFor="svc-platform-domain"
              help={t("平台入口域名，未登录访问服务子域时会跳到这里换票。")}
            >
              <Input
                id="svc-platform-domain"
                value={current.platformDomain}
                spellCheck={false}
                placeholder="paseoterm.example.pages.dev"
                onChange={(event) => update({ platformDomain: event.target.value })}
              />
            </Field>
            <Field
              label={t("服务子域域名")}
              htmlFor="svc-service-domain"
              help={t("服务入口为 设备名-端口.此域名（如 alpha-3000.example.com）。须先在 Cloudflare 配好通配 DNS 与 Worker 路由。清空 = 禁用子域入口，仅保留 /svc 路径。")}
            >
              <Input
                id="svc-service-domain"
                value={current.serviceDomains[0] ?? ""}
                spellCheck={false}
                placeholder="example.com"
                onChange={(event) => update({ serviceDomains: event.target.value.trim() ? [event.target.value] : [] })}
              />
            </Field>
            <Flexbox horizontal gap={8}>
              <Button
                htmlType="button" variant="primary" loading={save.busy} disabled={save.busy || !draft}
                onClick={() => void save.perform(async () => {
                  if (!draft) return;
                  await api("/api/services/settings", "PUT", {
                    autoForward: draft.autoForward,
                    autoPublic: draft.autoPublic,
                    platformDomain: draft.platformDomain.trim(),
                    serviceDomains: draft.serviceDomains.map((d) => d.trim()).filter(Boolean),
                  });
                  setDraft(null);
                  resource.reload();
                }, t("服务全局设置已保存"))}
              >
                {t("保存")}
              </Button>
            </Flexbox>
          </>
        )}
      </Flexbox>
    </Block>
  );
}
