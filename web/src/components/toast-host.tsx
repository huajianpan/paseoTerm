import { useEffect, useState } from "react";
import { ToastHost } from "@lobehub/ui";

// 全局 Toast 浮层：右上角堆叠、4 秒自动消失、可手动关。
// 非全屏时挂到 z-index: 20000 的零尺寸固定容器，保证位于 CSS 全屏终端（9000）、
// 抽屉（12000）、弹窗（13500–16000）与代码全屏（18000）之上；
// 原生全屏时切到 fullscreenElement 内，否则全屏下看不见提示。
export function MeshToastHost() {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [fullscreenRoot, setFullscreenRoot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const sync = () => setFullscreenRoot(document.fullscreenElement as HTMLElement | null);
    sync();
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);
  return (
    <>
      <div
        ref={setHost}
        className="mesh-toast-portal-root"
        style={{ position: "fixed", top: 0, left: 0, width: 0, height: 0, zIndex: 20000 }}
      />
      <ToastHost position="top-right" duration={4000} limit={5} root={fullscreenRoot ?? host} />
    </>
  );
}
