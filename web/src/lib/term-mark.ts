const PALETTE = ["#1677ff", "#52c41a", "#fa8c16", "#eb2f96", "#722ed1", "#13c2c2", "#f5222d", "#a0d911", "#2f54eb", "#faad14"];

// The number is assigned by the server once per terminal session and
// stays stable for its whole life, so the terminal tabs and the chat
// "add connected terminals" picker show the same number/color in the
// same order in every browser. mark 0 = not assigned yet (just opened
// locally, server confirmation pending).
export function termMark(mark?: number): { n: number; color: string } {
  const n = typeof mark === "number" && mark > 0 ? mark : 0;
  return { n, color: n ? PALETTE[(n - 1) % PALETTE.length] : "#8c8c8c" };
}

// Canonical session order shared by tabs and picker: server mark
// ascending, unmarked last by creation time.
export function compareTermMark(
  a: { mark?: number; createdAt?: number; sid?: string; sessionId?: string },
  b: { mark?: number; createdAt?: number; sid?: string; sessionId?: string },
): number {
  return (a.mark || Number.MAX_SAFE_INTEGER) - (b.mark || Number.MAX_SAFE_INTEGER)
    || (a.createdAt || 0) - (b.createdAt || 0)
    || String(a.sid || a.sessionId || "").localeCompare(String(b.sid || b.sessionId || ""));
}
