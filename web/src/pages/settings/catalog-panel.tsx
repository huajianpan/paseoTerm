import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import i18n from "@/lib/i18n";
import { useNavigate } from "react-router-dom";
import { Block, Button, Flexbox, Input, Switch, Tag, Text, TextArea } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { Choice, ConfirmAction, Field } from "@/components/form-tools";
import { CopyButton } from "@/components/markdown";
import { Feedback, Pager } from "@/components/page-tools";
import { useAction, useResource } from "@/hooks/use-resource";
import { api } from "@/lib/api";
import { uiMessage } from "@/lib/message";

type Mode = "snippets" | "skills" | "servers";
type Item = {
  id: string; title?: string; name?: string; lang?: string; tags?: string; preview?: string; content?: string; description?: string;
  body?: string; builtin?: boolean; enabled?: number; url?: string; hasHeaders?: boolean; toolsCount?: number | null; updated_at?: number;
};
type Tool = { name: string; description?: string };

const catalog = {
  snippets: { path: "/api/snippets", label: "代码片段" },
  skills: { path: "/api/cloud-skills", label: "SKILL技能" },
  servers: { path: "/api/mcp-servers", label: "MCP 服务器" },
};

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function readHeaders(text: string) {
  const entries: Record<string, string> = {};
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/).filter((value) => value.trim())) {
    const colon = line.indexOf(":");
    if (colon <= 0) throw new Error(i18n.t("请求头请使用「名称: 值」，每行一个"));
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!HEADER_NAME_RE.test(name)) throw new Error(i18n.t("请求头名称「{{name}}」包含无效字符", { name }));
    if (/[\r\n\0]/.test(value)) throw new Error(i18n.t("请求头「{{name}}」的值包含无效字符", { name }));
    const lower = name.toLowerCase();
    if (seen.has(lower)) throw new Error(i18n.t("请求头名称不能重复"));
    seen.add(lower);
    entries[lower] = value;
  }
  return entries;
}

function CatalogEditor({ mode, item, onSaved, onClose, onDelete, onTest }: {
  mode: Mode; item: Item | null; onSaved: (saved: Item) => void; onClose: () => void; onDelete: () => void; onTest: () => void;
}) {
  const { t } = useTranslation();
  const field = useId();
  const navigate = useNavigate();
  const [text, setText] = useState(item?.content ?? item?.body ?? "");
  const [clear, setClear] = useState(false);
  const [tools, setTools] = useState<Tool[]>([]);
  const [page, setPage] = useState(0);
  const result = useAction();
  const base = catalog[mode].path;
  const path = item ? `${base}/${encodeURIComponent(item.id)}` : base;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const value = (name: string) => String(fields.get(name) ?? "");
    void result.perform(async () => {
      const body = mode === "snippets" ? { title: value("name"), lang: value("lang"), tags: value("tags"), content: text }
        : mode === "skills" ? { name: value("name"), description: value("description"), body: text }
        : { name: value("name"), url: value("url").trim(), ...(clear ? { headers: {} } : value("headers").trim() ? { headers: readHeaders(value("headers")) } : {}) };
      onSaved(await api<Item>(path, item ? "PUT" : "POST", body));
    }, t("已保存"));
  }

  return (
    <Modal
      open
      onCancel={() => { if (!result.busy) onClose(); }}
      title={item ? t("编辑 {{name}}", { name: item.title ?? item.name }) : t("新建{{label}}", { label: t(catalog[mode].label) })}
      width="min(100vw - 2rem, 48rem)"
      footer={null}
    >
      <form onSubmit={submit}>
        <Flexbox gap={12}>
          <Field
            label={mode === "snippets" ? t("标题") : t("名称")}
            htmlFor={`${field}-name`}
            help={mode !== "snippets" ? t("仅支持小写字母、数字和连字符，最长 64 字符。") : undefined}
          >
            <Input
              id={`${field}-name`}
              name="name"
              required
              maxLength={mode !== "snippets" ? 64 : 128}
              pattern={mode !== "snippets" ? "[a-z0-9-]+" : undefined}
              placeholder={mode !== "snippets" ? "my-tool-name" : undefined}
              defaultValue={item?.title ?? item?.name}
            />
          </Field>
          {mode === "snippets" && (
            <div className="form-grid">
              <Field label={t("语言")} htmlFor={`${field}-lang`}><Input id={`${field}-lang`} name="lang" defaultValue={item?.lang ?? ""} /></Field>
              <Field label={t("标签（英文逗号分隔）")} htmlFor={`${field}-tags`}><Input id={`${field}-tags`} name="tags" defaultValue={item?.tags ?? ""} /></Field>
            </div>
          )}
          {mode === "skills" && <Field label={t("描述")} htmlFor={`${field}-description`}><TextArea id={`${field}-description`} name="description" autoSize={{ minRows: 2, maxRows: 4 }} defaultValue={item?.description} required /></Field>}
          {mode !== "servers" && (
            <Field label={mode === "skills" ? t("技能正文（Markdown）") : t("代码内容")} htmlFor={`${field}-text`}>
              <TextArea id={`${field}-text`} style={{ fontFamily: "Menlo, Consolas, monospace" }} autoSize={{ minRows: 10, maxRows: 20 }} spellCheck={false} required value={text} onChange={(event) => setText(event.target.value)} />
            </Field>
          )}
          {mode === "servers" && (
            <>
              <Field label={t("MCP 地址")} htmlFor={`${field}-url`}><Input id={`${field}-url`} name="url" type="url" pattern="https?://.+" required defaultValue={item?.url} /></Field>
              <Field label={t("请求头（每行 名称: 值）")} htmlFor={`${field}-headers`}><TextArea id={`${field}-headers`} name="headers" autoSize={{ minRows: 3, maxRows: 6 }} disabled={clear} placeholder={item?.hasHeaders ? t("留空保留已保存的请求头") : t("可选")} spellCheck={false} autoComplete="off" /></Field>
              {item?.hasHeaders && (
                <Flexbox horizontal align="center" gap={8}>
                  <Switch checked={clear} onChange={setClear} />
                  <Text fontSize={14}>{t("清除已保存的请求头")}</Text>
                </Flexbox>
              )}
            </>
          )}
          <Flexbox horizontal justify="flex-end" align="center" gap={8} style={{ flexWrap: "wrap" }}>
            <Button htmlType="submit" variant="primary" loading={result.busy} disabled={result.busy}>{t("保存")}</Button>
            {mode === "snippets" && text && <><CopyButton value={text}>{t("复制片段")}</CopyButton><Button htmlType="button" variant="outline" onClick={() => navigate("/chat", { state: { insertSnippet: { title: item?.title || t("代码片段"), content: text.slice(0, 4000) } } })}>{t("插入聊天")}</Button></>}
            {item && mode === "servers" && <Button htmlType="button" variant="outline" disabled={result.busy} onClick={() => {
              setTools([]); setPage(0);
              void result.perform(async () => {
                const test = await api<{ tools: Tool[] }>(`${path}/test`, "POST");
                setTools(test.tools);
                result.setMessage(uiMessage("连接成功 · {{count}} 个工具", { count: test.tools.length }));
                onTest();
              });
            }}>{t("测试已保存的配置")}</Button>}
            {item && <Button htmlType="button" variant="ghost" danger disabled={result.busy} onClick={onDelete}>{t("删除")}</Button>}
            <Button htmlType="button" variant="ghost" disabled={result.busy} onClick={onClose}>{t("关闭")}</Button>
          </Flexbox>
          <Feedback inline error={result.error} message={tools.length ? undefined : result.message} />
          {!!tools.length && <Feedback inline message={t("连接成功 · {{count}} 个工具", { count: tools.length })} />}
          {tools.slice(page * 15, (page + 1) * 15).map((tool, index) => (
            <div key={`${tool.name}-${index}`} style={{ wordBreak: "break-word" }}>
              <Text code fontSize={14}>{tool.name}</Text>
              <Text type="secondary" fontSize={12} style={{ display: "block" }}>{tool.description}</Text>
            </div>
          ))}
          <Pager page={page} size={15} count={tools.length} onPage={setPage} />
        </Flexbox>
      </form>
    </Modal>
  );
}

export function CatalogPanel({ mode }: { mode: Mode }) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState("");
  const [search, setSearch] = useState("");
  const [tag, setTag] = useState("");
  const [page, setPage] = useState(0);
  const [editing, setEditing] = useState<Item | null>();
  const [deleting, setDeleting] = useState<Item>();
  const [builtin, setBuiltin] = useState<Item>();
  const [savedVersion, setSavedVersion] = useState(0);
  const result = useAction();
  const config = catalog[mode];
  const query = new URLSearchParams();
  if (search.trim()) query.set("q", search.trim());
  if (tag) query.set("tag", tag);
  const list = useResource<Record<Mode, Item[]>>(`${config.path}${query.size ? `?${query}` : ""}`);
  const tags = useResource<{ snippets: Item[] }>(mode === "snippets" ? config.path : null);
  const options = useMemo(() => [...new Set((tags.data?.snippets ?? []).flatMap((item) => item.tags?.split(",") ?? []))].sort(), [tags.data]);
  const items = (list.data?.[mode] ?? []).filter((item) => !item.builtin);
  const displayed = Math.min(page, Math.max(0, Math.ceil(items.length / 15) - 1));

  useEffect(() => {
    const timer = setTimeout(() => { setSearch(filter); setPage(0); }, 200);
    return () => clearTimeout(timer);
  }, [filter]);

  function refresh() { list.reload(); tags.reload(); }

  return (
    <Flexbox gap={12}>
      <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
        <Button htmlType="button" variant="primary" onClick={() => { setEditing(null); setSavedVersion((value) => value + 1); }}>{t("新建{{label}}", { label: t(config.label) })}</Button>
        <Button htmlType="button" variant="outline" loading={list.refreshing || tags.refreshing} onClick={refresh}>{t("刷新")}</Button>
        {mode === "skills" && <Button htmlType="button" variant="outline" disabled={result.busy} onClick={() => void result.perform(async () => setBuiltin(await api<Item>(`${config.path}/mesh-platform`)))}>{t("查看内置技能")}</Button>}
      </Flexbox>
      <Feedback inline error={list.error || tags.error} />
      <Feedback error={result.error} message={result.message} />
      {mode === "snippets" && (
        <div className="form-grid">
          <Input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={t("搜索标题、标签或内容")} aria-label={t("搜索代码片段")} />
          <Choice value={tag} onChange={(value) => { setTag(value); setPage(0); }} label={t("按标签筛选")} options={[{ value: "", label: t("所有标签") }, ...options.map((value) => ({ value, label: value }))]} />
        </div>
      )}
      {!items.length && !list.error && !tags.error && <Text type="secondary" fontSize={14}>{list.loading ? t("正在读取…") : t("暂无匹配条目")}</Text>}
      {items.slice(displayed * 15, (displayed + 1) * 15).map((item) => (
        <Block key={item.id} variant="outlined" padding={12}>
          <Flexbox horizontal align="center" gap={12} style={{ flexWrap: "wrap" }}>
            <Flexbox gap={2} style={{ flex: 1, minWidth: 0 }}>
              <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                <Text strong fontSize={14} style={{ wordBreak: "break-all" }}>{item.title ?? item.name}</Text>
                {item.lang && <Tag color="blue">{item.lang}</Tag>}
                {mode === "servers" && <Tag>{item.toolsCount == null ? t("未测试") : t("{{count}} 个工具", { count: item.toolsCount })}</Tag>}
              </Flexbox>
              <Text type="secondary" fontSize={12} ellipsis={{ rows: 2 }} style={{ wordBreak: "break-all" }}>{item.preview || item.description || item.url}</Text>
              {item.tags && (
                <Flexbox horizontal gap={4} style={{ flexWrap: "wrap" }}>
                  {item.tags.split(",").slice(0, 8).map((value, index) => <Tag key={`${value}-${index}`}>{value}</Tag>)}
                </Flexbox>
              )}
            </Flexbox>
            <Button htmlType="button" variant="outline" size="small" disabled={result.busy} onClick={() => void result.perform(async () => {
              setEditing(mode === "servers" ? item : await api<Item>(`${config.path}/${encodeURIComponent(item.id)}`));
              setSavedVersion((value) => value + 1);
            })}>{t("查看与编辑")}</Button>
            {mode !== "snippets" && <Switch checked={item.enabled === 1} disabled={result.busy} aria-label={t("启用 {{name}}", { name: item.name })} onChange={(enabled) => void result.perform(async () => {
              await api(`${config.path}/${encodeURIComponent(item.id)}/enabled`, "PATCH", { enabled: enabled ? 1 : 0 });
              list.setData((list.data ? { ...list.data, [mode]: list.data[mode].map((old) => old.id === item.id ? { ...old, enabled: enabled ? 1 : 0 } : old) } : undefined));
            }, enabled ? t("已启用") : t("已停用"))} />}
          </Flexbox>
        </Block>
      ))}
      <Pager page={displayed} count={items.length} size={15} onPage={setPage} />
      {editing !== undefined && <CatalogEditor key={savedVersion} mode={mode} item={editing} onClose={() => setEditing(undefined)} onTest={refresh} onDelete={() => { if (editing) setDeleting(editing); }} onSaved={(saved) => {
        setEditing(saved); setSavedVersion((value) => value + 1); result.setMessage(uiMessage("已保存")); refresh();
      }} />}
      {deleting && <ConfirmAction title={t("删除{{label}}", { label: t(config.label) })} description={t("删除「{{name}}」？", { name: deleting.title ?? deleting.name })} onClose={() => setDeleting(undefined)} action={async () => {
        await api(`${config.path}/${encodeURIComponent(deleting.id)}`, "DELETE");
        if (editing?.id === deleting.id) setEditing(undefined);
        result.setMessage(uiMessage("已删除")); refresh();
      }} />}
      <Modal open={!!builtin} onCancel={() => setBuiltin(undefined)} title={builtin?.name || "mesh-platform"} width="min(100vw - 2rem, 48rem)" footer={null}>
        <Flexbox gap={12}>
          <Text type="secondary" fontSize={14}>{t("内置技能 · 只读")}</Text>
          <TextArea readOnly value={builtin?.body ?? ""} autoSize={{ minRows: 16, maxRows: 24 }} style={{ fontFamily: "Menlo, Consolas, monospace" }} aria-label={t("内置技能正文")} />
          <div><CopyButton value={builtin?.body ?? ""}>{t("复制技能正文")}</CopyButton></div>
        </Flexbox>
      </Modal>
    </Flexbox>
  );
}
