import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Button, Highlighter, Markdown as LobeMarkdown } from "@lobehub/ui";
import { Maximize, X } from "lucide-react";
import { renderUiMessage, uiMessage, type UiMessage } from "@/lib/message";

function CodeFullscreen({ content, language, onClose }: { content: string; language: string; onClose: () => void }) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    containerRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      previous?.focus?.();
    };
  }, []);

  const portalRoot = (typeof document !== "undefined" && (document.fullscreenElement || document.body)) || null;
  if (!portalRoot) return null;

  return createPortal(
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-label={language ? `${language} · ${t("全屏预览")}` : t("全屏预览")}
      tabIndex={-1}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 18000,
        background: "var(--lobe-color-bg-container)",
        display: "flex",
        flexDirection: "column",
        outline: "none",
        paddingBottom: "env(safe-area-inset-bottom)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          paddingTop: "max(8px, env(safe-area-inset-top))",
          paddingBottom: 8,
          paddingInlineStart: "max(12px, env(safe-area-inset-left))",
          paddingInlineEnd: "max(12px, env(safe-area-inset-right))",
          borderBottom: "1px solid var(--lobe-color-border)",
          flexShrink: 0,
        }}
      >
        <span style={{ fontSize: 13, color: "var(--lobe-color-text-secondary)", fontFamily: "Menlo, Consolas, monospace" }}>{language}</span>
        <Button htmlType="button" size="small" variant="ghost" onClick={onClose} aria-label={t("关闭")} title={t("关闭")}>
          <X size={16} />
        </Button>
      </div>
      <div className="mesh-md" style={{ flex: 1, minHeight: 0, overflow: "auto", overscrollBehavior: "contain" }}>
        <Highlighter language={language} style={{ minHeight: "100%" }}>{content}</Highlighter>
      </div>
    </div>,
    portalRoot,
  );
}

function fullscreenAction(open: (content: string, language: string) => void, label: string) {
  return ({ content, language, originalNode }: { content: string; language: string; originalNode: ReactNode }) => (
    <>
      <Button htmlType="button" size="small" variant="ghost" aria-label={label} title={label}
        onClick={() => open(content, language)} style={{ paddingInline: 6 }}>
        <Maximize size={14} />
      </Button>
      {originalNode}
    </>
  );
}

export function CopyButton({ value, children }: { value: string; children?: ReactNode }) {
  const { t } = useTranslation();
  const [feedback, setFeedback] = useState<UiMessage>("");
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const feedbackText = renderUiMessage(feedback, t);

  useEffect(() => {
    clearTimeout(resetTimer.current);
    setFeedback("");
  }, [value]);

  useEffect(() => () => clearTimeout(resetTimer.current), []);

  return (
    <Button
      htmlType="button"
      size="small"
      variant="ghost"
      onClick={async () => {
        clearTimeout(resetTimer.current);
        try { await navigator.clipboard.writeText(value); setFeedback(uiMessage("已复制")); }
        catch { setFeedback(uiMessage("复制失败")); }
        resetTimer.current = setTimeout(() => setFeedback(""), 1800);
      }}
    >
      {feedbackText || children || t("复制")}
    </Button>
  );
}

export function CodeBlock({ value, wrap = false }: { value: string; wrap?: boolean }) {
  const { t } = useTranslation();
  const [full, setFull] = useState<{ content: string; language: string } | null>(null);
  const fullscreenLabel = t("全屏预览");
  const actionsRender = useMemo(
    () => fullscreenAction((content, language) => setFull({ content, language }), fullscreenLabel),
    [fullscreenLabel],
  );
  return (
    <div className={wrap ? "mesh-md mesh-code-wrap" : "mesh-md"} style={{ minWidth: 0, maxWidth: "100%" }}>
      <Highlighter language="text" style={{ maxHeight: 320, overflow: "auto" }} actionsRender={actionsRender}>{value}</Highlighter>
      {full && <CodeFullscreen content={full.content} language={full.language} onClose={() => setFull(null)} />}
    </div>
  );
}

export function MeshMarkdown({ text, className, fontSize = 14 }: { text: string; className?: string; fontSize?: number }) {
  const { t } = useTranslation();
  const [full, setFull] = useState<{ content: string; language: string } | null>(null);
  const fullscreenLabel = t("全屏预览");
  const componentProps = useMemo(() => ({
    highlight: {
      fullFeatured: false,
      actionsRender: fullscreenAction((content, language) => setFull({ content, language }), fullscreenLabel),
    },
  }), [fullscreenLabel]);
  return (
    <div className={className ? `mesh-md ${className}` : "mesh-md"}>
      <LobeMarkdown fontSize={fontSize} componentProps={componentProps}>{text}</LobeMarkdown>
      {full && <CodeFullscreen content={full.content} language={full.language} onClose={() => setFull(null)} />}
    </div>
  );
}

export type MarkdownView = "source" | "preview";

export function MarkdownViewToggle({ value, onChange, label }: {
  value: MarkdownView;
  onChange: (value: MarkdownView) => void;
  label?: string;
}) {
  const { t } = useTranslation();
  return (
    <div role="group" aria-label={label || t("文档视图")} style={{ display: "flex", gap: 4, flexShrink: 0 }}>
      <Button
        htmlType="button"
        size="small"
        variant={value === "source" ? "primary" : "outline"}
        aria-pressed={value === "source"}
        onClick={() => onChange("source")}
      >
        {t("源码")}
      </Button>
      <Button
        htmlType="button"
        size="small"
        variant={value === "preview" ? "primary" : "outline"}
        aria-pressed={value === "preview"}
        onClick={() => onChange("preview")}
      >
        {t("预览")}
      </Button>
    </div>
  );
}

export function MarkdownPreview({ text, empty, maxHeight = 520 }: {
  text: string;
  empty?: ReactNode;
  maxHeight?: number | string;
}) {
  const { t } = useTranslation();
  return (
    <div style={{
      minWidth: 0,
      maxWidth: "100%",
      minHeight: 96,
      maxHeight,
      overflow: "auto",
      padding: "10px 12px",
      border: "1px solid var(--lobe-color-border)",
      borderRadius: 8,
    }}>
      {text.trim()
        ? <MeshMarkdown text={text} />
        : <span style={{ color: "var(--lobe-color-text-secondary)", fontSize: 14 }}>{empty ?? t("（空）")}</span>}
    </div>
  );
}
