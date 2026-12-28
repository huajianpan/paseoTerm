import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { Bookmark, BookmarkMinus, Check, Clock, Copy, FilePen, FileText, GitBranch, Globe, Activity, MoreHorizontal, Quote, RotateCcw, Search, Settings2, ShieldCheck, StickyNote, Terminal, Trash2, Wrench, type LucideIcon, Folder, Paperclip, Code } from "lucide-react";
import { Block, Button, CopyButton, DropdownMenu, Flexbox, Input, SkeletonAvatar, SkeletonText, Tag, Text, type DropdownItem } from "@lobehub/ui";
import { ChatItem } from "@lobehub/ui/chat";
import { MessageFileCard, ReplyOptions, type MessageFile } from "@/components/chat-payload-cards";
import { ClampedText } from "@/components/clamped-text";
import { CodeBlock, MeshMarkdown } from "@/components/markdown";
import { Feedback } from "@/components/page-tools";
import { RunStatusBadge } from "@/components/run-status-badge";
import { RunDetail } from "@/components/run-detail";
import { elapsed, type Run } from "@/lib/runs";
import type { BackupAction } from "@/components/backup-panel";
import type { QueueChat, QueuedMessage } from "@/hooks/use-chat-outbox";
import type { Mesh } from "@/hooks/use-mesh";
import { api, errorMessage } from "@/lib/api";
import { lastMessagePayload, messagePayload, platformBackup, trailingMessagePayload, type Approval, type ChatAvatars, type Message, type MessageEdit, type MessageReference, type Task } from "@/lib/chat";
import { senderHue } from "@/lib/chat-format";
import { normalizeChatOptions } from "../../../worker/chat-options.js";
import { termMark } from "@/lib/term-mark";

// 审批内容按工具类型区分展示：命令类用等宽代码块，其余用正文；工具名做成带图标的药丸。
const TOOL_KINDS: { match: RegExp; icon: LucideIcon; label: string }[] = [
  { match: /command|exec/, icon: Terminal, label: "执行命令" },
  { match: /copy|xcopy/, icon: Copy, label: "跨机复制" },
  { match: /write|edit|create|save_file|delete|rename|mkdir/, icon: FilePen, label: "文件变更" },
  { match: /read|list_dir|stat/, icon: FileText, label: "读取" },
  { match: /fetch/, icon: Globe, label: "网页抓取" },
  { match: /search/, icon: Search, label: "联网搜索" },
  { match: /note/, icon: StickyNote, label: "记忆" },
  { match: /platform/, icon: Settings2, label: "平台操作" },
];

export function toolKind(tool: string) {
  return TOOL_KINDS.find((kind) => kind.match.test(tool)) ?? { icon: Wrench, label: "工具调用" };
}

export function ToolChip({ tool }: { tool: string }) {
  const { t } = useTranslation();
  const kind = toolKind(tool);
  const Icon = kind.icon;
  return (
    <span title={`${t(kind.label)} · ${tool}`} style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "2px 8px", borderRadius: 999, background: "var(--lobe-color-fill-secondary)", color: "var(--lobe-color-text-secondary)", flexShrink: 0 }}>
      <Icon size={13} aria-hidden="true" />
      <span style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11.5 }}>{tool}</span>
    </span>
  );
}

export function ApprovalSummary({ tool, summary }: { tool: string; summary: string }) {
  if (/command|exec/.test(tool)) {
    return (
      <div style={{ background: "var(--lobe-color-fill-secondary)", border: "1px solid var(--lobe-color-border-secondary)", borderRadius: 10, padding: "8px 11px" }}>
        <ClampedText code text={summary} expandedHeight={168} />
      </div>
    );
  }
  return <ClampedText fontSize={13} text={summary} />;
}

export function ApprovalCard({ item, onChange, onJump }: {
  item: Approval & { peers?: string[] }; onChange: () => void; onJump?: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [word, setWord] = useState("");
  const [note, setNote] = useState("");
  const [denying, setDenying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [nowTs, setNowTs] = useState(() => Date.now());
  const submitting = useRef(false);

  const remainingMs = item.expiresAt > 0 ? item.expiresAt - nowTs : null;
  const expired = remainingMs !== null && remainingMs <= 0;

  useEffect(() => {
    if (!item.expiresAt || item.expiresAt <= Date.now()) return;
    setNowTs(Date.now());
    const timer = setInterval(() => {
      const current = Date.now();
      setNowTs(current);
      if (current >= item.expiresAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [item.expiresAt]);

  async function decide(decision: "approved" | "denied") {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await api(`/api/agent-runs/${encodeURIComponent(item.runId)}/approve`, "POST", {
        approvalId: item.approvalId, decision,
        ...(decision === "approved" && item.needsText ? { confirmText: word } : {}),
        ...(decision === "denied" && note ? { note } : {}),
      });
    } catch (failure) { setError(errorMessage(failure)); }
    finally { submitting.current = false; onChange(); setBusy(false); }
  }

  return (
    <Block variant="outlined" padding={12} style={{ borderInlineStart: "3px solid var(--lobe-color-warning)", minWidth: 0 }}>
      <Flexbox gap={8}>
        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
          <ShieldCheck size={16} style={{ color: "var(--lobe-color-warning)" }} />
          <RunStatusBadge status="awaiting_approval" />
          <ToolChip tool={item.tool} />
          {item.groupSize > 1 && <Tag>{t("{{count}} 项", { count: item.groupSize })}</Tag>}
          {expired ? (
            <Tag color="red">{t("已过期")}</Tag>
          ) : remainingMs !== null && (
            <Tag color={remainingMs < 60_000 ? "orange" : "default"}>{t("剩余 {{time}}", { time: elapsed(remainingMs) })}</Tag>
          )}
        </Flexbox>
        {item.summary && <ApprovalSummary tool={item.tool} summary={item.summary} />}
        <Text type="secondary" fontSize={12}>{(item.peers?.length ? item.peers : [item.peerAt]).filter(Boolean).map((peer) => `@${peer}`).join(", ")}</Text>
        {item.needsText && !denying && (
          <label>
            <Text fontSize={12}>{t("输入确认词「{{word}}」", { word: item.confirmWord })}</Text>
            <Input
              autoComplete="off"
              value={word}
              onChange={(event) => setWord(event.target.value)}
              onPressEnter={() => { if (!busy && word === item.confirmWord) void decide("approved"); }}
            />
          </label>
        )}
        {denying && (
          <Input
            value={note}
            onChange={(event) => setNote(event.target.value)}
            onPressEnter={() => { if (!busy) void decide("denied"); }}
            placeholder={t("拒绝备注（可选）")}
            aria-label={t("拒绝备注")}
          />
        )}
        <Flexbox horizontal gap={4} style={{ flexWrap: "wrap" }}>
          {denying ? <>
            <Button htmlType="button" size="small" variant="ghost" disabled={busy} onClick={() => setDenying(false)}>{t("取消")}</Button>
            <Button htmlType="button" size="small" variant="destructive" loading={busy} disabled={busy} onClick={() => void decide("denied")}>{t("确认拒绝")}</Button>
          </> : <>
            <Button htmlType="button" size="small" variant="outline" disabled={busy} onClick={() => setDenying(true)}>{t("拒绝")}</Button>
            <Button htmlType="button" size="small" variant="primary" loading={busy} disabled={busy || (item.needsText && word !== item.confirmWord)} onClick={() => void decide("approved")}>{item.needsText ? t("确认执行") : t("批准")}</Button>
          </>}
          <Button htmlType="button" size="small" variant="ghost" onClick={() => navigate(`/runs?run=${encodeURIComponent(item.runId)}`)}>{t("运行详情")}</Button>
          {onJump && <Button htmlType="button" size="small" variant="ghost" onClick={onJump}>{t("定位消息")}</Button>}
        </Flexbox>
        <Feedback error={error} onClose={() => setError("")} />
      </Flexbox>
    </Block>
  );
}

type ParsedRef = { kind: "dir" | "file" | "attach" | "snippet"; title: string; content?: string };
const REF_KIND_MAP: Record<string, "dir" | "file" | "attach"> = { 目录: "dir", 文件: "file", 附件: "attach" };

function parseMessageRefs(text: string): { refs: ParsedRef[]; prose: string } {
  const lines = text.split("\n");
  const refs: ParsedRef[] = [];
  const proseLines: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const snippetMatch = line.match(/^\[(?:片段|Snippet)\s+(.+)\]$/);
    if (snippetMatch) {
      const fenceLine = lines[i + 1] ?? "";
      const fenceMatch = fenceLine.match(/^(`{3,})[^\r\n]*$/);
      if (fenceMatch) {
        const fence = fenceMatch[1];
        let closeIdx = -1;
        for (let j = i + 2; j < lines.length; j += 1) {
          if (lines[j].trimEnd() === fence) {
            closeIdx = j;
            break;
          }
        }
        if (closeIdx !== -1) {
          refs.push({ kind: "snippet", title: snippetMatch[1], content: lines.slice(i + 2, closeIdx).join("\n") });
          i = closeIdx;
          continue;
        }
      }
      refs.push({ kind: "snippet", title: snippetMatch[1] });
      continue;
    }
    const otherMatch = line.match(/^\[(目录|文件|附件)\s+(.+)\]$/);
    if (otherMatch) {
      refs.push({ kind: REF_KIND_MAP[otherMatch[1]] ?? "file", title: otherMatch[2] });
      continue;
    }
    proseLines.push(line);
  }
  return { refs, prose: proseLines.join("\n").trim() };
}

function refIcon(kind: ParsedRef["kind"]) {
  if (kind === "dir") return <Folder size={12} />;
  if (kind === "snippet") return <Code size={12} />;
  return <Paperclip size={12} />;
}

function MessageText({ text }: { text: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [openSnippet, setOpenSnippet] = useState<number | null>(null);
  const { refs, prose } = useMemo(() => parseMessageRefs(text), [text]);
  const body = refs.length ? prose : text;
  const long = body.length > 2400 || body.split("\n").length > 28;
  const shown = long && !expanded ? body.split("\n").slice(0, 24).join("\n").slice(0, 2200) + "…" : body;
  const activeSnippet = openSnippet !== null ? refs[openSnippet] : undefined;

  return (
    <Flexbox gap={4}>
      {refs.length > 0 && (
        <div className="mesh-termbot-refs" style={{ marginBottom: 0 }}>
          {refs.map((refItem, index) => (
            refItem.kind === "snippet" && refItem.content ? (
              <button
                key={index}
                type="button"
                className="mesh-chat-ref"
                aria-expanded={openSnippet === index}
                title={refItem.title}
                onClick={() => setOpenSnippet((current) => current === index ? null : index)}
              >
                {refIcon(refItem.kind)}
                <span>{refItem.title}</span>
              </button>
            ) : (
              <span key={index} className="mesh-chat-ref" title={refItem.title}>
                {refIcon(refItem.kind)}
                <span>{refItem.title}</span>
              </span>
            )
          ))}
        </div>
      )}
      {activeSnippet?.content && <CodeBlock wrap value={activeSnippet.content} />}
      {shown && <MeshMarkdown text={shown} />}
      {long && (
        <div>
          <Button htmlType="button" variant="ghost" size="small" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? t("收起") : t("展开全文")}
          </Button>
        </div>
      )}
    </Flexbox>
  );
}

function prettyJson(text: string) {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}

function ResultBody({ message, task }: { message: Message; task?: Task }) {
  const { t } = useTranslation();
  const failed = /^(执行失败|执行超时|已跳过)/.test(message.text);
  // 必须含 "error"：LLM 端点错误是 {"error":{"message":...}}，漏掉会在 JSON 中间切开，
  // 主文案留半截 {"error":、详情只剩尾巴。
  const errorStart = message.text.search(/\{\s*"(?:error|code|message)"/);
  const status = message.text.startsWith("执行超时") ? "timeout" : message.text.startsWith("已跳过") ? "skipped" : "failed";
  if (failed) return (
    <Flexbox gap={8}>
      <div><RunStatusBadge status={status} /></div>
      {task && <CodeBlock wrap value={task.prompt} />}
      <MessageText text={errorStart >= 0 ? message.text.slice(0, errorStart).trim() : message.text} />
      {errorStart >= 0 && <details><summary style={{ cursor: "pointer", fontSize: 12 }}>{t("错误详情")}</summary><CodeBlock wrap value={prettyJson(message.text.slice(errorStart).trim())} /></details>}
    </Flexbox>
  );
  if (task) return (
    <Flexbox gap={8}>
      <Text type="secondary" fontSize={11} strong>{t("命令")}</Text>
      <CodeBlock wrap value={task.prompt} />
      <Text type="secondary" fontSize={11} strong>{t("输出")}</Text>
      <CodeBlock wrap value={message.text} />
    </Flexbox>
  );
  return <MessageText text={message.text} />;
}

function AttachmentStack({ files, own, mesh, onlinePeers }: {
  files: MessageFile[]; own: boolean; mesh: Mesh; onlinePeers: ReadonlySet<string>;
}) {
  return (
    <div className="mesh-attachment-stack" data-placement={own ? "right" : "left"}>
      {files.map((file, index) => <MessageFileCard key={`${file.name}-${index}`} file={file} mesh={mesh} onlinePeers={onlinePeers} />)}
    </div>
  );
}

export function ChatSkeleton() {
  const { t } = useTranslation();
  const rows: { own?: boolean; tall?: boolean }[] = [{}, { tall: true }, { own: true }, {}, { own: true }];
  return (
    <Flexbox gap={20} paddingBlock={8} paddingInline={4} aria-label={t("正在读取消息")}>
      {rows.map((row, index) => (
        <Flexbox horizontal key={index} gap={8} style={{ flexDirection: row.own ? "row-reverse" : "row" }}>
          {!row.own && <SkeletonAvatar size={32} />}
          <Flexbox gap={8} style={{ width: "min(70%, 420px)", alignItems: row.own ? "flex-end" : "flex-start" }}>
            <SkeletonText rows={2} />
            {row.tall && <SkeletonText rows={4} />}
          </Flexbox>
        </Flexbox>
      ))}
    </Flexbox>
  );
}

function NoticeMessage({ id, text, title, quote }: { id: string; text: string; title: ReactNode; quote: ReactNode }) {
  return (
    <Flexbox id={id} horizontal align="center" justify="center" paddingBlock={4} className="mesh-chat-row" style={{ scrollMarginTop: 12 }}>
      <Block variant="filled" padding={8} style={{ minWidth: 0, maxWidth: "calc(100% - 40px)", textAlign: "start" }}>
        {quote}<ClampedText text={text} />
      </Block>{title}
    </Flexbox>
  );
}

export const ChatCard = memo(function ChatCard({ message, approval, task, onChange, onBackup, enqueueReply, isQueued, grouped, avatars, mesh, onlinePeers,
  pending, favorite, summarized, onEdit, onQuote, onLocate, onFavorite, onRetry, onDiscard, onTakeBack }: {
  message: Message; approval?: Approval; task?: Task; onChange: () => void; onBackup: (action: BackupAction) => void;
  enqueueReply: QueueChat; isQueued: (id: string) => boolean; grouped?: boolean; avatars?: ChatAvatars; mesh: Mesh; onlinePeers: ReadonlySet<string>;
  pending?: QueuedMessage; favorite: boolean; onQuote: (message: MessageReference) => void; onLocate: (message: MessageReference) => void;
  summarized: boolean; onEdit: (mode: MessageEdit, message: Message) => void;
  onFavorite: (id: string, saved: boolean) => void; onRetry: (id: string) => void; onDiscard: (id: string) => void;
  onTakeBack?: (entry: QueuedMessage) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [runDetailId, setRunDetailId] = useState("");
  const [runMissing, setRunMissing] = useState("");
  const [rerunning, setRerunning] = useState(false);
  const notice = message.kind === "notice" || message.sender === "mesh-router";
  const own = message.sender === "user";
  const cloud = message.sender === "云端";
  const displaySender = own ? t("我") : cloud ? t("云端") : message.sender;
  const customAvatar = own ? avatars?.user : cloud ? avatars?.cloud : undefined;
  const initials = (displaySender.trim().charAt(0) || "?").toUpperCase();
  const avatar = customAvatar ? <img src={customAvatar} alt="" style={{ display: "block", width: "100%", height: "100%", objectFit: "cover" }} /> : undefined;
  const avatarColor = `hsl(${senderHue(message.sender)} 55% 42%)`;
  const { action, approvalPayload, prose, files, terminals, replyOptions } = useMemo(() => {
    const action = platformBackup(message);
    const reply = !own && !notice && !task && ["chat", "result"].includes(message.kind)
      ? trailingMessagePayload<{ mesh_files?: MessageFile[]; mesh_options?: unknown }>(message.text, '{"mesh_files":', '{"mesh_options":') : null;
    const inline = own ? trailingMessagePayload<{ mesh_attach: { files: MessageFile[]; terminals?: { sessionId: string; device?: string; cwd?: string; status?: string; mark?: number }[] } }>(message.text, '{"mesh_attach":{"v":2,"files":') : null;
    const legacy = own && !inline ? messagePayload<{ files: MessageFile[]; terminals?: { sessionId: string; device?: string; cwd?: string; status?: string; mark?: number }[] }>(message.text, "mesh_attach") : null;
    const attachments = inline?.payload?.mesh_attach?.files ?? legacy?.payload?.files;
    const terminalItems = inline?.payload?.mesh_attach?.terminals ?? legacy?.payload?.terminals;
    const approvalPayload = message.kind === "approval" ? lastMessagePayload<{ runId: string; approvalId: string }>(message.text, "mesh_approval") : null;
    const text = action?.prose ?? reply?.prose ?? inline?.prose ?? legacy?.prose ?? approvalPayload?.prose ?? message.text;
    const replyFiles = reply?.payload.mesh_files;
    return {
      action, approvalPayload,
      prose: cloud ? text.replace(/<\/?(?:final_json|json|mesh_payload|mesh_reply|mesh_options|mesh_files)\b[^<>]*(?:>|$)/gi, "").trim() : text,
      files: [...(Array.isArray(attachments) ? attachments : []), ...(Array.isArray(replyFiles)
        ? replyFiles.filter((file) => typeof file?.content === "string" || typeof file?.contentB64 === "string") : [])]
        .filter((file) => typeof file?.name === "string"),
      terminals: Array.isArray(terminalItems) ? terminalItems.filter((item) => typeof item?.sessionId === "string" && item.sessionId).slice(0, 8) : [],
      replyOptions: normalizeChatOptions(reply?.payload.mesh_options),
    };
  }, [message, own, cloud, notice, task]);

  const reference = (): MessageReference => {
    const snippet = prose.replace(/\s+/g, " ").trim();
    return { id: message.id, ts: message.ts, sender: message.sender, conversationId: message.conversationId || "main",
      snippet: snippet.length > 220 ? `${snippet.slice(0, 219)}…` : snippet };
  };
  const original = message.quote;
  const quoteContent = original && (
    <Flexbox gap={2} style={{ minWidth: 0 }}>
      <Text strong fontSize={12} ellipsis>{original.sender === "user" ? t("我") : original.sender === "云端" ? t("云端") : original.sender}</Text>
      <Text type="secondary" fontSize={12} ellipsis>{original.snippet || t("无文本正文")}</Text>
    </Flexbox>
  );
  const quote = original && ("id" in original ? (
    <Button htmlType="button" variant="ghost" className="mesh-message-quote" onClick={() => onLocate(original)}
      title={t("定位引用的消息")} aria-label={t("定位引用的消息")}>{quoteContent}</Button>
  ) : <Flexbox className="mesh-message-quote">{quoteContent}</Flexbox>);
  const status = own && (pending?.state === "failed" ? (
    <Button htmlType="button" size="small" variant="ghost" className="mesh-send-failed" icon={<RotateCcw size={13} />}
      title={pending.detail || t("发送失败，点按重发")} aria-label={t("发送失败，点按重发")} onClick={() => onRetry(pending.body.clientId)}>
      {t("发送失败 · 重发")}
    </Button>
  ) : (
    <span className="mesh-send-state" data-state={pending ? "sending" : "delivered"} role="img" aria-label={pending ? t("发送中") : t("已送达")} title={pending ? t("发送中") : t("已送达")}>
      {pending ? <Clock size={13} /> : <Check size={14} strokeWidth={2.5} />}
    </span>
  ));
  const deleteLocked = summarized || message.contextLocked;
  const rollbackLocked = deleteLocked || message.rollbackLocked;
  const forkLocked = rollbackLocked || message.forkLocked;
  const lockReason = summarized ? t("已进入摘要，不能删除/回滚") : t("上下文关联无法唯一确定，已按不可动处理");
  const canViewRun = !pending && (cloud || message.kind === "approval") && !!(approvalPayload?.payload?.runId || message.batchId);
  const openRunDetail = async () => {
    setRunMissing("");
    const direct = approvalPayload?.payload?.runId;
    if (direct) { setRunDetailId(direct); return; }
    try {
      const data = await api<{ runs: Run[] }>(`/api/agent-runs?batch=${encodeURIComponent(message.batchId ?? "")}&limit=1&brief=1`);
      if (data.runs[0]) setRunDetailId(data.runs[0].id); else setRunMissing(t("该消息没有运行记录（未创建或已被清理）"));
    } catch (e) { setRunMissing(errorMessage(e)); }
  };
  const failedResult = message.kind === "result" && !!message.batchId && /^(执行失败|执行超时|已跳过)/.test(message.text);
  const rerun = async () => {
    if (rerunning) return;
    setRerunning(true); setRunMissing("");
    try {
      await api("/api/messages/rerun", "POST", { batchId: message.batchId });
      onChange();
    } catch (e) { setRunMissing(errorMessage(e)); }
    finally { setRerunning(false); }
  };
  const runDetailModal = runDetailId ? (
    <RunDetail key={runDetailId} id={runDetailId} subscribe={mesh.subscribe} onClose={() => setRunDetailId("")} onChange={onChange} />
  ) : null;
  const menu: DropdownItem[] = pending ? (pending.state === "failed" ? [
    { key: "retry", label: t("重试"), icon: <RotateCcw size={14} />, onClick: () => onRetry(pending.body.clientId) },
    ...(onTakeBack ? [{ key: "take-back", label: t("放回输入框"), icon: <FilePen size={14} />, onClick: () => onTakeBack(pending) }] : []),
    { key: "discard", label: t("移除失败的消息"), icon: <Trash2 size={14} />, danger: true, onClick: () => onDiscard(pending.body.clientId) },
  ] : []) : [
    { key: "quote", label: t("引用"), icon: <Quote size={14} />, onClick: () => onQuote(reference()) },
    ...(failedResult ? [{ key: "rerun", label: t("重新运行"), icon: <RotateCcw size={14} />, disabled: rerunning, onClick: () => void rerun() }] : []),
    ...(canViewRun ? [{ key: "run-detail", label: t("查看运行详情"), icon: <Activity size={14} />, onClick: () => void openRunDetail() }] : []),
    { key: "favorite", label: favorite ? t("取消收藏") : t("收藏消息"), icon: favorite ? <BookmarkMinus size={14} /> : <Bookmark size={14} />,
      onClick: () => onFavorite(message.id, !favorite) },
    { key: "fork", label: t("从此条分支"), icon: <GitBranch size={14} />, disabled: forkLocked,
      desc: forkLocked ? (summarized ? t("已进入摘要，不能从此条分支") : lockReason) : undefined, onClick: () => onEdit("fork", message) },
    { key: "rollback", label: t("回滚到此条"), icon: <RotateCcw size={14} />, disabled: rollbackLocked,
      desc: rollbackLocked ? lockReason : undefined, onClick: () => onEdit("rollback", message) },
    { key: "delete", label: t("删除此条"), icon: <Trash2 size={14} />, danger: true, disabled: deleteLocked,
      desc: deleteLocked ? lockReason : undefined, onClick: () => onEdit("delete", message) },
  ];
  const title = (status || menu.length > 0) && (
    <Flexbox horizontal align="center" gap={2} className="mesh-chat-title-actions">
      {status}
      {menu.length > 0 && (
        <DropdownMenu placement="bottomRight" items={menu}>
          <Button htmlType="button" size="small" shape="circle" variant="ghost" icon={<MoreHorizontal size={16} />}
            className="mesh-chat-icon mesh-chat-message-menu" title={t("消息操作")} aria-label={t("消息操作")} />
        </DropdownMenu>
      )}
    </Flexbox>
  );

  if (notice) return <NoticeMessage id={`message-${message.id}`} text={prose} title={title} quote={quote} />;

  const body = (
    <div className="mesh-message-body" data-placement={own ? "right" : "left"}>
      {quote}
      {message.kind === "result" && (prose || task) ? <ResultBody message={{ ...message, text: prose }} task={task} /> : prose && <MessageText text={prose} />}
      {action && <div style={{ marginBlockStart: prose ? 8 : undefined }}><Button htmlType="button" variant="outline" size="small" onClick={() => onBackup(action.payload)}>{action.payload.action === "export" ? t("在本机导出加密备份") : t("在本机校验并导入备份")}</Button></div>}
      {prose && <div className="mesh-message-copy"><CopyButton content={prose} size="small" title={t("复制 Markdown")} aria-label={t("复制 Markdown")} /></div>}
    </div>
  );
  const attachments = files.length > 0 && <AttachmentStack files={files} own={own} mesh={mesh} onlinePeers={onlinePeers} />;
  const failedBanner = own && pending?.state === "failed" && (
    <Flexbox horizontal align="center" gap={6} style={{ flexWrap: "wrap", justifyContent: "flex-end", paddingTop: 4 }}>
      {pending.detail && (
        <Text type="danger" fontSize={12} style={{ overflowWrap: "anywhere" }}>
          {pending.detail}
        </Text>
      )}
      {onTakeBack && (
        <Button htmlType="button" size="small" variant="ghost" onClick={() => onTakeBack(pending)}>
          {t("放回输入框")}
        </Button>
      )}
      <Button htmlType="button" size="small" variant="ghost" onClick={() => onDiscard(pending.body.clientId)}>
        {t("移除")}
      </Button>
    </Flexbox>
  );
  const terminalAttachments = terminals.length > 0 && (
    <Flexbox horizontal align="center" gap={6} style={{ flexWrap: "wrap", paddingTop: files.length ? 6 : undefined, maxWidth: "100%" }} aria-label={t("已附加终端")}>
      {terminals.map((terminal) => (
        <Tag key={terminal.sessionId} size="small"
          style={{ maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          title={`${terminal.device || terminal.sessionId} · ${terminal.cwd || t("工作目录未知")} · ${terminal.sessionId}`}>
          {terminal.mark ? <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: 16, height: 16, padding: "0 3px", borderRadius: 999, background: termMark(terminal.mark).color, color: "#fff", fontSize: 10, fontWeight: 700, marginInlineEnd: 4, verticalAlign: "-3px" }}>{terminal.mark}</span>
            : <Terminal size={12} style={{ verticalAlign: "-2px", marginInlineEnd: 4 }} />}{terminal.device || t("终端")}{terminal.cwd ? ` · ${terminal.cwd}` : ""}
        </Tag>
      ))}
    </Flexbox>
  );

  if (message.kind === "approval" && approval) return (<>
    <ChatItem
      id={`message-${message.id}`}
      className="mesh-chat-row"
      style={{ scrollMarginTop: 12, marginTop: grouped ? 4 : 16, marginBottom: 24, maxWidth: own ? "100%" : "calc(100% - 24px)", minWidth: 0 }}
      placement={own ? "right" : "left"}
      primary={own}
      variant="docs"
      avatar={{ avatar: avatar || <span style={{ color: "#fff", fontWeight: 600 }}>{initials}</span>, backgroundColor: avatarColor, title: displaySender }}
      avatarProps={{ size: 32 }}
      showAvatar
      showTitle
      titleAddon={title}
      time={message.ts}
      renderMessage={() => <>{quote}<ApprovalCard item={approval} onChange={onChange} /></>}
      belowMessage={attachments || terminalAttachments ? <div className="mesh-message-extras">{attachments}{terminalAttachments}</div> : undefined}
    />
    {runDetailModal}
  </>);

  const extra = message.kind === "approval" ? (
    <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
      <Tag>{t("审批记录")}</Tag>
      {message.batchId && approvalPayload?.payload?.runId && (
        <Button htmlType="button" size="small" variant="ghost" onClick={() => navigate(`/runs?run=${encodeURIComponent(approvalPayload.payload.runId)}`)}>
          {t("运行详情")}
        </Button>
      )}
    </Flexbox>
  ) : undefined;

  return (<>
    <ChatItem
      id={`message-${message.id}`}
      className="mesh-chat-row"
      style={{ scrollMarginTop: 12, marginTop: grouped ? 4 : 16, marginBottom: 24, maxWidth: own ? "100%" : "calc(100% - 24px)", minWidth: 0 }}
      placement={own ? "right" : "left"}
      primary={own}
      variant="bubble"
      avatar={{ avatar: avatar || <span style={{ color: "#fff", fontWeight: 600 }}>{initials}</span>, backgroundColor: avatarColor, title: displaySender }}
      showAvatar
      showTitle
      titleAddon={title}
      time={message.ts}
      renderMessage={() => body}
      messageExtra={extra}
      belowMessage={attachments || terminalAttachments || replyOptions.length || runMissing || failedBanner ? (
        <div className="mesh-message-extras">
          {failedBanner}
          {attachments}
          {terminalAttachments}
          {runMissing && (
            <Tag color="red" closable onClose={() => setRunMissing("")} style={{ maxWidth: "100%", whiteSpace: "normal", overflowWrap: "anywhere" }}>
              {runMissing}
            </Tag>
          )}
          {!!replyOptions.length && <ReplyOptions options={replyOptions} conversationId={message.conversationId || "main"} enqueue={enqueueReply} isQueued={isQueued} />}
        </div>
      ) : undefined}
    />
    {runDetailModal}
  </>);
});
