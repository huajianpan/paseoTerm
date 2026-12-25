import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Info } from "lucide-react";
import { Button, Flexbox, Select, Text, Tooltip } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { Feedback } from "@/components/page-tools";

export type Option = { value: string; label: ReactNode; disabled?: boolean };
const EMPTY = "__mesh_empty__";

export function HelpTip({ label, help }: { label: string; help: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const show = (value: boolean) => { if (!pinned) setOpen(value); };
  return (
    <Tooltip
      title={help}
      open={open}
      onOpenChange={(next) => { if (!pinned) setOpen(next); }}
      placement="top"
      positionerProps={{ sideOffset: 6 }}
      styles={{ content: { maxWidth: 320, whiteSpace: "normal", lineHeight: 1.6 } }}
    >
      <span
        tabIndex={0}
        role="button"
        aria-label={t("说明 {{label}}", { label })}
        style={{ display: "inline-flex", alignItems: "center", cursor: "pointer", color: "var(--lobe-color-text-secondary)", borderRadius: 4 }}
        onMouseEnter={() => show(true)}
        onMouseLeave={() => show(false)}
        onFocus={() => show(true)}
        onBlur={() => show(false)}
        onClick={(event) => {
          event.preventDefault();
          setPinned(!pinned);
          setOpen(!open || !pinned);
        }}
      >
        <Info size={14} />
      </span>
    </Tooltip>
  );
}

export function Field({ label, htmlFor, help, children }: { label: string; htmlFor?: string; help?: string; children: ReactNode }) {
  return (
    <Flexbox gap={6} style={{ minWidth: 0 }}>
      <Flexbox horizontal align="center" gap={6}>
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
  return (
    <Select
      id={id}
      aria-label={label}
      disabled={disabled}
      placeholder={placeholder}
      showSearch={searchable}
      listHeight={320}
      style={{ width: "100%" }}
      value={value === "" ? EMPTY : value}
      onChange={(next) => onChange(next === EMPTY || next == null ? "" : String(next))}
      options={options.map((option) => ({ value: option.value || EMPTY, label: option.label, disabled: option.disabled }))}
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
              catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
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
        <Feedback inline error={error} />
      </Flexbox>
    </Modal>
  );
}

export const MODE_OPTIONS = [
  { value: "plan", label: "规划" }, { value: "ask", label: "询问" },
  { value: "auto", label: "自动" }, { value: "bypass", label: "全权" },
];
