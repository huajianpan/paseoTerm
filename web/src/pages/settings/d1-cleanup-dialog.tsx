import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Checkbox, Flexbox, Text } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { ConfirmAction, HelpTip } from "@/components/form-tools";
import { Feedback } from "@/components/page-tools";
import { useAction, useResource } from "@/hooks/use-resource";
import { api } from "@/lib/api";

type Entry = { at: number; counts: Record<string, number>; failed: string[] };
type Overview = {
  items: { key: string; label: string; count: number | null }[];
  ranges: { key: string; label: string }[];
  countLimit: number;
  history: Entry[];
};

export function D1CleanupDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const { t, i18n } = useTranslation();
  const prefix = useId();
  const overview = useResource<Overview>("/api/d1/cleanup");
  const action = useAction();
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [ranges, setRanges] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState<Record<string, string>>();
  const [result, setResult] = useState<Entry>();
  const [history, setHistory] = useState<Entry[]>();
  const items = overview.data?.items ?? [];
  const number = new Intl.NumberFormat(i18n.language);
  const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: "short", timeStyle: "medium" });

  function summary(entry: Entry) {
    return items.filter(({ key }) => Object.hasOwn(entry.counts, key) || entry.failed.includes(key)).map(({ key, label }) => (
      `${t(label)} ${entry.failed.includes(key) ? t("清理失败") : t("删除 {{count}} 行", { count: number.format(entry.counts[key]) })}`
    )).join(" · ");
  }

  async function execute(selections: Record<string, string>, confirmAllMessages = false) {
    setResult(undefined);
    if (confirmAllMessages) {
      action.setError("");
      const response = await api<{ report: Entry; history: Entry[] }>("/api/d1/cleanup", "POST", { selections, confirmAllMessages: true });
      setResult(response.report);
      setHistory(response.history);
      overview.reload();
      onChanged();
      return;
    }
    await action.perform(async () => {
      const response = await api<{ report: Entry; history: Entry[] }>("/api/d1/cleanup", "POST", { selections, confirmAllMessages: false });
      setResult(response.report);
      setHistory(response.history);
      overview.reload();
      onChanged();
    });
  }

  function submit() {
    const selections = Object.fromEntries(items.filter(({ key }) => checked[key]).map(({ key }) => [key, ranges[key] ?? "month"]));
    if (selections.messages === "all") setConfirm(selections);
    else void execute(selections);
  }

  return (
    <>
      <Modal open={!confirm} title={(
        <Flexbox horizontal align="center" gap={6}>
          <span>{t("立即清理")}</span>
          <HelpTip label={t("立即清理")} help={t("每次清理一批记录，可再次执行。运行仍有完整工具输出时，选中工具输出后可一并清理。")} />
        </Flexbox>
      )} width="min(100vw - 2rem, 47rem)" footer={null} onCancel={() => { if (!action.busy) onClose(); }}>
        <Flexbox gap={12}>
          <Flexbox gap={10} style={{ maxHeight: "55dvh", overflowY: "auto" }}>
            {items.map(({ key, label, count }) => {
              const cap = overview.data?.countLimit ?? 0;
              const amount = count === null ? "" : number.format(Math.min(count, cap)) + (count > cap ? "+" : "");
              const visibleCount = count === null ? t("数量暂不可用") : key === "runs"
                ? t("{{amount}} 个终态运行", { amount }) : t("{{amount}} 行", { amount });
              const selectedRange = ranges[key] ?? "month";
              return (
                <Flexbox key={key} gap={6}>
                  <Flexbox horizontal align="center" gap={8}>
                    <Checkbox
                      id={`${prefix}-check-${key}`}
                      disabled={action.busy}
                      checked={checked[key] ?? false}
                      onChange={(next) => setChecked({ ...checked, [key]: next })}
                    />
                    <label htmlFor={`${prefix}-check-${key}`} style={{ cursor: action.busy ? "default" : "pointer", fontSize: 14 }}>
                      {t(label)} · <Text type="secondary" fontSize={13}>{visibleCount}</Text>
                    </label>
                  </Flexbox>
                  <Flexbox horizontal role="radiogroup" aria-label={t(label)} gap={6} style={{ flexWrap: "wrap", paddingInlineStart: 24 }}>
                    {overview.data?.ranges.map((range) => {
                      const activeRange = selectedRange === range.key;
                      return (
                        <Button
                          key={range.key}
                          htmlType="button"
                          role="radio"
                          aria-checked={activeRange}
                          size="small"
                          variant={activeRange ? "primary" : "outline"}
                          disabled={action.busy}
                          onClick={() => setRanges({ ...ranges, [key]: range.key })}
                        >
                          {t(range.label)}
                        </Button>
                      );
                    })}
                  </Flexbox>
                </Flexbox>
              );
            })}
          </Flexbox>
          {result && <Text fontSize={13} role="status">{summary(result)}</Text>}
          {overview.loading && <Text type="secondary" fontSize={13}>{t("正在读取记录…")}</Text>}
          <Feedback inline error={action.error || overview.error || undefined} />
          {!!(history ?? overview.data?.history)?.length && (
            <details>
              <summary>{t("最近清理记录")}</summary>
              <ul>{(history ?? overview.data?.history)?.map((entry, index) => (
                <li key={`${entry.at}-${index}`}>{date.format(entry.at)} · {summary(entry)}</li>
              ))}</ul>
            </details>
          )}
          <Flexbox horizontal justify="flex-end" gap={8}>
            <Button htmlType="button" variant="outline" disabled={action.busy} onClick={onClose}>{t("关闭")}</Button>
            <Button htmlType="button" variant="primary" danger loading={action.busy}
              disabled={action.busy || !items.some(({ key }) => checked[key])} onClick={submit}>{t("清理所选")}</Button>
          </Flexbox>
        </Flexbox>
      </Modal>
      {confirm && <ConfirmAction title={t("确认清理全部聊天历史")}
        description={t("这会永久移除本批符合条件的聊天消息。活动批次和等待审批的消息受保护。")}
        label={t("确认清理")}
        action={() => execute(confirm, true)} onClose={() => setConfirm(undefined)} />}
    </>
  );
}
