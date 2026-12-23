import { useEffect, useId, useRef } from "react";
import { emitBus, onBus, type BusEvent } from "@/lib/event-bus";

// Subscribe to bus events and run `reload` when one fires from another
// component. Returns an `emit` bound to this component instance so its
// own emissions do not trigger its own reload.
export function useBusRefresh(events: BusEvent[], reload: () => void) {
  const source = useId();
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const key = events.join(",");
  useEffect(() => {
    const offs = (key.split(",") as BusEvent[]).map((event) =>
      onBus(event, (from) => { if (from !== source) reloadRef.current(); }));
    return () => { for (const off of offs) off(); };
  }, [key, source]);
  return (event: BusEvent) => emitBus(event, source);
}
