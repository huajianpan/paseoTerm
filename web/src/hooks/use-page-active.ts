import { createContext, useContext, useEffect, useRef } from "react";

export const PageActiveContext = createContext(true);

export function usePageActive() {
  return useContext(PageActiveContext);
}

export function usePagePolling(reload: () => void, period: number, enabled = true) {
  const active = usePageActive();
  const wasActive = useRef(active);

  useEffect(() => {
    const resumed = active && !wasActive.current;
    wasActive.current = active;
    if (!active || !enabled) return;
    function refreshVisible() { if (!document.hidden) reload(); }
    if (resumed) refreshVisible();
    const interval = setInterval(refreshVisible, period);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [active, enabled, period, reload]);
}
