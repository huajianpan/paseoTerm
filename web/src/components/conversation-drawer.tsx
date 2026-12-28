import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Archive, MoreHorizontal, Pencil, Pin, PinOff, Plus, RotateCcw, Search, Trash2 } from "lucide-react";
import { ActionIcon, Block, Button, DropdownMenu, Flexbox, Input, Switch, Text } from "@lobehub/ui";
import { Drawer, Modal } from "@/components/page-dialogs";
import { ConfirmAction } from "@/components/form-tools";
import { Feedback } from "@/components/page-tools";
import { errorMessage } from "@/lib/api";
import type { Conversation, ConversationPatch } from "@/lib/conversations";
import { relativeTime } from "@/lib/time";

export function ConversationDrawer({ open, onClose, conversations, currentId, loading, loadingMore, hasMore,
  archivedLoading, archivedLoadingMore, archivedHasMore, showArchived, onShowArchivedChange, error, onSelect, onCreate, onUpdate,
  onDelete, onRefresh, onLoadMore, onLoadArchivedMore }: {
  open: boolean;
  onClose: () => void;
  conversations: Conversation[];
  currentId: string;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  archivedLoading: boolean;
  archivedLoadingMore: boolean;
  archivedHasMore: boolean;
  showArchived: boolean;
  onShowArchivedChange: (value: boolean) => void;
  error?: string;
  onSelect: (id: string) => void;
  onCreate: () => Promise<void>;
  onUpdate: (id: string, patch: ConversationPatch) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onRefresh: () => void;
  onLoadMore: () => void;
  onLoadArchivedMore: () => void;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [renaming, setRenaming] = useState<Conversation>();
  const [renameValue, setRenameValue] = useState("");
  const [deleting, setDeleting] = useState<Conversation>();
  const renameCompositionEndAt = useRef(0);

  const needle = search.trim().toLocaleLowerCase();
  const visible = conversations.filter((conversation) => (conversation.id === currentId || showArchived || !conversation.archived)
    && (!needle || conversation.title.toLocaleLowerCase().includes(needle)));

  async function perform(key: string, operation: () => Promise<void>) {
    if (busy) return;
    setBusy(key);
    setActionError("");
    try { await operation(); }
    catch (failure) { setActionError(errorMessage(failure)); }
    finally { setBusy(""); }
  }

  function startRename(conversation: Conversation) {
    setRenaming(conversation);
    setRenameValue(conversation.title);
  }

  function submitRename() {
    const title = renameValue.trim();
    if (!renaming || !title) return;
    void perform(`rename:${renaming.id}`, async () => {
      await onUpdate(renaming.id, { title });
      setRenaming(undefined);
    });
  }

  return (
    <>
      <Drawer open={open} onClose={onClose} title={t("会话历史")} placement="left" width="min(100vw, 20rem)">
        <Flexbox gap={10} style={{ height: "100%", minHeight: 0 }}>
          <Flexbox horizontal align="center" gap={6}>
            <Search size={16} aria-hidden="true" style={{ flexShrink: 0, color: "var(--lobe-color-text-secondary)" }} />
            <Input aria-label={t("搜索会话")} placeholder={t("搜索会话")} value={search} onChange={(event) => setSearch(event.target.value)} />
          </Flexbox>
          <Button htmlType="button" block variant="primary" icon={<Plus size={15} />} loading={busy === "create"} disabled={!!busy}
            onClick={() => void perform("create", onCreate)}>
            {t("新建会话")}
          </Button>
          <Flexbox horizontal align="center" gap={8}>
            <Switch checked={showArchived} aria-label={t("显示已归档")} onChange={onShowArchivedChange} />
            <Text fontSize={13}>{t("显示已归档")}</Text>
          </Flexbox>
          {!!needle && (hasMore || (showArchived && archivedHasMore)) && (
            <Text type="secondary" fontSize={12}>{t("仅筛选已加载的会话，可点下方加载更多")}</Text>
          )}
          <Feedback inline error={error} />
          <Feedback error={actionError} onClose={() => setActionError("")} />
          <Flexbox gap={6} style={{ flex: 1, minHeight: 0, overflowY: "auto", paddingInlineEnd: 2 }}>
            {loading && !conversations.length && <Text type="secondary" fontSize={13}>{t("正在读取会话…")}</Text>}
            {!loading && !archivedLoading && !visible.length && <Text type="secondary" fontSize={13}>{t("暂无会话")}</Text>}
            {visible.map((conversation) => {
              const current = conversation.id === currentId;
              return (
                <Block
                  key={conversation.id}
                  role="button"
                  tabIndex={0}
                  aria-current={current ? "page" : undefined}
                  variant={current ? "filled" : "outlined"}
                  padding={10}
                  onClick={() => onSelect(conversation.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelect(conversation.id);
                    }
                  }}
                  style={{
                    cursor: "pointer", minWidth: 0,
                    borderInlineStart: current ? "3px solid var(--lobe-color-primary)" : "3px solid transparent",
                  }}
                >
                  <Flexbox horizontal align="center" gap={8} style={{ minWidth: 0 }}>
                    <Flexbox gap={4} style={{ flex: 1, minWidth: 0 }}>
                      <Flexbox horizontal align="center" gap={5} style={{ minWidth: 0 }}>
                        {conversation.pinned && <Pin size={12} aria-label={t("已置顶")} style={{ flexShrink: 0 }} />}
                        <Text strong fontSize={14} ellipsis style={{ minWidth: 0 }}>{conversation.title}</Text>
                      </Flexbox>
                      <Flexbox horizontal align="center" gap={6} style={{ minWidth: 0 }}>
                        <Text type="secondary" fontSize={11}>{relativeTime(conversation.lastAt || conversation.createdAt)}</Text>
                        {conversation.runningCount > 0 && (
                          <span title={t("有运行中的 Agent")} aria-label={t("有运行中的 Agent")}
                            style={{ width: 7, height: 7, borderRadius: "50%", background: "var(--lobe-color-success)", flexShrink: 0 }} />
                        )}
                        {conversation.approvalCount > 0 && (
                          <span title={t("有待审批")} aria-label={t("有待审批")}
                            style={{ width: 7, height: 7, borderRadius: "50%", background: "var(--lobe-color-warning)", flexShrink: 0 }} />
                        )}
                      </Flexbox>
                    </Flexbox>
                    <span onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} style={{ display: "inline-flex", flexShrink: 0 }}>
                      <DropdownMenu placement="bottomRight" items={[
                        {
                          key: "pin",
                          label: conversation.pinned ? t("取消置顶") : t("置顶"),
                          icon: conversation.pinned ? <PinOff size={14} /> : <Pin size={14} />,
                          onClick: () => void perform(`pin:${conversation.id}`, () => onUpdate(conversation.id, { pinned: !conversation.pinned })),
                        },
                        { key: "rename", label: t("重命名"), icon: <Pencil size={14} />, onClick: () => startRename(conversation) },
                        {
                          key: "archive",
                          label: conversation.archived ? t("取消归档") : t("归档"),
                          icon: conversation.archived ? <RotateCcw size={14} /> : <Archive size={14} />,
                          onClick: () => void perform(`archive:${conversation.id}`, () => onUpdate(conversation.id, { archived: !conversation.archived })),
                        },
                        {
                          key: "delete", label: t("删除"), icon: <Trash2 size={14} />, danger: true,
                          disabled: conversation.id === "main",
                          onClick: () => setDeleting(conversation),
                        },
                      ]}>
                        <ActionIcon icon={MoreHorizontal} size="small" title={t("会话操作")} aria-label={t("会话操作")} loading={busy.endsWith(`:${conversation.id}`)} />
                      </DropdownMenu>
                    </span>
                  </Flexbox>
                </Block>
              );
            })}
            {hasMore && (
              <Button htmlType="button" variant="outline" size="small" loading={loadingMore} disabled={loadingMore}
                onClick={onLoadMore}>
                {t("加载更多会话")}
              </Button>
            )}
            {showArchived && archivedLoading && <Text type="secondary" fontSize={13}>{t("正在读取会话…")}</Text>}
            {showArchived && archivedHasMore && (
              <Button htmlType="button" variant="outline" size="small" loading={archivedLoadingMore}
                disabled={archivedLoadingMore} onClick={onLoadArchivedMore}>
                {t("加载更多归档")}
              </Button>
            )}
          </Flexbox>
          {error && <Button htmlType="button" size="small" variant="outline" onClick={onRefresh}>{t("重试")}</Button>}
        </Flexbox>
      </Drawer>
      <Modal open={!!renaming} onCancel={() => { if (!busy) setRenaming(undefined); }} title={t("重命名会话")}
        footer={(
          <>
            <Button htmlType="button" variant="outline" disabled={!!busy} onClick={() => setRenaming(undefined)}>{t("取消")}</Button>
            <Button htmlType="button" variant="primary" loading={!!busy} disabled={!!busy || !renameValue.trim()} onClick={submitRename}>{t("保存")}</Button>
          </>
        )}>
        <Input autoFocus aria-label={t("会话标题")} value={renameValue} maxLength={80} onChange={(event) => setRenameValue(event.target.value)}
          onCompositionEnd={() => { renameCompositionEndAt.current = Date.now(); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || Date.now() - renameCompositionEndAt.current < 50) return;
            if (event.key === "Enter") submitRename();
          }} />
      </Modal>
      {deleting && <ConfirmAction title={t("删除会话")}
        description={t("删除「{{name}}」及其全部消息、运行记录和会话上下文？此操作不可撤销。", { name: deleting.title })}
        onClose={() => setDeleting(undefined)} action={async () => { await onDelete(deleting.id); }} />}
    </>
  );
}
