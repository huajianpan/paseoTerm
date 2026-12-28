import { Drawer as LobeDrawer, Modal as LobeModal } from "@lobehub/ui";
import { useEffect, useState, type ComponentProps } from "react";
import { usePageActive } from "@/hooks/use-page-active";

function useFullscreenSync() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const sync = () => setTick((count) => count + 1);
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);
}

export function Drawer(props: ComponentProps<typeof LobeDrawer>) {
  useFullscreenSync();
  return usePageActive() ? <LobeDrawer {...props} /> : null;
}

export function Modal(props: ComponentProps<typeof LobeModal>) {
  useFullscreenSync();
  return usePageActive() ? <LobeModal {...props} zIndex={props.zIndex ?? 13500} /> : null;
}
