import { useEffect, useState } from "react";

// 窄屏（手机）判定：聊天页在窄屏下启用紧凑布局，回收壳层浪费的空间。
export function useCompactScreen() {
  const [compact, setCompact] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 640px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 640px)");
    const update = () => setCompact(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return compact;
}
