import { useCallback, useEffect, useId, useRef } from "react";
import { usePageActive } from "@/hooks/use-page-active";
import { emitBus, onBus, type BusEvent } from "@/lib/event-bus";

// Subscribe to bus events and run `reload` when one fires from another
// component. When the page is inactive (kept alive in background), mark
// dirty and reload once the page becomes active again. Returns a memoized
// `emit` bound to this component instance so its own emissions do not
// trigger its own reload.
export function useBusRefresh(events: BusEvent[], reload: () => void) {
  const source = useId();
  const active = usePageActive();
  const activeRef = useRef(active);
  activeRef.current = active;
  const dirtyRef = useRef(false);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const key = events.join(",");

  useEffect(() => {
    if (active && dirtyRef.current) {
      dirtyRef.current = false;
      reloadRef.current();
    }
  }, [active]);

  useEffect(() => {
    if (!key) return;
    const offs = (key.split(",") as BusEvent[]).map((event) =>
      onBus(event, (from) => {
        if (from === source) return;
        if (activeRef.current) reloadRef.current();
        else dirtyRef.current = true;
      }));
    return () => { for (const off of offs) off(); };
  }, [key, source]);

  return useCallback((event: BusEvent) => emitBus(event, source), [source]);
}
