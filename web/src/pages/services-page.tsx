import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { ArrowUpRight, Copy, Globe, MoreHorizontal, Pencil, Route, Trash2 } from "lucide-react";
import { ActionIcon, Block, Button, Checkbox, DropdownMenu, Flexbox, Input, Switch, Tag, Text } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { DevicePicker } from "@/components/device-picker";
import { Choice, ConfirmAction, Field } from "@/components/form-tools";
import { Feedback, PageHeading, Pager, timestamp } from "@/components/page-tools";
import type { Peer } from "@/hooks/use-peers";
import { useAction, useResource } from "@/hooks/use-resource";
import { usePageActive } from "@/hooks/use-page-active";
import { api } from "@/lib/api";
import { uiMessage } from "@/lib/message";

type Service = { name: string; port: number; path: string; created: number; isPublic: boolean | number; visibility?: string; visibilitySource?: string; allowedDomains?: string[] | null; subdomainLinks?: string[] };
type Candidate = { port: number; proto: string; process: string; kind?: string; detail?: string; firstSeen: number; lastSeen: number; registered: boolean; subdomainLinks?: string[] };
type Capability = { tunnelSupported?: boolean | null; tunnelDaemonVersion?: string; tunnelProbedAt?: number };
type ProbeResult = Capability & { candidates?: Candidate[]; autoRegistered?: number; probeError?: string; forwardResolved?: boolean };
type ServiceList = Capability & {
  services: Service[]; candidates?: Candidate[];
  svcPeer?: { forward: string; public: string };
  svcSettings?: { autoForward: boolean; autoPublic: boolean; serviceDomains: string[]; platformDomain: string };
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

function serviceUrl(peer: Peer, item: Service) {
  if (peer.kind !== "ssh") return `/svc/${encodeURIComponent(peer.serverId)}/${item.port}${item.path}`;
  const host = peer.sshHost || peer.cloud?.host;
  if (!host || /[@/?#\\\s]/.test(host)) return "";
  const address = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  try { return new URL(`http://${address}:${item.port}${item.path}`).href; }
  catch { return ""; }
}

// One primary action per row; everything else lives in the overflow
// menu. Subdomain link is the preferred entry, /svc path is the fallback.
function ServiceActions({ href, links, disabled, disabledTitle, onEdit, onDelete }: {
  href: string; links: string[]; disabled?: boolean; disabledTitle?: string;
  onEdit?: () => void; onDelete?: () => void;
}) {
  const { t } = useTranslation();
  const primary = links[0] || href;
  const copy = (value: string) => { void navigator.clipboard?.writeText(value).catch(() => {}); };
  const items = [
    ...(links.length && href ? [{ key: "path", label: t("路径打开（/svc）"), icon: <Route size={14} />, onClick: () => window.open(href, "_blank", "noopener,noreferrer") }] : []),
    ...links.map((link, index) => ({
      key: `copy-${index}`,
      label: links.length > 1 ? t("复制子域链接（{{host}}）", { host: new URL(link).host }) : t("复制子域链接"),
      icon: <Globe size={14} />, onClick: () => copy(link),
    })),
    ...(href ? [{ key: "copy-path", label: t("复制路径链接"), icon: <Copy size={14} />, onClick: () => copy(new URL(href, location.origin).href) }] : []),
    ...(onEdit ? [{ key: "edit", label: t("编辑"), icon: <Pencil size={14} />, onClick: onEdit }] : []),
    ...(onDelete ? [{ key: "delete", label: t("删除"), icon: <Trash2 size={14} />, danger: true, onClick: onDelete }] : []),
  ];
  return (
    <Flexbox horizontal align="center" gap={4} style={{ flexShrink: 0 }}>
      <Button
        htmlType="button" variant="primary" size="small" icon={<ArrowUpRight size={14} />}
        disabled={disabled || !primary} title={disabled ? disabledTitle : primary}
        onClick={() => window.open(primary, "_blank", "noopener,noreferrer")}
      >
        {t("打开")}
      </Button>
      {!!items.length && (
        <DropdownMenu placement="bottomRight" items={items}>
          <ActionIcon icon={MoreHorizontal} size="small" title={t("更多操作")} aria-label={t("更多操作")} />
        </DropdownMenu>
      )}
    </Flexbox>
  );
}

function ServiceEditor({ peer, item, preset, domainPool, onClose, onSaved }: { peer: Peer; item?: Service; preset?: { port: number; name: string; kind?: string; detail?: string }; domainPool: string[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const field = useId();
  const remotePort = item ? vncPort(peer, item) : 0;
  const [type, setType] = useState(remotePort ? "novnc" : "web");
  const [name, setName] = useState(item?.name ?? preset?.name ?? "");
  const [path, setPath] = useState(remotePort ? "" : (item?.path ?? ""));
  const [port, setPort] = useState(String(remotePort || item?.port || preset?.port || ""));
  const [visibility, setVisibility] = useState(item?.visibility ?? (item ? (item.isPublic ? "public" : "private") : "inherit"));
  const initialAllowed = Array.isArray(item?.allowedDomains) ? item.allowedDomains : null;
  const [allowedDomains, setAllowedDomains] = useState(() => new Set(initialAllowed === null ? domainPool : domainPool.filter((domain) => initialAllowed.includes(domain))));
  const allDomains = domainPool.length > 0 && domainPool.every((domain) => allowedDomains.has(domain));
  const result = useAction();
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const finalPath = type === "novnc" ? `/vnc.html?path=svc/${encodeURIComponent(peer.serverId)}/${port}/websockify&autoconnect=true` : path.trim();
    if (finalPath.startsWith("//") || /[\\\s\x00-\x1f\x7f]/.test(finalPath)) { result.setError(t("请填有效的相对服务路径")); return; }
    const selectedDomains = domainPool.length === 0
      ? initialAllowed
      : domainPool.every((domain) => allowedDomains.has(domain)) ? null : domainPool.filter((domain) => allowedDomains.has(domain));
    void result.perform(async () => {
      await api(servicePath(peer, item?.name), item ? "PATCH" : "POST", {
        name: name.trim(), port: Number(port), path: finalPath, visibility: peer.kind !== "ssh" ? visibility : "private",
        allowedDomains: peer.kind === "ssh" ? null : selectedDomains,
      });
      onSaved(); onClose();
    });
  }

  return (
    <Modal open onCancel={() => { if (!result.busy) onClose(); }} title={item ? t("编辑端口设置") : t("端口设置")} footer={null}>
      <form onSubmit={save}>
        <Flexbox gap={12}>
          <Text type="secondary" fontSize={14}>{t("给 @{{name}} 的端口设置名称、入口路径与可见性。不设置也能直接打开（登录状态），设置只影响命名与对未登录访客是否公开。", { name: peer.atName })}</Text>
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
          <Field label={t("类型")} htmlFor={`${field}-type`}><Choice id={`${field}-type`} value={type} onChange={setType} options={[{ value: "web", label: t("Web 服务") }, { value: "novnc", label: t("noVNC 远程桌面"), disabled: peer.kind === "ssh" }]} /></Field>
          <Field label={t("端口")} htmlFor={`${field}-port`}><Input id={`${field}-port`} type="number" min={1} max={65535} step={1} required value={port} onChange={(event) => setPort(event.target.value)} /></Field>
          {type === "web"
            ? <Field label={t("入口路径")} htmlFor={`${field}-path`}><Input id={`${field}-path`} maxLength={2048} placeholder="/" value={path} onChange={(event) => setPath(event.target.value)} /></Field>
            : <Text type="secondary" fontSize={12}>{t("通过隧道打开本机 {{port}} 端口的 noVNC 桌面。", { port: port || "—" })}</Text>}
          {peer.kind !== "ssh" && (
            <Field label={t("可见性")} htmlFor={`${field}-vis`} help={t("三层解析：服务设置 > 设备覆盖 > 全局默认。选「跟随」时按设备覆盖与全局默认决定。")}>
              <Choice id={`${field}-vis`} value={visibility} onChange={setVisibility} options={[
                { value: "inherit", label: t("跟随设备/全局") }, { value: "public", label: t("公开") }, { value: "private", label: t("私密") },
              ]} />
            </Field>
          )}
          {visibility === "public" && peer.kind !== "ssh" && (
            <Block variant="outlined" padding={8}>
              <Text type="secondary" fontSize={12}>{t("公开链接允许未登录的访客访问此端口的服务。")}</Text>
            </Block>
          )}
          {peer.kind !== "ssh" && (
            <Flexbox horizontal align="center" gap={8}>
              <Switch checked={allowedDomains.size > 0} onChange={(checked) => setAllowedDomains(new Set(checked ? domainPool : []))} />
              <Text fontSize={14}>{t("子域入口（设备名-端口.域名）")}</Text>
            </Flexbox>
          )}
          <Feedback error={result.error} />
          <Flexbox horizontal justify="flex-end" gap={8}>
            <Button htmlType="button" variant="outline" disabled={result.busy} onClick={onClose}>{t("取消")}</Button>
            <Button htmlType="submit" variant="primary" loading={result.busy} disabled={result.busy}>{t("保存")}</Button>
          </Flexbox>
        </Flexbox>
      </form>
    </Modal>
  );
}

function DeviceServices({ peer }: { peer: Peer }) {
  const { t } = useTranslation();
  const list = useResource<ServiceList>(servicePath(peer));
  const [probe, setProbe] = useState<ProbeResult>();
  const [editing, setEditing] = useState<Service | null>();
  const [preset, setPreset] = useState<{ port: number; name: string; kind?: string; detail?: string }>();
  const [deleting, setDeleting] = useState<Service>();
  const [page, setPage] = useState(0);
  const [showRules, setShowRules] = useState(false);
  const result = useAction();
  const canProbe = peer.kind !== "ssh" && !!peer.cloud?.enabled && peer.cloud.kind === "paseo";
  const canScan = !!peer.cloud?.enabled;
  const runProbe = async (quiet: boolean) => {
    const answer = await api<ProbeResult>(`${servicePath(peer)}/probe`, "POST");
    setProbe(answer);
    list.reload();
    if (answer.probeError) {
      if (!quiet) throw new Error(t("端口探测失败：{{error}}", { error: answer.probeError }));
      return;
    }
    if (!quiet) result.setMessage(uiMessage("探测完成：发现 {{count}} 个监听端口", { count: answer.candidates?.length ?? 0 }));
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
  const canOpen = peer.kind === "ssh" || (canProbe && supported === true);
  const status = peer.kind === "ssh" ? t("通过 SSH 主机地址直连") : !canProbe ? t("此设备需要启用 Cloud Paseo 直连")
    : !peer.online && !probe ? t("离线{{suffix}}", { suffix: supported ? t(" · 上次探测支持隧道") : "" })
      : supported == null ? t("尚未探测隧道") : supported ? t("Paseo 隧道可用") : t("不支持隧道（需要 daemon 0.17.6 或以上）");
  const services = list.data?.services ?? [];
  const candidates = list.data?.candidates ?? [];
  const displayed = Math.min(page, Math.max(0, Math.ceil(services.length / 16) - 1));

  return (
    <Flexbox gap={12}>
      <Block variant="outlined" padding={12}>
        <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ flexWrap: "wrap" }}>
          <Flexbox gap={2}>
            <Text strong fontSize={14}>{status}</Text>
            <Text type="secondary" fontSize={12}>{capability.tunnelDaemonVersion ? `daemon ${capability.tunnelDaemonVersion} · ` : ""}{capability.tunnelProbedAt ? t("探测于 {{time}}", { time: timestamp(capability.tunnelProbedAt) }) : ""}</Text>
          </Flexbox>
          <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
            {canScan && <Button htmlType="button" variant="outline" size="small" loading={result.busy} disabled={result.busy} onClick={() => void result.perform(() => runProbe(false))}>{t("重新探测")}</Button>}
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
      <Feedback error={result.error || list.error} message={result.message || (list.loading ? t("正在读取服务…") : "")} />
      {!!candidates.length && (
        <Block variant="outlined" padding={12}>
          <Flexbox gap={8}>
            <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ flexWrap: "wrap" }}>
              <Text strong fontSize={14}>{t("端口清单（探测发现）")}</Text>
              <Text type="secondary" fontSize={12}>{t("进入页面时自动探测一次，可点「重新探测」刷新；任何端口登录后都可直接打开")}</Text>
            </Flexbox>
            {candidates.map((candidate) => (
              <Flexbox key={candidate.port} horizontal align="center" gap={10} style={{ flexWrap: "wrap" }}>
                <Text fontSize={13} style={{ minWidth: 0, flex: 1 }}>
                  {t("端口")} {candidate.port}{candidate.process ? ` · ${candidate.process}` : ""}
                </Text>
                {candidate.kind === "http" && <Tag color="green">HTTP{candidate.detail ? ` · ${candidate.detail}` : ""}</Tag>}
                {candidate.kind === "https" && <Tag color="green">HTTPS{candidate.detail ? ` · ${candidate.detail}` : ""}</Tag>}
                {candidate.kind === "tcp" && <Tag color="orange">{t("非 HTTP")}</Tag>}
                <Tag color={candidate.registered ? "green" : "default"}>{candidate.registered ? t("已设置") : t("未设置")}</Tag>
                <ServiceActions
                  href={canOpen ? serviceUrl(peer, { name: "", port: candidate.port, path: "/", created: 0, isPublic: 0 }) : ""}
                  links={peer.kind !== "ssh" ? candidate.subdomainLinks ?? [] : []}
                  disabled={!canOpen} disabledTitle={status}
                  onEdit={!candidate.registered ? () => {
                    setPreset({ port: candidate.port, name: candidate.process && !candidate.process.startsWith("PID ") ? `${candidate.process}-${candidate.port}` : `port-${candidate.port}`, kind: candidate.kind, detail: candidate.detail });
                    setEditing(null);
                  } : undefined}
                />
              </Flexbox>
            ))}
          </Flexbox>
        </Block>
      )}
      {!services.length && !list.loading && <Text type="secondary" fontSize={14}>{t("暂无端口设置（未设置的端口登录后也可直接打开）")}</Text>}
      {services.slice(displayed * 16, (displayed + 1) * 16).map((item) => {
        const href = canOpen ? serviceUrl(peer, item) : "";
        return (
          <Block key={item.name} variant="outlined" padding={12}>
            <Flexbox horizontal align="center" gap={12} style={{ flexWrap: "wrap" }}>
              <Flexbox gap={2} style={{ flex: 1, minWidth: 0 }}>
                <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                  <Text strong fontSize={14} style={{ wordBreak: "break-all" }}>{item.name}</Text>
                  {peer.kind !== "ssh" && <Tag color={item.isPublic ? "green" : "default"}>{item.isPublic ? t("公开") : t("私密")}{item.visibilitySource ? t(" · 来自{{source}}", { source: t(VISIBILITY_SOURCE_LABELS[item.visibilitySource] ?? item.visibilitySource) }) : ""}</Tag>}
                </Flexbox>
                <Text type="secondary" fontSize={12} ellipsis>{item.port} · {vncPort(peer, item) ? t("noVNC 远程桌面") : item.path}</Text>
              </Flexbox>
              <ServiceActions
                href={href}
                links={peer.kind !== "ssh" ? item.subdomainLinks ?? [] : []}
                disabled={!href} disabledTitle={status}
                onEdit={() => { setPreset(undefined); setEditing(item); }}
                onDelete={() => setDeleting(item)}
              />
            </Flexbox>
          </Block>
        );
      })}
      <Pager page={displayed} count={services.length} size={16} onPage={setPage} />
      {showRules && (
        <Modal open onCancel={() => setShowRules(false)} title={t("访问规则说明")} footer={null}>
          <Flexbox gap={12} style={{ maxHeight: "70vh", overflowY: "auto" }}>
            {[
              ["公开与私密", "公开端口任何人打开链接即可访问；私密端口需要平台登录。端口没单独设置可见性时，先按设备默认、再按全局默认继承。"],
              ["三种入口", "平台路径 /svc/设备/端口 始终可用；服务子域形如 设备名-端口.{{pool}}，每个服务独立源站；SSH 设备没有隧道，链接直连其主机地址。"],
              ["同域名自动带 Cookie", "服务子域与主站 {{main}} 同注册域名时，登录后浏览器自动带服务 Cookie，私密服务零跳转直达。"],
              ["异域名换票", "服务子域与主站不同注册域名时，首次打开会跳到主站换票：主站验证登录后签发 60 秒一次性票据，跳回服务域名的 /.mesh-auth 种下该域名专属 Cookie，再跳到目标页面。之后自动带 Cookie 直达。/.mesh-auth 是平台保留路径，后端服务无需实现。"],
              ["API 客户端", "自写程序可用 Cookie jar：登录或换票一次后自动带 Cookie。现成 SDK 把服务地址当 base_url 时，用其 api_key 配置走 Bearer 令牌。公开端口零鉴权直连。"],
              ["子域入口开关", "每个服务可单独关闭子域入口，关闭后只保留 /svc 路径入口。"],
              ["安全边界", "服务 Cookie 只认服务访问、不认平台 API；平台登录 Cookie 不放宽到父域名；换票票据一次性、60 秒有效且绑定服务主机名。"],
            ].map(([title, body]) => (
              <Flexbox key={title} gap={4}>
                <Text strong fontSize={14}>{t(title)}</Text>
                <Text type="secondary" fontSize={13}>{t(body, { pool: list.data?.svcSettings?.serviceDomains?.[0] ?? "", main: list.data?.svcSettings?.platformDomain ?? "" })}</Text>
              </Flexbox>
            ))}
            <Flexbox horizontal justify="flex-end">
              <Button htmlType="button" onClick={() => setShowRules(false)}>{t("关闭")}</Button>
            </Flexbox>
          </Flexbox>
        </Modal>
      )}
      {editing !== undefined && <ServiceEditor key={editing?.name ?? preset?.name ?? "new"} peer={peer} item={editing ?? undefined} preset={preset} domainPool={list.data?.svcSettings?.serviceDomains ?? []} onClose={() => { setEditing(undefined); setPreset(undefined); }} onSaved={() => { result.setMessage(uiMessage("服务已保存")); list.reload(); }} />}
      {deleting && <ConfirmAction title={t("删除端口设置")} description={t("删除「{{name}}」的设置？端口恢复默认可见性，登录后仍可直接打开。", { name: deleting.name })} onClose={() => setDeleting(undefined)} action={async () => {
        await api(servicePath(peer, deleting.name), "DELETE"); result.setMessage(uiMessage("端口设置已删除")); list.reload();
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
      ) : <Text type="secondary" fontSize={14}>{t("暂无设备。在设置中添加设备后可查看其端口。")}</Text>}
    </Flexbox>
  );
}
