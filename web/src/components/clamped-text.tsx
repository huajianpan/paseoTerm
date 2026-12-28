import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

export function ClampedText({ text, fontSize = 12, code = false, lines = 3, expandedHeight }: {
  text: string; fontSize?: number; code?: boolean; lines?: number; expandedHeight?: number;
}) {
  const { t } = useTranslation();
  const content = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [text, lines]);

  useLayoutEffect(() => {
    const element = content.current;
    if (!element) return;
    const measure = () => {
      if (!expanded) {
        setOverflow(element.scrollHeight > element.clientHeight + 1);
      } else {
        const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight) || fontSize * 1.4;
        if (element.scrollHeight <= lineHeight * lines + 1) {
          setOverflow(false);
          setExpanded(false);
        }
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, expanded, lines, fontSize, code]);

  return (
    <div style={{ minWidth: 0, maxWidth: "100%", fontSize, ...(expandedHeight ? { display: "flex", alignItems: "center", gap: 5 } : {}) }}>
      <div ref={content} className={expanded ? "mesh-clamped-text" : "mesh-clamped-text mesh-clamped-text-collapsed"}
        title={!expanded && overflow && text.length <= 200 ? text : undefined}
        style={{ flex: 1, minWidth: 0, WebkitLineClamp: expanded ? undefined : lines,
          fontFamily: code ? "ui-monospace, SFMono-Regular, Menlo, monospace" : undefined,
          ...(expanded && expandedHeight ? { maxHeight: expandedHeight, overflowY: "auto" } : {}) }}>{text}</div>
      {(overflow || expanded) && <button type="button" className="mesh-text-toggle" aria-expanded={expanded}
        style={{ flexShrink: 0 }} onClick={() => setExpanded((current) => !current)}>{t(expanded ? "收起" : "展开")}</button>}
    </div>
  );
}
