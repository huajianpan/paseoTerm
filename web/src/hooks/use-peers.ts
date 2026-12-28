import { useCallback, useEffect, useRef, useState } from "react";
import { SESSION_EXPIRED } from "@/lib/api";
import { onBus } from "@/lib/event-bus";
import i18n from "@/lib/i18n";

export type PeerChannel = {
  kind?: string;
  enabled?: boolean;
  online?: boolean;
  lastSeen?: number;
  host?: string;
  port?: number;
  user?: string;
  auth?: string;
  fingerprint?: string;
  sandboxDir?: string;
  cwd?: string;
  provider?: string;
  home?: string;
  filesDir?: string;
  sep?: string;
  relay?: string;
  hostId?: string;
  accountKind?: string;
  accountMask?: string;
};

export type PeerChannels = {
  adapter?: PeerChannel;
  paseo?: PeerChannel;
  kettu?: PeerChannel;
  ssh?: PeerChannel;
  [name: string]: PeerChannel | undefined;
} | null;

export type Peer = {
  serverId: string;
  name: string;
  atName: string;
  online: boolean;
  groups?: string[];
  kind?: string;
  relay?: string;
  note?: string;
  lastSeen?: number;
  onlineWindowMs?: number;
  fsHome?: string;
  fsSep?: string;
  fsRoot?: string;
  sshHost?: string;
  sshUser?: string;
  tunnelSupported?: boolean | null;
  tunnelDaemonVersion?: string;
  tunnelProbedAt?: number;
  termCfg?: { shellMode: string; shellCmd?: string; startupCmds: string[] };
  agentEndpointId?: string;
  agentModel?: string;
  agentMode?: string;
  sessionLimit?: number;
  svcForward?: string;
  svcPublic?: string;
  session?: Role["session"];
  channels?: PeerChannels;
  cloud?: { kind: "paseo" | "kettu" | "ssh"; host?: string; user?: string; port?: number; auth?: string; fingerprint?: string; enabled: boolean; cwd?: string; provider?: string; filesDir?: string; sandboxDir?: string } | null;
};

export type Role = {
  sessionContextLimit?: number;
  session?: { tokensUsed: number; lastPromptTokens: number; limit: number; turns: number } | null;
};

type PeerState =
  | { status: "loading" }
  | { status: "unauthorized" }
  | { status: "ready"; peers: Peer[]; roles: Role[]; warning?: string }
  | { status: "error"; message: string };

const isPeer = (peer: unknown): peer is Peer =>
  !!peer && typeof peer === "object"
  && "serverId" in peer && typeof peer.serverId === "string"
  && "name" in peer && typeof peer.name === "string"
  && "atName" in peer && typeof peer.atName === "string"
  && "online" in peer && typeof peer.online === "boolean";

export function usePeers() {
  const [state, setState] = useState<PeerState>({ status: "loading" });
  const [revision, setRevision] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const lastSnapshot = useRef("");
  const refresh = useCallback(() => setRevision((previous) => previous + 1), []);

  useEffect(() => onBus("peers:changed", refresh), [refresh]);

  useEffect(() => {
    function expire() {
      pending.current?.abort();
      lastSnapshot.current = "";
      setState({ status: "unauthorized" });
    }
    window.addEventListener(SESSION_EXPIRED, expire);
    return () => window.removeEventListener(SESSION_EXPIRED, expire);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    pending.current = controller;

    async function load() {
      try {
        const response = await fetch("/api/peers", {
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal,
        });
        if (response.status === 401) {
          if (!controller.signal.aborted) {
            lastSnapshot.current = "";
            setState({ status: "unauthorized" });
          }
          return;
        }
        if (!response.ok) throw new Error(i18n.t("设备列表请求失败（HTTP {{status}}）", { status: response.status }));
        const data = await response.json().catch(() => null);
        if (!Array.isArray(data?.peers) || !data.peers.every(isPeer)) {
          throw new Error(i18n.t("无法读取设备列表，服务端返回了无效数据"));
        }
        if (!controller.signal.aborted) {
          // 全站统一：在在线设备排前面，离线排后面，组内按 @名排序；所有用到 peers 的列表/选择器自动生效
          const sorted = [...data.peers].sort((a, b) => Number(b.online) - Number(a.online) || a.atName.localeCompare(b.atName));
          const roles: Role[] = data.roles ?? [];
          const serialized = JSON.stringify({ peers: sorted, roles });
          setState((previous) => {
            if (previous.status === "ready" && !previous.warning && lastSnapshot.current === serialized) {
              return previous;
            }
            lastSnapshot.current = serialized;
            return { status: "ready", peers: sorted, roles };
          });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          const message = error instanceof Error && !(error instanceof TypeError)
            ? error.message
            : i18n.t("无法连接到设备接口");
          setState((previous) => {
            if (previous.status === "ready") {
              return previous.warning === message ? previous : { ...previous, warning: message };
            }
            lastSnapshot.current = "";
            return { status: "error", message };
          });
        }
      }
    }

    void load();
    return () => controller.abort();
  }, [revision]);

  return { state, refresh };
}
