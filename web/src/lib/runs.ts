import i18n from "@/lib/i18n";

export type Run = {
  id: string;
  taskId: string;
  peerId: string;
  peerAt: string;
  batchId: string;
  conversationId: string;
  model: string;
  mode: string;
  instruction: string;
  status: string;
  stepNo: number;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  lastPromptTokens: number;
  tokensIncomplete: boolean;
  budgetTokens: number;
  maxSteps: number;
  pendingApproval: { approvalId: string; summary: string } | null;
  pendingXcopy: { done: number; total: number; srcAbs: string } | null;
  lastError: string;
  finalText: string;
  created: number;
  updated: number;
  elapsedMs: number;
  lastProgressAt: number;
  currentStepSummary: string;
  lastProgressSummary: string;
  heartbeatAt: number;
  channelAlive: boolean;
  executorAlive: boolean;
  channelState: string;
  stalled: boolean;
};

export const LIVE_RUNS = ["queued", "running", "awaiting_approval", "awaiting_delegate", "awaiting_xcopy"];

export function runTokenUsage(run: Run) {
  const format = (number = 0) => number.toLocaleString(i18n.language);
  const usage = i18n.t("累计输入 {{input}} / 输出 {{output}} token · 缓存 {{cached}}", {
    input: format(run.tokensIn), output: format(run.tokensOut), cached: format(run.tokensCached),
  });
  return run.tokensIncomplete ? `${usage} · ${i18n.t("含估算")}` : usage;
}

const runStates = {
  queued: { label: "排队中", variant: "waiting" },
  running: { label: "运行中", variant: "active" },
  dispatched: { label: "已派发", variant: "active" },
  awaiting_approval: { label: "待审批", variant: "waiting" },
  awaiting_delegate: { label: "等待委派", variant: "waiting" },
  awaiting_xcopy: { label: "跨机复制中", variant: "active" },
  done: { label: "已完成", variant: "success" },
  success: { label: "已完成", variant: "success" },
  failed: { label: "失败", variant: "failure" },
  error: { label: "失败", variant: "failure" },
  cancelled: { label: "已取消", variant: "neutral" },
  timeout: { label: "超时", variant: "timeout" },
  skipped: { label: "已跳过", variant: "neutral" },
  skipped_offline: { label: "离线跳过", variant: "neutral" },
  stopped: { label: "已停止", variant: "neutral" },
} as const;

// 兼容旧引用：静态中文表。新代码请用 runState()（按当前语言实时取词）。
export const runStatus: Record<string, string> = Object.fromEntries(
  Object.entries(runStates).map(([status, { label }]) => [status, label]),
);

// 列表/卡片标题用纯文本：取首个非空行并剥离 Markdown 标记，避免露出 ** 等原始符号。
export function plainTitle(text?: string): string {
  if (!text) return "";
  const line = text.split("\n").map((part) => part.trim()).find(Boolean) ?? "";
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^#{1,6}\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function runState(status: string) {
  if (!Object.hasOwn(runStates, status)) return { label: status, variant: "neutral" } as const;
  const state = runStates[status as keyof typeof runStates];
  return { label: i18n.t(state.label), variant: state.variant };
}

const runModes: Record<string, string> = {
  plan: "规划",
  ask: "询问",
  auto: "自动",
  bypass: "全权",
};

export function runModeLabel(mode?: string) {
  if (!mode) return "";
  return Object.hasOwn(runModes, mode) ? i18n.t(runModes[mode]) : mode;
}

export function elapsed(value = 0) {
  const seconds = Math.max(0, Math.floor(value / 1000));
  return seconds >= 60 ? i18n.t("{{m}} 分 {{s}} 秒", { m: Math.floor(seconds / 60), s: seconds % 60 }) : i18n.t("{{s}} 秒", { s: seconds });
}

export function liveElapsed(run: Pick<Run, "status" | "created" | "updated" | "elapsedMs">, nowTs: number) {
  if (LIVE_RUNS.includes(run.status) && run.created > 0) {
    return Math.max(run.elapsedMs || 0, nowTs - run.created);
  }
  if (run.created > 0 && run.updated >= run.created) {
    const duration = run.updated - run.created;
    return run.elapsedMs > 0 ? Math.min(run.elapsedMs, duration) : duration;
  }
  return run.elapsedMs || 0;
}

export function runHeartbeat(run: Run) {
  if (!run.heartbeatAt) return i18n.t("等待心跳");
  const alive = run.executorAlive && Date.now() - run.heartbeatAt <= 240000;
  const channel = ({ connected: "通道在线", disconnected: "通道已断", recently_reachable: "SSH 近期可达", connecting: "通道重连中", checking: "SSH 探测中" } as Record<string, string>)[run.channelState];
  return `${i18n.t(alive ? "执行器心跳正常" : "执行器心跳中断")} · ${channel ? i18n.t(channel) : i18n.t(run.channelAlive ? "通道在线" : "通道状态未知")}`;
}
