import { useEffect, useState } from "react";
import { ToastHost } from "@lobehub/ui";

// 全局 Toast 浮层：右上角堆叠、4 秒自动消失、可手动关。
// 全屏时把 portal 根节点切到全屏元素内，否则终端全屏里看不见提示。
export function MeshToastHost() {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const sync = () => setRoot(document.fullscreenElement as HTMLElement | null);
    sync();
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);
  return <ToastHost position="top-right" duration={4000} limit={5} root={root} />;
}
