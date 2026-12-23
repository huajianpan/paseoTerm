import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button, Highlighter, Markdown as LobeMarkdown } from "@lobehub/ui";
import { Maximize, X } from "lucide-react";
import { renderUiMessage, uiMessage, type UiMessage } from "@/lib/message";

function CodeFullscreen({ content, language, onClose }: { content: string; language: string; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 10000, background: "var(--lobe-color-bg-container)", display: "flex", flexDirection: "column" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 12px", borderBottom: "1px solid var(--lobe-color-border)" }}>
        <span style={{ fontSize: 13, color: "var(--lobe-color-text-secondary)", fontFamily: "Menlo, Consolas, monospace" }}>{language}</span>
        <Button htmlType="button" size="small" variant="ghost" onClick={onClose} aria-label={t("关闭")} title={t("关闭")}>
          <X size={16} />
        </Button>
      </div>
      <div className="mesh-md" style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        <Highlighter language={language} style={{ minHeight: "100%" }}>{content}</Highlighter>
      </div>
    </div>
  );
}

function fullscreenAction(open: (content: string, language: string) => void) {
  return ({ content, language, originalNode }: { content: string; language: string; originalNode: ReactNode }) => (
    <>
      <Button htmlType="button" size="small" variant="ghost" aria-label="全屏预览" title="全屏预览"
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
  const feedbackText = renderUiMessage(feedback, t);
  return (
    <Button
      htmlType="button"
      size="small"
      variant="ghost"
      onClick={async () => {
        try { await navigator.clipboard.writeText(value); setFeedback(uiMessage("已复制")); }
        catch { setFeedback(uiMessage("复制失败")); }
      }}
    >
      {feedbackText || children || t("复制")}
    </Button>
  );
}

export function CodeBlock({ value, wrap = false }: { value: string; wrap?: boolean }) {
  const [full, setFull] = useState<{ content: string; language: string } | null>(null);
  return (
    <div className={wrap ? "mesh-md mesh-code-wrap" : "mesh-md"} style={{ minWidth: 0, maxWidth: "100%" }}>
      <Highlighter language="text" style={{ maxHeight: 320, overflow: "auto" }}
        actionsRender={fullscreenAction((content, language) => setFull({ content, language }))}>{value}</Highlighter>
      {full && <CodeFullscreen content={full.content} language={full.language} onClose={() => setFull(null)} />}
    </div>
  );
}

export function MeshMarkdown({ text, className, fontSize = 14 }: { text: string; className?: string; fontSize?: number }) {
  const [full, setFull] = useState<{ content: string; language: string } | null>(null);
  return (
    <div className={className ? `mesh-md ${className}` : "mesh-md"}>
      <LobeMarkdown fontSize={fontSize} componentProps={{ highlight: { fullFeatured: false, actionsRender: fullscreenAction((content, language) => setFull({ content, language })) } }}>{text}</LobeMarkdown>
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
