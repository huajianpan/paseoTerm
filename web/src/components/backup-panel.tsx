import { useEffect, useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import i18n from "@/lib/i18n";
import { Block, Button, Flexbox, Input, Tabs, Text } from "@lobehub/ui";
import { HelpTip } from "@/components/form-tools";
import { CopyButton } from "@/components/markdown";
import { Feedback, timestamp } from "@/components/page-tools";
import { api, errorMessage, request } from "@/lib/api";
import { encodeBytes, saveBlob } from "@/lib/file-transfer";
import { uiMessage, type UiMessage } from "@/lib/message";

export type BackupAction = { action: "export" | "import"; requestId: string };
type Counts = { success: number; skipped: number; failed: number };
type Preview = { createdAt: number; counts: Record<string, number> };
type Result = Counts & { details: Record<string, Counts> };

const labels: Record<string, string> = {
  peers: "节点", peer_services: "服务条目", paseo_cloud_peers: "Paseo 直连配置", kettu_cloud_peers: "Kettu 直连配置", ssh_cloud_peers: "SSH 直连配置",
  llm_endpoints: "模型端点", default_endpoint: "默认端点", llm_settings: "全局设置", cron_settings: "任务设置", cron_jobs: "定时任务",
  svc_settings: "服务全局设置", snippets: "代码片段", cloud_skills: "Agent 技能", mcp_servers: "MCP 服务器", agent_notes: "Agent 记忆", agent_documents: "Agent 文档", monitor_config: "监控配置",
  conversations: "会话", messages: "聊天消息", agent_runs: "Agent 运行",
};

async function derive(passphrase: string, salt: Uint8Array<ArrayBuffer>) {
  if (!crypto.subtle) throw new Error(i18n.t("请通过 HTTPS 使用备份功能"));
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveBits"]);
  const key = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 600000 }, base, 256);
  return encodeBytes(new Uint8Array(key));
}

export function BackupPanel({ platform, onChange }: { platform?: BackupAction; onChange?: () => void }) {
  const { t } = useTranslation();
  const field = useId();
  const [activeTab, setActiveTab] = useState<string>(platform?.action ?? "export");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState<UiMessage>("");
  const [generated, setGenerated] = useState("");
  const [preview, setPreview] = useState<(Preview & { file: unknown; key: string }) | null>(null);
  const [result, setResult] = useState<Result | null>(null);

  useEffect(() => {
    if (platform?.action) setActiveTab(platform.action);
  }, [platform?.action, platform?.requestId]);

  async function receipt(text: string) {
    if (platform) await api("/api/messages", "POST", {
      sender: t("云端"), kind: "platform_result", clientId: `platform-backup:${platform.requestId}`.slice(0, 64), text,
    }).catch(() => {});
    onChange?.();
  }

  async function exportBackup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const passphrase = String(new FormData(form).get("passphrase") ?? "");
    if (passphrase.trim().length < 16) { setError(t("请使用至少 16 个字符的备份口令")); return; }
    setError("");
    setMessage("");
    setBusy(t("正在加密并准备下载…"));
    try {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await derive(passphrase, salt);
      const response = await request("/api/backup/export", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, salt: encodeBytes(salt) }),
      });
      const filename = response.headers.get("content-disposition")?.match(/filename="([A-Za-z0-9_.-]+)"/)?.[1] ?? "paseo-mesh-config.json";
      saveBlob(await response.blob(), filename);
      form.reset();
      setMessage(uiMessage("已发起下载，请妥善保存备份文件和口令"));
      await receipt(t("备份导出完成：已下载 {{filename}}。", { filename }));
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(""); }
  }

  async function previewBackup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const selected = fields.get("file");
    const passphrase = String(fields.get("passphrase") ?? "");
    setPreview(null);
    setResult(null);
    setError("");
    setMessage("");
    if (!(selected instanceof File) || !selected.size || selected.size > 16 * 1048576) { setError(t("请选择不超过 16 MiB 的备份文件")); return; }
    setBusy(t("正在校验备份…"));
    try {
      let file: Record<string, unknown>;
      try {
        const parsed = JSON.parse(await selected.text());
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        file = parsed as Record<string, unknown>;
      } catch {
        throw new Error(t("备份文件格式无效"));
      }
      if (file.format !== "paseo-mesh-config") throw new Error(t("备份文件格式无效"));
      if (file.version !== 1) throw new Error(t("此备份的版本不受支持"));
      if (typeof file.salt !== "string" || !file.salt) throw new Error(t("备份文件格式无效"));
      let salt: Uint8Array<ArrayBuffer>;
      try {
        salt = Uint8Array.from(atob(file.salt), (character) => character.charCodeAt(0));
      } catch {
        throw new Error(t("备份文件格式无效"));
      }
      if (salt.length !== 16) throw new Error(t("备份文件格式无效"));
      const key = await derive(passphrase, salt);
      const answer = await api<Preview>("/api/backup/preview", "POST", { file, key });
      setPreview({ ...answer, file, key });
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(""); }
  }

  async function importBackup() {
    if (!preview) return;
    const { file, key } = preview;
    setBusy(t("正在恢复配置…"));
    setError("");
    try {
      const answer = await api<Result>("/api/backup/import", "POST", { file, key, confirmed: true });
      setPreview(null);
      setResult(answer);
      await receipt(t("备份导入完成：成功 {{success}}，跳过 {{skipped}}，失败 {{failed}}。恢复的定时任务保持暂停。", { success: answer.success, skipped: answer.skipped, failed: answer.failed }));
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(""); }
  }

  const labelStyle = { fontSize: 14, fontWeight: 500 } as const;
  return (
    <Flexbox gap={12} style={{ minWidth: 0 }}>
      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={[
          {
            key: "export",
            label: t("导出"),
            children: (
              <form onSubmit={exportBackup}>
                <Flexbox gap={8}>
                  <Flexbox horizontal align="center" gap={4}>
                    <label htmlFor={`${field}-export`} style={labelStyle}>{t("备份口令")}</label>
                    <HelpTip label={t("备份口令")} text={t("请使用至少 16 个字符的备份口令")} />
                  </Flexbox>
                  <Input id={`${field}-export`} key={generated} name="passphrase" type="password" defaultValue={generated} autoComplete="new-password" required disabled={!!busy} />
                  <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
                    <Button htmlType="submit" variant="primary" loading={!!busy} disabled={!!busy}>{t("导出加密备份")}</Button>
                    <Button htmlType="button" variant="outline" disabled={!!busy} onClick={() => setGenerated(encodeBytes(crypto.getRandomValues(new Uint8Array(24))))}>{t("生成口令")}</Button>
                  </Flexbox>
                  {generated && (
                    <Block variant="filled" padding={8}>
                      <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                        <Text fontSize={14} code style={{ wordBreak: "break-all", flex: 1, minWidth: 0 }}>{generated}</Text>
                        <Flexbox horizontal align="center" gap={4} style={{ flexShrink: 0 }}>
                          <CopyButton value={generated} />
                          <Button htmlType="button" size="small" variant="ghost" disabled={!!busy} onClick={() => setGenerated("")}>{t("清除")}</Button>
                        </Flexbox>
                      </Flexbox>
                    </Block>
                  )}
                </Flexbox>
              </form>
            ),
          },
          {
            key: "import",
            label: t("导入"),
            children: (
              <Flexbox gap={12}>
                <form onSubmit={previewBackup} onChange={() => setPreview(null)}>
                  <Flexbox gap={8}>
                    <label htmlFor={`${field}-file`} style={labelStyle}>{t("加密备份文件")}</label>
                    <Input id={`${field}-file`} name="file" type="file" accept=".json,application/json" required disabled={!!busy} />
                    <label htmlFor={`${field}-import`} style={labelStyle}>{t("备份口令")}</label>
                    <Input id={`${field}-import`} name="passphrase" type="password" autoComplete="off" required disabled={!!busy} />
                    <div><Button htmlType="submit" variant="primary" loading={!!busy} disabled={!!busy}>{t("校验并预览")}</Button></div>
                  </Flexbox>
                </form>
                {preview && (
                  <Block variant="outlined" padding={12}>
                    <Flexbox gap={8}>
                      <Flexbox horizontal align="center" gap={6}>
                        <Text fontSize={14} strong>{timestamp(preview.createdAt)}</Text>
                        <HelpTip text={t("备份时间 {{time}}。同名配置会跳过，恢复的定时任务保持暂停。", { time: timestamp(preview.createdAt) })} />
                      </Flexbox>
                      {Object.entries(preview.counts).filter(([, value]) => value).map(([key, value]) => <Text key={key} fontSize={14}>{t(labels[key] ?? key)} · {value}</Text>)}
                      <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
                        <Button htmlType="button" variant="outline" disabled={!!busy} onClick={() => setPreview(null)}>{t("取消")}</Button>
                        <Button htmlType="button" variant="primary" loading={!!busy} disabled={!!busy} onClick={() => void importBackup()}>{t("确认导入")}</Button>
                      </Flexbox>
                    </Flexbox>
                  </Block>
                )}
                {result && (
                  <Flexbox gap={2}>
                    <Text fontSize={14}>{t("成功 {{success}} · 跳过 {{skipped}} · 失败 {{failed}}", { success: result.success, skipped: result.skipped, failed: result.failed })}</Text>
                    {Object.entries(result.details).filter(([, counts]) => counts.success || counts.skipped || counts.failed).map(([key, counts]) => <Text key={key} fontSize={14}>{t(labels[key] ?? key)} · {t("{{success}} 成功 / {{skipped}} 跳过 / {{failed}} 失败", { success: counts.success, skipped: counts.skipped, failed: counts.failed })}</Text>)}
                  </Flexbox>
                )}
              </Flexbox>
            ),
          },
        ]}
      />
      <Feedback inline closable={false} message={busy || undefined} />
      <Feedback error={error} message={message} />
    </Flexbox>
  );
}
