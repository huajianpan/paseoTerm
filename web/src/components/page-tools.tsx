import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Flexbox, Pagination, Text } from "@lobehub/ui";
import i18n from "@/lib/i18n";
import { renderUiMessage, type UiMessage } from "@/lib/message";
import { formatDateTime } from "@/lib/time";

export function PageHeading({ title, children, compact }: { title: string; children?: ReactNode; compact?: boolean }) {
  return (
    <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ flexWrap: "wrap" }}>
      <Text as="h1" fontSize={compact ? 17 : 22} strong style={{ margin: 0 }}>{title}</Text>
      {children}
    </Flexbox>
  );
}

export function Feedback({ error, message, onClose }: { error?: string; message?: UiMessage; onClose?: () => void }) {
  // 提示条一律可关：没有外部 onClose 时用内部状态自关，避免出现关不掉的错误条
  const { t } = useTranslation();
  const [dismissed, setDismissed] = useState<string | undefined>(undefined);
  const messageText = renderUiMessage(message, t);
  const text = error || messageText;
  useEffect(() => { setDismissed(undefined); }, [text]);
  if (!text || dismissed === text) return null;
  const close = () => { setDismissed(text); onClose?.(); };
  if (error) return <div className="mesh-feedback"><Alert type="error" title={error} showIcon closable onClose={close} /></div>;
  return <div className="mesh-feedback"><Alert type="info" title={messageText} showIcon closable onClose={close} /></div>;
}

export function Pager({ page, count, size, onPage }: { page: number; count: number; size: number; onPage: (page: number) => void }) {
  if (count <= size) return null;
  return (
    <Pagination
      current={page + 1}
      pageSize={size}
      total={count}
      hideOnSinglePage
      onChange={(next) => onPage(next - 1)}
    />
  );
}

export function timestamp(value?: number) {
  return formatDateTime(value);
}

export function timestampFull(value?: number) {
  return formatDateTime(value, { seconds: true });
}

export function byteSize(value: number) {
  if (!Number.isFinite(value)) return i18n.t("不限");
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  return `${(value / 1024 ** 3).toFixed(2)} GiB`;
}
