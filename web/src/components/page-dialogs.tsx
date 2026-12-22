import { Drawer as LobeDrawer, Modal as LobeModal } from "@lobehub/ui";
import type { ComponentProps } from "react";
import { usePageActive } from "@/hooks/use-page-active";

export function Drawer(props: ComponentProps<typeof LobeDrawer>) {
  return usePageActive() ? <LobeDrawer {...props} /> : null;
}

export function Modal(props: ComponentProps<typeof LobeModal>) {
  return usePageActive() ? <LobeModal {...props} /> : null;
}
