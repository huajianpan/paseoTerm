import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Info } from "lucide-react";
import { Button, Flexbox, Select, Text, Tooltip } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { Feedback } from "@/components/page-tools";
import { errorMessage } from "@/lib/api";

export type Option = { value: string; label: ReactNode; disabled?: boolean };
const EMPTY = "__mesh_empty__";

export function HelpTip({ label, help, text, size = 14 }: {
  label?: string;
  help?: ReactNode;
  text?: ReactNode;
  size?: number;
}) {
  const { t } = useTranslation();
  const content = text ?? help;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);

  useEffect(() => {
    if (!pinned) return;
    function onPointerDown(event: PointerEvent) {
      const target = event.target instanceof Element ? event.target : null;
      if (target && (triggerRef.current?.contains(target) || target.closest(".lobe-tooltip, [role='tooltip']"))) return;
      setPinned(false);
      setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setPinned(false);
      setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [pinned]);

  if (!content) return null;
  const show = (value: boolean) => { if (!pinned) setOpen(value); };
  return (
    <Tooltip
      title={content}
      open={open}
      onOpenChange={(next) => { if (!pinned) setOpen(next); }}
      placement="top"
      positionerProps={{ sideOffset: 6 }}
      styles={{ content: { maxWidth: 320, whiteSpace: "pre-line", lineHeight: 1.6 } }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="mesh-help-tip-btn"
        aria-expanded={open}
        aria-label={label ? t("说明 {{label}}", { label }) : t("说明")}
        onMouseEnter={() => show(true)}
        onMouseLeave={() => show(false)}
        onFocus={() => show(true)}
        onBlur={() => show(false)}
        onClick={(event) => {
          event.preventDefault();
          const next = !pinned;
          setPinned(next);
          setOpen(next);
        }}
      >
        <Info size={size} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

export function Field({ label, htmlFor, help, children }: { label: string; htmlFor?: string; help?: ReactNode; children: ReactNode }) {
  return (
    <Flexbox gap={6} style={{ minWidth: 0 }}>
      <Flexbox horizontal align="center" gap={4}>
        <label htmlFor={htmlFor} style={{ fontSize: 14, fontWeight: 500 }}>{label}</label>
        {help && <HelpTip label={label} help={help} />}
      </Flexbox>
      {children}
    </Flexbox>
  );
}

export function Choice({ id, label, value, onChange, options, disabled, placeholder, searchable }: {
  id?: string; label?: string; value: string; onChange: (value: string) => void; options: Option[];
  disabled?: boolean; name?: string; placeholder?: string; searchable?: boolean;
}) {
  const hasEmpty = options.some((option) => option.value === "");
  return (
    <Select
      id={id}
      aria-label={label}
      disabled={disabled}
      placeholder={placeholder}
      showSearch={searchable}
      listHeight={320}
      style={{ width: "100%" }}
      value={value === "" ? (hasEmpty ? EMPTY : undefined) : value}
      onChange={(next) => onChange(next === EMPTY || next == null ? "" : String(next))}
      options={options.map((option) => ({ value: option.value === "" ? EMPTY : option.value, label: option.label, disabled: option.disabled }))}
    />
  );
}

export function ConfirmAction({ title, description, action, onClose, label, danger = true, children }: {
  title: string; description: string; action: () => Promise<void>; onClose: () => void; label?: string; danger?: boolean; children?: ReactNode;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Modal
      open
      onCancel={() => { if (!busy) onClose(); }}
      title={title}
      footer={(
        <>
          <Button htmlType="button" variant="outline" disabled={busy} onClick={onClose}>{t("取消")}</Button>
          <Button
            htmlType="button"
            variant="primary"
            danger={danger}
            loading={busy}
            disabled={busy}
            onClick={async () => {
              setBusy(true); setError("");
              try { await action(); onClose(); }
              catch (failure) { setError(errorMessage(failure)); }
              finally { setBusy(false); }
            }}
          >
            {label ?? t("确认删除")}
          </Button>
        </>
      )}
    >
      <Flexbox gap={12}>
        <Text fontSize={14}>{description}</Text>
        {children}
        <Feedback inline error={error} onClose={() => setError("")} />
      </Flexbox>
    </Modal>
  );
}

export const MODE_OPTIONS = [
  { value: "plan", label: "规划" }, { value: "ask", label: "询问" },
  { value: "auto", label: "自动" }, { value: "bypass", label: "全权" },
];
