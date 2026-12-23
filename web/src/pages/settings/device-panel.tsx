import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { RotateCw } from "lucide-react";
import { Block, Button, Flexbox, Input, Select, Switch, Tag, Text, TextArea } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { Choice, ConfirmAction, Field } from "@/components/form-tools";
import { PeerOnlineDot } from "@/components/peer-online-dot";
import { Feedback, PageHeading, Pager, timestamp } from "@/components/page-tools";
import type { Peer } from "@/hooks/use-peers";
import { useAction } from "@/hooks/use-resource";
import { api } from "@/lib/api";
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

function DeviceEditor({ peer, groupPool, onClose, onSaved }: { peer?: Peer; groupPool: string[]; onClose: () => void; onSaved: (text: UiMessage) => void }) {
  const { t } = useTranslation();
  const field = useId();
  const [kind, setKind] = useState("paseo");
  const [auth, setAuth] = useState(peer?.channels?.ssh?.auth ?? peer?.cloud?.auth ?? "key");
  const [testResult, setTestResult] = useState("");
  const [linkInfo, setLinkInfo] = useState<ReturnType<typeof pairingInfo>>(null);
  const [credText, setCredText] = useState("");
  async function viewCredentials() {
    if (!peer) return;
    try {
      const r = await api<Record<string, unknown>>(`/api/peers/${encodeURIComponent(peer.serverId)}/credentials`, "POST", {});
      setCredText(JSON.stringify(r, null, 2));
    } catch (e) { setCredText(String(e)); }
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
        });
        onSaved(uiMessage("设备已保存"));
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
      onClose();
    });
  }

  return (
    <Modal
      open
      onCancel={() => { if (!result.busy) onClose(); }}
      title={peer ? t("编辑 @{{name}}", { name: peer.atName }) : t("添加设备")}
      width="min(100vw - 2rem, 42rem)"
      footer={null}
    >
      <form onSubmit={save}>
        <Flexbox gap={12}>
          <Text type="secondary" fontSize={14}>{peer ? t("设备 ID {{id}}", { id: peer.serverId }) : t("选择 Paseo 配对或 SSH 直连。连接凭证由云端加密保存。")}</Text>
          <div className="form-grid">
            <Field label={t("名称")} htmlFor={`${field}-name`}><Input id={`${field}-name`} name="name" maxLength={64} defaultValue={peer?.name} placeholder={t("设备显示名称")} /></Field>
            <Field label={t("@名")} htmlFor={`${field}-at`}><Input id={`${field}-at`} name="atName" maxLength={40} pattern="[a-z0-9][a-z0-9_\-]*" defaultValue={peer?.atName} placeholder={t("小写字母或数字开头")} /></Field>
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
          {!peer && <Field label={t("连接类型")} htmlFor={`${field}-kind`}><Choice id={`${field}-kind`} value={kind} onChange={setKind} options={[{ value: "paseo", label: t("Paseo 配对") }, { value: "ssh", label: t("SSH 直连") }]} /></Field>}
          {(peer ? true : kind === "paseo") && (
            <Flexbox gap={12}>
              {peer && <Flexbox horizontal gap={8}><Button htmlType="button" size="small" variant="outline" onClick={() => void viewCredentials()}>{t("查看凭证")}</Button></Flexbox>}{credText && <TextArea value={credText} readOnly autoSize={{ minRows: 4, maxRows: 14 }} />}<Field label={t("完整 Paseo 配对链接")} htmlFor={`${field}-offer`}><Input id={`${field}-offer`} name="offer" type="password" required={!peer} placeholder={peer ? t("留空保持不变") : undefined} autoComplete="off" onChange={(event) => setLinkInfo(pairingInfo(event.target.value))} /></Field>
              {linkInfo && <Text type="secondary" fontSize={12} style={{ wordBreak: "break-all" }}>{t("已解析")} {linkInfo.serverId} {linkInfo.relay}</Text>}
              <Field label={t("默认 Provider（可选）")} htmlFor={`${field}-provider`}><Input id={`${field}-provider`} name="provider" defaultValue={peer?.channels?.paseo?.provider} /></Field>
              <Flexbox horizontal gap={8} align="center"><Button htmlType="button" size="small" variant="outline" onClick={(event) => { const form = (event.currentTarget as HTMLElement).closest("form"); const fd = form ? new FormData(form) : null; setTestResult(t("测试中…")); void api<{ ok: boolean; serverId?: string; relay?: string; error?: string }>("/api/clients/paseo/test", "POST", { offer: String(fd?.get("offer") || "") }).then((r) => setTestResult(r.ok ? `${t("连接成功")} ${r.serverId || ""} ${r.relay || ""}` : `${t("连接失败")}：${r.error || ""}`)).catch((e) => setTestResult(String(e))); }}>{t("测试连接")}</Button>{testResult && <Text type="secondary" fontSize={12}>{testResult}</Text>}</Flexbox>
            </Flexbox>
          )}
          {(peer ? true : kind === "paseo") && (
            <div className="form-grid">
              <Field label={t("派活目录 cwd")} htmlFor={`${field}-cwd`}><Input id={`${field}-cwd`} name="cwd" defaultValue={peer?.channels?.paseo?.cwd} placeholder={t("留空使用 daemon 默认目录")} /></Field>
              <Field label={t("文件落点 files_dir")} htmlFor={`${field}-files`}><Input id={`${field}-files`} name="filesDir" defaultValue={peer?.channels?.paseo?.filesDir} /></Field>
            </div>
          )}
          {(peer ? true : kind === "ssh") && (
            <Flexbox gap={12}>
              <div className="form-grid-3">
                <Field label={t("主机")} htmlFor={`${field}-host`}><Input id={`${field}-host`} name="host" required={!peer} defaultValue={peer?.channels?.ssh?.host} /></Field>
                <Field label={t("端口")} htmlFor={`${field}-port`}><Input id={`${field}-port`} name="port" type="number" required min={1} max={65535} defaultValue={peer?.channels?.ssh?.port ?? 22} /></Field>
                <Field label={t("用户")} htmlFor={`${field}-user`}><Input id={`${field}-user`} name="user" required={!peer} defaultValue={peer?.channels?.ssh?.user} /></Field>
              </div>
              <Field label={t("认证方式")} htmlFor={`${field}-auth`}><Choice id={`${field}-auth`} value={auth} onChange={setAuth} options={[{ value: "key", label: t("私钥") }, { value: "password", label: t("密码") }]} /></Field>
              {auth === "key"
                ? <Field label={t("OpenSSH 私钥全文")} htmlFor={`${field}-private`}><TextArea id={`${field}-private`} name="privateKey" spellCheck={false} required={!peer} placeholder={peer ? t("留空保持不变") : undefined} autoSize={{ minRows: 4, maxRows: 10 }} /></Field>
                : <Field label={t("密码")} htmlFor={`${field}-pw`}><Input id={`${field}-pw`} name="password" type="password" required={!peer} placeholder={peer ? t("留空保持不变") : undefined} autoComplete="off" /></Field>}
              <Field label={t("主机指纹（可选）")} htmlFor={`${field}-fingerprint`}><Input id={`${field}-fingerprint`} name="fingerprint" placeholder={t("SHA256:…，留空由首次连接记录")} defaultValue={peer?.channels?.ssh?.fingerprint} /></Field>
              <Flexbox horizontal gap={8} align="center"><Button htmlType="button" size="small" variant="outline" onClick={(event) => { const form = (event.currentTarget as HTMLElement).closest("form"); const fd = form ? new FormData(form) : null; setTestResult(t("测试中…")); void api<{ ok: boolean; banner?: string; error?: string }>("/api/clients/ssh/test", "POST", { host: String(fd?.get("host") || ""), port: Number(fd?.get("port") || 22) }).then((r) => setTestResult(r.ok ? `${t("连接成功")} ${r.banner || ""}` : `${t("连接失败")}：${r.error || ""}`)).catch((e) => setTestResult(String(e))); }}>{t("测试连接")}</Button>{testResult && <Text type="secondary" fontSize={12}>{testResult}</Text>}</Flexbox>
            </Flexbox>
          )}
          {(peer ? true : kind === "ssh") && <Field label={t("文件落点 sandboxDir")} htmlFor={`${field}-sandbox`}><Input id={`${field}-sandbox`} name="sandboxDir" defaultValue={peer?.channels?.ssh?.sandboxDir} placeholder="~/.paseo_term/upload_files" /></Field>}
          {peer && (
            <Block variant="outlined" padding={12}>
              <Flexbox gap={12}>
                <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("终端默认配置")}</Text>
                <Field label={t("Shell 模式")} htmlFor={`${field}-shell`}><Choice id={`${field}-shell`} value={shellMode} onChange={setShellMode} options={[{ value: "default", label: t("跟随默认（bash 优先）") }, { value: "native", label: t("原始默认") }, { value: "custom", label: t("自定义 shell") }]} /></Field>
                {shellMode === "custom" && <Field label={t("自定义 shell 命令")} htmlFor={`${field}-shellCmd`}><Input id={`${field}-shellCmd`} name="shellCmd" maxLength={512} required defaultValue={peer.termCfg?.shellCmd} /></Field>}
                <Text type="secondary" fontSize={12}>{t("启动命令在每次新建终端时按顺序执行。")}</Text>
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
                <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("服务覆盖")}</Text>
                <Text type="secondary" fontSize={12}>{t("覆盖全局服务设置（设置 → 服务）。单个服务自己的设置优先于这里。")}</Text>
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
          <Feedback error={result.error} />
          <Flexbox horizontal justify="flex-end" gap={8}>
            <Button htmlType="button" variant="outline" disabled={result.busy} onClick={onClose}>{t("取消")}</Button>
            <Button htmlType="submit" variant="primary" loading={result.busy} disabled={result.busy}>{result.busy ? t("保存中…") : peer ? t("保存") : t("添加")}</Button>
          </Flexbox>
        </Flexbox>
      </form>
    </Modal>
  );
}

export function DevicePanel({ peers, refresh }: { peers: Peer[]; refresh: () => void }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<Peer | null>();
  const [deleting, setDeleting] = useState<Peer>();
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState("");
  const [message, setMessage] = useState<UiMessage>("");
  const [refreshing, setRefreshing] = useState(false);
  const groupPool = [...new Set(peers.flatMap((peer) => peer.groups ?? []))].sort((left, right) => left.localeCompare(right));
  const filtered = peers.filter((peer) => `${peer.name} @${peer.atName} ${peer.serverId}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const displayed = Math.min(page, Math.max(0, Math.ceil(filtered.length / 20) - 1));

  function saved(text: UiMessage) { setMessage(text); emitBus("peers:changed"); }

  return (
    <Flexbox gap={12}>
      <PageHeading title={t("设备")}>
        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap", justifyContent: "flex-end", marginLeft: "auto", minWidth: 0, maxWidth: "100%" }}>
          <Input aria-label={t("筛选设备")} placeholder={t("筛选设备")} style={{ width: "min(20rem, 60vw)", maxWidth: "100%" }} value={filter} onChange={(event) => { setFilter(event.target.value); setPage(0); }} />
          <Button htmlType="button" variant="outline" icon={<RotateCw size={15} style={refreshing ? { animation: "spin 1s linear infinite" } : undefined} />} onClick={() => { setRefreshing(true); refresh(); window.setTimeout(() => setRefreshing(false), 800); }}>{t("刷新")}</Button>
          <Button htmlType="button" variant="primary" onClick={() => setEditing(null)}>{t("添加设备")}</Button>
        </Flexbox>
      </PageHeading>
      <Feedback message={message} />
      {!filtered.length && <Text type="secondary" fontSize={14}>{t("暂无匹配设备")}</Text>}
      {filtered.slice(displayed * 20, (displayed + 1) * 20).map((peer) => (
        <Block key={peer.serverId} variant="outlined" padding={12}>
          <Flexbox gap={8}>
            <Flexbox gap={2} style={{ minWidth: 0 }}>
              <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                <Text strong fontSize={14}>{peer.name} · @{peer.atName}</Text>
                <PeerOnlineDot peer={peer} />{peer.cloud && !peer.cloud.enabled && <Tag color="red">{t("已禁用")}</Tag>}
              </Flexbox>
              <Text type="secondary" fontSize={12} style={{ wordBreak: "break-all" }}>{peer.channels?.paseo && peer.channels?.ssh ? "Paseo+SSH" : peer.channels?.ssh ? "SSH" : "Paseo"} · {peer.cloud ? t("云端直连") : "Adapter"} · {timestamp(peer.lastSeen)}{peer.groups?.length ? ` · ${peer.groups.join(", ")}` : ""}</Text>
              {peer.note && <Text type="secondary" fontSize={12} style={{ wordBreak: "break-word" }}>{peer.note}</Text>}
            </Flexbox>
            <Flexbox horizontal gap={8} justify="flex-end">
              {peer.cloud && <Flexbox horizontal align="center" gap={6}><Text type="secondary" fontSize={12}>{t("启用")}</Text><Switch size="small" checked={!!peer.cloud.enabled} onChange={(checked) => { void api(`/api/peers/${encodeURIComponent(peer.serverId)}`, "PATCH", { enabled: checked }).then(() => saved(uiMessage(checked ? "设备已启用" : "设备已禁用"))); }} /></Flexbox>}
              <Button htmlType="button" size="small" variant="outline" onClick={() => setEditing(peer)}>{t("编辑")}</Button>
              <Button htmlType="button" size="small" variant="ghost" danger onClick={() => setDeleting(peer)}>{t("删除")}</Button>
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
