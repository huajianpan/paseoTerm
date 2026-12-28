import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Flexbox, Input, Text } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { Monitor } from "lucide-react";
import { Choice } from "@/components/form-tools";
import { Pager } from "@/components/page-tools";
import { PeerOnlineDot } from "@/components/peer-online-dot";
import type { Peer } from "@/hooks/use-peers";

// 设备选项的统一展示：图标 + 名称 + @名 + 右侧通道状态点（与侧栏设备列表一致）。
export function PeerLabel({ peer }: { peer: Peer }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0, width: "100%" }}>
      <Monitor size={15} style={{ flexShrink: 0, opacity: 0.55 }} aria-hidden="true" />
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 13 }}>
        <span style={{ fontWeight: 500 }}>{peer.name}</span>
        {peer.name !== peer.atName && <span style={{ color: "var(--lobe-color-text-secondary)", fontSize: 12 }}> @{peer.atName}</span>}
      </span>
      <span style={{ marginLeft: "auto", flexShrink: 0, display: "inline-flex" }}>
        <PeerOnlineDot peer={peer} />
      </span>
    </span>
  );
}

export function DevicePicker({ peers, value, onChange, label, placeholder }: {
  peers: Peer[]; value: string; onChange: (id: string) => void; label?: string; placeholder?: string;
}) {
  const { t } = useTranslation();
  const labelText = label ?? t("设备");
  const placeholderText = placeholder ?? t("选择设备");
  const [dialog, setDialog] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const openDialog = () => { setSearch(""); setPage(0); setDialog(true); };
  const closeDialog = () => { setDialog(false); setSearch(""); setPage(0); };
  const caption = (peer: Peer) => `${peer.name} · @${peer.atName} · ${peer.online ? t("在线") : t("离线")}`;
  if (peers.length <= 40) return <Choice label={labelText} value={value} onChange={onChange} placeholder={placeholderText} disabled={!peers.length}
    options={peers.map((peer) => ({ value: peer.serverId, label: <PeerLabel peer={peer} /> }))} />;
  const selected = peers.find((peer) => peer.serverId === value);
  const filtered = peers.filter((peer) => caption(peer).toLowerCase().includes(search.trim().toLowerCase()));
  const displayed = Math.min(page, Math.max(0, Math.ceil(filtered.length / 15) - 1));
  return (
    <>
      <Button htmlType="button" variant="outline" aria-label={labelText} style={{ width: "100%", justifyContent: "flex-start" }} onClick={openDialog}>{selected ? <PeerLabel peer={selected} /> : placeholderText}</Button>
      <Modal open={dialog} onCancel={closeDialog} title={placeholderText} footer={null}>
        <Flexbox gap={12}>
          <Input
            aria-label={t("筛选设备")}
            placeholder={t("按设备名称或 @名筛选。")}
            value={search}
            onChange={(event) => { setSearch(event.target.value); setPage(0); }}
          />
          {filtered.length ? (
            <Flexbox gap={4}>
              {filtered.slice(displayed * 15, (displayed + 1) * 15).map((peer) => (
                <Button key={peer.serverId} htmlType="button" variant={peer.serverId === value ? "secondary" : "ghost"} style={{ width: "100%", justifyContent: "flex-start" }} onClick={() => { onChange(peer.serverId); closeDialog(); }}><PeerLabel peer={peer} /></Button>
              ))}
            </Flexbox>
          ) : (
            <Text type="secondary" fontSize={13}>{t("没有匹配的设备")}</Text>
          )}
          <Pager page={displayed} count={filtered.length} size={15} onPage={setPage} />
        </Flexbox>
      </Modal>
    </>
  );
}
