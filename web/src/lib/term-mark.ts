const KEY = "paseoterm.termMark.v1";
const PALETTE = ["#1677ff", "#52c41a", "#fa8c16", "#eb2f96", "#722ed1", "#13c2c2", "#f5222d", "#a0d911", "#2f54eb", "#faad14"];

// Numbers are display-only and recycled: only currently-open terminals
// hold a number, new ones take the smallest free slot. Identity for
// the agent is always sessionId, never this number.
export function termMark(sessionId: string, activeIds?: string[]): { n: number; color: string } {
  let store: Record<string, number> = {};
  try { store = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch {}
  if (activeIds?.length) {
    const keep = new Set(activeIds);
    for (const id of Object.keys(store)) if (!keep.has(id)) delete store[id];
  }
  if (!store[sessionId]) {
    const used = new Set(Object.values(store));
    let n = 1;
    while (used.has(n)) n++;
    store[sessionId] = n;
  }
  try { localStorage.setItem(KEY, JSON.stringify(store)); } catch {}
  const n = store[sessionId];
  return { n, color: PALETTE[(n - 1) % PALETTE.length] };
}
