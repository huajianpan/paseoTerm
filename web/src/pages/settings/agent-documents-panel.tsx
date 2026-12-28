import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Block, Button, Flexbox, Tag, Text, TextArea } from "@lobehub/ui";
import { ConfirmAction, Field, HelpTip } from "@/components/form-tools";
import { MarkdownPreview, MarkdownViewToggle, type MarkdownView } from "@/components/markdown";
import { Feedback, timestamp } from "@/components/page-tools";
import { useAction, useResource } from "@/hooks/use-resource";
import { api, errorMessage, request } from "@/lib/api";
import { uiMessage } from "@/lib/message";
import { AgentMemoryPanel } from "@/pages/settings/agent-memory-panel";

type AgentDocument = {
  key: string;
  label: string;
  heading: string;
  content: string;
  defaultContent: string;
  customized: boolean;
  updatedAt: number;
};

const DOCUMENT_LIMIT = 8000;

export function AgentDocumentsPanel() {
  const { t } = useTranslation();
  const resource = useResource<{ documents: AgentDocument[] }>("/api/agent-documents");
  const result = useAction();
  const [editing, setEditing] = useState("");
  const [draft, setDraft] = useState("");
  const [pendingSwitch, setPendingSwitch] = useState<AgentDocument>();
  const [resetting, setResetting] = useState<AgentDocument>();
  const [platform, setPlatform] = useState("");
  const [platformError, setPlatformError] = useState("");
  const [platformLoading, setPlatformLoading] = useState(true);
  const [documentViews, setDocumentViews] = useState<Record<string, MarkdownView>>({});
  const [platformView, setPlatformView] = useState<MarkdownView>("source");
  const documents = resource.data?.documents ?? [];
  const editingDocument = documents.find((document) => document.key === editing);
  const draftLength = Array.from(draft).length;
  const dirty = !!editingDocument && draft !== editingDocument.content;

  useEffect(() => {
    const controller = new AbortController();
    setPlatformLoading(true);
    setPlatformError("");
    request("/api/skills/mesh-platform", { signal: controller.signal })
      .then((response) => response.text())
      .then((text) => { if (!controller.signal.aborted) setPlatform(text); })
      .catch((failure) => { if (!controller.signal.aborted) setPlatformError(errorMessage(failure)); })
      .finally(() => { if (!controller.signal.aborted) setPlatformLoading(false); });
    return () => controller.abort();
  }, []);

  function openEdit(document: AgentDocument) {
    setEditing(document.key);
    setDraft(document.content);
    result.setError("");
    result.setMessage("");
  }

  function beginEdit(document: AgentDocument) {
    if (dirty && editing !== document.key) {
      setPendingSwitch(document);
      return;
    }
    openEdit(document);
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingDocument) return;
    void result.perform(async () => {
      await api(`/api/agent-documents/${encodeURIComponent(editingDocument.key)}`, "PUT", { content: draft });
      setEditing("");
      setDraft("");
      resource.reload();
    }, t("已保存"));
  }

  return (
    <Flexbox gap={12}>
      <Flexbox horizontal align="center" gap={6}>
        <Text as="h2" fontSize={15} strong style={{ margin: 0 }}>{t("Agent 文档")}</Text>
        <HelpTip label={t("Agent 文档")} help={t("查看和编辑云端 Agent 的常驻文档；保存后对之后的新运行生效，清空内容后该节不注入。")} />
      </Flexbox>
      <Feedback inline error={resource.error} />
      <Feedback error={result.error} message={result.message} />
      {!documents.length && !resource.error && <Text type="secondary" fontSize={14}>{resource.loading ? t("正在读取…") : t("暂无 Agent 文档")}</Text>}
      {documents.map((document) => {
        const view = documentViews[document.key] ?? "source";
        return (
        <Block key={document.key} variant="outlined" padding={16}>
          <Flexbox gap={12}>
            <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
              <Text as="h2" fontSize={16} strong style={{ margin: 0 }}>{document.label}</Text>
              <Tag color={document.customized ? "blue" : "default"}>{document.customized ? t("已自定义") : t("默认")}</Tag>
              {document.customized && !document.content.trim() && <Tag>{t("已清空，不注入")}</Tag>}
              <Text type="secondary" fontSize={12}>
                {document.customized ? t("更新于 {{time}}", { time: timestamp(document.updatedAt) }) : t("使用内置默认模板")}
              </Text>
              {editing !== document.key && (
                <div style={{ marginLeft: "auto" }}>
                  <MarkdownViewToggle value={view} onChange={(next) => setDocumentViews((current) => ({ ...current, [document.key]: next }))} />
                </div>
              )}
            </Flexbox>
            {editing === document.key ? (
              <form onSubmit={save}>
                <Flexbox gap={12}>
                  <Field label={t("文档内容（Markdown）")} htmlFor={`agent-document-${document.key}`} help={t("单份文档上限 8000 个字符；清空后该节不会注入系统提示。")}>
                    <TextArea
                      id={`agent-document-${document.key}`}
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      autoSize={{ minRows: 10, maxRows: 24 }}
                      spellCheck={false}
                      style={{ fontFamily: "Menlo, Consolas, monospace" }}
                    />
                  </Field>
                  <Text type={draftLength > DOCUMENT_LIMIT ? "danger" : "secondary"} fontSize={12}>{draftLength} / {DOCUMENT_LIMIT} {t("字符")}</Text>
                  <Flexbox horizontal justify="flex-end" gap={8} style={{ flexWrap: "wrap" }}>
                    <Button htmlType="button" variant="outline" disabled={result.busy} onClick={() => { setEditing(""); setDraft(""); }}>{t("取消编辑")}</Button>
                    <Button htmlType="submit" variant="primary" loading={result.busy} disabled={result.busy || draftLength > DOCUMENT_LIMIT}>{t("保存")}</Button>
                  </Flexbox>
                </Flexbox>
              </form>
            ) : (
              <>
                {view === "source" ? (
                  <TextArea
                    readOnly
                    value={document.content}
                    placeholder={t("（空，不注入）")}
                    autoSize={{ minRows: 8, maxRows: 20 }}
                    style={{ fontFamily: "Menlo, Consolas, monospace" }}
                    aria-label={document.label}
                  />
                ) : (
                  <MarkdownPreview text={document.content} empty={t("（空，不注入）")} />
                )}
                <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
                  <Button htmlType="button" variant="outline" onClick={() => beginEdit(document)}>{t("编辑")}</Button>
                  {document.customized && <Button htmlType="button" variant="outline" danger onClick={() => setResetting(document)}>{t("重置为默认")}</Button>}
                </Flexbox>
              </>
            )}
          </Flexbox>
        </Block>
        );
      })}
      <AgentMemoryPanel />
      <Block variant="outlined" padding={16}>
        <Flexbox gap={12}>
          <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
            <Text as="h2" fontSize={16} strong style={{ margin: 0 }}>{t("平台规程（只读）")}</Text>
            <Tag>{t("只读")}</Tag>
            <HelpTip
              label={t("平台规程（只读）")}
              help={`${t("展示云端 Agent 实际收到的平台操作规程原文，直接从服务端加载。")} ${t("平台规程不可编辑；可编辑的是上方 AGENTS.md、IDENTITY.md 与 MEMORY.md 记忆条目。")}`}
            />
            <div style={{ marginLeft: "auto" }}>
              <MarkdownViewToggle value={platformView} onChange={setPlatformView} label={t("平台规程视图")} />
            </div>
          </Flexbox>
          {platformLoading && <Text type="secondary" fontSize={14}>{t("正在加载平台规程…")}</Text>}
          <Feedback inline error={platformError} />
          {!platformLoading && !platformError && (
            <details>
              <summary style={{ cursor: "pointer", fontSize: 14, fontWeight: 500 }}>{t("展开/收起平台规程")} · {Array.from(platform).length} {t("字符")}</summary>
              {platformView === "source" ? (
                <pre style={{ margin: "12px 0 0", maxHeight: 420, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "Menlo, Consolas, monospace", fontSize: 12, lineHeight: 1.55, padding: 12, border: "1px solid var(--lobe-color-border)", borderRadius: 8 }}>{platform}</pre>
              ) : (
                <div style={{ marginTop: 12 }}><MarkdownPreview text={platform} maxHeight={420} /></div>
              )}
            </details>
          )}
        </Flexbox>
      </Block>
      {pendingSwitch && (
        <ConfirmAction
          title={t("放弃未保存的修改？")}
          description={t("「{{current}}」有未保存的编辑内容，切换到「{{next}}」将丢失当前修改。", { current: editingDocument?.label ?? editing, next: pendingSwitch.label })}
          label={t("放弃并切换")}
          onClose={() => setPendingSwitch(undefined)}
          action={async () => { openEdit(pendingSwitch); }}
        />
      )}
      {resetting && <ConfirmAction
        title={t("重置「{{name}}」？", { name: resetting.label })}
        description={t("将清除自定义内容并恢复内置默认模板。之后的新运行会使用默认内容。")}
        label={t("确认重置")}
        onClose={() => setResetting(undefined)}
        action={async () => {
          result.setError("");
          await api(`/api/agent-documents/${encodeURIComponent(resetting.key)}`, "DELETE");
          if (editing === resetting.key) { setEditing(""); setDraft(""); }
          result.setMessage(uiMessage("已重置为默认"));
          resource.reload();
        }}
      />}
    </Flexbox>
  );
}
