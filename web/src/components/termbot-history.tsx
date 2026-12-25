import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, Clock3, History, RotateCcw, Trash2 } from "lucide-react";
import { Block, Button, Flexbox, Input, Tag, Text } from "@lobehub/ui";
import { Choice, ConfirmAction, Field } from "@/components/form-tools";
import { Modal } from "@/components/page-dialogs";
import { TermBotTranscriptContent } from "@/components/terminal-drawers";
import type { Peer } from "@/hooks/use-peers";
import type { TermSession } from "@/hooks/use-terminals";
import { api, errorMessage } from "@/lib/api";
import { migrateLegacyTermBotHistory, type TermBotCard, type TermBotHistoryRecord, type TermBotHistorySummary, type TermBotMessage } from "@/lib/termbot-history";
import { Feedback } from "@/components/page-tools";

type ReconnectIntent = { record: TermBotHistoryRecord; peerId: string; cwd: string; sameDevice: boolean };

function skipPendingCommands(record: TermBotHistoryRecord) {
  const skipped = new Set(record.cards.filter((card) => card.status === "waiting" || card.status === "sending").map((card) => card.id));
  const cards = record.cards.map((card) => skipped.has(card.id)
    ? { ...card, status: "skipped" as const, detail: "恢复前已跳过；不会在新终端自动执行。" }
    : card);
  const results = new Set(record.messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id));
  const messages = [...record.messages];
  for (const message of record.messages) {
    if (message.role !== "assistant" || !message.tool_calls) continue;
    for (const call of message.tool_calls) {
      if (skipped.has(call.id) && !results.has(call.id)) {
        messages.push({ role: "tool", tool_call_id: call.id, name: call.function.name, content: "用户恢复终端时跳过了这条待处理命令；不会自动重放。" });
      }
    }
  }
  return { messages, cards };
}

export function TermBotHistoryDialog({ open, peers, sessions, onClose, onOpenSession, onStartTerminal, onStopTerminal }: {
  open: boolean;
  peers: Peer[];
  sessions: TermSession[];
  onClose: () => void;
  onOpenSession: (sessionId: string, peerId: string, cwd: string) => void;
  onStartTerminal: (peerId: string, cwd: string) => string;
  onStopTerminal: (sessionId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [rows, setRows] = useState<TermBotHistorySummary[]>([]);
  const [selected, setSelected] = useState<TermBotHistoryRecord>();
  const [intent, setIntent] = useState<ReconnectIntent>();
  const [restorePeerId, setRestorePeerId] = useState("");
  const [restoreCwd, setRestoreCwd] = useState("");
  const [clearOffline, setClearOffline] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const PAGE = 8;
  const filtered = rows.filter((row) => !query.trim() || `${row.peerAtName} ${row.title} ${row.cwd}`.toLowerCase().includes(query.trim().toLowerCase()));
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE));
  const pageRows = filtered.slice(page * PAGE, page * PAGE + PAGE);
  const [error, setError] = useState("");
  const onlinePeers = peers.filter((peer) => peer.online);

  async function reload() {
    const result = await api<{ sessions: TermBotHistorySummary[] }>("/api/termbot/sessions");
    setRows(Array.isArray(result.sessions) ? result.sessions : []);
  }

  useEffect(() => {
    if (!open) return;
    let active = true;
    setError("");
    void (async () => {
      const migration = await migrateLegacyTermBotHistory();
      const result = await api<{ sessions: TermBotHistorySummary[] }>("/api/termbot/sessions");
      if (!active) return;
      setRows(Array.isArray(result.sessions) ? result.sessions : []);
      if (migration.failed) setError(t("部分旧记录迁移失败，保留在此浏览器中；联网后可再次打开历史重试。"));
    })().catch((failure) => { if (active) setError(errorMessage(failure)); });
    return () => { active = false; };
  }, [open, t]);

  async function selectRecord(row: TermBotHistorySummary) {
    setError("");
    try {
      const result = await api<{ session: TermBotHistoryRecord | null }>(`/api/termbot/sessions/${encodeURIComponent(row.id)}`);
      if (!result.session) throw new Error(t("找不到 termBot 记录"));
      setSelected(result.session);
      const peer = peers.find((item) => item.serverId === result.session?.peerId);
      const nextPeerId = peer?.online ? peer.serverId : onlinePeers[0]?.serverId || "";
      setRestorePeerId(nextPeerId);
      setRestoreCwd((peer?.online ? peer.fsHome : onlinePeers[0]?.fsHome) || result.session.cwd || "");
    } catch (failure) { setError(errorMessage(failure)); }
  }

  async function confirmReconnect() {
    if (!intent) return;
    setError("");
    const skipped = skipPendingCommands(intent.record);
    const save = async (peerId: string, sessionId: string, cwd: string, reconnectedAt = false) => api<{ id: string }>("/api/termbot/sessions", "PUT", {
      id: intent.record.id, peerId, sessionId, cwd, messages: skipped.messages, cards: skipped.cards, reconnectedAt,
    });
    try {
      await save(intent.record.peerId, intent.record.sessionId, intent.record.cwd);
      const peerId = intent.sameDevice ? intent.record.peerId : intent.peerId;
      const cwd = intent.sameDevice ? intent.record.cwd : intent.cwd;
      if (!peerId || !peers.find((peer) => peer.serverId === peerId && peer.online)) throw new Error(t("所选设备当前离线"));
      const sessionId = onStartTerminal(peerId, cwd);
      try { await save(peerId, sessionId, cwd, true); }
      catch (failure) { onStopTerminal(sessionId); throw failure; }
      onOpenSession(sessionId, peerId, cwd);
      setSelected(undefined);
      setIntent(undefined);
      await reload();
    } catch (failure) { setError(errorMessage(failure)); throw failure; }
  }

  const currentSession = (record: TermBotHistorySummary) => sessions.find((session) => session.sid === record.sessionId && session.peerId === record.peerId && !session.ended);
  const updatedLabel = (timestamp: number) => timestamp
    ? new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" }).format(new Date(timestamp))
    : t("未知");

  return <>
    <Modal open={open} onCancel={onClose} className="mesh-termbot-history-modal" title={<Flexbox horizontal align="center" gap={8}><History size={17} />{t("termBot 历史")}</Flexbox>} width="min(100vw - 2rem, 64rem)" footer={null}>
      <Flexbox gap={12} style={{ height: "min(600px, 90dvh)", minHeight: 0 }}>
        <Feedback inline error={error} />
        <Flexbox horizontal gap={8} align="center" style={{ flexWrap: "wrap" }}>
          <Text type="secondary" fontSize={12} style={{ flex: 1 }}>{t("在线记录可继续使用原终端；失联记录可查看、删除或恢复。")}</Text>
          <Button htmlType="button" size="small" variant="outline" icon={<Trash2 size={14} />} disabled={!rows.some((row) => row.status !== "live")} onClick={() => setClearOffline(true)}>{t("清空失联记录")}</Button>
        </Flexbox>
        <div className={`mesh-termbot-history-layout${selected ? " has-detail" : ""}`}>
          <div className="mesh-termbot-history-list">
            <Input value={query} placeholder={t("搜索设备、标题或目录")} onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
            {!pageRows.length && <Text type="secondary" fontSize={13}>{t("还没有 termBot 历史记录")}</Text>}
            {pageRows.map((row) => {
              const live = row.status === "live";
              const current = currentSession(row);
              return <Block key={row.id} variant={selected?.id === row.id ? "filled" : "outlined"} padding={9}>
                <Flexbox gap={6}>
                  <Flexbox horizontal align="center" justify="space-between" gap={8}>
                    <Text strong fontSize={13} ellipsis>{row.peerAtName ? `@${row.peerAtName}` : t("未知设备")}</Text>
                    <Tag color={live ? "green" : "default"}>{live ? t("在线 · 可继续") : t("已失联 · 只读")}</Tag>
                  </Flexbox>
                  <Text type="secondary" fontSize={11} ellipsis>{row.cwd || t("未知")} · {t("{{count}} 条消息", { count: row.messageCount })}</Text>
                  <Flexbox horizontal align="center" gap={5}>
                    <Clock3 size={12} />
                    <Text type="secondary" fontSize={11}>{updatedLabel(row.updatedAt)}</Text>
                  </Flexbox>
                  <Flexbox horizontal gap={6} justify="flex-end">
                    <Button htmlType="button" size="small" variant="outline" onClick={() => void selectRecord(row)}>{t("查看")}</Button>
                    {live && <Button htmlType="button" size="small" variant="primary" onClick={() => {
                      if (current) onOpenSession(current.sid, current.peerId, current.cwd);
                      else onOpenSession(row.sessionId, row.peerId, row.cwd);
                      onClose();
                    }}>{t("继续")}</Button>}
                  </Flexbox>
                </Flexbox>
              </Block>;
            })}
            {pageCount > 1 && (
              <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ marginTop: "auto", paddingTop: 4 }}>
                <Button htmlType="button" size="small" variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}>{t("上一页")}</Button>
                <Text type="secondary" fontSize={12}>{page + 1} / {pageCount} · {t("共 {{count}} 条", { count: filtered.length })}</Text>
                <Button htmlType="button" size="small" variant="outline" disabled={page >= pageCount - 1} onClick={() => setPage(page + 1)}>{t("下一页")}</Button>
              </Flexbox>
            )}
          </div>
          <div className="mesh-termbot-history-detail">
            {selected ? <Flexbox gap={10} style={{ minHeight: 0, height: "100%" }}>
              <Flexbox horizontal align="center" justify="space-between" gap={8}>
                <button type="button" className="mesh-termbot-history-back" aria-label={t("返回列表")} title={t("返回列表")} onClick={() => setSelected(undefined)}><ChevronLeft size={18} /></button>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <Text strong fontSize={14}>{selected.peerAtName ? `@${selected.peerAtName}` : t("未知设备")}</Text>
                  <Text type="secondary" fontSize={11} style={{ display: "block" }}>{selected.cwd || t("未知")} · {updatedLabel(selected.updatedAt)}</Text>
                </div>
                {selected.reconnectedAt > 0 && <Tag color="blue">{t("已重连")}</Tag>}
              </Flexbox>
              <div className="mesh-termbot-messages mesh-termbot-history-transcript" aria-label={t("termBot 对话记录")}>
                <TermBotTranscriptContent messages={selected.messages as TermBotMessage[]} cards={selected.cards as TermBotCard[]} readOnly emptyText={t("此记录没有对话内容。")} />
              </div>
              {selected.status !== "live" && <Flexbox horizontal gap={8} justify="flex-end" className="mesh-termbot-history-actions">
                <Button htmlType="button" variant="primary" icon={<RotateCcw size={14} />}
                  disabled={!peers.find((peer) => peer.serverId === selected.peerId)?.online && !onlinePeers.length}
                  onClick={() => {
                    const original = peers.find((peer) => peer.serverId === selected.peerId);
                    if (original?.online) setIntent({ record: selected, peerId: selected.peerId, cwd: selected.cwd, sameDevice: true });
                    else setIntent({ record: selected, peerId: onlinePeers[0].serverId, cwd: onlinePeers[0].fsHome || "", sameDevice: false });
                  }}>{t("连接终端")}</Button>
                <Button htmlType="button" variant="outline" danger onClick={() => setIntent({ record: selected, peerId: "__delete__", cwd: "", sameDevice: false })}>{t("删除记录")}</Button>
              </Flexbox>}
            </Flexbox> : <Text type="secondary" fontSize={13}>{t("选择一条记录查看完整对话。")}</Text>}
          </div>
        </div>
      </Flexbox>
    </Modal>
    {clearOffline && <ConfirmAction title={t("清空失联记录")} description={t("删除所有当前未连接终端的 termBot 对话记录？在线记录会保留。此操作不可撤销。")} label={t("确认清空")} onClose={() => setClearOffline(false)} action={async () => {
      await api<{ deleted: number }>("/api/termbot/sessions?offline=1", "DELETE");
      setRows((current) => current.filter((row) => row.status === "live"));
      setSelected(undefined);
    }} />}
    {intent?.peerId === "__delete__" && <ConfirmAction title={t("删除 termBot 记录")} description={t("删除这条完整对话记录？此操作不可撤销。")} label={t("确认删除")} onClose={() => setIntent(undefined)} action={async () => {
      await api(`/api/termbot/sessions/${encodeURIComponent(intent.record.id)}`, "DELETE");
      setRows((current) => current.filter((row) => row.id !== intent.record.id));
      setSelected(undefined);
    }} />}
    {intent?.peerId !== "__delete__" && intent && <ConfirmAction title={intent.sameDevice ? t("重连相同终端") : t("连接新终端")} description={t("将在 @{{name}} 的 {{cwd}} 新建终端并绑定这条历史。旧的待处理命令会标为跳过，不会自动执行。", {
      name: peers.find((peer) => peer.serverId === (intent.sameDevice ? intent.record.peerId : intent.peerId))?.atName || t("未知设备"),
      cwd: intent.sameDevice ? intent.record.cwd || t("设备默认目录") : intent.cwd || t("设备默认目录"),
    })} label={t("确认并连接")} onClose={() => setIntent(undefined)} action={confirmReconnect}>
      {!intent.sameDevice && <Text type="secondary" fontSize={12}>{t("设备")}: @{peers.find((peer) => peer.serverId === intent.peerId)?.atName || t("未选择")}</Text>}
    </ConfirmAction>}
  </>;
}
