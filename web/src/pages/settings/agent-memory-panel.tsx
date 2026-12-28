import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Block, Button, Flexbox, Input, Tag, Text, TextArea } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { ConfirmAction, Field, HelpTip } from "@/components/form-tools";
import { MarkdownPreview, MarkdownViewToggle, type MarkdownView } from "@/components/markdown";
import { Feedback, Pager, timestamp } from "@/components/page-tools";
import { useAction, useResource } from "@/hooks/use-resource";
import { api } from "@/lib/api";
import { uiMessage, type UiMessage } from "@/lib/message";

type Note = { key: string; preview: string; updated_at: number };
type NoteDetail = { key: string; value: string; updated_at: number };
type EditingNote = { originalKey: string; key: string; value: string };

export function AgentMemoryPanel() {
  const { t } = useTranslation();
  const resource = useResource<{ notes: Note[] }>("/api/agent-notes");
  const editAction = useAction();
  const [deleting, setDeleting] = useState<Note>();
  const [editing, setEditing] = useState<EditingNote>();
  const [message, setMessage] = useState<UiMessage>("");
  const [page, setPage] = useState(0);
  const [view, setView] = useState<MarkdownView>("source");
  const notes = resource.data?.notes ?? [];
  const displayed = Math.min(page, Math.max(0, Math.ceil(notes.length / 20) - 1));

  function beginEdit(note: Note) {
    editAction.setError("");
    setView("source");
    void editAction.perform(async () => {
      const detail = await api<{ note: NoteDetail }>(`/api/agent-notes/${encodeURIComponent(note.key)}`);
      setEditing({ originalKey: detail.note.key, key: detail.note.key, value: detail.note.value });
    });
  }

  function saveEdit() {
    if (!editing) return;
    void editAction.perform(async () => {
      await api(`/api/agent-notes/${encodeURIComponent(editing.originalKey)}`, "PUT", { key: editing.key.trim(), value: editing.value });
      setEditing(undefined);
      setMessage(uiMessage("记忆已保存"));
      resource.reload();
    });
  }

  function closeEdit() {
    if (editAction.busy) return;
    setEditing(undefined);
    editAction.setError("");
  }

  return (
    <Block variant="outlined" padding={16}>
      <Flexbox gap={12}>
        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
          <Text as="h2" fontSize={16} strong style={{ margin: 0 }}>MEMORY.md</Text>
          <Tag>{t("{{count}} 条记忆", { count: notes.length })}</Tag>
          <HelpTip label="MEMORY.md" help={t("查看、编辑和删除云端 Agent 保存的记忆。")} />
          <Button htmlType="button" variant="outline" size="small" loading={resource.refreshing} style={{ marginLeft: "auto" }} onClick={resource.reload}>{t("刷新记忆")}</Button>
        </Flexbox>
        <Feedback inline error={resource.error} />
        <Feedback error={editing ? undefined : editAction.error} message={message} />
        {!notes.length && !resource.error && <Text type="secondary" fontSize={14}>{resource.loading ? t("正在读取…") : t("MEMORY.md 暂无记忆；Agent 写入后会显示在这里。")}</Text>}
        {notes.slice(displayed * 20, (displayed + 1) * 20).map((note) => (
          <Block key={note.key} variant="outlined" padding={12}>
            <Flexbox gap={8}>
              <Flexbox horizontal align="center" justify="space-between" gap={8}>
                <Text code fontSize={14} style={{ minWidth: 0, wordBreak: "break-all" }}>{note.key}</Text>
                <Flexbox horizontal gap={4}>
                  <Button htmlType="button" size="small" variant="ghost" disabled={editAction.busy} onClick={() => beginEdit(note)}>{t("编辑")}</Button>
                  <Button htmlType="button" size="small" variant="ghost" danger onClick={() => setDeleting(note)}>{t("删除")}</Button>
                </Flexbox>
              </Flexbox>
              <Text fontSize={14} style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{note.preview || t("（空）")}</Text>
              <Text type="secondary" fontSize={12}>{timestamp(note.updated_at)}</Text>
            </Flexbox>
          </Block>
        ))}
        <Pager page={displayed} count={notes.length} size={20} onPage={setPage} />
      </Flexbox>
      {deleting && <ConfirmAction title={t("删除 Agent 记忆")} description={t("删除「{{name}}」及其内容？", { name: deleting.key })} onClose={() => setDeleting(undefined)} action={async () => {
        await api(`/api/agent-notes/${encodeURIComponent(deleting.key)}`, "DELETE"); setMessage(uiMessage("记忆已删除")); resource.reload();
      }} />}
      <Modal open={!!editing} onCancel={closeEdit} title={t("编辑记忆")} width="min(100vw - 2rem, 40rem)" footer={(
        <>
          <Button htmlType="button" variant="outline" disabled={editAction.busy} onClick={closeEdit}>{t("取消")}</Button>
          <Button htmlType="button" variant="primary" loading={editAction.busy} disabled={editAction.busy || !editing?.key.trim()} onClick={saveEdit}>{t("保存记忆")}</Button>
        </>
      )}>
        {editing && (
          <Flexbox gap={12}>
            <Field label={t("记忆 key")} htmlFor="agent-note-edit-key" help={t("key 最多 128 个字符；修改 key 时不能与已有记忆重名。")}>
              <Input id="agent-note-edit-key" value={editing.key} maxLength={128} onChange={(event) => setEditing({ ...editing, key: event.target.value })} />
            </Field>
            <Field label={t("记忆内容")} htmlFor="agent-note-edit-value" help={t("保存后 note_get / note_list 会读到修改后的内容。")}>
              <Flexbox gap={8}>
                <Flexbox horizontal justify="flex-end">
                  <MarkdownViewToggle value={view} onChange={setView} label={t("记忆内容视图")} />
                </Flexbox>
                {view === "source" ? (
                  <TextArea id="agent-note-edit-value" value={editing.value} autoSize={{ minRows: 8, maxRows: 20 }} onChange={(event) => setEditing({ ...editing, value: event.target.value })} />
                ) : (
                  <MarkdownPreview text={editing.value} empty={t("（空）")} maxHeight={360} />
                )}
              </Flexbox>
            </Field>
            <Feedback inline error={editAction.error} />
          </Flexbox>
        )}
      </Modal>
    </Block>
  );
}
