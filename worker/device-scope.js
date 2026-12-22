import { DEFAULT_CONVERSATION_ID, isConversationId, parseDeviceScope } from "./conversations.js";
import { hostUsesDomainPool, normalizeDomain, parseServiceHost, resolveServiceHost } from "./dommap.js";

export const PEER_UNKNOWN = Object.freeze({ ok: false, error_kind: "peer_unknown", error: "找不到该设备，请使用名册里的 serverId 或 @名。" });
export const SCOPED_TOOL_DENIED = Object.freeze({ ok: false, error_kind: "scope_unavailable", error: "当前会话受设备范围限制，此工具或操作不可用。" });
export const HTTP_UNAVAILABLE = Object.freeze({ ok: false, error_kind: "transport", error: "HTTP 请求失败，请检查目标地址、重定向或网络。" });

export class DeviceScopeError extends Error {
  constructor(result = PEER_UNKNOWN) {
    super(result.error);
    this.result = result;
  }
}

export async function loadDeviceScope(env, conversationId = DEFAULT_CONVERSATION_ID) {
  try {
    if (isConversationId(conversationId)) {
      const result = await env.DB.prepare("SELECT device_scope FROM conversations WHERE id = ?").bind(conversationId).all();
      const row = result.results?.[0];
      if (row && Object.hasOwn(row, "device_scope")) {
        const ids = parseDeviceScope(row.device_scope);
        return ids === null ? null : new Set(ids);
      }
    }
  } catch {}
  throw new DeviceScopeError();
}

export function peerInScope(scope, peer) {
  return !!peer?.serverId && (scope === null || scope.has(peer.serverId));
}

export function assertPeerInScope(scope, peer) {
  if (!peerInScope(scope, peer)) throw new DeviceScopeError();
  return peer;
}

export function resolveDevicePeer(peers, ref) {
  const raw = typeof ref === "string" ? ref.trim() : "";
  if (!raw) return null;
  const name = raw.replace(/^@/, "");
  const folded = name.toLowerCase();
  return peers.find((peer) => peer.serverId === raw || peer.serverId === name)
    || peers.find((peer) => peer.atName === name)
    || peers.find((peer) => peer.atName?.toLowerCase() === folded)
    || peers.find((peer) => peer.name?.toLowerCase() === folded) || null;
}

export async function outsideDeviceAddresses(env, scope) {
  const result = await env.DB.prepare(`SELECT peers.server_id, peers.at_name, peers.name, peers.ssh_host, ssh_cloud_peers.host AS cloud_host
    FROM peers LEFT JOIN ssh_cloud_peers ON ssh_cloud_peers.id = peers.server_id`).all();
  return (result.results || []).filter((row) => !scope.has(row.server_id)).map((row) => ({
    serverId: row.server_id, atName: row.at_name, name: row.name,
    hosts: [row.ssh_host, row.cloud_host].map(canonicalHost).filter(Boolean),
  }));
}

function canonicalHost(value) {
  const host = String(value || "").trim().replace(/\.+$/, "");
  if (!host || /[\s/@?#\\]/.test(host)) return "";
  try {
    const input = !host.startsWith("[") && (host.match(/:/g) || []).length > 1 ? `[${host}]` : host;
    const canonical = new URL(`http://${input}`).hostname.toLowerCase().replace(/\.+$/, "");
    const mapped = /^\[::ffff:(?:([a-f\d]{1,4}):)?([a-f\d]{1,4})\]$/.exec(canonical);
    if (!mapped) return canonical;
    const high = parseInt(mapped[1] || "0", 16);
    const low = parseInt(mapped[2], 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  } catch { return ""; }
}

function isReservedHost(host) {
  if (!host || !host.includes(".") && !host.startsWith("[") || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host)) return true;
  if (host.startsWith("[")) {
    const [firstText, secondText] = host.slice(1).split(":", 2);
    const first = parseInt(firstText, 16);
    const second = parseInt(secondText || "0", 16);
    return !(first >= 0x2000 && first <= 0x3fff) || first === 0x3fff || host.startsWith("[2002:")
      || first === 0x2001 && (second <= 0x1ff || second === 0xdb8);
  }
  if (!/^\d+(?:\.\d+){3}$/.test(host)) return false;
  const [first, second, third] = host.split(".").map(Number);
  return first === 0 || first === 10 || first === 127 || first >= 224
    || first === 100 && second >= 64 && second <= 127
    || first === 169 && second === 254 || first === 172 && second >= 16 && second <= 31
    || first === 192 && (second === 168 || second === 0 && (third === 0 || third === 2) || second === 88 && third === 99)
    || first === 198 && (second === 18 || second === 19 || second === 51 && third === 100)
    || first === 203 && second === 0 && third === 113;
}

function servicePeer(path) {
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch {}
  return /^\/svc\/([^/]+)\/\d+(?:\/|$)/i.exec(decoded)?.[1];
}

export async function assertScopedHttpUrl(env, scope, url, headers, workerOrigin, svcSettings = null) {
  if (scope === null) return;
  const host = canonicalHost(url.hostname);
  const origins = [env.WORKER_ORIGIN, workerOrigin].flatMap((origin) => {
    try { return [canonicalHost(new URL(origin).hostname)]; } catch { return []; }
  });
  if (svcSettings?.platformDomain) origins.push(normalizeDomain(svcSettings.platformDomain));
  const blockedOrigins = origins.filter(Boolean);
  if (headers.has("host") || !blockedOrigins.length || blockedOrigins.includes(host) || isReservedHost(host)) {
    throw new DeviceScopeError(HTTP_UNAVAILABLE);
  }
  const serviceHost = parseServiceHost(host, svcSettings?.serviceDomains);
  if (serviceHost) {
    const [peers, services] = await Promise.all([
      env.DB.prepare("SELECT server_id, name, at_name, kind FROM peers ORDER BY server_id").all(),
      env.DB.prepare("SELECT peer_id, name, port, allowed_domains FROM peer_services ORDER BY peer_id, name").all(),
    ]);
    const resolution = resolveServiceHost(peers.results || [], services.results || [], serviceHost);
    if (resolution.status === 200 && scope.has(resolution.peerId)) return;
    throw new DeviceScopeError(HTTP_UNAVAILABLE);
  }
  // A host under a configured service domain is part of the service
  // surface even when it does not parse as <slug>-<port>. Scoped tools
  // fail closed instead of reaching unrelated wildcard hosts.
  if (hostUsesDomainPool(host, svcSettings?.serviceDomains)) {
    throw new DeviceScopeError(HTTP_UNAVAILABLE);
  }
  const outside = await outsideDeviceAddresses(env, scope);
  if (outside.some((peer) => peer.hosts.includes(host)) || resolveDevicePeer(outside, servicePeer(url.pathname))) {
    throw new DeviceScopeError(HTTP_UNAVAILABLE);
  }
}

export async function assertScopedCommand(env, scope, command) {
  if (scope === null) return;
  const outside = await outsideDeviceAddresses(env, scope);
  const text = String(command || "");
  const words = new Set(text.toLowerCase().match(/[\w-]+/g) || []);
  const mentions = new Set(Array.from(text.matchAll(/@([\w:-]+)/g), (match) => match[1].toLowerCase()));
  const hosts = new Set((text.match(/\[[\da-fA-F:.]+\]|[\w.%:-]+/g) || []).map(canonicalHost));
  const services = Array.from(text.matchAll(/\/svc\/[^/\s]+\/\d+/gi), (match) => servicePeer(match[0]));
  if (outside.some((peer) => words.has(peer.serverId.toLowerCase()) || mentions.has(peer.atName?.toLowerCase())
    || peer.hosts.some((host) => hosts.has(host))) || services.some((ref) => resolveDevicePeer(outside, ref))) {
    throw new DeviceScopeError();
  }
}
