import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Copy, Eye, EyeOff, FolderOpen, Pencil, RotateCw, SquareTerminal, Trash2 } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { ActionIcon, Block, Button, Flexbox, Input, Select, Switch, Tag, Text, TextArea } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { Choice, ConfirmAction, Field, HelpTip } from "@/components/form-tools";
import { PeerOnlineDot } from "@/components/peer-online-dot";
import { Feedback, PageHeading, Pager, timestamp } from "@/components/page-tools";
import type { Peer } from "@/hooks/use-peers";
import { useAction } from "@/hooks/use-resource";
import { api, errorMessage } from "@/lib/api";
import { emitBus } from "@/lib/event-bus";
import { uiMessage, type UiMessage } from "@/lib/message";

function pairingInfo(text: string) {
  const encoded = text.trim().match(/offer=([^&#\s]+)|#(.+)$/)?.slice(1).find(Boolean) ?? text.trim();
  if (!encoded || encoded.length > 65536) return null;
  try {
    const decoded = atob(decodeURIComponent(encoded).replace(/-/g, "+").replace(/_/g, "/"));
    const json: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(decoded, (character) => character.charCodeAt(0))));
    const info = { serverId: "", relay: "" };
    function visit(value: unknown, depth: number) {
      if (!value || typeof value !== "object" || depth > 3) return;
      for (const [key, child] of Object.entries(value)) {
        if (typeof child === "string") {
          if (!info.serverId && /^srv_[A-Za-z0-9_-]+$/.test(child)) info.serverId = child;
          if (!info.relay && /relay|^host$|^endpoint$/i.test(key) && /[.:]/.test(child)) info.relay = child.replace(/^[^:]+:\/\//, "").split("/")[0];
        } else visit(child, depth + 1);
      }
    }
    visit(json, 0);
    return info.serverId || info.relay ? info : null;
  } catch { return null; }
}

type CredData = {
  paseo?: { serverId?: string; relay?: string; offerLink?: string };
  ssh?: { host?: string; port?: number; user?: string; auth?: string; credential?: string };
  kettu?: Record<string, unknown>;
};

function CredentialRows({ rows }: { rows: Array<[string, string]> }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState("");
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const shown = rows.filter(([, value]) => value);
  if (!shown.length) return <Text type="secondary" fontSize={12}>{t("该通道暂无已存凭证")}</Text>;
  return (
    <Flexbox gap={6}>
      {shown.map(([label, value]) => (
        <Flexbox key={label} horizontal gap={8} align="flex-start">
          <Text type="secondary" fontSize={12} style={{ flex: "0 0 7rem", paddingTop: 4 }}>{label}</Text>
          <Text fontSize={12} style={{ flex: 1, minWidth: 0, wordBreak: "break-all", fontFamily: "ui-monospace, monospace", whiteSpace: "pre-wrap" }}>{value}</Text>
          <ActionIcon
            icon={Copy} size="small"
            title={copied === label ? t("已复制") : t("复制")}
            aria-label={`${t("复制")} ${label}`}
            onClick={() => {
              void navigator.clipboard?.writeText(value).then(() => {
                setCopied(label);
                window.clearTimeout(copiedTimer.current);
                copiedTimer.current = window.setTimeout(() => setCopied(""), 2000);
              }).catch(() => {});
            }}
          />
        </Flexbox>
      ))}
    </Flexbox>
  );
}

function ChannelCard({ title, configured, open, onToggle, children }: {
  title: string; configured: boolean; open: boolean; onToggle?: () => void; children: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <Block variant="outlined" padding={12}>
      <Flexbox gap={12}>
        <Flexbox horizontal align="center" gap={8}>
          <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{title}</Text>
          <Tag color={configured ? "green" : "default"}>{configured ? t("已配置") : t("未配置")}</Tag>
          {onToggle && (
            <Button htmlType="button" size="small" variant="ghost" style={{ marginInlineStart: "auto" }} onClick={onToggle}>
              {open ? t("收起") : t("添加 {{name}} 通道", { name: title })}
            </Button>
          )}
        </Flexbox>
        {open && children}
      </Flexbox>
    </Block>
  );
}

function DeviceEditor({ peer, groupPool, onClose, onSaved }: { peer?: Peer; groupPool: string[]; onClose: () => void; onSaved: (text: UiMessage) => void }) {
  const { t } = useTranslation();
  const field = useId();
  const [kind, setKind] = useState("paseo");
  const [auth, setAuth] = useState(peer?.channels?.ssh?.auth ?? peer?.cloud?.auth ?? "key");
  const initialSshAuth = peer?.channels?.ssh?.auth ?? peer?.cloud?.auth ?? "key";
  const [testResults, setTestResults] = useState<Record<string, string>>({});
  const [testingChannels, setTestingChannels] = useState<Record<string, boolean>>({});
  const setTestResult = (channel: string, value: string) => setTestResults((cur) => ({ ...cur, [channel]: value }));
  const [linkInfo, setLinkInfo] = useState<ReturnType<typeof pairingInfo>>(null);
  const [creds, setCreds] = useState<CredData | null>(null);
  const [credError, setCredError] = useState("");
  const [credOpen, setCredOpen] = useState<Record<string, boolean>>({});
  const [openChannels, setOpenChannels] = useState<Record<string, boolean>>(() => ({
    paseo: !!peer?.channels?.paseo, kettu: !!peer?.channels?.kettu, ssh: !!peer?.channels?.ssh,
  }));
  const [kettuAccount, setKettuAccount] = useState<Record<string, unknown> | null>(null);
  const [kettuAccountClear, setKettuAccountClear] = useState(false);
  const [kettuLogin, setKettuLogin] = useState<{ userCode: string; uri: string; status: string } | null>(null);
  const [kettuPolling, setKettuPolling] = useState(false);
  const kettuPollAbort = useRef<AbortController | null>(null);
  const kettuPollGen = useRef(0);
  const [kettuLinkAt, setKettuLinkAt] = useState(0);
  const [kettuNow, setKettuNow] = useState(0);
  useEffect(() => {
    if (!kettuLinkAt) return;
    const timer = setInterval(() => setKettuNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [kettuLinkAt]);
  const [kettuRoute, setKettuRoute] = useState("");
  const kettuLeft = kettuLinkAt ? Math.max(0, 300 - Math.floor((kettuNow - kettuLinkAt) / 1000)) : 0;

  function cancelKettuPoll() {
    kettuPollGen.current += 1;
    kettuPollAbort.current?.abort();
    kettuPollAbort.current = null;
    setKettuPolling(false);
  }
  useEffect(() => () => { cancelKettuPoll(); }, []);

  function handleClose() {
    if (result.busy) return;
    cancelKettuPoll();
    onClose();
  }

  function abortableWait(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve) => {
      if (signal.aborted) { resolve(); return; }
      const timer = window.setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        window.clearTimeout(timer);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function startKettuLogin() {
    cancelKettuPoll();
    const gen = ++kettuPollGen.current;
    const controller = new AbortController();
    kettuPollAbort.current = controller;
    setKettuPolling(true);
    try {
      setKettuLogin({ userCode: "", uri: "", status: t("正在获取登录码…") });
      const start = await api<{ deviceCode: string; userCode: string; verificationUri: string; verificationUriComplete: string; interval: number; expiresIn: number }>("/api/clients/kettu/account/start", "POST", {}, controller.signal);
      if (controller.signal.aborted || gen !== kettuPollGen.current) return;
      const uri = start.verificationUriComplete || start.verificationUri;
      setKettuLogin({ userCode: start.userCode, uri, status: t("在打开的页面确认登录后，这里会自动完成") });
      const deadline = Date.now() + (start.expiresIn || 600) * 1000;
      let waitMs = Math.max(1, start.interval || 5) * 1000;
      while (Date.now() < deadline) {
        await abortableWait(waitMs, controller.signal);
        if (controller.signal.aborted || gen !== kettuPollGen.current) return;
        const poll = await api<{ pending?: boolean; slowDown?: boolean; account?: Record<string, unknown> }>("/api/clients/kettu/account/poll", "POST", { deviceCode: start.deviceCode }, controller.signal);
        if (controller.signal.aborted || gen !== kettuPollGen.current) return;
        if (poll.account) {
          setKettuAccount(poll.account);
          setKettuAccountClear(false);
          setKettuLogin({ userCode: start.userCode, uri, status: t("Kettu 账号已登录，保存设备后生效") });
          return;
        }
        if (poll.slowDown) waitMs += 5000;
      }
      if (!controller.signal.aborted && gen === kettuPollGen.current) {
        setKettuLogin({ userCode: start.userCode, uri, status: t("登录码已过期，请重新登录") });
      }
    } catch (e) {
      if (!controller.signal.aborted && gen === kettuPollGen.current) {
        setKettuLogin({ userCode: "", uri: "", status: errorMessage(e) });
      }
    } finally {
      if (gen === kettuPollGen.current) {
        kettuPollAbort.current = null;
        setKettuPolling(false);
      }
    }
  }
  async function toggleCredentials(channel: string) {
    if (!peer) return;
    if (credOpen[channel]) {
      const next = { ...credOpen, [channel]: false };
      setCredOpen(next);
      if (!Object.values(next).some(Boolean)) {
        setCreds(null);
        setCredError("");
      }
      return;
    }
    setCredOpen((cur) => ({ ...cur, [channel]: true }));
    if (creds) return;
    try {
      setCreds(await api<CredData>(`/api/peers/${encodeURIComponent(peer.serverId)}/credentials`, "POST", {}));
      setCredError("");
    } catch (e) { setCredError(errorMessage(e)); }
  }
  function credToggle(channel: string) {
    if (!peer) return null;
    return (
      <div>
        <Button htmlType="button" size="small" variant="outline" icon={credOpen[channel] ? <EyeOff size={14} /> : <Eye size={14} />} onClick={() => void toggleCredentials(channel)}>
          {credOpen[channel] ? t("隐藏凭证") : t("查看凭证")}
        </Button>
      </div>
    );
  }
  async function testChannel(channel: "paseo" | "kettu" | "ssh", form: HTMLFormElement | null) {
    if (testingChannels[channel]) return;
    const fd = form ? new FormData(form) : null;
    setTestingChannels((cur) => ({ ...cur, [channel]: true }));
    setTestResult(channel, t("测试中…"));
    try {
      if (channel === "paseo") {
        const r = await api<{ ok: boolean; serverId?: string; relay?: string; error?: string }>("/api/clients/paseo/test", "POST", { offer: String(fd?.get("offer") || "") });
        setTestResult("paseo", r.ok ? `${t("连接成功")} ${r.serverId || ""} ${r.relay || ""}`.trim() : `${t("连接失败")}：${r.error || ""}`);
      } else if (channel === "kettu") {
        const r = await api<{ ok: boolean; route?: string; relays?: string[]; error?: string }>("/api/clients/kettu/test", "POST", { link: String(fd?.get("kettuLink") || "") });
        setTestResult("kettu", r.ok ? `${t("链接有效")} ${r.route || ""} ${(r.relays || []).join(" ")}`.trim() : `${t("连接失败")}：${r.error || ""}`);
      } else {
        const r = await api<{ ok: boolean; banner?: string; error?: string }>("/api/clients/ssh/test", "POST", { host: String(fd?.get("host") || ""), port: Number(fd?.get("port") || 22) });
        setTestResult("ssh", r.ok ? `${t("连接成功")} ${r.banner || ""}`.trim() : `${t("连接失败")}：${r.error || ""}`);
      }
    } catch (e) {
      setTestResult(channel, errorMessage(e));
    } finally {
      setTestingChannels((cur) => ({ ...cur, [channel]: false }));
    }
  }
  const [shellMode, setShellMode] = useState(peer?.termCfg?.shellMode ?? "default");
  const [svcPublic, setSvcPublic] = useState(peer?.svcPublic ?? "inherit");
  const [commands, setCommands] = useState(() => (peer?.termCfg?.startupCmds ?? []).map((value, index) => ({ key: String(index), value })));
  const [groups, setGroups] = useState(() => [...new Set((peer?.groups ?? []).map((group) => group.trim()).filter(Boolean))]);
  const [groupSearch, setGroupSearch] = useState("");
  const result = useAction();

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const raw = (name: string) => String(fields.get(name) ?? "");
    const get = (name: string) => raw(name).trim();
    const common = { name: get("name"), atName: get("atName"), groups, note: get("note") };
    void result.perform(async () => {
      if (peer) {
        const termCfg = { shellMode, shellCmd: get("shellCmd"), startupCmds: commands.map((command) => command.value.trim()).filter(Boolean) };
        await api(`/api/peers/${encodeURIComponent(peer.serverId)}`, "PATCH", {
          ...common, serverId: peer.serverId, relay: peer.relay ?? "", termCfg, svcPublic,
          ...(peer.channels?.paseo || get("offer") ? { paseoCwd: get("cwd"), paseoFilesDir: get("filesDir"), paseoOffer: get("offer"), paseoProvider: get("provider") } : {}),
          ...(peer.channels?.ssh || get("host") ? { sshSandboxDir: get("sandboxDir"), sshHost: get("host"), sshPort: Number(get("port")) || 22, sshUser: get("user"), sshAuth: auth, sshCredential: raw(auth === "key" ? "privateKey" : "password"), sshFingerprint: get("fingerprint") } : {}),
          ...(peer.channels?.kettu || get("kettuLink") || kettuAccount || get("kettuAccountToken") || kettuAccountClear ? { kettuLink: get("kettuLink"), kettuSandboxDir: get("kettuSandboxDir"), kettuAccountToken: get("kettuAccountToken"), ...(kettuAccount ? { kettuAccount } : {}), ...(kettuAccountClear ? { kettuAccountClear: true } : {}) } : {}),
        });
        onSaved(uiMessage("设备已保存"));
      } else if (kind === "kettu") {
        await api("/api/clients/kettu", "POST", { ...common, link: get("kettuLink"), sandboxDir: get("kettuSandboxDir"), kettuAccountToken: get("kettuAccountToken"), ...(kettuAccount ? { kettuAccount } : {}) });
        onSaved(uiMessage("Kettu 设备已添加，云端将自动连接"));
      } else if (kind === "paseo") {
        await api("/api/clients/paseo", "POST", { ...common, offer: get("offer"), cwd: get("cwd"), provider: get("provider"), filesDir: get("filesDir") });
        onSaved(uiMessage("Paseo 设备已添加，云端将自动连接"));
      } else {
        await api("/api/clients/ssh", "POST", {
          ...common, host: get("host"), port: Number(get("port")), user: get("user"), auth, fingerprint: get("fingerprint"), sandboxDir: get("sandboxDir"),
          privateKey: auth === "key" ? raw("privateKey") : "", password: auth === "password" ? raw("password") : "",
        });
        onSaved(uiMessage("SSH 设备已添加，云端将探测连接"));
      }
      cancelKettuPoll();
      onClose();
    });
  }

  return (
    <Modal
      open
      onCancel={handleClose}
      title={peer ? t("编辑 @{{name}}", { name: peer.atName }) : (
        <Flexbox horizontal align="center" gap={6}>
          <span>{t("添加设备")}</span>
          <HelpTip label={t("添加设备")} help={t("选择 Paseo 配对、Kettu 配对或 SSH 直连。连接凭证由云端加密保存。")} />
        </Flexbox>
      )}
      width="min(100vw - 2rem, 42rem)"
      footer={null}
    >
      <form onSubmit={save}>
        <Flexbox gap={12}>
          {peer && <Text type="secondary" fontSize={13}>{t("设备 ID {{id}}", { id: peer.serverId })}</Text>}
          <Block variant="outlined" padding={12}>
            <Flexbox gap={12}>
              <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("基本信息")}</Text>
          <div className="form-grid">
            <Field label={t("名称")} htmlFor={`${field}-name`}><Input id={`${field}-name`} name="name" maxLength={64} defaultValue={peer?.name} placeholder={t("设备显示名称")} /></Field>
            <Field label={t("@名")} htmlFor={`${field}-at`}><Input id={`${field}-at`} name="atName" required maxLength={40} pattern="[a-z0-9][a-z0-9_\-]*" defaultValue={peer?.atName} placeholder={t("小写字母或数字开头")} /></Field>
            <Field label={t("分组")} htmlFor={`${field}-groups`}>
              <Select
                id={`${field}-groups`}
                mode="tags"
                value={groups}
                options={[
                  ...(groupSearch.trim() && !groupPool.includes(groupSearch.trim()) && !groups.includes(groupSearch.trim())
                    ? [{ value: groupSearch.trim(), label: t("添加「{{name}}」", { name: groupSearch.trim() }) }]
                    : []),
                  ...groupPool.map((group) => ({ value: group, label: group })),
                ]}
                onChange={(value) => {
                  setGroups(Array.isArray(value) ? [...new Set(value.map((group) => String(group).trim()).filter(Boolean))] : []);
                  setGroupSearch("");
                }}
                onSearch={setGroupSearch}
                onOpenChange={() => setGroupSearch("")}
                placeholder={t("输入新分组后回车")}
                listHeight={280}
                style={{ width: "100%" }}
              />
            </Field>
            <Field label={t("备注")} htmlFor={`${field}-note`}><Input id={`${field}-note`} name="note" defaultValue={peer?.note} /></Field>
          </div>
            </Flexbox>
          </Block>
          {!peer && <Field label={t("连接类型")} htmlFor={`${field}-kind`}><Choice id={`${field}-kind`} value={kind} onChange={(next) => { cancelKettuPoll(); setKind(next); }} options={[{ value: "paseo", label: t("Paseo 配对") }, { value: "kettu", label: t("Kettu 配对") }, { value: "ssh", label: t("SSH 直连") }]} /></Field>}
          {(!peer ? kind === "paseo" : true) && (
            <ChannelCard
              title="Paseo"
              configured={!!peer?.channels?.paseo}
              open={!peer || !!openChannels.paseo}
              onToggle={peer && !peer.channels?.paseo ? () => setOpenChannels((cur) => ({ ...cur, paseo: !cur.paseo })) : undefined}
            >
            <Flexbox gap={12}>
              {credToggle("paseo")}
              {credOpen.paseo && (credError ? <Text type="danger" fontSize={12}>{credError}</Text> : creds ? <CredentialRows rows={[[t("Paseo 配对链接"), creds.paseo?.offerLink ?? ""], [t("设备 ID {{id}}", { id: "" }).trim(), creds.paseo?.serverId ?? ""], [t("中继地址"), creds.paseo?.relay ?? ""]]} /> : <Text type="secondary" fontSize={12}>{t("正在读取凭证…")}</Text>)}
              <Field label={t("完整 Paseo 配对链接")} htmlFor={`${field}-offer`}><Input id={`${field}-offer`} name="offer" type="password" required={!peer || (!peer.channels?.paseo && !!openChannels.paseo)} placeholder={peer?.channels?.paseo ? t("留空保持不变") : undefined} autoComplete="off" onChange={(event) => setLinkInfo(pairingInfo(event.target.value))} /></Field>
              {linkInfo && <Text type="secondary" fontSize={12} style={{ wordBreak: "break-all" }}>{t("已解析")} {linkInfo.serverId} {linkInfo.relay}</Text>}
              <Field label={t("默认 Provider（可选）")} htmlFor={`${field}-provider`}><Input id={`${field}-provider`} name="provider" defaultValue={peer?.channels?.paseo?.provider} /></Field>
              <Flexbox horizontal gap={8} align="center"><Button htmlType="button" size="small" variant="outline" loading={!!testingChannels.paseo} disabled={!!testingChannels.paseo} onClick={(event) => { void testChannel("paseo", (event.currentTarget as HTMLElement).closest("form")); }}>{t("测试连接")}</Button>{testResults.paseo && <Text type="secondary" fontSize={12}>{testResults.paseo}</Text>}</Flexbox>
              <div className="form-grid">
              <Field label={t("派活目录 cwd")} htmlFor={`${field}-cwd`}><Input id={`${field}-cwd`} name="cwd" defaultValue={peer?.channels?.paseo?.cwd} placeholder={t("留空使用 daemon 默认目录")} /></Field>
              <Field label={t("文件落点 files_dir")} htmlFor={`${field}-files`}><Input id={`${field}-files`} name="filesDir" defaultValue={peer?.channels?.paseo?.filesDir} /></Field>
            </div>
            </Flexbox>
            </ChannelCard>
          )}
          {(!peer ? kind === "kettu" : true) && (
            <ChannelCard
              title="Kettu"
              configured={!!peer?.channels?.kettu}
              open={!peer || !!openChannels.kettu}
              onToggle={peer && !peer.channels?.kettu ? () => setOpenChannels((cur) => ({ ...cur, kettu: !cur.kettu })) : undefined}
            >
            <Flexbox gap={12}>
              {credToggle("kettu")}
              {credOpen.kettu && (credError ? <Text type="danger" fontSize={12}>{credError}</Text> : creds ? (
                <Flexbox gap={6}>
                  <Flexbox horizontal align="center" gap={6}>
                    <Text type="secondary" fontSize={12}>{t("已保存的连接凭证")}</Text>
                    <HelpTip label={t("已保存的连接凭证")} help={t("Kettu 配对链接为一次性（5 分钟），配对后已消耗；以下为平台保存的连接凭证。")} />
                  </Flexbox>
                  <CredentialRows rows={[
                    [t("主机公钥"), String(creds.kettu?.hostPub ?? "")],
                    [t("平台设备私钥"), String(creds.kettu?.devicePriv ?? "")],
                    [t("中继地址"), Array.isArray(creds.kettu?.relays) ? (creds.kettu.relays as string[]).join("\n") : String(creds.kettu?.relay ?? "")],
                    [t("直连地址"), Array.isArray(creds.kettu?.direct) ? (creds.kettu.direct as string[]).join("\n") : ""],
                    [t("账号凭证"), creds.kettu?.account ? JSON.stringify(creds.kettu.account, null, 2) : ""],
                  ]} />
                </Flexbox>
              ) : <Text type="secondary" fontSize={12}>{t("正在读取凭证…")}</Text>)}
              <Block variant="outlined" padding={12}>
                <Flexbox gap={8}>
                  <Text fontSize={13} strong>{t("第 1 步 · 登录 Kettu 账号（仅官方中继）")}</Text>
                  {(kettuRoute === "own" || kettuRoute === "direct") ? (
                    <Text type="secondary" fontSize={12}>{kettuRoute === "own" ? t("已识别：自建中继 — 跳过登录，直接添加") : t("已识别：直连 — 跳过登录，直接添加")}</Text>
                  ) : (
                    <Flexbox gap={8}>
                      <Field label={t("Kettu 账号凭证（可选，仅官方中继）")} htmlFor={`${field}-kettu-account`} help={t("自建中继/直连不填。官方中继推荐点「登录 Kettu 账号」自动续期；也可手动粘贴账号 access token 或 kr1. relay token（短命，过期需重填）。凭证加密保存。")}>
                      <Input id={`${field}-kettu-account`} name="kettuAccountToken" type="password" autoComplete="off" placeholder={peer?.channels?.kettu?.accountMask ? `${t("已配置")} ${peer.channels.kettu.accountMask}，${t("留空保持不变")}` : t("可选，留空不使用账号凭证")} onChange={() => setKettuAccountClear(false)} />
                      </Field>
                      <Flexbox horizontal gap={8} align="center" style={{ flexWrap: "wrap" }}>
                      <Button htmlType="button" size="small" variant="outline" loading={kettuPolling} disabled={kettuPolling} onClick={() => void startKettuLogin()}>{t("登录 Kettu 账号")}</Button>
                      {(peer?.channels?.kettu?.accountMask || kettuAccount) && !kettuAccountClear && <Button htmlType="button" size="small" variant="ghost" danger onClick={() => { cancelKettuPoll(); setKettuAccount(null); setKettuAccountClear(true); setKettuLogin(null); }}>{t("清除账号凭证")}</Button>}
                      {kettuAccountClear && <Text type="secondary" fontSize={12}>{t("保存后清除账号凭证")}</Text>}
                      {peer?.channels?.kettu?.accountMask && !kettuAccount && !kettuAccountClear && <Text type="secondary" fontSize={12}>{t("已配置")} {peer.channels.kettu.accountMask}</Text>}
                      </Flexbox>
                      {kettuLogin && <Text type="secondary" fontSize={12} style={{ wordBreak: "break-all" }}>{kettuLogin.userCode && <>{t("登录码")} {kettuLogin.userCode} · </>}{kettuLogin.uri && <a href={kettuLogin.uri} target="_blank" rel="noreferrer">{kettuLogin.uri}</a>} {kettuLogin.status}</Text>}
                    </Flexbox>
                  )}
                </Flexbox>
              </Block>
              <Block variant="outlined" padding={12}>
                <Flexbox gap={8}>
                  <Flexbox horizontal align="center" gap={6}>
                    <Text fontSize={13} strong>{t("第 2 步 · 生成并粘贴配对链接")}</Text>
                    <HelpTip label={t("生成并粘贴配对链接")} help={peer
                      ? `${t("在机器上运行 kettu pair -y 生成链接（不加 -y 时机器终端会询问是否批准，须在终端确认）。")} ${t("第 3 步 · 5 分钟内点保存完成配对。测试连接只校验链接格式，不消耗配对码。")}`
                      : `${t("在机器上运行 kettu pair -y 生成链接（不加 -y 时机器终端会询问是否批准，须在终端确认）。")} ${t("第 3 步 · 5 分钟内点添加完成配对。测试连接只校验链接格式，不消耗配对码。")}`} />
                  </Flexbox>
                  <Field label={t("Kettu 配对链接")} htmlFor={`${field}-kettu-link`} help={t("在设备上运行 kettu pair 生成链接（5 分钟内有效），粘贴后云端立即完成配对；自建中继或直连地址包含在链接里、免账号。官方中继还需先完成第 1 步同一 Kettu 账号登录（设备已登录不算，平台作为连接方也要证明账号）。")}>
                  <Input id={`${field}-kettu-link`} name="kettuLink" type="password" required={!peer || (!peer.channels?.kettu && !!openChannels.kettu)} placeholder={peer?.channels?.kettu ? t("留空保持不变，填新链接重新配对") : "https://kettu.sh/pair#…"} autoComplete="off" onChange={(event) => { const v = event.target.value.trim(); if (v) { setKettuLinkAt(Date.now()); setKettuNow(Date.now()); try { const raw = atob((v.split("#")[1] || v).replace(/-/g, "+").replace(/_/g, "/")); setKettuRoute(/relay\.kettu\.sh/.test(raw) ? "official" : /https?:\/\//.test(raw) ? "own" : "direct"); } catch { setKettuRoute(""); } } else { setKettuLinkAt(0); setKettuRoute(""); } }} />
                  </Field>
                  {kettuRoute && <Text type="secondary" fontSize={12}>{kettuRoute === "official" ? t("已识别：官方中继 — 需要第 1 步登录同一 Kettu 账号") : kettuRoute === "own" ? t("已识别：自建中继 — 跳过登录，直接添加") : t("已识别：直连 — 跳过登录，直接添加")}</Text>}
                  {kettuLinkAt > 0 && <Text type={kettuLeft > 0 ? "secondary" : "danger"} fontSize={12}>{kettuLeft > 0 ? t("链接已粘贴，请在 {{m}}:{{s}} 内点{{action}}（按粘贴时刻估算，链接实际生成时刻更早）", { m: Math.floor(kettuLeft / 60), s: String(kettuLeft % 60).padStart(2, "0"), action: peer ? t("保存") : t("添加") }) : t("可能已超过 5 分钟，请在机器上重新运行 kettu pair -y 生成新链接")}</Text>}
                  {peer?.channels?.kettu && <Text type="secondary" fontSize={12}>{t("Kettu 通道")}{peer.channels.kettu.relay ? ` · ${peer.channels.kettu.relay}` : ""}{peer.channels.kettu.hostId ? ` · ${peer.channels.kettu.hostId}` : ""}</Text>}
                  <Flexbox horizontal gap={8} align="center"><Button htmlType="button" size="small" variant="outline" loading={!!testingChannels.kettu} disabled={!!testingChannels.kettu} onClick={(event) => { void testChannel("kettu", (event.currentTarget as HTMLElement).closest("form")); }}>{t("测试连接")}</Button>{testResults.kettu && <Text type="secondary" fontSize={12}>{testResults.kettu}</Text>}</Flexbox>
                </Flexbox>
              </Block>
              <Field label={t("文件落点 sandboxDir")} htmlFor={`${field}-kettu-sandbox`}><Input id={`${field}-kettu-sandbox`} name="kettuSandboxDir" defaultValue={peer?.channels?.kettu?.sandboxDir} placeholder="~/.paseo_term/upload_files" /></Field>
            </Flexbox>
            </ChannelCard>
          )}
          {(!peer ? kind === "ssh" : true) && (
            <ChannelCard
              title="SSH"
              configured={!!peer?.channels?.ssh}
              open={!peer || !!openChannels.ssh}
              onToggle={peer && !peer.channels?.ssh ? () => setOpenChannels((cur) => ({ ...cur, ssh: !cur.ssh })) : undefined}
            >
            <Flexbox gap={12}>
              {credToggle("ssh")}
              {credOpen.ssh && (credError ? <Text type="danger" fontSize={12}>{credError}</Text> : creds ? <CredentialRows rows={[[t("主机"), creds.ssh?.host ? `${creds.ssh.host}:${creds.ssh.port ?? 22}` : ""], [t("用户"), creds.ssh?.user ?? ""], [creds.ssh?.auth === "password" ? t("SSH 密码") : t("OpenSSH 私钥全文"), creds.ssh?.credential ?? ""]]} /> : <Text type="secondary" fontSize={12}>{t("正在读取凭证…")}</Text>)}
              <div className="form-grid-3">
                <Field label={t("主机")} htmlFor={`${field}-host`}><Input id={`${field}-host`} name="host" required={!peer || (!peer.channels?.ssh && !!openChannels.ssh)} defaultValue={peer?.channels?.ssh?.host} /></Field>
                <Field label={t("端口")} htmlFor={`${field}-port`}><Input id={`${field}-port`} name="port" type="number" required min={1} max={65535} defaultValue={peer?.channels?.ssh?.port ?? 22} /></Field>
                <Field label={t("用户")} htmlFor={`${field}-user`}><Input id={`${field}-user`} name="user" required={!peer || (!peer.channels?.ssh && !!openChannels.ssh)} defaultValue={peer?.channels?.ssh?.user} /></Field>
              </div>
              <Field label={t("认证方式")} htmlFor={`${field}-auth`}><Choice id={`${field}-auth`} value={auth} onChange={setAuth} options={[{ value: "key", label: t("私钥") }, { value: "password", label: t("密码") }]} /></Field>
              {auth === "key"
                ? <Field label={t("OpenSSH 私钥全文")} htmlFor={`${field}-private`}><TextArea id={`${field}-private`} name="privateKey" spellCheck={false} required={!peer || (!peer.channels?.ssh && !!openChannels.ssh) || (!!peer?.channels?.ssh && auth !== initialSshAuth)} placeholder={peer?.channels?.ssh && auth === initialSshAuth ? t("留空保持不变") : undefined} autoSize={{ minRows: 4, maxRows: 10 }} /></Field>
                : <Field label={t("密码")} htmlFor={`${field}-pw`}><Input id={`${field}-pw`} name="password" type="password" required={!peer || (!peer.channels?.ssh && !!openChannels.ssh) || (!!peer?.channels?.ssh && auth !== initialSshAuth)} placeholder={peer?.channels?.ssh && auth === initialSshAuth ? t("留空保持不变") : undefined} autoComplete="off" /></Field>}
              <Field label={t("主机指纹（可选）")} htmlFor={`${field}-fingerprint`}><Input id={`${field}-fingerprint`} name="fingerprint" placeholder={t("SHA256:…，留空由首次连接记录")} defaultValue={peer?.channels?.ssh?.fingerprint} /></Field>
              <Flexbox horizontal gap={8} align="center"><Button htmlType="button" size="small" variant="outline" loading={!!testingChannels.ssh} disabled={!!testingChannels.ssh} onClick={(event) => { void testChannel("ssh", (event.currentTarget as HTMLElement).closest("form")); }}>{t("测试连接")}</Button>{testResults.ssh && <Text type="secondary" fontSize={12}>{testResults.ssh}</Text>}</Flexbox>
              <Field label={t("文件落点 sandboxDir")} htmlFor={`${field}-sandbox`}><Input id={`${field}-sandbox`} name="sandboxDir" defaultValue={peer?.channels?.ssh?.sandboxDir} placeholder="~/.paseo_term/upload_files" /></Field>
            </Flexbox>
            </ChannelCard>
          )}
          {peer && (
            <Block variant="outlined" padding={12}>
              <Flexbox gap={12}>
                <Flexbox horizontal align="center" gap={6}>
                  <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("终端默认配置")}</Text>
                  <HelpTip label={t("终端默认配置")} help={t("启动命令在每次新建终端时按顺序执行。")} />
                </Flexbox>
                <Field label={t("Shell 模式")} htmlFor={`${field}-shell`}><Choice id={`${field}-shell`} value={shellMode} onChange={setShellMode} options={[{ value: "default", label: t("跟随默认（bash 优先）") }, { value: "native", label: t("原始默认") }, { value: "custom", label: t("自定义 shell") }]} /></Field>
                {shellMode === "custom" && <Field label={t("自定义 shell 命令")} htmlFor={`${field}-shellCmd`}><Input id={`${field}-shellCmd`} name="shellCmd" maxLength={512} required defaultValue={peer.termCfg?.shellCmd} /></Field>}
                {commands.map((command, index) => (
                  <Flexbox key={command.key} horizontal gap={8}>
                    <Input aria-label={t("启动命令 {{n}}", { n: index + 1 })} value={command.value} maxLength={4096} style={{ flex: 1 }} onChange={(event) => setCommands((current) => current.map((item) => item.key === command.key ? { ...item, value: event.target.value } : item))} />
                    <Button htmlType="button" size="small" variant="ghost" onClick={() => setCommands((current) => current.filter((item) => item.key !== command.key))}>{t("移除")}</Button>
                  </Flexbox>
                ))}
                <div><Button htmlType="button" size="small" variant="outline" disabled={commands.length >= 50} onClick={() => setCommands((current) => [...current, { key: crypto.randomUUID(), value: "" }])}>{t("添加启动命令")}</Button></div>
              </Flexbox>
            </Block>
          )}
          {peer && (
            <Block variant="outlined" padding={12}>
              <Flexbox gap={12}>
                <Flexbox horizontal align="center" gap={6}>
                  <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("服务覆盖")}</Text>
                  <HelpTip label={t("服务覆盖")} help={t("覆盖全局服务设置（设置 → 系统设置 → 服务访问）。单个服务自己的设置优先于这里。")} />
                </Flexbox>
                <div className="form-grid">
                  <Field label={t("默认公开")} htmlFor={`${field}-svcp`} help={t("「跟随」状态服务的默认可见性。")}>
                    <Choice id={`${field}-svcp`} value={svcPublic} onChange={setSvcPublic} options={[
                      { value: "inherit", label: t("跟随全局") }, { value: "public", label: t("公开") }, { value: "private", label: t("私密") },
                    ]} />
                  </Field>
                </div>
              </Flexbox>
            </Block>
          )}
          <Feedback inline error={result.error} />
          <Flexbox horizontal justify="flex-end" gap={8}>
            <Button htmlType="button" variant="outline" disabled={result.busy} onClick={handleClose}>{t("取消")}</Button>
            <Button htmlType="submit" variant="primary" loading={result.busy} disabled={result.busy}>{result.busy ? t("保存中…") : peer ? t("保存") : t("添加")}</Button>
          </Flexbox>
        </Flexbox>
      </form>
    </Modal>
  );
}

export function DevicePanel({ peers, refresh }: { peers: Peer[]; refresh: () => void }) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const [editing, setEditing] = useState<Peer | null>();
  const [deleting, setDeleting] = useState<Peer>();
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState("");
  const [message, setMessage] = useState<UiMessage>("");
  const [error, setError] = useState("");
  const [toggling, setToggling] = useState<Record<string, boolean>>({});
  const [refreshing, setRefreshing] = useState(false);
  const refreshTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    setRefreshing(false);
    window.clearTimeout(refreshTimer.current);
  }, [peers]);
  useEffect(() => () => window.clearTimeout(refreshTimer.current), []);

  const groupPool = [...new Set(peers.flatMap((peer) => peer.groups ?? []))].sort((left, right) => left.localeCompare(right));
  const filtered = peers.filter((peer) => `${peer.name} @${peer.atName} ${peer.serverId}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const displayed = Math.min(page, Math.max(0, Math.ceil(filtered.length / 20) - 1));

  function saved(text: UiMessage) { setError(""); setMessage(text); emitBus("peers:changed"); }

  async function togglePeerEnabled(peer: Peer, checked: boolean) {
    if (toggling[peer.serverId]) return;
    setToggling((cur) => ({ ...cur, [peer.serverId]: true }));
    setError("");
    try {
      await api(`/api/peers/${encodeURIComponent(peer.serverId)}`, "PATCH", { enabled: checked });
      saved(uiMessage(checked ? "设备已启用" : "设备已禁用"));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setToggling((cur) => ({ ...cur, [peer.serverId]: false }));
    }
  }

  return (
    <Flexbox gap={12}>
      <PageHeading title={t("设备")}>
        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap", justifyContent: "flex-end", marginLeft: "auto", minWidth: 0, maxWidth: "100%" }}>
          <Input aria-label={t("筛选设备")} placeholder={t("筛选设备")} style={{ width: "min(20rem, 60vw)", maxWidth: "100%" }} value={filter} onChange={(event) => { setFilter(event.target.value); setPage(0); }} />
          <Button htmlType="button" variant="outline" loading={refreshing} icon={<RotateCw size={15} style={refreshing ? { animation: "spin 1s linear infinite" } : undefined} />} onClick={() => {
            setRefreshing(true);
            refresh();
            window.clearTimeout(refreshTimer.current);
            refreshTimer.current = window.setTimeout(() => setRefreshing(false), 5000);
          }}>{t("刷新")}</Button>
          <Button htmlType="button" variant="primary" onClick={() => setEditing(null)}>{t("添加设备")}</Button>
        </Flexbox>
      </PageHeading>
      <Feedback error={error || undefined} message={message} />
      {!filtered.length && <Text type="secondary" fontSize={14}>{t("暂无匹配设备")}</Text>}
      {filtered.slice(displayed * 20, (displayed + 1) * 20).map((peer) => (
        <Block key={peer.serverId} variant="outlined" padding={12}>
          <Flexbox gap={8}>
            <Flexbox gap={2} style={{ minWidth: 0 }}>
              <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                <Text strong fontSize={14}>{peer.name} · @{peer.atName}</Text>
                <PeerOnlineDot peer={peer} />{peer.cloud && !peer.cloud.enabled && <Tag color="red">{t("已禁用")}</Tag>}
              </Flexbox>
              <Text type="secondary" fontSize={12} style={{ wordBreak: "break-all" }}>{[peer.channels?.paseo && "Paseo", peer.channels?.kettu && "Kettu", peer.channels?.ssh && "SSH"].filter(Boolean).join("+") || "Paseo"} · {peer.cloud ? t("云端直连") : "Adapter"} · {timestamp(peer.lastSeen)}{peer.groups?.length ? ` · ${peer.groups.join(", ")}` : ""}</Text>
              {peer.note && <Text type="secondary" fontSize={12} style={{ wordBreak: "break-word" }}>{peer.note}</Text>}
            </Flexbox>
            <Flexbox horizontal gap={4} justify="flex-end" align="center">
              {peer.cloud && <Flexbox horizontal align="center" gap={6}><Text type="secondary" fontSize={12}>{t("启用")}</Text><Switch size="small" checked={!!peer.cloud.enabled} disabled={!!toggling[peer.serverId]} onChange={(checked) => { void togglePeerEnabled(peer, checked); }} /></Flexbox>}
              <ActionIcon icon={SquareTerminal} size="small" title={t("打开终端")} aria-label={t("打开终端")} onClick={() => navigate(`/terminal?peer=${encodeURIComponent(peer.serverId)}${peer.fsHome ? `&cwd=${encodeURIComponent(peer.fsHome)}` : ""}`)} />
              <ActionIcon icon={FolderOpen} size="small" title={t("文件")} aria-label={t("文件")} onClick={() => navigate(`/files?peer=${encodeURIComponent(peer.serverId)}`)} />
              <ActionIcon icon={Pencil} size="small" title={t("编辑")} aria-label={t("编辑")} onClick={() => setEditing(peer)} />
              <ActionIcon icon={Trash2} size="small" title={t("删除")} aria-label={t("删除")} danger onClick={() => setDeleting(peer)} />
            </Flexbox>
          </Flexbox>
        </Block>
      ))}
      <Pager page={displayed} count={filtered.length} size={20} onPage={setPage} />
      {editing !== undefined && <DeviceEditor key={editing?.serverId ?? "new"} peer={editing ?? undefined} groupPool={groupPool} onClose={() => setEditing(undefined)} onSaved={saved} />}
      {deleting && <ConfirmAction title={t("删除设备")} description={t("从注册表移除 @{{name}}？", { name: deleting.atName })} onClose={() => setDeleting(undefined)} action={async () => { await api(`/api/peers/${encodeURIComponent(deleting.serverId)}`, "DELETE"); saved(uiMessage("设备已删除")); }} />}
    </Flexbox>
  );
}
