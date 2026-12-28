import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import type { Peer, PeerChannel } from "@/hooks/use-peers";

// Online channel letters in priority order (Paseo > Kettu > SSH);
// "online"/"offline" are the adapter-only / nothing-online states.
export type PeerOnlineState = string;

// SSH-only = has an SSH channel but no enabled Paseo or Kettu channel
// (legacy adapter peers have no channels and count as Paseo-capable).
// SSH-only devices have no tunnel/forwarding channel, so service tunnel
// entries hide/disable for them; Kettu devices support core:forward.
export function isSshOnlyPeer(peer?: Pick<Peer, "kind" | "channels" | "cloud"> | null): boolean {
  if (!peer) return false;
  if (peer.channels?.paseo?.enabled) return false;
  if (peer.channels?.kettu?.enabled) return false;
  if (peer.channels?.ssh) return true;
  return peer.kind === "ssh" || peer.cloud?.kind === "ssh";
}

export function peerOnlineState(peer?: Pick<Peer, "online" | "channels"> | null, online?: boolean): PeerOnlineState {
  const channelOnline = (channel?: PeerChannel) => !!channel && channel.enabled !== false && !!channel.online;
  const letters = [
    channelOnline(peer?.channels?.paseo) ? "P" : "",
    channelOnline(peer?.channels?.kettu) ? "K" : "",
    channelOnline(peer?.channels?.ssh) ? "S" : "",
  ].join("");
  if (letters) return letters;
  return (typeof peer?.online === "boolean" ? peer.online : !!online) ? "online" : "offline";
}

// One status dot for every device surface: online cloud channels show
// their letters (P/K/S combinations) on green, adapter-only is a plain
// green dot, and offline is grey.
export function PeerOnlineDot({ peer, online, label: labelOverride, className, style }: {
  peer?: Pick<Peer, "online" | "channels"> | null;
  online?: boolean;
  label?: string;
  className?: string;
  style?: CSSProperties;
}) {
  const { t } = useTranslation();
  const state = peerOnlineState(peer, online);
  const names = { P: "Paseo", K: "Kettu", S: "SSH" } as const;
  const label = labelOverride || (
    state === "online" ? t("在线")
      : state === "offline" ? t("离线")
        : `${[...state].map((letter) => names[letter as keyof typeof names]).join(" + ")} ${t("在线")}`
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
      {state !== "online" && state !== "offline" ? state : null}
    </span>
  );
}
