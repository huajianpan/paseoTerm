import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import type { Peer, PeerChannel } from "@/hooks/use-peers";

export type PeerOnlineState = "both" | "paseo" | "ssh" | "online" | "offline";

// SSH-only = has an SSH channel but no enabled Paseo channel (legacy
// adapter peers have no channels and count as Paseo-capable). Paseo-only
// features (service tunnel entries, preview hash) hide/disable for these.
export function isSshOnlyPeer(peer?: Pick<Peer, "kind" | "channels" | "cloud"> | null): boolean {
  if (!peer) return false;
  if (peer.channels?.paseo?.enabled) return false;
  if (peer.channels?.ssh) return true;
  return peer.kind === "ssh" || peer.cloud?.kind === "ssh";
}

export function peerOnlineState(peer?: Pick<Peer, "online" | "channels"> | null, online?: boolean): PeerOnlineState {
  const channelOnline = (channel?: PeerChannel) => !!channel && channel.enabled !== false && !!channel.online;
  const paseo = channelOnline(peer?.channels?.paseo);
  const ssh = channelOnline(peer?.channels?.ssh);
  if (paseo && ssh) return "both";
  if (paseo) return "paseo";
  if (ssh) return "ssh";
  return (typeof peer?.online === "boolean" ? peer.online : !!online) ? "online" : "offline";
}

// One status dot for every device surface: dual-channel online is a plain
// green dot, one-channel online is green P/S, adapter-only is plain green,
// and offline is grey.
export function PeerOnlineDot({ peer, online, label: labelOverride, className, style }: {
  peer?: Pick<Peer, "online" | "channels"> | null;
  online?: boolean;
  label?: string;
  className?: string;
  style?: CSSProperties;
}) {
  const { t } = useTranslation();
  const state = peerOnlineState(peer, online);
  const label = labelOverride || (
    state === "both" ? t("Paseo + SSH 在线")
      : state === "paseo" ? t("Paseo 在线")
        : state === "ssh" ? t("SSH 在线")
          : state === "online" ? t("在线")
            : t("离线")
  );
  return (
    <span
      className={className ? `peer-online-dot ${className}` : "peer-online-dot"}
      data-state={state}
      data-online={state !== "offline"}
      role="img"
      aria-label={label}
      title={label}
      style={style}
    >
      {state === "paseo" ? "P" : state === "ssh" ? "S" : null}
    </span>
  );
}
