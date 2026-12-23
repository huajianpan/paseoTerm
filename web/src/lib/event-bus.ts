// Lightweight in-page event bus for cross-page data refresh.
//
// Pages are kept alive (KeptPage in app.tsx), so a mutation on one page
// does not remount another page showing the same data. Mutation sites
// emit a typed event after a successful change; display sites subscribe
// and reload. `source` lets a component ignore its own emissions (it
// already reloads locally), avoiding duplicate fetches.
export type BusEvent =
  | "peers:changed"
  | "services:changed"
  | "preview-hash:changed"
  | "svc-settings:changed";

type Listener = (source?: string) => void;

const listeners = new Map<BusEvent, Set<Listener>>();

export function emitBus(event: BusEvent, source?: string) {
  for (const listener of listeners.get(event) ?? []) {
    try { listener(source); } catch { /* one bad subscriber must not break the rest */ }
  }
}

export function onBus(event: BusEvent, listener: Listener): () => void {
  let set = listeners.get(event);
  if (!set) { set = new Set(); listeners.set(event, set); }
  set.add(listener);
  return () => { set.delete(listener); };
}
