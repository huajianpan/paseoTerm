import { useEffect, useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { AutoComplete, Block, Button, Flexbox, Input, Switch, Tag, Text } from "@lobehub/ui";
import { Choice, ConfirmAction, Field, MODE_OPTIONS } from "@/components/form-tools";
import { Feedback, Pager } from "@/components/page-tools";
import { useAction, useResource } from "@/hooks/use-resource";
import { useBusRefresh } from "@/hooks/use-bus-refresh";
import { api } from "@/lib/api";
import type { BusEvent } from "@/lib/event-bus";
import { uiMessage } from "@/lib/message";

const LLM_SETTINGS_EVENT = "llm-settings:changed" as BusEvent;

export type Endpoint = { id: string; name: string; baseUrl: string; keyHint: string; hasKey: boolean; defaultModel: string; maxRetries: number; isDefault: boolean; models: { name: string }[] };

// 模型输入：可自由输入型号（不要求在清单内），清单只作补全建议；用 Lobe AutoComplete 的锚定下拉替代原生 datalist（原生下拉全屏高、无样式）。值经隐藏 input 进 FormData。
function ModelInput({ id, name, defaultValue, value: controlledValue, onChange: controlledOnChange, models, placeholder }: {
  id: string; name: string; defaultValue?: string; value?: string; onChange?: (value: string) => void; models: string[]; placeholder?: string;
}) {
  const [inner, setInner] = useState(defaultValue ?? "");
  const value = controlledValue !== undefined ? controlledValue : inner;
  const setValue = (next: string) => {
    if (controlledOnChange) controlledOnChange(next);
    else setInner(next);
  };
  return (
    <>
      <AutoComplete id={id} value={value} onChange={setValue} options={models.slice(0, 500)} placeholder={placeholder} style={{ width: "100%" }} />
      <input type="hidden" name={name} value={value} />
    </>
  );
}
type Settings = Record<string, string | number | boolean | null>;

const numberSections = [
  { title: "运行与审批", fields: [
    ["maxSteps", "最大步数", 0, 100000, "一次运行的 LLM 轮数，0 为不限。推荐 0（不限）：设太小，复杂任务会中途被截断、活干一半；只有防失控烧 token 时才需要设有限值。"],
    ["budgetTokens", "Token 预算（入 + 出）", 0, 1000000000, "每次运行的总 token 预算，0 为不限。推荐 0（不限）：设太小运行会因预算耗尽提前结束，只起止损作用时再设。"],
    ["runTimeoutMin", "运行时长上限（分钟）", 0, 525600, "0 表示不设总时长限制。推荐 0：设太小，长任务会被强制终止在半路。"],
    ["approvalTimeoutS", "批准等待超时（秒）", 0, 31536000, "审批等待超时后按拒绝处理，0 为不限。推荐 0 或较大值：设太短，人还没看到审批卡就超时了。"],
    ["execTimeoutS", "单命令超时（秒）", 0, 31536000, "0 使用执行通道默认超时。推荐 0：设太短，编译、下载类长命令会被杀掉；设太长，卡死的命令会长期占用通道。"],
    ["stallThresholdMin", "疑似卡死阈值（分钟）", 1, 1440, "超过此时间无新步骤时标记为疑似停滞（仅提示，不自动终止）。推荐 20：设太小，慢模型长思考会被误报；设太大，真卡死发现得晚。"],
    ["agentExecToolTimeoutMaxS", "Agent exec 工具超时上限（秒）", 5, 86400, "Agent 工具请求的命令最长运行时间（是上限不是默认时长）。推荐 1800：设太小，跑构建、测试等长命令会被截断。"],
    ["agentResultCapChars", "工具结果上限（字符）", 1000, 1000000, "单次工具结果回传模型的最大长度，超出截断。推荐 64000：设太小，日志和文件内容看不全、要反复读；设太大，单步就塞满上下文、烧 token。"],
    ["agentReadMaxKb", "工具读文件上限（KiB）", 32, 65536, "Agent 工具一次读取的文件体积上限。推荐 1024：设太小，大文件只能分片读；设太大，一次读入巨型文件会挤占上下文。"],
  ] },
  { title: "连续会话", fields: [
    ["sessionCtxLimit", "上下文上限（token）", 0, 10000000, "达到后整理交接摘要并开启新会话，0 表示不限。推荐按模型上下文的 80%–90% 设（如 200K 模型设 200000）：设超过模型真实上限会导致请求失败；设太小则频繁轮换、交接容易丢信息。"],
    ["sessionCtxRatio", "提前轮换比例（%）", 10, 100, "达到上下文上限 × 此比例时提前轮换。推荐 90：设太低轮换过频；设 100 要顶满才换、容易溢出报错。"],
    ["sessionCtxTurns", "上下文轮次上限", 0, Number.MAX_SAFE_INTEGER, "0 表示不限轮次，推荐设为 0 仅按 token 轮换。轮次上限太小会导致轮换过频、容易丢失信息。token 上限也设为 0 时，上下文会持续增长。"],
    ["handoverSummaryMaxChars", "交接摘要上限（字符）", 1000, 1000000, "会话轮换时保留的交接摘要长度。推荐 24000：设太小交接会丢关键信息；设太大，新会话一开始就被摘要占掉大量上下文。"],
  ] },
  { title: "文件与传输", fields: [
    ["streamMaxMb", "流式复制与下载上限（MiB）", 0, 1048576, "文件页流式下载、媒体与跨机器复制的单文件上限，0 为不限。推荐 512：设太小大文件传不了；设 0 或过大，超大文件长传会占满带宽和 Worker 资源、拖慢其他设备的通道。"],
    ["attachMaxMb", "群聊附件与粘贴上限（MiB）", 0, 1048576, "单个聊天附件的上限，0 为不限。推荐 64–512：设太小发不了大附件；设太大上传慢且容易失败，还要考虑落点设备的磁盘空间。"],
    ["xcopySshWindow", "跨机复制到 SSH 的并行写入数", 0, 16, "跨机复制到 SSH 设备时的并行写入窗口，0 使用后端默认。推荐 0（默认）：设太高可能压垮弱 SSH 设备或触发对端限流；设太低复制明显变慢。不要随便改。"],
    ["uploadPaceMibS", "上传限速（MiB/s）", 0, 64, "浏览器上传的发送限速，0 为不限。推荐 2：设 0 或太高，大上传会抢满上行带宽、其他操作变卡；设太低，传大文件要等很久。"],
    ["fmEditMaxMb", "文件编辑上限（MiB）", 1, 512, "超过此值的文件不能在文件页在线编辑，改走下载或终端。推荐 8：设太大，浏览器打开和保存大文件会卡顿甚至崩页。不要随便调高。"],
    ["fmPreviewMaxMb", "文本预览上限（MiB）", 1, 512, "文本或 Markdown 预览的大小上限。推荐 4：设太大，渲染超大文本会把页面卡死。不要随便调高。"],
    ["fmHexMaxMb", "十六进制查看上限（MiB）", 1, 512, "十六进制查看的二进制文件大小上限。推荐 2：hex 展开后体积约为原文件的 3–4 倍，设大了极易卡死页面。不要随便调高。"],
  ] },
] as const;

function SectionTitle({ children }: { children: string }) {
  return <Text as="h2" fontSize={16} strong style={{ margin: 0 }}>{children}</Text>;
}

function BasicsForm({ settings, endpoints, onSaved }: { settings: Settings; endpoints: Endpoint[]; onSaved: (next: Settings) => void }) {
  const { t } = useTranslation();
  const formId = useId();
  const [endpoint, setEndpoint] = useState(String(settings.activeEndpointId ?? ""));
  const [activeModel, setActiveModel] = useState(String(settings.activeModel ?? ""));
  const [mode, setMode] = useState(String(settings.defaultMode || "ask"));
  const result = useAction();

  useEffect(() => {
    setEndpoint(String(settings.activeEndpointId ?? ""));
    setActiveModel(String(settings.activeModel ?? ""));
    setMode(String(settings.defaultMode || "ask"));
  }, [settings.activeEndpointId, settings.activeModel, settings.defaultMode]);

  const active = endpoints.find((item) => item.id === endpoint) ?? endpoints.find((item) => item.isDefault) ?? endpoints[0];
  const effectiveModel = activeModel.trim() || active?.defaultModel || t("未配置");

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void result.perform(async () => {
      const { settings: saved } = await api<{ settings: Settings }>("/api/llm/settings", "PUT", {
        activeEndpointId: endpoint,
        activeModel: activeModel.trim(),
        defaultMode: mode,
      });
      onSaved(saved);
    }, t("端点与模型已保存"));
  }

  return (
    <form onSubmit={save}>
      <Flexbox gap={12}>
        <Block variant="outlined" padding={16}>
          <Flexbox gap={12}>
            <SectionTitle>{t("云端 Agent")}</SectionTitle>
            <div className="form-grid">
              <Field label={t("当前端点")} htmlFor={`${formId}-endpoint`}><Choice id={`${formId}-endpoint`} value={endpoint} onChange={setEndpoint} options={[{ value: "", label: t("使用默认端点") }, ...endpoints.map((item) => ({ value: item.id, label: item.name }))]} /></Field>
              <Field label={t("当前模型")} htmlFor={`${formId}-model`}><ModelInput id={`${formId}-model`} name="activeModel" value={activeModel} onChange={setActiveModel} models={(active?.models ?? []).map((model) => model.name)} placeholder={t("留空使用端点默认模型")} /></Field>
              <Field label={t("运行模式")} htmlFor={`${formId}-mode`}><Choice id={`${formId}-mode`} value={mode} onChange={setMode} options={MODE_OPTIONS.map((option) => ({ ...option, label: t(option.label) }))} /></Field>
            </div>
            <Text type="secondary" fontSize={12}>{t("生效端点 {{endpoint}} · 生效模型 {{model}}", { endpoint: active?.name || t("未配置"), model: effectiveModel })}</Text>
          </Flexbox>
        </Block>
        <Feedback error={result.error} message={result.message} />
        <div><Button htmlType="submit" variant="primary" loading={result.busy} disabled={result.busy}>{result.busy ? t("保存中…") : t("保存")}</Button></div>
      </Flexbox>
    </form>
  );
}

function RuntimeForm({ settings, onSaved }: { settings: Settings; onSaved: (next: Settings) => void }) {
  const { t } = useTranslation();
  const formId = useId();
  const [provider, setProvider] = useState(String(settings.webSearchProvider || "tavily"));
  const [clearKey, setClearKey] = useState(false);
  const [redact, setRedact] = useState(Boolean(settings.redactToolResults));
  const result = useAction();

  useEffect(() => {
    setProvider(String(settings.webSearchProvider || "tavily"));
    setRedact(Boolean(settings.redactToolResults));
  }, [settings.webSearchProvider, settings.redactToolResults]);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const numbers = Object.fromEntries(numberSections.flatMap((section) => section.fields.map(([name]) => {
      const value = String(fields.get(name) ?? "");
      return [name, name === "xcopySshWindow" && !value ? null : Number(value)];
    })));
    void result.perform(async () => {
      const { settings: saved } = await api<{ settings: Settings }>("/api/llm/settings", "PUT", {
        ...numbers,
        webSearchProvider: provider,
        webSearchApiKey: fields.get("webSearchApiKey"),
        webSearchClearKey: clearKey,
        redactToolResults: redact,
      });
      const key = form.elements.namedItem("webSearchApiKey") as HTMLInputElement;
      key.value = "";
      setClearKey(false);
      onSaved(saved);
    }, t("运行设置已保存"));
  }

  return (
    <form onSubmit={save}>
      <Flexbox gap={16}>
        <Block variant="outlined" padding={16}>
          <Flexbox gap={12}>
            <SectionTitle>{t("网络搜索")}</SectionTitle>
            <div className="form-grid">
              <Field label={t("搜索服务")} htmlFor={`${formId}-provider`}><Choice id={`${formId}-provider`} value={provider} onChange={setProvider} options={[{ value: "tavily", label: "Tavily" }, { value: "brave", label: "Brave" }]} /></Field>
              <Field label="API Key" htmlFor={`${formId}-key`}><Input id={`${formId}-key`} name="webSearchApiKey" type="password" autoComplete="off" disabled={clearKey} placeholder={settings.webSearchApiKeyConfigured ? t("已保存 · 留空保留") : t("尚未配置")} /></Field>
            </div>
            <Flexbox horizontal align="center" gap={8}>
              <Switch checked={clearKey} onChange={setClearKey} />
              <Text fontSize={14}>{t("清除已保存的搜索 API Key")}</Text>
            </Flexbox>
          </Flexbox>
        </Block>
        {numberSections.map((section) => (
          <Block key={section.title} variant="outlined" padding={16}>
            <Flexbox gap={12}>
              <SectionTitle>{t(section.title)}</SectionTitle>
              <div className="form-grid">
                {section.fields.map(([name, label, min, max, help]) => (
                  <Field key={name} label={t(label)} htmlFor={`${formId}-${name}`} help={t(help)}>
                    <Input id={`${formId}-${name}`} name={name} type="number" min={min} max={max} step="1" required={name !== "xcopySshWindow"} defaultValue={String(settings[name] ?? "")} />
                  </Field>
                ))}
              </div>
              {section.title === "运行与审批" && (
                <Flexbox horizontal align="center" gap={8}>
                  <Switch checked={redact} onChange={setRedact} />
                  <Text fontSize={14}>{t("工具结果回模型前脱敏")}</Text>
                </Flexbox>
              )}
            </Flexbox>
          </Block>
        ))}
        <Feedback error={result.error} message={result.message} />
        <div><Button htmlType="submit" variant="primary" loading={result.busy} disabled={result.busy}>{result.busy ? t("保存中…") : t("保存运行设置")}</Button></div>
      </Flexbox>
    </form>
  );
}

function EndpointForm({ endpoint, onSave, onCancel }: { endpoint?: Endpoint; onSave: (saved: Endpoint) => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const formId = useId();
  const result = useAction();

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void result.perform(async () => {
      const answer = await api<{ endpoint: Endpoint }>(`/api/llm/endpoints${endpoint ? `/${encodeURIComponent(endpoint.id)}` : ""}`, endpoint ? "PATCH" : "POST", {
        name: String(fields.get("name") ?? "").trim(), baseUrl: String(fields.get("baseUrl") ?? "").trim(),
        apiKey: fields.get("apiKey"), defaultModel: String(fields.get("defaultModel") ?? "").trim(), maxRetries: Number(fields.get("maxRetries")),
      });
      onSave(answer.endpoint);
    });
  }

  return (
    <form onSubmit={save}>
      <Flexbox gap={12}>
        <div className="form-grid">
          <Field label={t("端点名称")} htmlFor={`${formId}-name`}><Input id={`${formId}-name`} name="name" required maxLength={64} defaultValue={endpoint?.name} /></Field>
          <Field label="Base URL" htmlFor={`${formId}-url`}><Input id={`${formId}-url`} name="baseUrl" type="url" pattern="https?://.+" required maxLength={512} defaultValue={endpoint?.baseUrl} /></Field>
          <Field label="API Key" htmlFor={`${formId}-key`}><Input id={`${formId}-key`} name="apiKey" type="password" autoComplete="off" maxLength={8192} placeholder={endpoint?.hasKey ? t("已保存 · 留空保留") : t("可选")} /></Field>
          <Field label={t("默认模型")} htmlFor={`${formId}-model`}><ModelInput id={`${formId}-model`} name="defaultModel" defaultValue={endpoint?.defaultModel} models={(endpoint?.models ?? []).map((model) => model.name)} /></Field>
          <Field label={t("模型请求重试次数")} htmlFor={`${formId}-retries`}><Input id={`${formId}-retries`} name="maxRetries" type="number" min={0} max={5} required defaultValue={endpoint?.maxRetries ?? 2} /></Field>
        </div>
        <Feedback inline error={result.error} />
        <Flexbox horizontal justify="flex-end" gap={8} style={{ flexWrap: "wrap" }}>
          <Button htmlType="button" variant="outline" disabled={result.busy} onClick={onCancel}>{t("取消")}</Button>
          <Button htmlType="submit" variant="primary" loading={result.busy} disabled={result.busy}>{t("保存端点")}</Button>
        </Flexbox>
      </Flexbox>
    </form>
  );
}

export function AgentPanel({ onChange, view }: { onChange: () => void; view: "endpoints" | "runtime" }) {
  const { t } = useTranslation();
  const settings = useResource<{ settings: Settings }>("/api/llm/settings");
  const endpoints = useResource<{ endpoints: Endpoint[] }>("/api/llm/endpoints");
  const emit = useBusRefresh([LLM_SETTINGS_EVENT], () => { settings.reload(); endpoints.reload(); });
  const [editing, setEditing] = useState<Endpoint | null>();
  const [deleting, setDeleting] = useState<Endpoint>();
  const [page, setPage] = useState(0);
  const result = useAction();
  const items = endpoints.data?.endpoints ?? [];
  const displayed = Math.min(page, Math.max(0, Math.ceil(items.length / 12) - 1));

  function reload() { endpoints.reload(); settings.reload(); onChange(); }
  const endpointPath = (item: Endpoint) => `/api/llm/endpoints/${encodeURIComponent(item.id)}`;

  return (
    <Flexbox gap={16}>
      <Feedback inline error={settings.error || endpoints.error} />
      <Feedback error={result.error} message={result.message} />
      {(settings.error || endpoints.error) && <div><Button htmlType="button" variant="outline" size="small" loading={settings.refreshing || endpoints.refreshing} onClick={reload}>{t("重试")}</Button></div>}
      {view === "endpoints" && (
      <Block variant="outlined" padding={16}>
        <Flexbox gap={12}>
          <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ flexWrap: "wrap" }}>
            <SectionTitle>{t("模型端点")}</SectionTitle>
            <Button htmlType="button" variant="outline" size="small" onClick={() => setEditing(null)}>{t("添加端点")}</Button>
          </Flexbox>
          {!items.length && !endpoints.error && <Text type="secondary" fontSize={14}>{endpoints.loading ? t("正在读取端点…") : t("暂无端点")}</Text>}
          {items.slice(displayed * 12, (displayed + 1) * 12).map((item) => (
            <Flexbox key={item.id} gap={8} style={{ borderTop: "1px solid var(--lobe-color-border)", paddingTop: 12 }}>
              <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                <Text strong fontSize={14}>{item.name}</Text>
                {item.isDefault && <Tag color="blue">{t("默认")}</Tag>}
                {item.hasKey && <Tag>{item.keyHint || t("已保存密钥")}</Tag>}
              </Flexbox>
              <Text type="secondary" fontSize={12} style={{ wordBreak: "break-all" }}>{item.baseUrl} · {item.defaultModel || t("无默认模型")} · {t("{{count}} 个模型", { count: item.models.length })}</Text>
              <Flexbox horizontal gap={4} style={{ flexWrap: "wrap" }}>
                <Button htmlType="button" size="small" variant="outline" disabled={result.busy} onClick={() => setEditing(item)}>{t("编辑")}</Button>
                <Button htmlType="button" size="small" variant="outline" disabled={result.busy} onClick={() => void result.perform(async () => {
                  const fetched = await api<{ endpoint: Endpoint }>(`${endpointPath(item)}/fetch-models`, "POST", {});
                  setEditing((cur) => cur && cur.id === item.id ? { ...cur, models: fetched.endpoint.models } : cur);
                  reload();
                  emit(LLM_SETTINGS_EVENT);
                }, t("模型列表已更新"))}>{t("拉取模型")}</Button>
                {!item.isDefault && <Button htmlType="button" size="small" variant="ghost" disabled={result.busy} onClick={() => void result.perform(async () => { await api(`${endpointPath(item)}/default`, "POST", {}); reload(); emit(LLM_SETTINGS_EVENT); }, uiMessage("默认端点已更新"))}>{t("设为默认")}</Button>}
                <Button htmlType="button" size="small" variant="ghost" danger disabled={result.busy} onClick={() => setDeleting(item)}>{t("删除")}</Button>
              </Flexbox>
            </Flexbox>
          ))}
          <Pager page={displayed} count={items.length} size={12} onPage={setPage} />
          {editing !== undefined && (
            <Flexbox gap={12} style={{ borderTop: "1px solid var(--lobe-color-border)", paddingTop: 12 }}>
              <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{editing ? t("编辑 {{name}}", { name: editing.name }) : t("添加端点")}</Text>
              <EndpointForm key={editing?.id ?? "new"} endpoint={editing ?? undefined} onCancel={() => setEditing(undefined)} onSave={() => { setEditing(undefined); result.setMessage(uiMessage("端点已保存")); reload(); emit(LLM_SETTINGS_EVENT); }} />
            </Flexbox>
          )}
        </Flexbox>
      </Block>
      )}
      {settings.data && view === "endpoints" && <BasicsForm settings={settings.data.settings} endpoints={items} onSaved={(saved) => { settings.setData({ settings: saved }); emit(LLM_SETTINGS_EVENT); onChange(); }} />}
      {settings.data && view === "runtime" && <RuntimeForm settings={settings.data.settings} onSaved={(saved) => { settings.setData({ settings: saved }); emit(LLM_SETTINGS_EVENT); onChange(); }} />}
      {deleting && <ConfirmAction title={t("删除模型端点")} description={t("删除「{{name}}」？", { name: deleting.name })} onClose={() => setDeleting(undefined)} action={async () => {
        await api(endpointPath(deleting), "DELETE");
        if (editing?.id === deleting.id) setEditing(undefined);
        result.setMessage(uiMessage("端点已删除")); reload(); emit(LLM_SETTINGS_EVENT);
      }} />}
    </Flexbox>
  );
}
