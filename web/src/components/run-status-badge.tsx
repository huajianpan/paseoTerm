import { Tag } from "@lobehub/ui";
import { runState } from "@/lib/runs";

const tagColors: Record<string, string> = {
  waiting: "gold",
  active: "blue",
  success: "green",
  failure: "red",
  neutral: "default",
  timeout: "orange",
};

export function RunStatusBadge({ status, label }: { status: string; label?: string }) {
  const state = runState(status);
  return (
    <Tag color={tagColors[state.variant] ?? "default"} data-run-status={status} style={{ maxWidth: "100%", overflowWrap: "anywhere", whiteSpace: "normal" }}>
      {label ?? state.label}
    </Tag>
  );
}
