import { Flexbox } from "@lobehub/ui";
import type { Peer } from "@/hooks/use-peers";
import { DevicePanel } from "@/pages/settings/device-panel";

// 设备管理从设置页移入侧边抽屉上方菜单（用户 2026-12-03 定规），内容与原设置-设备页签完全一致
export default function DevicesPage({ peers, refresh }: { peers: Peer[]; refresh: () => void }) {
  return (
    <Flexbox className="mesh-page-pad">
      <DevicePanel peers={peers} refresh={refresh} />
    </Flexbox>
  );
}
