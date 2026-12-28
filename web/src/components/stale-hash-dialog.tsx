import { Button, Flexbox, Tag, Text } from "@lobehub/ui";
import { useTranslation } from "react-i18next";
import { HelpTip } from "@/components/form-tools";
import { Modal } from "@/components/page-dialogs";

export type CleanedHash = {
  id: string; hash: string; source?: string;
  serviceName?: string; peerId?: string; port?: number;
};

// Shown once when stale preview-hash mappings were auto-removed
// (hash no longer in the Pages deployment list). Rows are already
// deleted server-side, so the same batch never pops up twice.
export function StaleHashDialog({ cleaned, onClose }: { cleaned: CleanedHash[]; onClose: () => void }) {
  const { t } = useTranslation();
  if (!cleaned.length) return null;
  return (
    <Modal
      open
      onCancel={onClose}
      title={(
        <Flexbox horizontal align="center" gap={6}>
          <span>{t("失效 hash 已清理")}</span>
          <HelpTip
            label={t("失效 hash 已清理")}
            text={t("以下 hash 已不在 Cloudflare Pages 部署记录中（部署已被删除），对应映射已自动移除并解除服务关联：")}
          />
        </Flexbox>
      )}
      footer={(
        <Button htmlType="button" variant="primary" onClick={onClose}>{t("知道了")}</Button>
      )}
    >
      <Flexbox gap={8} style={{ maxHeight: "60dvh", overflowY: "auto" }}>
        {cleaned.map((row) => (
          <Flexbox key={row.id} horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
            <Text fontSize={13} strong>{row.hash}</Text>
            {row.source === "auto" && <Tag color="blue">{t("自动")}</Tag>}
            <Text type="secondary" fontSize={12}>
              {row.serviceName
                ? `${t("原关联服务")} · ${row.serviceName}${row.port ? `:${row.port}` : ""}`
                : t("未关联服务")}
            </Text>
          </Flexbox>
        ))}
      </Flexbox>
    </Modal>
  );
}
