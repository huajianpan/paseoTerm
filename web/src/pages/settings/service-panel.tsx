import { ActionIcon, Block, Button, Flexbox, Input, InputPassword, Select, Switch, Table, Tabs, Tag, Text, Tooltip } from "@lobehub/ui";
import { ArrowLeftRight, ArrowUpRight, Pencil, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Choice, ConfirmAction, Field, HelpTip } from "@/components/form-tools";
import { Modal } from "@/components/page-dialogs";
import { StaleHashDialog, type CleanedHash } from "@/components/stale-hash-dialog";
import { PeerOnlineDot } from "@/components/peer-online-dot";
import type { Peer } from "@/hooks/use-peers";
import { Feedback } from "@/components/page-tools";
import { useAction, useResource } from "@/hooks/use-resource";
import { useBusRefresh } from "@/hooks/use-bus-refresh";
import { useCompactScreen } from "@/hooks/use-compact";
import { api, errorMessage } from "@/lib/api";

type SvcSettings = { autoForward: boolean; autoPublic: boolean; serviceDomains: string[]; platformDomain: string };
type SvcDraft = SvcSettings;

function SettingRow({ label, help, checked, onChange }: { label: string; help: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <Flexbox horizontal align="center" gap={8} style={{ minHeight: 40, flexWrap: "wrap" }}>
      <Switch checked={checked} onChange={onChange} />
      <Text fontSize={14}>{label}</Text>
      <HelpTip label={label} help={help} />
    </Flexbox>
  );
}

export function ServicePanel() {
  const { t } = useTranslation();
  const resource = useResource<{ settings: SvcSettings }>("/api/services/settings");
  const save = useAction();
  const [draft, setDraft] = useState<SvcDraft | null>(null);
  const [activeTab, setActiveTab] = useState("platform");
  const emit = useBusRefresh(["svc-settings:changed"], resource.reload);
  const settings = resource.data?.settings ?? null;
  const current = draft ?? settings;
  const update = (patch: Partial<SvcDraft>) => {
    if (!current) return;
    setDraft({ ...current, ...patch });
  };
  const showOuterSave = activeTab !== "preview" || (!!draft && draft.autoPublic !== settings?.autoPublic);

  return (
    <Block variant="outlined" padding={16}>
      <Flexbox gap={12}>
        <Flexbox horizontal align="center" gap={6}>
          <Text as="h2" fontSize={15} strong style={{ margin: 0 }}>{t("服务全局设置")}</Text>
          <HelpTip
            label={t("服务全局设置")}
            help={t("登录后可直接打开任意端口（/svc/设备/端口），无需登记。端口清单打开服务页时自动探测一次，也可手动刷新，不做后台扫描。未登录访客默认打不开，只有设为「公开」的端口可以。公开判定优先级：端口设置 > 设备设置 > 全局默认。")}
          />
        </Flexbox>
        <Feedback inline error={resource.error} />
        <Feedback error={save.error} message={save.message} />
        {!current && !resource.error && <Text type="secondary" fontSize={13}>{t("正在加载…")}</Text>}
        {current && (
          <>
            <SettingRow
              label={t("自动公开（未单独设置的端口默认公开）")}
              help={t("决定没有单独设置的端口对未登录访客是否可见：开启 = 默认公开，这类端口未登录也能打开（等于设备上所有监听端口都对外）；关闭 = 默认私密，必须登录。端口自己的设置和设备覆盖优先于这里。")}
              checked={current.autoPublic}
              onChange={(value) => update({ autoPublic: value })}
            />
            <Tabs
              activeKey={activeTab}
              onChange={setActiveTab}
              items={[
                { key: "platform", label: t("平台主域名"), children: (
            <Field
              label={t("平台主域名")}
              htmlFor="svc-platform-domain"
              help={t("平台入口域名，未登录访问服务子域时会跳到这里换票。")}
            >
              <Input
                id="svc-platform-domain"
                value={current.platformDomain}
                spellCheck={false}
                placeholder="paseoterm.example.pages.dev"
                onChange={(event) => update({ platformDomain: event.target.value })}
              />
            </Field>
                ) },
                { key: "service", label: t("服务子域域名"), children: (
            <Field
              label={t("服务子域域名")}
              htmlFor="svc-service-domain"
              help={t("服务入口为 设备名-端口.此域名（如 alpha-3000.example.com）。须先在 Cloudflare 配好通配 DNS 与 Worker 路由。清空 = 禁用子域入口，仅保留 /svc 路径。")}
            >
              <Input
                id="svc-service-domain"
                value={current.serviceDomains[0] ?? ""}
                spellCheck={false}
                placeholder="example.com"
                onChange={(event) => update({ serviceDomains: event.target.value.trim() ? [event.target.value] : [] })}
              />
            </Field>
                ) },
                { key: "preview", label: t("预览hash域名"), children: <PreviewHashPanel bare /> },
              ]}
            />
            {showOuterSave && (
              <Flexbox horizontal gap={8}>
                <Button
                  htmlType="button" variant="primary" loading={save.busy} disabled={save.busy || !draft}
                  onClick={() => void save.perform(async () => {
                    if (!draft) return;
                    await api("/api/services/settings", "PUT", {
                      autoForward: draft.autoForward,
                      autoPublic: draft.autoPublic,
                      platformDomain: draft.platformDomain.trim(),
                      serviceDomains: draft.serviceDomains.map((d) => d.trim()).filter(Boolean),
                    });
                    setDraft(null);
                    resource.reload();
                    emit("svc-settings:changed");
                    emit("services:changed");
                  }, t("服务全局设置已保存"))}
                >
                  {t("保存")}
                </Button>
              </Flexbox>
            )}
          </>
        )}
      </Flexbox>
    </Block>
  );
}

type PreviewMapping = {
  id: string; hash: string; peerId: string; peerName: string; peerAtName: string;
  port: number; serviceId: string; serviceName: string; complete: boolean;
  note: string; enabled: boolean; url: string;
  source?: string; leaseExpires?: number;
};
type CfView = { configured: boolean; tokenHint: string; accountId: string; project: string };
type PreviewData = { enabled: boolean; platformDomain: string; autoLeaseDays?: number; autoPreempt?: boolean; mappings: PreviewMapping[]; cf?: CfView };
type PeerLite = Peer;
type SvcLite = { id?: string; name: string; port: number };
type Deployment = { id: string; hash: string; url: string; environment: string; createdOn: string; stage: string; status: string };
type DeploymentsData = { deployments: Deployment[]; page: number; perPage: number; totalCount: number; totalPages: number; cleaned?: CleanedHash[] };

export function PreviewHashPanel({ bare = false }: { bare?: boolean } = {}) {
  const { t } = useTranslation();
  const compact = useCompactScreen();
  const resource = useResource<PreviewData>("/api/preview-hash");
  const peersRes = useResource<{ peers: PeerLite[] }>("/api/peers");
  const act = useAction();
  const emit = useBusRefresh(["preview-hash:changed", "services:changed", "peers:changed"], () => { resource.reload(); peersRes.reload(); });
  const data = resource.data;
  const peers = peersRes.data?.peers ?? [];
  const [hash, setHash] = useState("");
  const [peerId, setPeerId] = useState("");
  const [port, setPort] = useState("");
  const [serviceId, setServiceId] = useState("");
  const [serviceKey, setServiceKey] = useState("");
  const [note, setNote] = useState("");
  const [services, setServices] = useState<SvcLite[]>([]);
  const [editingId, setEditingId] = useState("");
  const [cfAccountId, setCfAccountId] = useState("");
  const [cfProject, setCfProject] = useState("");
  const [cfToken, setCfToken] = useState("");
  const [cfTouched, setCfTouched] = useState(false);
  const [deployPage, setDeployPage] = useState(1);
  const [deployments, setDeployments] = useState<DeploymentsData | null>(null);
  const [deployError, setDeployError] = useState("");
  const [deployBusy, setDeployBusy] = useState(false);
  const [selectedHashes, setSelectedHashes] = useState<string[]>([]);
  const [deploymentsOpen, setDeploymentsOpen] = useState(false);
  const [deploymentHashes, setDeploymentHashes] = useState<string[]>([]);
  const [hashSearch, setHashSearch] = useState("");
  const [leaseDays, setLeaseDays] = useState("");
  const [cleanedHashes, setCleanedHashes] = useState<CleanedHash[]>([]);
  const [formOpen, setFormOpen] = useState(false);
  const [convertTarget, setConvertTarget] = useState<PreviewMapping | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PreviewMapping | null>(null);
  const [confirmClearToken, setConfirmClearToken] = useState(false);
  const servicesReq = useRef(0);
  const servicesAbort = useRef<AbortController | null>(null);
  const deployReq = useRef(0);
  const deployAbort = useRef<AbortController | null>(null);

  useEffect(() => () => {
    servicesAbort.current?.abort();
    deployAbort.current?.abort();
  }, []);

  const showCleaned = (rows?: CleanedHash[]) => {
    if (rows?.length) { setCleanedHashes(rows); resource.reload(); emit("preview-hash:changed"); emit("services:changed"); }
  };
  useEffect(() => {
    if (data?.autoLeaseDays !== undefined) setLeaseDays(String(data.autoLeaseDays));
  }, [data?.autoLeaseDays]);
  useEffect(() => {
    if (!data?.cf?.configured) { setDeploymentHashes([]); return; }
    const controller = new AbortController();
    void api<{ deploymentHashes?: { hash: string }[]; cleaned?: CleanedHash[] }>("/api/preview-hash/options?cleanup=1", "GET", undefined, controller.signal)
      .then((answer) => {
        if (controller.signal.aborted) return;
        setDeploymentHashes((answer.deploymentHashes ?? []).map((d) => d.hash));
        showCleaned(answer.cleaned);
      })
      .catch(() => {});
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.cf?.configured]);

  useEffect(() => {
    if (data?.cf && !cfTouched) { setCfAccountId(data.cf.accountId); setCfProject(data.cf.project); }
  }, [data?.cf, cfTouched]);

  const configuredHashes = new Set((data?.mappings ?? []).map((m) => m.hash));

  const loadDeployments = async (page: number) => {
    deployAbort.current?.abort();
    const controller = new AbortController();
    deployAbort.current = controller;
    const req = ++deployReq.current;
    setDeployBusy(true); setDeployError("");
    try {
      const answer = await api<DeploymentsData>(`/api/preview-hash/deployments?page=${page}&per_page=10`, "GET", undefined, controller.signal);
      if (controller.signal.aborted || req !== deployReq.current) return;
      setDeployments(answer); setDeployPage(answer.page); showCleaned(answer.cleaned);
    } catch (error) {
      if (!controller.signal.aborted && req === deployReq.current) {
        setDeployError(errorMessage(error));
      }
    } finally {
      if (req === deployReq.current) {
        deployAbort.current = null;
        setDeployBusy(false);
      }
    }
  };

  const loadServices = async (id: string): Promise<boolean> => {
    servicesAbort.current?.abort();
    const req = ++servicesReq.current;
    setPeerId(id); setServiceId(""); setServiceKey("");
    if (!id) { setServices([]); return true; }
    const controller = new AbortController();
    servicesAbort.current = controller;
    const answer = await api<{ services: SvcLite[]; candidates?: { port: number; process?: string }[] }>(`/api/peers/${encodeURIComponent(id)}/services`, "GET", undefined, controller.signal).catch(() => null);
    if (controller.signal.aborted || req !== servicesReq.current) return false;
    const marks = answer?.services ?? [];
    const cand = (answer?.candidates ?? []).filter((c) => !marks.some((m) => m.port === c.port))
      .map((c) => ({ name: "", port: c.port }));
    setServices([...marks, ...cand]);
    return true;
  };
  const resetForm = () => {
    servicesAbort.current?.abort();
    servicesReq.current += 1;
    setHash(""); setPort(""); setServiceId(""); setServiceKey(""); setNote(""); setEditingId(""); setPeerId(""); setServices([]);
  };
  const saveMapping = () => void act.perform(async () => {
    const pickedHash = hash.trim().toLowerCase();
    const existingUnlinked = !editingId
      ? (data?.mappings ?? []).find((m) => m.hash === pickedHash && !m.serviceId) : undefined;
    const targetId = editingId || existingUnlinked?.id || "";
    const answer = await api<{ disabledConflict?: number }>(targetId ? `/api/preview-hash/${targetId}` : "/api/preview-hash", targetId ? "PATCH" : "POST", {
      hash: pickedHash, peerId, port: port ? Number(port) : null, serviceId, note: note.trim(), enabled: true,
    });
    resetForm(); setFormOpen(false); resource.reload(); emit("preview-hash:changed"); emit("services:changed");
    act.setMessage(answer.disabledConflict ? t("同一 hash 的旧启用记录已自动停用") : t("预览 hash 映射已保存"));
  });

  const content = (
      <Flexbox gap={12}>
        <Flexbox horizontal align="center" gap={6}>
          <Text as="h2" fontSize={15} strong style={{ margin: 0 }}>{bare ? t("预览hash域名") : t("平台预览域名")}</Text>
          <HelpTip label={t("预览hash域名")} help={t("把 Pages 部署的版本号地址（hash.平台主域名）映射到某台设备的服务端口，根路径打开，不需要配置外部域名 DNS。hash 从 Cloudflare Pages 项目的部署列表里复制。没有启用映射的 hash 打开时就是平台面板入口。登录 Cookie 按父域名共享，私密服务打开免换票。占用中的旧版本预览链接会变成服务入口，停用或删除映射即可释放。")} />
        </Flexbox>
        <Feedback inline error={resource.error} />
        <Feedback error={act.error} message={act.message} />
        {data && (
          <>
            <SettingRow
              label={t("启用预览 hash 映射（总开关）")}
              help={t("关闭时所有 hash 地址都打开平台面板；开启后，下方启用的映射记录才生效。")}
              checked={data.enabled}
              onChange={(value) => void act.perform(async () => {
                await api("/api/preview-hash", "PUT", { enabled: value }); resource.reload(); emit("preview-hash:changed"); emit("services:changed");
              }, value ? t("预览 hash 映射已开启") : t("预览 hash 映射已关闭"))}
            />
            <Flexbox horizontal align="end" gap={8} style={{ flexWrap: "wrap" }}>
              <div style={{ flex: "0 1 14rem" }}>
                <Field
                  label={t("自动分配租约天数")}
                  help={t("服务页「自动分配链接」从部署记录里挑未绑定的 hash 分配给服务（映射表里的记录不参与自动分配）。自动分配的记录带租约：经 hash 访问自动续期，过期未访问的在下次自动分配时回收释放，hash 回到未绑定可再分配。手动映射永不回收。0 = 不回收。需要已配置下方 Cloudflare API Token 才能自动分配。")}
                >
                  <Input type="number" min={0} max={3650} step={1} value={leaseDays} onChange={(e) => setLeaseDays(e.target.value)} />
                </Field>
              </div>
              <Button htmlType="button" variant="outline" loading={act.busy} disabled={act.busy || leaseDays === String(data.autoLeaseDays ?? 7)} onClick={() => void act.perform(async () => {
                await api("/api/preview-hash", "PUT", { autoLeaseDays: Math.max(0, Math.floor(Number(leaseDays) || 0)) });
                resource.reload(); emit("preview-hash:changed"); emit("services:changed");
              }, t("自动分配租约已保存"))}>{t("保存租约")}</Button>
            </Flexbox>
            <SettingRow
              label={t("池满时抢占最久未访问")}
              help={t("自动分配时先用部署记录里未绑定的 hash，再回收过期租约；池子仍满且此开关开启时，抢占最久未访问的自动分配租约（解除原服务关联，把 hash 分给新服务，原服务下次自动分配会重新领一个）。手动映射永不抢占。关闭时池满直接提示失败。")}
              checked={data.autoPreempt !== false}
              onChange={(value) => void act.perform(async () => {
                await api("/api/preview-hash", "PUT", { autoPreempt: value }); resource.reload(); emit("preview-hash:changed"); emit("services:changed");
              }, value ? t("池满抢占已开启") : t("池满抢占已关闭"))}
            />
            <Flexbox gap={8}>
              <Flexbox horizontal align="center" gap={6} style={{ flexWrap: "wrap" }}>
                <Text strong fontSize={13}>{t("Cloudflare API Token（只读部署记录）")}</Text>
                {data.cf?.configured
                  ? <Tag color="green">{t("已配置")} {data.cf.tokenHint}</Tag>
                  : <Tag>{t("未配置")}</Tag>}
                <HelpTip label={t("Cloudflare API Token（只读部署记录）")} help={t("配置一次后，平台在服务端用它读取 Pages 项目的部署记录，自动列出可用的预览 hash，不用再去控制台复制。Token 只保存在服务端，不会下发到浏览器，界面只显示掩码。请只给最小权限：在 Cloudflare 控制台「我的个人资料 → API 令牌 → 创建令牌 → 自定义令牌」中，只添加 Account → Cloudflare Pages → Read 一项权限，并把账号资源限定为当前账号。不要使用 Global API Key，也不要给编辑/部署权限。")} />
              </Flexbox>
              <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
                <div style={{ flex: "1 1 12rem" }}>
                  <Field label={t("Cloudflare 账号 ID")}><Input value={cfAccountId} spellCheck={false} onChange={(e) => { setCfTouched(true); setCfAccountId(e.target.value); }} /></Field>
                </div>
                <div style={{ flex: "1 1 10rem" }}>
                  <Field label={t("Pages 项目名")}><Input value={cfProject} spellCheck={false} onChange={(e) => { setCfTouched(true); setCfProject(e.target.value); }} /></Field>
                </div>
                <div style={{ flex: "1 1 14rem" }}>
                  <Field label={t("API Token")} help={data.cf?.tokenHint ? t("留空表示不修改已保存的 Token") : undefined}>
                    <InputPassword value={cfToken} autoComplete="off" placeholder={data.cf?.tokenHint || ""} onChange={(e) => { setCfTouched(true); setCfToken(e.target.value); }} />
                  </Field>
                </div>
              </Flexbox>
              <Flexbox horizontal justify="flex-end" gap={8} style={{ flexWrap: "wrap" }}>
                {!!data.cf?.tokenHint && (
                  <Button htmlType="button" variant="outline" disabled={act.busy} onClick={() => setConfirmClearToken(true)}>{t("清除 Token")}</Button>
                )}
                {data.cf?.configured ? (
                  <Button htmlType="button" variant="outline" onClick={() => { setSelectedHashes([]); setDeploymentsOpen(true); void loadDeployments(1); }}>
                    {t("获取部署记录")}
                  </Button>
                ) : (
                  <Tooltip title={t("请先配置并保存 Cloudflare 账号 ID、Pages 项目名与 API Token")}>
                    <span style={{ display: "inline-flex" }}>
                      <Button htmlType="button" variant="outline" disabled>{t("获取部署记录")}</Button>
                    </span>
                  </Tooltip>
                )}
                <Button htmlType="button" variant="primary" loading={act.busy} disabled={act.busy} onClick={() => void act.perform(async () => {
                  await api("/api/preview-hash/cf-config", "PUT", { accountId: cfAccountId.trim(), project: cfProject.trim(), token: cfToken.trim() });
                  setCfToken(""); setCfTouched(false); resource.reload();
                }, t("Token 配置已保存"))}>{t("保存 Token 配置")}</Button>
              </Flexbox>
              <Modal
                open={deploymentsOpen}
                onCancel={() => { if (!act.busy) setDeploymentsOpen(false); }}
                title={t("获取部署记录")}
                width="min(100vw - 2rem, 64rem)"
                footer={(
                  <>
                    <Button htmlType="button" variant="outline" disabled={act.busy} onClick={() => setDeploymentsOpen(false)}>{t("取消")}</Button>
                    <Button htmlType="button" variant="primary" loading={act.busy} disabled={act.busy || !selectedHashes.length} onClick={() => void act.perform(async () => {
                      const answer = await api<{ added: number; skipped: number }>("/api/preview-hash/import", "POST", { hashes: selectedHashes });
                      setSelectedHashes([]); resource.reload(); emit("preview-hash:changed"); emit("services:changed");
                      act.setMessage(t("已添加 {{added}} 条 hash 记录，跳过 {{skipped}} 条已配置", { added: answer.added, skipped: answer.skipped }));
                    })}>
                      {t("添加所选 hash")} ({selectedHashes.length})
                    </Button>
                  </>
                )}
              >
                <Flexbox gap={8}>
                  {!!deployError && <Feedback inline error={deployError} />}
                  {!deployments && !deployError && <Text type="secondary" fontSize={13}>{t("正在加载…")}</Text>}
                  {!!deployments && (
                    <Table<Deployment>
                      size="small"
                      rowKey="hash"
                      dataSource={deployments.deployments}
                      loading={deployBusy}
                      scroll={{ x: true }}
                      rowSelection={{
                        selectedRowKeys: selectedHashes,
                        preserveSelectedRowKeys: true,
                        onChange: (keys) => {
                          const pageHashes = new Set(deployments.deployments.map((d) => d.hash));
                          const kept = selectedHashes.filter((h) => !pageHashes.has(h));
                          setSelectedHashes([...kept, ...keys.map(String).filter((h) => pageHashes.has(h))]);
                        },
                        getCheckboxProps: (record) => ({ disabled: configuredHashes.has(record.hash) }),
                      }}
                      pagination={{
                        current: deployments.page,
                        pageSize: deployments.perPage,
                        total: deployments.totalCount,
                        hideOnSinglePage: true,
                        onChange: (page) => void loadDeployments(page),
                      }}
                      columns={[
                        { title: t("预览 hash"), dataIndex: "hash", render: (value: string, record) => (
                          <Flexbox horizontal align="center" gap={6}>
                            <Text fontSize={13} style={configuredHashes.has(record.hash) ? { color: "var(--lobe-color-success, #52c41a)" } : undefined}>{value}</Text>
                            <a href={`https://${record.hash}.${data.platformDomain}/`} target="_blank" rel="noreferrer" title={t("打开")} aria-label={t("打开")} style={{ color: "var(--lobe-color-info, #1677ff)", display: "inline-flex", flex: "none" }}><ArrowUpRight size={14} /></a>
                            {configuredHashes.has(record.hash) && <Tag color="green">{t("已配置")}</Tag>}
                          </Flexbox>
                        ) },
                        { title: t("部署时间"), dataIndex: "createdOn", render: (value: string) => value ? new Date(value).toLocaleString() : "" },
                        { title: t("环境"), dataIndex: "environment" },
                        { title: t("部署状态"), dataIndex: "status", render: (value: string) => {
                          const status = (value || "").toLowerCase();
                          const color = status === "success" ? "green"
                            : ["failure", "failed", "error", "canceled", "cancelled"].includes(status) ? "red"
                            : ["active", "building", "deploying", "queued", "pending", "in_progress"].includes(status) ? "orange"
                            : undefined;
                          return <Tag color={color}>{value || "—"}</Tag>;
                        } },
                      ]}
                    />
                  )}
                </Flexbox>
              </Modal>
            </Flexbox>
            {!!data.mappings.length && (
              <Table<PreviewMapping>
                size="small"
                rowKey="id"
                dataSource={data.mappings}
                pagination={false}
                tableLayout="fixed"
                scroll={{ x: 988 }}
                columns={[
                  { title: t("序号"), width: 48, render: (_value, _record, index) => index + 1 },
                  { title: t("预览 hash"), dataIndex: "hash", width: 240, ellipsis: true, render: (value: string) => (
                    <Flexbox horizontal align="center" gap={6} style={{ flexWrap: "nowrap" }}>
                      <span style={{ whiteSpace: "nowrap" }}>{`${value}.${data.platformDomain}`}</span>
                      <a href={`https://${value}.${data.platformDomain}/`} target="_blank" rel="noreferrer" title={t("打开")} aria-label={t("打开")} style={{ color: "var(--lobe-color-info, #1677ff)", display: "inline-flex", flex: "none" }}><ArrowUpRight size={14} /></a>
                    </Flexbox>
                  ) },
                  { title: t("关联设备"), width: 180, ellipsis: true, render: (_value, m) => {
                    const owner = peers.find((peer) => peer.serverId === m.peerId);
                    return <span style={{ display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>{m.complete ? `@${m.peerAtName || m.peerName}:${m.port}` : "—"}{owner && <PeerOnlineDot peer={owner} />}</span>;
                  } },
                  { title: t("关联状态"), width: 210, render: (_value, m) => (
                    <Flexbox horizontal align="center" gap={6} style={{ flexWrap: "wrap" }}>
                      {m.serviceId
                        ? <Tag color="green">{t("服务")}：{m.serviceName}</Tag>
                        : m.complete ? <Tag>{t("未关联服务")}</Tag>
                        : <Tag color="orange">{t("未完成")}</Tag>}
                      {m.source === "auto"
                        ? <Tag color="blue">{t("自动")}{m.leaseExpires ? ` · ${t("到期")} ${new Date(m.leaseExpires).toLocaleDateString()}` : ""}</Tag>
                        : m.complete && <Tag>{t("永久")}</Tag>}
                    </Flexbox>
                  ) },
                  { title: t("备注"), dataIndex: "note", width: 110, ellipsis: true, render: (value: string) => <span title={value} style={{ whiteSpace: "nowrap" }}>{value}</span> },
                  { title: t("操作"), width: 200, fixed: compact ? undefined : "right", render: (_value, m) => (
                    <Flexbox horizontal align="center" gap={6} style={{ flexWrap: "nowrap" }}>
                      {m.complete ? (
                        <Switch checked={m.enabled} onChange={(value) => void act.perform(async () => {
                          const answer = await api<{ disabledConflict?: number }>(`/api/preview-hash/${m.id}`, "PATCH", {
                            hash: m.hash, peerId: m.peerId, port: m.port || null, serviceId: m.serviceId, note: m.note, enabled: value,
                          });
                          resource.reload(); emit("preview-hash:changed"); emit("services:changed");
                          if (answer.disabledConflict) act.setMessage(t("同一 hash 的旧启用记录已自动停用"));
                        })} />
                      ) : (
                        <Tooltip title={t("请先编辑并关联设备与端口后再启用")}>
                          <span style={{ display: "inline-flex" }}><Switch checked={m.enabled} disabled /></span>
                        </Tooltip>
                      )}
                      {m.complete ? (
                        <ActionIcon icon={ArrowLeftRight} size="small" title={t("转换")} aria-label={t("转换")} onClick={() => setConvertTarget(m)} />
                      ) : (
                        <Tooltip title={t("请先编辑并关联设备与端口后再转换")}>
                          <span style={{ display: "inline-flex" }}><ActionIcon icon={ArrowLeftRight} size="small" aria-label={t("转换")} disabled /></span>
                        </Tooltip>
                      )}
                      <ActionIcon icon={Pencil} size="small" title={t("编辑")} aria-label={t("编辑")} onClick={() => {
                        setEditingId(m.id); setHash(m.hash); setPort(m.port ? String(m.port) : ""); setNote(m.note); setFormOpen(true);
                        void loadServices(m.peerId).then((ok) => { if (ok) { setServiceId(m.serviceId); setServiceKey(m.serviceId); } });
                      }} />
                      <ActionIcon icon={Trash2} size="small" title={t("删除")} aria-label={t("删除")} danger onClick={() => setDeleteTarget(m)} />
                    </Flexbox>
                  ) },
                ]}
              />
            )}
            <Flexbox horizontal>
              <Button htmlType="button" variant="outline" onClick={() => { resetForm(); setFormOpen(true); }}>{t("添加映射")}</Button>
            </Flexbox>
            <Modal
              open={formOpen}
              onCancel={() => { if (!act.busy) { setFormOpen(false); resetForm(); } }}
              title={(
                <Flexbox horizontal align="center" gap={6}>
                  <span>{editingId ? t("编辑映射") : t("添加映射")}</span>
                  <HelpTip label={editingId ? t("编辑映射") : t("添加映射")} help={t("只填 hash 也能保存（未完成记录不能启用，可在服务菜单里被选择关联）。选择已设置的服务时按记录 id 关联：服务那边改了端口，这边自动跟随；改 hash，服务那边自动看到新 hash。")} />
                </Flexbox>
              )}
              width="min(100vw - 2rem, 52rem)"
              footer={(
                <>
                  <Button htmlType="button" variant="outline" disabled={act.busy} onClick={() => { setFormOpen(false); resetForm(); }}>{t("取消")}</Button>
                  <Button htmlType="button" variant="primary" loading={act.busy} disabled={act.busy || !hash.trim()} onClick={saveMapping}>
                    {editingId ? t("保存") : t("添加映射")}
                  </Button>
                </>
              )}
            >
            <Flexbox gap={8}>
              <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
                <div style={{ flex: "1 1 10rem" }}>
                  <Field label={t("预览 hash")}>
                    <Select
                      mode="tags" allowClear showSearch listHeight={280}
                      value={hash ? [hash] : []}
                      options={(() => {
                        const seen = new Set<string>();
                        const opts: { value: string; label: string }[] = [];
                        const editing = (data.mappings ?? []).find((m) => m.id === editingId);
                        if (editing && !seen.has(editing.hash)) {
                          seen.add(editing.hash);
                          opts.push({ value: editing.hash, label: `${editing.hash}（${t("当前")}）` });
                        }
                        for (const m of data.mappings ?? []) {
                          if (m.serviceId || seen.has(m.hash)) continue;
                          seen.add(m.hash);
                          opts.push({ value: m.hash, label: `${m.hash}（${m.complete ? t("未关联服务") : t("未完成")}）` });
                        }
                        for (const value of deploymentHashes) {
                          if (seen.has(value)) continue;
                          seen.add(value);
                          opts.push({ value, label: `${value}（${t("部署记录未绑定")}）` });
                        }
                        const query = hashSearch.trim().toLowerCase();
                        if (query && !seen.has(query)) opts.unshift({ value: query, label: t("添加「{{name}}」", { name: query }) });
                        return opts;
                      })()}
                      onChange={(value) => {
                        const list = Array.isArray(value) ? value.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean) : [];
                        setHash(list[list.length - 1] ?? "");
                        setHashSearch("");
                      }}
                      onSearch={setHashSearch}
                      onOpenChange={() => setHashSearch("")}
                      placeholder="95325690"
                      style={{ width: "100%" }}
                    />
                  </Field>
                </div>
                <div style={{ flex: "1 1 10rem" }}>
                  <Field label={t("关联设备")}>
                    <Choice
                      label={t("关联设备")} value={peerId} searchable placeholder={t("请选择设备")}
                      onChange={(value) => void loadServices(value)}
                      options={[
                        { value: "", label: t("请选择设备") },
                        ...peers.map((peer) => {
                          return {
                            value: peer.serverId,
                            label: (
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0, width: "100%" }}>
                                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  @{peer.atName} {peer.name}
                                </span>
                                <span style={{ marginLeft: "auto", flexShrink: 0, display: "inline-flex" }}><PeerOnlineDot peer={peer} /></span>
                              </span>
                            ),
                          };
                        }),
                      ]}
                    />
                  </Field>
                </div>
                <div style={{ flex: "1 1 10rem" }}>
                  <Field label={t("选择服务（回显端口）")}>
                    <Choice
                      label={t("选择服务（回显端口）")} value={serviceKey} disabled={!peerId} searchable
                      onChange={(value) => {
                        setServiceKey(value);
                        const svc = services.find((item) => (item.id || `port:${item.port}`) === value);
                        setServiceId(svc?.id ?? "");
                        if (svc) setPort(String(svc.port));
                      }}
                      options={[
                        { value: "", label: t("手动填端口") },
                        ...services.map((svc) => ({
                          value: svc.id || `port:${svc.port}`,
                          label: `${svc.name || t("端口")} :${svc.port}`,
                        })),
                      ]}
                    />
                  </Field>
                </div>
                <div style={{ flex: "0 1 7rem" }}>
                  <Field label={t("端口")} help={serviceId ? t("已关联服务，端口由服务决定，不可修改") : undefined}>
                    <Input type="number" min={1} max={65535} value={port} disabled={!!serviceId} onChange={(e) => setPort(e.target.value)} />
                  </Field>
                </div>
                <div style={{ flex: "1 1 10rem" }}>
                  <Field label={t("备注")}><Input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} /></Field>
                </div>
              </Flexbox>
            </Flexbox>
            </Modal>
            {confirmClearToken && (
              <ConfirmAction
                title={t("清除 Cloudflare API Token")}
                description={t("清除已保存的 Cloudflare API Token？清除后将无法获取部署记录或自动分配新 hash，已有映射不受影响。")}
                label={t("确认清除")}
                onClose={() => setConfirmClearToken(false)}
                action={async () => {
                  await api("/api/preview-hash/cf-config", "PUT", { accountId: cfAccountId.trim(), project: cfProject.trim(), clearToken: true });
                  setCfToken(""); setCfTouched(false); setDeployments(null); setDeploymentsOpen(false);
                  resource.reload(); emit("preview-hash:changed"); emit("services:changed");
                  act.setMessage(t("Token 已清除"));
                }}
              />
            )}
            {!!convertTarget && (
              <ConfirmAction
                title={t("转换")}
                description={convertTarget.source === "auto"
                  ? t("是否将当前预览 hash 绑定策略调整为永久？")
                  : t("是否将当前预览 hash 绑定策略调整为临时？")}
                label={t("转换")}
                danger={false}
                onClose={() => setConvertTarget(null)}
                action={async () => {
                  const target = convertTarget;
                  const toAuto = target.source !== "auto";
                  await api(`/api/preview-hash/${target.id}`, "PATCH", {
                    hash: target.hash, peerId: target.peerId, port: target.port || null,
                    serviceId: target.serviceId, note: target.note, enabled: target.enabled,
                    source: toAuto ? "auto" : "manual",
                  });
                  resource.reload(); emit("preview-hash:changed"); emit("services:changed");
                  act.setMessage(toAuto ? t("绑定策略已调整为临时") : t("绑定策略已调整为永久"));
                }}
              />
            )}
            {!!deleteTarget && (
              <ConfirmAction
                title={t("删除预览 hash 映射")}
                description={t("确定删除预览 hash {{hash}} 的映射吗？", { hash: deleteTarget.hash })}
                onClose={() => setDeleteTarget(null)}
                action={async () => {
                  await api(`/api/preview-hash/${deleteTarget.id}`, "DELETE");
                  resource.reload(); emit("preview-hash:changed"); emit("services:changed");
                  act.setMessage(t("预览 hash 映射已删除"));
                }}
              />
            )}
          </>
        )}
      </Flexbox>
  );
  return (
    <>
      {bare ? content : <Block variant="outlined" padding={16}>{content}</Block>}
      <StaleHashDialog cleaned={cleanedHashes} onClose={() => setCleanedHashes([])} />
    </>
  );
}
