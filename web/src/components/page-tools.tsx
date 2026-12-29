import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Flexbox, Pagination, Text, toast, type ToastPosition } from "@lobehub/ui";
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

export function Feedback({ error, message, onClose, inline = false, closable = true, placement, style, toastId }: {
  error?: string; message?: UiMessage; onClose?: () => void;
  // Toast 位置；缺省跟随全局 ToastHost（右上角），终端页传 "top" 中上方。
  placement?: ToastPosition;
  // inline 外层容器样式（padding/边框等）必须传这里，不要在外面再包一层
  // div：提示关闭后 Feedback 返回 null，外部容器会残留成空白条占布局。
  style?: CSSProperties;
  // 稳定 toast id：进度类提示同 id 刷新同一条悬浮提示，不堆叠、不占布局
  toastId?: string;
  // inline 仅用于常驻状态（加载中、资源加载失败、表单/弹窗内上下文错误）；
  // 一次性操作结果默认走 Toast 浮层，不占布局流（用户 2026-12-24）。
  inline?: boolean;
  // inline 常驻忙碌提示可传 closable={false} 避免被误关闭。
  closable?: boolean;
}) {
  const { t } = useTranslation();
  const [dismissed, setDismissed] = useState<string | undefined>(undefined);
  const messageText = renderUiMessage(message, t);
  const text = error || messageText;
  // 同一来源只弹一次：StrictMode 双跑 effect、同一 action 被多处 Feedback
  // 引用时靠来源引用 + toast id 去重，不堆叠重复提示。
  const toasted = useRef<{ error?: string; message?: UiMessage }>({});
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => { setDismissed(undefined); }, [text]);
  useEffect(() => {
    if (inline || !text) {
      toasted.current = {};
      return;
    }
    if (error ? toasted.current.error === error : toasted.current.message === message) return;
    toasted.current = error ? { error } : { message };
    const options = {
      title: text,
      duration: 4000,
      closable: true,
      className: "mesh-toast",
      placement,
      // 相同文案多处引用时刷新同一条，而不是堆叠副本
      id: toastId || `mesh-feedback-${placement || "default"}-${error ? "error" : "info"}-${text}`,
      onClose: () => {
        toasted.current = {};
        onCloseRef.current?.();
      },
    };
    if (error) toast.error(options); else toast.info(options);
  }, [error, inline, message, placement, text, toastId]);
  if (inline) {
    if (!text || dismissed === text) return null;
    const close = () => { setDismissed(text); onClose?.(); };
    if (error) return <div className="mesh-feedback" style={style}><Alert type="error" title={error} showIcon closable={closable} onClose={closable ? close : undefined} /></div>;
    return <div className="mesh-feedback" style={style}><Alert type="info" title={messageText} showIcon closable={closable} onClose={closable ? close : undefined} /></div>;
  }
  return null;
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
