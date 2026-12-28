import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { ArrowUpRight, Copy, Globe, Hash, LoaderCircle, MoreHorizontal, Network, Pencil, Route, Sparkles, Trash2 } from "lucide-react";
import { ActionIcon, Block, Button, DropdownMenu, Flexbox, Input, Select, Tabs, Tag, Text, Tooltip } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { StaleHashDialog, type CleanedHash } from "@/components/stale-hash-dialog";
import { DevicePicker } from "@/components/device-picker";
import { isSshOnlyPeer } from "@/components/peer-online-dot";
import { Choice, ConfirmAction, Field, HelpTip } from "@/components/form-tools";
import { Feedback, PageHeading, Pager, timestamp } from "@/components/page-tools";
import type { Peer } from "@/hooks/use-peers";
import { useAction, useResource } from "@/hooks/use-resource";
import { useCompactScreen } from "@/hooks/use-compact";
import { usePageActive } from "@/hooks/use-page-active";
import { useBusRefresh } from "@/hooks/use-bus-refresh";
import { api, errorMessage } from "@/lib/api";
import { uiMessage } from "@/lib/message";

const PREVIEW_HASH_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

type Service = { id?: string; previewHashMappingId?: string | null; previewHash?: string | null; name: string; port: number; path: string; created: number; isPublic: boolean | number; visibility?: string; visibilitySource?: string; allowedDomains?: string[] | null; subdomainLinks?: string[]; previewLinks?: string[] };
type Candidate = { port: number; proto: string; process: string; kind?: string; detail?: string; firstSeen: number; lastSeen: number; registered: boolean; subdomainLinks?: string[]; previewLinks?: string[] };
type Capability = { tunnelSupported?: boolean | null; tunnelDaemonVersion?: string; tunnelProbedAt?: number };
type ProbeResult = Capability & { candidates?: Candidate[]; autoRegistered?: number; probeError?: string; forwardResolved?: boolean };
type ServiceList = Capability & {
  services: Service[]; candidates?: Candidate[];
  svcPeer?: { forward: string; public: string };
  svcSettings?: { autoForward: boolean; autoPublic: boolean; serviceDomains: string[]; platformDomain: string };
  previewHashAuto?: { enabled: boolean; leaseDays: number; cfConfigured: boolean };
};

const VISIBILITY_SOURCE_LABELS: Record<string, string> = { service: "服务设置", peer: "设备设置", global: "全局默认" };

function servicePath(peer: Peer, name?: string) {
  return `/api/peers/${encodeURIComponent(peer.serverId)}/services${name ? `?${new URLSearchParams({ name })}` : ""}`;
}

function vncPort(peer: Peer, service: Service) {
  try {
    const target = new URL(service.path, location.origin);
    const parts = (target.searchParams.get("path") ?? "").split("/");
    if (target.pathname !== "/vnc.html" || target.searchParams.get("autoconnect") !== "true" || parts.length !== 4 || parts[0] !== "svc" || decodeURIComponent(parts[1]) !== peer.serverId || parts[3] !== "websockify") return 0;
    const port = Number(parts[2]);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0;
  } catch { return 0; }
}

export function serviceUrl(peer: Peer, item: { port: number; path: string; name?: string; created?: number; isPublic?: boolean | number }) {
  // SSH-only devices forward by direct fetch to host:port in the
  // Worker, so the path entry is the same /svc route as Paseo/Kettu peers.
  return `/svc/${encodeURIComponent(peer.serverId)}/${item.port}${item.path}`;
}

// SSH devices also get a direct host:port entry (the service port
// must be publicly reachable); Paseo/Kettu-only devices have no public
// host to link to. Protocol follows the probed candidate kind.
export function directUrl(peer: Peer, port: number, path: string, kind?: string) {
  if (!peer.channels?.ssh && peer.kind !== "ssh" && peer.cloud?.kind !== "ssh") return "";
  const host = (peer.channels?.ssh?.host || peer.sshHost || (peer.cloud?.kind === "ssh" ? peer.cloud.host : "") || "").trim();
  if (!host) return "";
  const authority = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${kind === "https" ? "https" : "http"}://${authority}:${port}${path || "/"}`;
}

// One primary action per row. Hovering or clicking 打开 only opens
// the entry picker (path / subdomain / preview hash / auto-allocate);
// unconfigured kinds are greyed out. Navigation happens solely from
// picking an entry inside the popup — the button itself never jumps
// (user ruling; mobile tap likewise just opens the popup). The ⋯
// menu (hover or click) copies the same links, then edit/delete.
type AutoAllocateResult = { url: string; hash: string; allocated: boolean };
function ServiceActions({ href, links, previewLinks = [], directLink = "", disabled, disabledTitle, onEdit, onDelete, onAutoAllocate, onFallbackLink, autoState }: {
  href: string; links: string[]; previewLinks?: string[]; directLink?: string; disabled?: boolean; disabledTitle?: string;
  onEdit?: () => void; onDelete?: () => void;
  onAutoAllocate?: () => Promise<AutoAllocateResult>;
  onFallbackLink?: (link: { url: string; reason: "popup" | "copy" }) => void;
  autoState?: { enabled: boolean; cfConfigured: boolean };
}) {
  const { t } = useTranslation();
  const compact = useCompactScreen();
  const pathLink = href ? new URL(href, location.origin).href : "";
  const subdomainLink = links[0] ?? "";
  const hashLink = previewLinks[0] ?? "";
  const primary = subdomainLink || href;
  const [allocating, setAllocating] = useState<"" | "open" | "copy">("");
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const flashCopied = () => {
    setCopied(true);
    window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 2500);
  };
  const copy = (value: string) => {
    if (!value) return;
    if (!navigator.clipboard?.writeText) {
      onFallbackLink?.({ url: value, reason: "copy" });
      return;
    }
    void navigator.clipboard.writeText(value)
      .then(() => flashCopied())
      .catch(() => onFallbackLink?.({ url: value, reason: "copy" }));
  };
  const open = (value: string) => {
    if (!value) return;
    const opened = window.open(value, "_blank", "noopener,noreferrer");
    if (!opened) onFallbackLink?.({ url: value, reason: "popup" });
  };
  // Auto-allocate: existing enabled hash is reused as-is; otherwise
  // the server picks an unbound deployment hash. Greyed out when no
  // CF token / master switch off (unless an existing hash can serve).
  const autoBlocked = !hashLink && (!autoState?.enabled || !autoState?.cfConfigured);
  const autoLabel = (base: string) => !hashLink && autoState && !autoState.cfConfigured
    ? `${base}（${t("未配置 Token")}）`
    : !hashLink && autoState && !autoState.enabled
      ? `${base}（${t("总开关未开启")}）` : base;
  const [openMenu, setOpenMenu] = useState(false);
  const [moreMenu, setMoreMenu] = useState(false);
  const allocatingRef = useRef(false);
  const autoOpen = () => {
    if (!onAutoAllocate || allocating) return;
    if (hashLink) { setOpenMenu(false); open(hashLink); return; }
    allocatingRef.current = true; setAllocating("open"); setOpenMenu(true);
    void onAutoAllocate()
      .then((result) => {
        if (!result.url) throw new Error(t("自动分配未返回链接"));
        const opened = window.open(result.url, "_blank", "noopener,noreferrer");
        if (!opened) onFallbackLink?.({ url: result.url, reason: "popup" });
      })
      .catch(() => {})
      .finally(() => { allocatingRef.current = false; setAllocating(""); setOpenMenu(false); });
  };
  const autoCopy = () => {
    if (!onAutoAllocate || allocating) return;
    if (hashLink) {
      setMoreMenu(false);
      copy(hashLink);
      return;
    }
    allocatingRef.current = true; setAllocating("copy"); setMoreMenu(true);
    void onAutoAllocate()
      .then(async (result) => {
        if (!result.url) throw new Error(t("自动分配未返回链接"));
        if (!navigator.clipboard?.writeText) {
          onFallbackLink?.({ url: result.url, reason: "copy" });
          return;
        }
        try {
          await navigator.clipboard.writeText(result.url);
          flashCopied();
        } catch {
          onFallbackLink?.({ url: result.url, reason: "copy" });
        }
      })
      .catch(() => {})
      .finally(() => { allocatingRef.current = false; setAllocating(""); setMoreMenu(false); });
  };
  const loadingIcon = <LoaderCircle size={14} style={{ animation: "spin 1s linear infinite" }} />;
  const menuTrigger = compact ? "click" : "both";
  const openItems = [
    ...(directLink ? [{ key: "open-direct", label: t("IP:端口直连链接"), icon: <Network size={14} />, disabled: !!allocating, onClick: () => open(directLink) }] : []),
    { key: "open-path", label: t("路径链接"), icon: <Route size={14} />, disabled: !href || !!allocating, onClick: () => open(href) },
    { key: "open-subdomain", label: t("子域链接"), icon: <Globe size={14} />, disabled: !subdomainLink || !!allocating, onClick: () => open(subdomainLink) },
    { key: "open-hash", label: t("hash 链接"), icon: <Hash size={14} />, disabled: !hashLink || !!allocating, onClick: () => open(hashLink) },
    ...(onAutoAllocate ? [{ key: "open-auto", label: allocating === "open" ? t("正在自动分配 hash…") : autoLabel(t("自动分配链接")), icon: allocating === "open" ? loadingIcon : <Sparkles size={14} />, disabled: autoBlocked || !!allocating, closeOnClick: false, onClick: autoOpen }] : []),
  ];
  const items = [
    ...(directLink ? [{ key: "copy-direct", label: t("复制 IP:端口直连链接"), icon: <Copy size={14} />, disabled: !!allocating, onClick: () => copy(directLink) }] : []),
    { key: "copy-path", label: t("复制路径链接"), icon: <Copy size={14} />, disabled: !pathLink || !!allocating, onClick: () => copy(pathLink) },
    { key: "copy-subdomain", label: t("复制子域链接"), icon: <Copy size={14} />, disabled: !subdomainLink || !!allocating, onClick: () => copy(subdomainLink) },
    { key: "copy-hash", label: t("复制 hash 链接"), icon: <Copy size={14} />, disabled: !hashLink || !!allocating, onClick: () => copy(hashLink) },
    ...(onAutoAllocate ? [{ key: "copy-auto", label: allocating === "copy" ? t("正在自动分配 hash…") : autoLabel(t("复制自动分配链接")), icon: allocating === "copy" ? loadingIcon : <Sparkles size={14} />, disabled: autoBlocked || !!allocating, closeOnClick: false, onClick: autoCopy }] : []),
    ...(onEdit || onDelete ? [{ type: "divider" as const, key: "divider" }] : []),
    ...(onEdit ? [{ key: "edit", label: t("编辑"), icon: <Pencil size={14} />, disabled: !!allocating, onClick: onEdit }] : []),
    ...(onDelete ? [{ key: "delete", label: t("删除"), icon: <Trash2 size={14} />, danger: true, disabled: !!allocating, onClick: onDelete }] : []),
  ];
  const openDisabled = disabled || !primary;
  return (
    <Flexbox horizontal align="center" gap={4} style={{ flexShrink: 0 }}>
      {openDisabled ? (
        <Tooltip title={disabledTitle || t("当前不可打开")}>
          <span style={{ display: "inline-flex" }}>
            <Button
              htmlType="button" variant="primary" size="small" icon={<ArrowUpRight size={14} />}
              disabled aria-label={disabledTitle ? `${t("打开")}（${disabledTitle}）` : t("打开")}
            >
              {t("打开")}
            </Button>
          </span>
        </Tooltip>
      ) : (
        <DropdownMenu placement="bottomRight" trigger={menuTrigger} items={openItems} open={openMenu} onOpenChange={(next) => { if (next || !allocatingRef.current) setOpenMenu(next); }}>
          <Button htmlType="button" variant="primary" size="small" icon={<ArrowUpRight size={14} />}>
            {t("打开")}
          </Button>
        </DropdownMenu>
      )}
      <DropdownMenu placement="bottomRight" trigger={menuTrigger} items={items} open={moreMenu} onOpenChange={(next) => { if (next || !allocatingRef.current) setMoreMenu(next); }}>
        <ActionIcon icon={MoreHorizontal} size="small" title={t("更多操作")} aria-label={t("更多操作")} />
      </DropdownMenu>
      {copied && <Text type="secondary" fontSize={12}>{t("已复制")}</Text>}
    </Flexbox>
  );
}

function ServiceEditor({ peer, item, preset, onClose, onSaved }: { peer: Peer; item?: Service; preset?: { port: number; name: string; kind?: string; detail?: string }; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const sshOnly = isSshOnlyPeer(peer);
  const field = useId();
  const remotePort = item ? vncPort(peer, item) : 0;
  const [type, setType] = useState(remotePort ? "novnc" : "web");
  const [name, setName] = useState(item?.name ?? preset?.name ?? "");
  const [path, setPath] = useState(remotePort ? "" : (item?.path ?? ""));
  const [port, setPort] = useState(String(remotePort || item?.port || preset?.port || ""));
  const [visibility, setVisibility] = useState(item?.visibility ?? (item ? (item.isPublic ? "public" : "private") : "inherit"));
  const result = useAction();
  // Value is the mapping record id, or `new:<hash>` for manual input
  // (created + linked on save). The service stores the mapping id.
  const [previewPick, setPreviewPick] = useState(item?.previewHashMappingId ?? "");
  const [mappings, setMappings] = useState<{ id: string; hash: string; complete: boolean; serviceId: string; serviceName: string }[]>([]);
  const [deploymentHashes, setDeploymentHashes] = useState<string[]>([]);
  const [hashSearch, setHashSearch] = useState("");
  const loadMappings = () => {
    void api<{ mappings: typeof mappings }>("/api/preview-hash", "GET")
      .then((data) => setMappings(data.mappings))
      .catch(() => {});
    void api<{ deploymentHashes?: { hash: string }[] }>("/api/preview-hash/options", "GET")
      .then((data) => setDeploymentHashes((data.deploymentHashes ?? []).map((d) => d.hash)))
      .catch(() => {});
  };
  useEffect(loadMappings, [peer.kind]);
  useBusRefresh(["preview-hash:changed"], loadMappings);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const finalPath = type === "novnc" ? `/vnc.html?path=svc/${encodeURIComponent(peer.serverId)}/${port}/websockify&autoconnect=true` : path.trim();
    if (finalPath.startsWith("//") || /[\\\s\x00-\x1f\x7f]/.test(finalPath)) { result.setError(t("请填有效的相对服务路径")); return; }
    const newHash = previewPick.startsWith("new:") ? previewPick.slice(4).trim().toLowerCase() : "";
    if (newHash && !PREVIEW_HASH_RE.test(newHash)) {
      result.setError(t("预览 hash 仅支持小写字母、数字和连字符（最长 63 位）"));
      return;
    }
    void result.perform(async () => {
      await api(servicePath(peer, item?.name), item ? "PATCH" : "POST", {
        name: name.trim(), port: Number(port), path: finalPath, visibility,
        // No per-service subdomain switch in the UI: saving always
        // allows every configured service domain (null = all pool).
        allowedDomains: null,
        ...(previewPick.startsWith("new:")
          ? { previewHashNew: newHash }
          : { previewHashMappingId: previewPick }),
      });
      onSaved(); onClose();
    });
  }

  return (
    <Modal open onCancel={() => { if (!result.busy) onClose(); }} title={(
      <Flexbox horizontal align="center" gap={6}>
        <span>{item ? t("编辑端口设置") : t("端口设置")}</span>
        <HelpTip label={t("端口设置")} help={t("给 @{{name}} 的端口设置名称、入口路径与可见性。不设置也能直接打开（登录状态），设置只影响命名与对未登录访客是否公开。", { name: peer.atName })} />
      </Flexbox>
    )} footer={null}>
      <form onSubmit={save}>
        <Flexbox gap={12}>
          {!item && preset?.kind === "tcp" && (
            <Block variant="outlined" padding={8} style={{ borderColor: "var(--lobe-color-warning-border, var(--lobe-color-border))" }}>
              <Text fontSize={12} style={{ color: "var(--lobe-color-warning, inherit)" }}>{t("探测显示端口 {{port}} 不是 HTTP 服务（可能是协议/桌面端口），经 /svc 穿透打开也无法显示网页。确认它确实提供 Web 界面再保存设置。", { port: preset.port })}</Text>
            </Block>
          )}
          {!item && (preset?.kind === "http" || preset?.kind === "https") && preset?.detail === "404" && (
            <Block variant="outlined" padding={8}>
              <Text type="secondary" fontSize={12}>{t("端口 {{port}} 是 HTTP 服务，但根路径返回 404（常见于 API 或协议类服务，如 Paseo daemon 本身），打开可能没有网页内容。", { port: preset.port })}</Text>
            </Block>
          )}
          <Field label={t("服务名称")} htmlFor={`${field}-name`}><Input id={`${field}-name`} required maxLength={64} value={name} onChange={(event) => setName(event.target.value)} /></Field>
          <Field label={t("类型")} htmlFor={`${field}-type`}><Choice id={`${field}-type`} value={type} onChange={setType} options={[{ value: "web", label: t("Web 服务") }, ...(!sshOnly ? [{ value: "novnc", label: t("noVNC 远程桌面") }] : [])]} /></Field>
          <Field label={t("端口")} htmlFor={`${field}-port`}><Input id={`${field}-port`} type="number" min={1} max={65535} step={1} required value={port} onChange={(event) => setPort(event.target.value)} /></Field>
          {type === "web"
            ? <Field label={t("入口路径")} htmlFor={`${field}-path`}><Input id={`${field}-path`} maxLength={2048} placeholder="/" value={path} onChange={(event) => setPath(event.target.value)} /></Field>
            : <Text type="secondary" fontSize={12}>{t("通过隧道打开本机 {{port}} 端口的 noVNC 桌面。", { port: port || "—" })}</Text>}
          {(
            <Field label={t("可见性")} htmlFor={`${field}-vis`} help={t("三层解析：服务设置 > 设备覆盖 > 全局默认。选「跟随」时按设备覆盖与全局默认决定。")}>
              <Choice id={`${field}-vis`} value={visibility} onChange={setVisibility} options={[
                { value: "inherit", label: t("跟随设备/全局") }, { value: "public", label: t("公开") }, { value: "private", label: t("私密") },
              ]} />
            </Field>
          )}
          {visibility === "public" && (
            <Block variant="outlined" padding={8}>
              <Text type="secondary" fontSize={12}>{t("公开链接允许未登录的访客访问此端口的服务。")}</Text>
            </Block>
          )}
          {(
            <Field label={t("预览 hash 入口（可选）")} help={t("填 Pages 部署的版本号 hash 后，该 hash 地址根路径打开此服务；需先在设置里开启预览 hash 总开关。可选已有 hash 或手动输入新 hash。SSH 设备走公网直连转发，服务端口需公网可达。")}>
              <Select
                id={`${field}-hash`} mode="tags" allowClear showSearch listHeight={280}
                value={previewPick ? [previewPick.startsWith("new:") ? previewPick.slice(4) : (mappings.find((m) => m.id === previewPick)?.hash ?? item?.previewHash ?? previewPick)] : []}
                options={(() => {
                  // Deduped pool: current bound hash (so it can be
                  // re-picked after clearing) + unlinked mapping rows
                  // + unbound deployment hashes (created on save).
                  const seen = new Set<string>();
                  const opts: { value: string; label: string }[] = [];
                  const current = mappings.find((m) => m.id === item?.previewHashMappingId);
                  if (current && !seen.has(current.hash)) {
                    seen.add(current.hash);
                    opts.push({ value: current.id, label: `${current.hash}（${t("当前")}）` });
                  } else if (item?.previewHash && !seen.has(item.previewHash)) {
                    seen.add(item.previewHash);
                    opts.push({ value: `new:${item.previewHash}`, label: `${item.previewHash}（${t("当前")}）` });
                  }
                  for (const m of mappings) {
                    if (m.serviceId || seen.has(m.hash)) continue;
                    seen.add(m.hash);
                    opts.push({ value: m.id, label: `${m.hash}（${m.complete ? t("未关联服务") : t("未完成")}）` });
                  }
                  for (const hash of deploymentHashes) {
                    if (seen.has(hash)) continue;
                    seen.add(hash);
                    opts.push({ value: `new:${hash}`, label: `${hash}（${t("部署记录未绑定")}）` });
                  }
                  const query = hashSearch.trim().toLowerCase();
                  if (query && !seen.has(query)) {
                    opts.unshift({ value: `new:${query}`, label: t("添加「{{name}}」", { name: query }) });
                  }
                  return opts;
                })()}
                onChange={(value) => {
                  const list = Array.isArray(value) ? value.map((entry) => String(entry).trim()).filter(Boolean) : [];
                  const picked = list[list.length - 1] ?? "";
                  // Tags mode echoes the displayed hash back; map it to
                  // the mapping id (or keep new:<hash> for manual input).
                  const byHash = mappings.find((m) => m.hash === picked.toLowerCase());
                  setPreviewPick(picked.startsWith("new:") || mappings.some((m) => m.id === picked)
                    ? picked : byHash ? byHash.id : picked ? `new:${picked.toLowerCase()}` : "");
                  setHashSearch("");
                }}
                onSearch={setHashSearch}
                onOpenChange={() => setHashSearch("")}
                placeholder="95325690"
                style={{ width: "100%" }}
              />
            </Field>
          )}
          <Feedback inline error={result.error} />
          <Flexbox horizontal justify="flex-end" gap={8}>
            <Button htmlType="button" variant="outline" disabled={result.busy} onClick={onClose}>{t("取消")}</Button>
            <Button htmlType="submit" variant="primary" loading={result.busy} disabled={result.busy}>{t("保存")}</Button>
          </Flexbox>
        </Flexbox>
      </form>
    </Modal>
  );
}

export function DeviceServices({ peer }: { peer: Peer }) {
  const { t } = useTranslation();
  const list = useResource<ServiceList>(servicePath(peer));
  const emit = useBusRefresh(["preview-hash:changed", "svc-settings:changed"], list.reload);
  const [probe, setProbe] = useState<ProbeResult>();
  const [editing, setEditing] = useState<Service | null>();
  const [preset, setPreset] = useState<{ port: number; name: string; kind?: string; detail?: string }>();
  const [deleting, setDeleting] = useState<Service>();
  const [page, setPage] = useState(0);
  const [showRules, setShowRules] = useState(false);
  const [cleanedHashes, setCleanedHashes] = useState<CleanedHash[]>([]);
  const [fallbackLink, setFallbackLink] = useState<{ url: string; reason: "popup" | "copy" } | null>(null);
  const [tab, setTab] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const probeAbort = useRef<AbortController | null>(null);
  const probeGen = useRef(0);
  const result = useAction();
  const sshOnly = isSshOnlyPeer(peer);
  const hasPaseo = !!peer.channels?.paseo?.enabled || (!!peer.cloud?.enabled && peer.cloud.kind === "paseo");
  const hasKettu = !!peer.channels?.kettu?.enabled || (!!peer.cloud?.enabled && peer.cloud.kind === "kettu");
  const hasSsh = !!peer.channels?.ssh?.enabled || (!!peer.cloud?.enabled && peer.cloud.kind === "ssh");
  const canProbe = !sshOnly && hasPaseo;
  const canScan = hasPaseo || hasKettu || hasSsh || !!peer.cloud?.enabled;

  useEffect(() => () => { probeAbort.current?.abort(); }, []);

  const runProbe = async (quiet: boolean) => {
    if (quiet && probeAbort.current) return;
    probeAbort.current?.abort();
    const controller = new AbortController();
    probeAbort.current = controller;
    const gen = ++probeGen.current;
    setProbing(true);
    try {
      const answer = await api<ProbeResult>(`${servicePath(peer)}/probe`, "POST", undefined, controller.signal);
      if (controller.signal.aborted || gen !== probeGen.current) return;
      setProbe(answer);
      list.reload();
      if (answer.probeError) {
        if (!quiet) throw new Error(t("端口探测失败：{{error}}", { error: answer.probeError }));
        return;
      }
      if (!quiet) result.setMessage(uiMessage("探测完成：发现 {{count}} 个监听端口", { count: answer.candidates?.length ?? 0 }));
    } finally {
      if (gen === probeGen.current) {
        probeAbort.current = null;
        setProbing(false);
      }
    }
  };
  // Entering the services page probes once automatically (user
  // 2026-12-03: no background auto-discovery; probe on entry plus a
  // manual refresh button is enough).
  const autoProbedFor = useRef("");
  const active = usePageActive();
  useEffect(() => {
    if (!active || !canScan || !peer.online || autoProbedFor.current === peer.serverId) return;
    autoProbedFor.current = peer.serverId;
    void runProbe(true).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, peer.serverId, peer.online, canScan]);
  const capability = probe ?? list.data ?? peer;
  const supported = capability.tunnelSupported;
  const canOpen = sshOnly || hasKettu || (canProbe && supported === true);
  const status = sshOnly ? t("SSH 直连转发（服务端口需公网可达）") : hasKettu && !canProbe ? t("Kettu 转发可用") : !canProbe ? t("此设备需要启用 Cloud Paseo 直连")
    : !peer.online && !probe ? t("离线{{suffix}}", { suffix: supported ? t(" · 上次探测支持隧道") : "" })
      : supported == null ? t("尚未探测隧道") : supported ? t("Paseo 隧道可用") : hasKettu ? t("Kettu 转发可用") : t("不支持隧道（需要 daemon 0.17.6 或以上）");
  const autoAllocate = async (target: { name?: string; serviceId?: string; port: number }): Promise<AutoAllocateResult> => {
    try {
      const answer = await api<{ url: string; hash: string; allocated: boolean; cleaned?: CleanedHash[]; preempted?: { hash: string; serviceName: string; peerName: string; peerAtName: string; port: number } }>("/api/preview-hash/auto-allocate", "POST", {
        peerId: peer.serverId, port: target.port, name: target.name ?? "", serviceId: target.serviceId ?? "",
      });
      result.setMessage(answer.preempted
        ? uiMessage("池满已抢占最久未访问的 hash {{hash}}（原属 {{service}}）", {
          hash: answer.hash,
          service: [answer.preempted.peerAtName ? `@${answer.preempted.peerAtName}` : answer.preempted.peerName, answer.preempted.serviceName || (answer.preempted.port ? `:${answer.preempted.port}` : "")].filter(Boolean).join(" ") || "-",
        })
        : uiMessage(answer.allocated ? "已自动分配 hash {{hash}}" : "已有 hash 入口 {{hash}}，直接使用", { hash: answer.hash }));
      if (answer.cleaned?.length) setCleanedHashes(answer.cleaned);
      list.reload(); emit("preview-hash:changed"); emit("services:changed");
      return answer;
    } catch (error) {
      result.setError(errorMessage(error));
      throw error;
    }
  };
  const services = list.data?.services ?? [];
  const candidates = list.data?.candidates ?? [];
  const displayed = Math.min(page, Math.max(0, Math.ceil(services.length / 16) - 1));
  const activeTab = tab ?? (services.length ? "configured" : "candidates");

  return (
    <Flexbox gap={12}>
      <Block variant="outlined" padding={12}>
        <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ flexWrap: "wrap" }}>
          <Flexbox gap={2}>
            <Text strong fontSize={14}>{status}</Text>
            {!sshOnly && <Text type="secondary" fontSize={12}>{capability.tunnelDaemonVersion ? `daemon ${capability.tunnelDaemonVersion} · ` : ""}{capability.tunnelProbedAt ? t("探测于 {{time}}", { time: timestamp(capability.tunnelProbedAt) }) : ""}</Text>}
          </Flexbox>
          <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
            <Button htmlType="button" variant="outline" size="small" loading={list.refreshing} onClick={list.reload}>{t("刷新")}</Button>
            <Button htmlType="button" variant="outline" size="small" onClick={() => setShowRules(true)}>{t("访问规则说明")}</Button>
            <Button htmlType="button" variant="primary" size="small" onClick={() => { setPreset(undefined); setEditing(null); }}>{t("添加端口设置")}</Button>
          </Flexbox>
        </Flexbox>
        {probe && !probe.probeError && (
          <Text type="secondary" fontSize={12}>
            {t("本次探测发现 {{count}} 个监听端口", { count: probe.candidates?.length ?? 0 })}
            
          </Text>
        )}
      </Block>
      <Feedback inline error={list.error} message={list.loading ? t("正在读取服务…") : undefined} />
      <Feedback error={result.error} message={result.message} />
      {fallbackLink && (
        <Block variant="outlined" padding={10}>
          <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ flexWrap: "wrap" }}>
            <Flexbox gap={2} style={{ minWidth: 0, flex: 1 }}>
              <Text strong fontSize={13}>{fallbackLink.reason === "popup" ? t("浏览器拦截了新标签页，请点击下方链接打开") : t("未能写入剪贴板，请手动复制下方链接")}</Text>
              <a href={fallbackLink.url} target="_blank" rel="noopener noreferrer" style={{ wordBreak: "break-all", fontSize: 12 }}>{fallbackLink.url}</a>
            </Flexbox>
            <Flexbox horizontal gap={6}>
              <Button htmlType="button" size="small" variant="outline" icon={<Copy size={14} />} onClick={() => {
                void navigator.clipboard?.writeText(fallbackLink.url).then(() => {
                  result.setMessage(uiMessage("已复制"));
                  setFallbackLink(null);
                }).catch(() => {});
              }}>{t("复制")}</Button>
              <Button htmlType="button" size="small" variant="ghost" onClick={() => setFallbackLink(null)}>{t("关闭")}</Button>
            </Flexbox>
          </Flexbox>
        </Block>
      )}
      <Tabs
        activeKey={activeTab}
        onChange={setTab}
        items={[
          { key: "configured", label: t("已配置服务"), children: (
            <Flexbox gap={12}>
      {!services.length && !list.loading && !list.error && <Text type="secondary" fontSize={14}>{t("暂无端口设置（未设置的端口登录后也可直接打开）")}</Text>}
      {services.slice(displayed * 16, (displayed + 1) * 16).map((item) => {
        const href = canOpen ? serviceUrl(peer, item) : "";
        return (
          <Block key={item.name} variant="outlined" padding={12}>
            <Flexbox horizontal align="center" gap={12} style={{ flexWrap: "wrap" }}>
              <Flexbox gap={2} style={{ flex: 1, minWidth: 0 }}>
                <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                  <Text strong fontSize={14} style={{ wordBreak: "break-all" }}>{item.name}</Text>
                  {<Tag color={item.isPublic ? "green" : "default"}>{item.isPublic ? t("公开") : t("私密")}{item.visibilitySource ? t(" · 来自{{source}}", { source: t(VISIBILITY_SOURCE_LABELS[item.visibilitySource] ?? item.visibilitySource) }) : ""}</Tag>}
                </Flexbox>
                <Text type="secondary" fontSize={12} ellipsis>{item.port} · {vncPort(peer, item) ? t("noVNC 远程桌面") : item.path}</Text>
              </Flexbox>
              <ServiceActions
                href={href}
                directLink={directUrl(peer, item.port, item.path, candidates.find((c) => c.port === item.port)?.kind)}
                links={item.subdomainLinks ?? []} previewLinks={item.previewLinks ?? []}
                disabled={!href} disabledTitle={status}
                autoState={list.data?.previewHashAuto}
                onAutoAllocate={() => autoAllocate({ name: item.name, serviceId: item.id, port: item.port })}
                onFallbackLink={setFallbackLink}
                onEdit={() => { setPreset(undefined); setEditing(item); }}
                onDelete={() => setDeleting(item)}
              />
            </Flexbox>
          </Block>
        );
      })}
      <Pager page={displayed} count={services.length} size={16} onPage={setPage} />
            </Flexbox>
          ) },
          { key: "candidates", label: t("端口清单（探测发现）"), children: (
            <Flexbox gap={12}>
        <Block variant="outlined" padding={12}>
          <Flexbox gap={8}>
            <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ flexWrap: "wrap" }}>
              <Flexbox horizontal align="center" gap={6}>
                <Text strong fontSize={14}>{t("端口清单（探测发现）")}</Text>
                <HelpTip label={t("端口清单（探测发现）")} help={t("进入页面时自动探测一次，可点「重新探测」刷新；任何端口登录后都可直接打开")} />
              </Flexbox>
              <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                {canScan && <Button htmlType="button" variant="outline" size="small" loading={probing || result.busy} disabled={probing || result.busy} onClick={() => void result.perform(() => runProbe(false))}>{t("重新探测")}</Button>}
              </Flexbox>
            </Flexbox>
            {candidates.map((candidate) => (
              <Flexbox key={candidate.port} horizontal align="center" gap={10} className="mesh-hover-row" style={{ flexWrap: "wrap", padding: "4px 8px", borderRadius: 8 }}>
                <Text fontSize={13} style={{ minWidth: 0, flex: 1 }}>
                  {t("端口")} {candidate.port}{candidate.process ? ` · ${candidate.process}` : ""}
                </Text>
                {candidate.kind === "http" && <Tag color="green">HTTP{candidate.detail ? ` · ${candidate.detail}` : ""}</Tag>}
                {candidate.kind === "https" && <Tag color="green">HTTPS{candidate.detail ? ` · ${candidate.detail}` : ""}</Tag>}
                {candidate.kind === "tcp" && <Tag color="orange">{t("非 HTTP")}</Tag>}
                <Tag color={candidate.registered ? "green" : "default"}>{candidate.registered ? t("已设置") : t("未设置")}</Tag>
                <ServiceActions
                  href={canOpen ? serviceUrl(peer, { name: "", port: candidate.port, path: "/", created: 0, isPublic: 0 }) : ""}
                  directLink={directUrl(peer, candidate.port, "/", candidate.kind)}
                  links={candidate.subdomainLinks ?? []} previewLinks={candidate.previewLinks ?? []}
                  disabled={!canOpen} disabledTitle={status}
                  autoState={list.data?.previewHashAuto}
                  onAutoAllocate={() => autoAllocate({ port: candidate.port })}
                  onFallbackLink={setFallbackLink}
                  onEdit={!candidate.registered ? () => {
                    setPreset({ port: candidate.port, name: candidate.process && !candidate.process.startsWith("PID ") ? `${candidate.process}-${candidate.port}` : `port-${candidate.port}`, kind: candidate.kind, detail: candidate.detail });
                    setEditing(null);
                  } : undefined}
                />
              </Flexbox>
            ))}
          </Flexbox>
        </Block>
              {!candidates.length && !list.error && <Text type="secondary" fontSize={14}>{t("暂无探测发现的端口，可点「重新探测」刷新")}</Text>}
            </Flexbox>
          ) },
        ]}
      />
      <StaleHashDialog cleaned={cleanedHashes} onClose={() => setCleanedHashes([])} />
      {showRules && (
        <Modal open onCancel={() => setShowRules(false)} title={t("访问规则说明")} footer={null}>
          <Flexbox gap={12} style={{ maxHeight: "70vh", overflowY: "auto" }}>
            {[
              ["公开与私密", "公开端口任何人打开链接即可访问；私密端口需要平台登录。端口没单独设置可见性时，先按设备默认、再按全局默认继承。"],
              ["三种入口", "平台路径 /svc/设备/端口 始终可用；服务子域形如 设备名-端口.{{pool}}，每个服务独立源站；Paseo 走隧道、Kettu 经 core:forward 转发回环端口、SSH 由 Worker 直连转发（SSH 服务端口需公网可达，另可直连主机 IP:端口）。"],
              ["同域名自动带 Cookie", "服务子域与主站 {{main}} 同注册域名时，登录后浏览器自动带服务 Cookie，私密服务零跳转直达。"],
              ["异域名换票", "服务子域与主站不同注册域名时，首次打开会跳到主站换票：主站验证登录后签发 60 秒一次性票据，跳回服务域名的 /.mesh-auth 种下该域名专属 Cookie，再跳到目标页面。之后自动带 Cookie 直达。/.mesh-auth 是平台保留路径，后端服务无需实现。"],
              ["API 客户端", "自写程序可用 Cookie jar：登录或换票一次后自动带 Cookie。现成 SDK 把服务地址当 base_url 时，用其 api_key 配置走 Bearer 令牌。公开端口零鉴权直连。"],
              ["子域入口", "配置了服务子域域名后每个服务都有子域入口；未配置时打开菜单里的子域链接置灰，只保留 /svc 路径与预览 hash 入口。"],
              ["安全边界", "服务 Cookie 只认服务访问、不认平台 API；平台登录 Cookie 不放宽到父域名；换票票据一次性、60 秒有效且绑定服务主机名。"],
            ].map(([title, body]) => (
              <Flexbox key={title} gap={4}>
                <Text strong fontSize={14}>{t(title)}</Text>
                <Text type="secondary" fontSize={13}>{t(body, {
                  pool: list.data?.svcSettings?.serviceDomains?.[0] || t("服务子域域名"),
                  main: list.data?.svcSettings?.platformDomain || t("平台主域名"),
                })}</Text>
              </Flexbox>
            ))}
            <Flexbox horizontal justify="flex-end">
              <Button htmlType="button" onClick={() => setShowRules(false)}>{t("关闭")}</Button>
            </Flexbox>
          </Flexbox>
        </Modal>
      )}
      {editing !== undefined && <ServiceEditor key={editing?.name ?? preset?.name ?? "new"} peer={peer} item={editing ?? undefined} preset={preset} onClose={() => { setEditing(undefined); setPreset(undefined); }} onSaved={() => { result.setMessage(uiMessage("服务已保存")); list.reload(); emit("services:changed"); emit("preview-hash:changed"); }} />}
      {deleting && <ConfirmAction title={t("删除端口设置")} description={t("删除「{{name}}」的设置？端口恢复默认可见性，登录后仍可直接打开。", { name: deleting.name })} onClose={() => setDeleting(undefined)} action={async () => {
        await api(servicePath(peer, deleting.name), "DELETE"); result.setMessage(uiMessage("端口设置已删除")); list.reload(); emit("services:changed"); emit("preview-hash:changed");
      }} />}
    </Flexbox>
  );
}

export default function ServicesPage({ peers }: { peers: Peer[] }) {
  const { t } = useTranslation();
  const [query, setQuery] = useSearchParams();
  const peer = peers.find((item) => item.serverId === query.get("peer")) ?? peers[0];
  return (
    <Flexbox gap={12} className="mesh-page-pad">
      <PageHeading title={t("服务")}>
        {peer && <div style={{ width: "min(22rem, 100%)", marginLeft: "auto" }}><DevicePicker peers={peers} value={peer.serverId} onChange={(value) => setQuery({ peer: value })} label={t("服务设备")} /></div>}
      </PageHeading>
      {peer ? (
        <DeviceServices key={peer.serverId} peer={peer} />
      ) : <Text type="secondary" fontSize={14}>{t("暂无设备。在设备页添加设备后可查看其端口。")}</Text>}
    </Flexbox>
  );
}
