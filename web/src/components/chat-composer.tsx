import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { termMark } from "@/lib/term-mark";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowUp, HelpCircle, Lock, Paperclip, Quote, SlidersHorizontal, Terminal, X } from "lucide-react";
import { ActionIcon, Block, Button, Checkbox, Flexbox, Modal, Popover, Select, Slider, Switch, Tabs, Tag, Text, TextArea } from "@lobehub/ui";
import { useCompactScreen } from "@/hooks/use-compact";
import { byteSize, Feedback } from "@/components/page-tools";
import type { QueueChat } from "@/hooks/use-chat-outbox";
import type { Mesh } from "@/hooks/use-mesh";
import type { Peer, Role } from "@/hooks/use-peers";
import { api, errorMessage } from "@/lib/api";
import { COMMANDS, mentionScope, RUN_STRIP_MAX_RUNS, slashCompletions, type Attachment, type Completion, type MessageReference, type RunStripPreferences } from "@/lib/chat";
import { emptyChatDraft, readChatDraft, writeChatDraft, type ChatDraft } from "@/lib/chat-local";
import {
  attachmentKind, CHAT_ATTACHMENT_BYTES, CHAT_ATTACHMENT_COUNT, compressImage,
  EXTRACTED_TEXT_CHARS, EXTRACTED_TEXT_TOTAL, extractText, INLINE_IMAGE_TOTAL,
  readImageCompression, saveImageCompression, type AttachmentKind,
  type ChatAttachment, type ImageCompression, type TerminalReference,
} from "@/lib/chat-attachments";
import { uploadFile } from "@/lib/file-transfer";
import { ConfirmAction, HelpTip } from "@/components/form-tools";
import { PeerOnlineDot } from "@/components/peer-online-dot";
import i18n from "@/lib/i18n";
import { uiMessage, type UiMessage } from "@/lib/message";

type Staged = { id: string; file: File; kind: AttachmentKind; preview?: string; progress?: number; retry?: string[]; delivery?: Attachment; note?: string };
type TerminalSessionOption = { sessionId: string; peerId: string; device: string; cwd: string; status: "live" | "parked" | "ended"; createdAt: number; mark?: number };
type Query = { start: number; end: number; word: string; slash: boolean };
export type ChatComposerHandle = {
  quote: (message: MessageReference) => void;
  refill: (text: string) => void;
  hasStagedFiles: () => boolean;
};

function expandDraft({ text, snippets }: ChatDraft) {
  return [text, ...snippets.map((snippet) => {
    const fence = "`".repeat(Math.max(3, ...(snippet.content.match(/`+/g) || []).map((run) => run.length + 1)));
    return `[片段 ${snippet.title}]\n${fence}\n${snippet.content}\n${fence}`;
  })].filter((part) => part.trim()).join("\n\n").trim();
}

export function ChatComposer({ mesh, peers, role, conversationId, deviceScope, onScopeChange, ref, enqueue, isQueued, onQueued, refresh, onHelp, runStrip, onRunStripChange }: {
  mesh: Mesh; peers: Peer[]; role?: Role; conversationId: string; refresh: () => void; onHelp: () => void;
  deviceScope?: string[] | null; onScopeChange: (scope: string[] | null) => Promise<void>;
  ref?: Ref<ChatComposerHandle>; enqueue: QueueChat; isQueued: (id: string) => boolean; onQueued: () => void;
  runStrip: RunStripPreferences; onRunStripChange: (preferences: RunStripPreferences) => void;
}) {
  const { t } = useTranslation();
  const compact = useCompactScreen();
  const [draft, setDraft] = useState(() => readChatDraft(conversationId, isQueued));
  const { text, snippets, quote, terminals = [] } = draft;
  const expanded = expandDraft(draft);
  const scopeLoaded = deviceScope !== undefined;
  const allowed = Array.isArray(deviceScope) ? new Set(deviceScope) : null;
  const visiblePeers = allowed === null ? peers : peers.filter((peer) => allowed.has(peer.serverId));
  const scope = mentionScope(expanded.slice(0, 4000), peers, deviceScope ?? null);
  const mentionKey = scope.targets.map((peer) => peer.serverId).sort().join(",");
  const previewTargets = scope.targets.slice(0, 5);
  const location = useLocation();
  const navigate = useNavigate();
  const [files, setFiles] = useState<Staged[]>([]);
  const [terminalPickerOpen, setTerminalPickerOpen] = useState(false);
  const [terminalOptions, setTerminalOptions] = useState<TerminalSessionOption[]>([]);
  const [terminalLoading, setTerminalLoading] = useState(false);
  const [terminalListError, setTerminalListError] = useState("");
  const [limit, setLimit] = useState(512);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<UiMessage>("");
  const [busy, setBusy] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const [compression, setCompression] = useState<ImageCompression>(readImageCompression);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [scopeDraft, setScopeDraft] = useState<string[] | null>();
  const [scopeSaving, setScopeSaving] = useState(false);
  const [confirmScope, setConfirmScope] = useState(false);
  const [resetWithScope, setResetWithScope] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [query, setQuery] = useState<Query | null>(null);
  const [completions, setCompletions] = useState<Completion[]>([]);
  const [selected, setSelected] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const upload = useRef<AbortController | undefined>(undefined);
  const terminalAbort = useRef<AbortController | undefined>(undefined);
  const terminalSeq = useRef(0);
  const images = useRef(new Set<string>());
  const lastSlashLoad = useRef<{ at: number; lang: string }>({ at: 0, lang: "" });
  const slashLoading = useRef(false);
  const composing = useRef(false);
  const compositionEndAt = useRef(0);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inserted = useRef<string | undefined>(undefined);
  const activeConversation = useRef(conversationId);
  const draftRef = useRef(draft);
  const filesRef = useRef(files);
  filesRef.current = files;
  const prevMentionKey = useRef(mentionKey);
  const submission = useRef(0);
  const scopeSelection = scopeDraft === undefined ? deviceScope ?? null : scopeDraft;
  const scopeGroups = [...new Set(peers.flatMap((peer) => peer.groups ?? []))].sort();
  const scopeChanged = scopeDraft !== undefined && (scopeSelection === null || deviceScope == null
    ? scopeSelection !== deviceScope
    : scopeSelection.length !== deviceScope.length || scopeSelection.some((id) => !allowed?.has(id)));

  function updateCompression(next: ImageCompression) {
    setCompression(next);
    saveImageCompression(next);
  }

  async function resetContext(clientId = `cm-${crypto.randomUUID()}`) {
    await api("/api/messages/reset", "POST", { clientId, conversationId });
    if (activeConversation.current === conversationId) {
      setNotice(uiMessage("Agent 上下文已重置，聊天记录保留。"));
      refresh();
    }
  }

  async function saveDeviceScope(reset: boolean) {
    setScopeSaving(true);
    setError("");
    setNotice("");
    try {
      await onScopeChange(scopeSelection);
      if (activeConversation.current === conversationId) {
        setScopeDraft(undefined);
      }
      if (reset) {
        try { await resetContext(); }
        catch (failure) {
          if (activeConversation.current === conversationId) {
            setSettingsOpen(true);
            setError(t("设备范围已保存，上下文重置失败：{{reason}}", { reason: errorMessage(failure) }));
          }
        }
      }
      if (activeConversation.current === conversationId && !reset) setSettingsOpen(false);
    } finally {
      if (activeConversation.current === conversationId) setScopeSaving(false);
    }
  }

  function updateDraft(patch: Partial<ChatDraft>) {
    const next = { ...draftRef.current, ...patch };
    draftRef.current = next;
    setDraft(next);
    writeChatDraft(conversationId, next);
  }

  function clearDraft(queuedId?: string) {
    writeChatDraft(conversationId, queuedId ? draftRef.current : emptyChatDraft, queuedId);
    draftRef.current = emptyChatDraft;
    setDraft(emptyChatDraft);
  }

  useImperativeHandle(ref, () => ({
    quote(message) {
      if (sending.current || message.conversationId !== conversationId) return;
      updateDraft({ quote: message });
      input.current?.focus();
    },
    refill(incoming) {
      const clean = incoming.trim();
      if (!clean || sending.current) return;
      const existing = draftRef.current.text.trim();
      if (existing) {
        if (existing !== clean) updateDraft({ text: `${draftRef.current.text}\n\n${clean}` });
      } else {
        updateDraft({ text: clean });
      }
      requestAnimationFrame(() => input.current?.focus());
    },
    hasStagedFiles() {
      return filesRef.current.length > 0;
    },
  }));

  useEffect(() => {
    if (prevMentionKey.current === mentionKey) return;
    prevMentionKey.current = mentionKey;
    setFiles((current) => current.some((entry) => entry.retry?.length)
      ? current.map((entry) => entry.retry?.length ? { ...entry, retry: undefined, note: undefined } : entry)
      : current);
  }, [mentionKey]);

  useLayoutEffect(() => {
    if (activeConversation.current === conversationId) return;
    activeConversation.current = conversationId;
    const next = readChatDraft(conversationId, isQueued);
    draftRef.current = next;
    setDraft(next);
    prevMentionKey.current = mentionScope(expandDraft(next).slice(0, 4000), peers, deviceScope ?? null)
      .targets.map((peer) => peer.serverId).sort().join(",");
    setQuery(null);
    setCompletions([]);
    setError("");
    setNotice("");
    upload.current?.abort();
    upload.current = undefined;
    terminalAbort.current?.abort();
    terminalAbort.current = undefined;
    terminalSeq.current += 1;
    setTerminalPickerOpen(false);
    setTerminalOptions([]);
    setTerminalListError("");
    setTerminalLoading(false);
    filesRef.current.forEach(removePreview);
    setFiles([]);
    submission.current += 1;
    sending.current = false;
    setBusy(false);
    setTransferring(false);
    setConfirmClear(false);
    setSettingsOpen(false);
    setScopeDraft(undefined);
    setScopeSaving(false);
    setConfirmScope(false);
    composing.current = false;
    compositionEndAt.current = 0;
    clearTimeout(blurTimer.current);
  }, [conversationId, isQueued]);

  useEffect(() => {
    const snippet = location.state?.insertSnippet;
    if (!snippet || inserted.current === location.key) return;
    const content = typeof snippet === "string" ? snippet : typeof snippet?.content === "string" ? snippet.content : "";
    if (!content) return;
    inserted.current = location.key;
    updateDraft({ snippets: [...draftRef.current.snippets, {
      key: crypto.randomUUID(),
      title: typeof snippet === "object" && typeof snippet.title === "string" && snippet.title.trim() ? snippet.title.trim() : t("代码片段"),
      content: content.slice(0, 4000),
    }] });
    navigate(location.pathname + location.search, { replace: true, state: null });
    input.current?.focus();
  }, [location, navigate, t]);

  useEffect(() => {
    const controller = new AbortController();
    api<{ settings: { attachMaxMb: number } }>("/api/llm/settings", "GET", undefined, controller.signal)
      .then(({ settings }) => setLimit(settings.attachMaxMb ?? 512)).catch(() => {});
    const currentImages = images.current;
    return () => {
      controller.abort();
      submission.current += 1;
      upload.current?.abort();
      terminalAbort.current?.abort();
      clearTimeout(blurTimer.current);
      for (const url of currentImages) URL.revokeObjectURL(url);
      currentImages.clear();
    };
  }, []);

  useEffect(() => {
    if (mesh.status !== "connected") upload.current?.abort();
  }, [mesh.status]);

  function compute(value: string, cursor: number) {
    if (composing.current) return;
    const before = value.slice(0, cursor);
    const mention = before.match(/(?:^|\s)(@[\p{L}\p{N}_:-]*)$/u);
    const slash = !mention && before.match(/(?:^|\s)(\/[^\s/]*)$/);
    const word = mention?.[1] ?? (slash ? slash[1] : "");
    setQuery(word ? { start: cursor - word.length, end: cursor, word, slash: !!slash } : null);
    setSelected(0);
    const lang = i18n.language;
    const stale = Date.now() - lastSlashLoad.current.at > 60000 || lastSlashLoad.current.lang !== lang;
    if (slash && stale && !slashLoading.current) {
      slashLoading.current = true;
      void slashCompletions().then((result) => {
        if (result.anyOk) setCompletions(result.items);
        if (result.complete) lastSlashLoad.current = { at: Date.now(), lang: result.lang };
      }).finally(() => {
        slashLoading.current = false;
      });
    }
  }

  const cloudMentionValue = i18n.language.startsWith("zh") ? "@云端" : "@cloud";
  const mentionOptions: Completion[] = [
    ...(visiblePeers.length || allowed === null ? [{ value: "@all", category: t("提及"), description: t(allowed === null ? "全部设备" : "范围内设备") }] : []),
    ...visiblePeers.map((peer) => ({ value: `@${peer.atName}`, category: t("提及"), online: peer.online, peer, description: `${peer.name} · ${peer.online ? t("在线") : t("离线")}` })),
    { value: cloudMentionValue, label: `@${t("云端")}`, category: t("提及"), description: t("云端角色") },
    ...(visiblePeers.length || allowed === null ? [{ value: "@group:", category: t("提及"), description: t("按分组") }] : []),
    ...[...new Set(visiblePeers.flatMap((peer) => peer.groups ?? []))].map((group) => ({ value: `@group:${group}`, category: t("提及"), description: t("分组") })),
  ];
  const options = query ? (query.slash ? [...COMMANDS.map((command) => ({ ...command, category: t(command.category), description: t(command.description) })), ...completions] : mentionOptions)
    .filter((option) => allowed === null || !option.value.startsWith("/mcp__"))
    .filter((option) => {
      const needle = query.slash ? query.word.slice(1).toLowerCase() : query.word.toLowerCase();
      if (query.slash) return option.value.toLowerCase().includes(needle);
      return option.value.toLowerCase().startsWith(needle) || (option.label?.toLowerCase().startsWith(needle) ?? false);
    }).slice(0, 12) : [];

  useEffect(() => {
    if (!options.length) return;
    const index = selected % options.length;
    document.getElementById(`chat-completion-${index}`)?.scrollIntoView({ block: "nearest" });
  }, [selected, options.length]);

  function choose(option: Completion) {
    if (!query) return;
    clearTimeout(blurTimer.current);
    if (option.snippetId) {
      // Snippet picks become removable draft tokens. The slash text is
      // removed now; the snippet body is expanded at the tail on send.
      const { start, end } = query;
      const title = option.value.replace(/^\//, "");
      const selectedDraft = draftRef.current;
      setQuery(null);
      void api<{ content?: string }>(`/api/snippets/${encodeURIComponent(option.snippetId)}`).then((snippet) => {
        const content = typeof snippet?.content === "string" ? snippet.content : "";
        if (!content || sending.current || activeConversation.current !== conversationId || draftRef.current !== selectedDraft) return;
        updateDraft({ text: selectedDraft.text.slice(0, start) + selectedDraft.text.slice(end),
          snippets: [...selectedDraft.snippets, { key: crypto.randomUUID(), title, content: content.slice(0, 4000) }] });
        requestAnimationFrame(() => input.current?.focus());
      }).catch((failure) => { if (activeConversation.current === conversationId) setError(errorMessage(failure)); });
      return;
    }
    const insertedText = `${option.value}${option.value === "@group:" ? "" : " "}`;
    const cursor = query.start + insertedText.length;
    const nextText = text.slice(0, query.start) + insertedText + text.slice(query.end);
    updateDraft({ text: nextText });
    if (option.value === "@group:") {
      compute(nextText, cursor);
    } else {
      setQuery(null);
    }
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(cursor, cursor); });
  }

  function removePreview(file: Staged) {
    if (file.preview) { URL.revokeObjectURL(file.preview); images.current.delete(file.preview); }
  }

  async function loadTerminalOptions() {
    terminalAbort.current?.abort();
    const controller = new AbortController();
    terminalAbort.current = controller;
    const seq = ++terminalSeq.current;
    const targetConversation = conversationId;
    setTerminalLoading(true);
    setTerminalListError("");
    try {
      const result = await api<{ sessions: TerminalSessionOption[] }>(
        `/api/term-sessions?conversation=${encodeURIComponent(targetConversation)}`,
        "GET",
        undefined,
        controller.signal,
      );
      if (controller.signal.aborted || seq !== terminalSeq.current || activeConversation.current !== targetConversation) return;
      // 群聊选择器只显示实时终端（用户 2026-12-29）：已停放/已结束不显示，
      // 此前已附加但现已非实时的也一并摘掉，避免发出不可用附件。
      const live = (Array.isArray(result.sessions) ? result.sessions : []).filter((session) => session.status === "live");
      setTerminalOptions(live);
      const liveIds = new Set(live.map((session) => session.sessionId));
      const attached = draftRef.current.terminals || [];
      if (attached.some((item) => !liveIds.has(item.sessionId))) {
        updateDraft({ terminals: attached.filter((item) => liveIds.has(item.sessionId)) });
      }
    } catch (failure) {
      if (!controller.signal.aborted && seq === terminalSeq.current && activeConversation.current === targetConversation) {
        setTerminalListError(errorMessage(failure));
      }
    } finally {
      if (seq === terminalSeq.current && activeConversation.current === targetConversation) {
        setTerminalLoading(false);
      }
    }
  }

  function toggleTerminalOption(session: TerminalSessionOption) {
    if (sending.current) return;
    const current = draftRef.current.terminals || [];
    const existing = current.some((item) => item.sessionId === session.sessionId);
    if (!existing && current.length >= 8) {
      setTerminalListError(t("每条消息最多附加 {{count}} 个终端", { count: 8 }));
      return;
    }
    updateDraft({ terminals: existing ? current.filter((item) => item.sessionId !== session.sessionId) : [
      ...current,
      { sessionId: session.sessionId, device: session.device, cwd: session.cwd, status: session.status, mark: session.mark },
    ] });
    setTerminalListError("");
  }

  function stage(items: FileList | File[]) {
    if (sending.current) return;
    const next: Staged[] = [];
    const rejected: string[] = [];
    let countExceeded = false;
    for (const file of Array.from(items)) {
      if (limit > 0 && file.size > limit * 1048576) { rejected.push(file.name); continue; }
      if (files.length + next.length >= CHAT_ATTACHMENT_COUNT) { countExceeded = true; break; }
      const kind = attachmentKind(file);
      const preview = kind === "image" ? URL.createObjectURL(file) : undefined;
      if (preview) images.current.add(preview);
      next.push({ id: crypto.randomUUID(), file, kind, preview });
    }
    if (next.length) {
      setFiles((current) => current.concat(next));
    }
    setNotice("");
    setError([
      rejected.length ? t("附件超过 {{limit}} MiB 上限：{{names}}", { limit, names: rejected.join(", ") }) : "",
      countExceeded ? t("每条消息最多可添加 {{count}} 个附件", { count: CHAT_ATTACHMENT_COUNT }) : "",
    ].filter(Boolean).join(" · "));
  }

  function paste(event: ClipboardEvent) {
    if (!event.clipboardData.files.length || sending.current) return;
    event.preventDefault();
    stage(event.clipboardData.files);
  }

  async function submit() {
    const pending = draftRef.current;
    const content = expandDraft(pending);
    if (sending.current || (!content && !files.length && !pending.terminals?.length)) return;
    const command = !files.length && !pending.snippets.length && !pending.terminals?.length ? content : "";
    setQuery(null);
    if (command === "/help") { clearDraft(); onHelp(); return; }
    if (command === "/clear") { setConfirmClear(true); return; }
    const hasAttachments = files.length > 0;
    if (content.length > 4000) {
      setNotice("");
      setError(hasAttachments
        ? t("附件消息的正文最多 4000 字符，请缩短正文")
        : t("消息内容最多 4000 字符，请缩短后再发送"));
      return;
    }
    const routing = mentionScope(content, peers, deviceScope ?? null);
    if (routing.blocked) {
      setNotice("");
      setError(t("找不到所提及的设备。请使用当前会话范围内的设备名。"));
      return;
    }
    sending.current = true;
    setError("");
    setNotice("");
    setBusy(true);
    const submissionId = ++submission.current;
    const isCurrentSubmission = () => submission.current === submissionId && activeConversation.current === conversationId;
    const clientId = `cm-${crypto.randomUUID()}`;
    const nextFiles = files.map((entry) => ({ ...entry }));
    try {
      if (command === "/reset") {
        await resetContext(clientId);
        if (isCurrentSubmission()) clearDraft();
        return;
      }
      const manifest: ChatAttachment[] = [];
      const truncated: string[] = [];
      if (hasAttachments) {
          const transferFiles = nextFiles.filter((entry) => entry.kind === "transfer");
          const inlineFiles = nextFiles.filter((entry) => entry.kind !== "transfer");
          if (inlineFiles.length && /(^|\s)\/exec(?=\s|$)/.test(content)) throw new Error(t("图片与提取文本请通过普通聊天发送，/exec 仅接收命令。"));
          const targets = routing.targets;
          const online = targets.filter((peer) => peer.online);
          if (transferFiles.length && !navigator.onLine) throw new Error(t("网络离线"));
          if (!online.length && transferFiles.some((entry) => !entry.retry?.length && !entry.delivery?.to.length)) {
            throw new Error(t("需传输的附件要明确 @ 一台在线设备"));
          }
          let imageBytes = 0;
          const textCount = inlineFiles.filter((entry) => entry.kind !== "image").length;
          const textLimit = Math.min(EXTRACTED_TEXT_CHARS, Math.floor(EXTRACTED_TEXT_TOTAL / Math.max(textCount, 1)));
          for (const { file, kind } of inlineFiles) {
            if (kind === "image") {
              const image = await compressImage(file, compression);
              imageBytes += image.size;
              if (imageBytes > INLINE_IMAGE_TOTAL) throw new Error(t("压缩图片合计超过 384 KiB，请减少图片或调低压缩设置"));
              manifest.push(image);
            } else if (kind !== "transfer") {
              const excerpt = await extractText(file, kind, textLimit);
              if (excerpt.truncated) truncated.push(file.name);
              manifest.push(excerpt);
            }
          }
          if (!isCurrentSubmission()) return;
          if (transferFiles.length) {
            const controller = new AbortController();
            upload.current = controller;
            setTransferring(true);
            for (const entry of transferFiles) {
              if (controller.signal.aborted) break;
              const retrying = !!entry.retry?.length;
              const to = (entry.delivery?.to ?? []).filter((target) => allowed === null || allowed.has(target.peer));
              const requested = (retrying ? entry.retry! : online.map((peer) => peer.serverId))
                .filter((peer) => (allowed === null || allowed.has(peer)) && !to.some((target) => target.peer === peer));
              const failed = retrying ? [] : targets.filter((peer) => !peer.online).map((peer) => peer.atName);
              entry.retry = [];
              if (requested.length) {
                const answer = await uploadFile(mesh, entry.file, requested, { signal: controller.signal,
                  progress: (progress) => {
                    if (isCurrentSubmission()) setFiles((current) => current.map((file) => file.id === entry.id ? { ...file, progress } : file));
                  },
                });
                for (const peer of requested) {
                  const name = peers.find((item) => item.serverId === peer)?.atName ?? peer;
                  if (answer[peer]?.status === "done") to.push({ peer, name, path: answer[peer].path || "" });
                  else { failed.push(name); entry.retry.push(peer); }
                }
              }
              entry.note = failed.length ? t("未送达 {{names}}", { names: failed.join(", ") }) : t("已送达");
              entry.delivery = { name: entry.file.name, size: entry.file.size, to, failed };
              manifest.push(entry.delivery);
            }
            if (isCurrentSubmission()) {
              upload.current = undefined;
              setTransferring(false);
              setFiles(nextFiles);
            }
            if (controller.signal.aborted) throw new Error(t("传输已取消"));
            if (!inlineFiles.length && !transferFiles.some((entry) => entry.delivery?.to.length)) throw new Error(t("附件全部投递失败，草稿已保留"));
          }
      }
      if (!isCurrentSubmission()) return;
      const terminalRefs: TerminalReference[] = (pending.terminals || []).map(({ sessionId }) => ({ sessionId }));
      const mesh_attach = hasAttachments || terminalRefs.length ? { v: 2 as const, files: manifest, ...(terminalRefs.length ? { terminals: terminalRefs } : {}) } : undefined;
      if (mesh_attach && new TextEncoder().encode(`${content}\n${JSON.stringify({ mesh_attach })}`).length > CHAT_ATTACHMENT_BYTES) {
        throw new Error(t("附件消息超过 640 KiB 上限，请减少附件"));
      }
      enqueue({ sender: "user", text: content, clientId, conversationId, mesh_attach,
        quoteId: pending.quote?.id, literal: !command && ["/clear", "/reset"].includes(content) ? true : undefined }, pending.quote);
      const remainingFiles = nextFiles.filter((entry) => entry.retry?.length).map((entry) => ({ ...entry, delivery: undefined }));
      if (remainingFiles.length) {
        const failedPeerIds = [...new Set(remainingFiles.flatMap((entry) => entry.retry ?? []))];
        const failedMentions = failedPeerIds
          .map((id) => {
            const peer = peers.find((item) => item.serverId === id);
            return peer ? `@${peer.atName}` : "";
          })
          .filter(Boolean)
          .join(" ");
        const retryDraft: ChatDraft = { text: failedMentions ? `${failedMentions} ` : pending.text, snippets: [] };
        writeChatDraft(conversationId, retryDraft);
        draftRef.current = retryDraft;
        setDraft(retryDraft);
        prevMentionKey.current = mentionScope(retryDraft.text, peers, deviceScope ?? null)
          .targets.map((peer) => peer.serverId).sort().join(",");
      } else {
        clearDraft(clientId);
      }
      nextFiles.filter((entry) => !entry.retry?.length).forEach(removePreview);
      setFiles(remainingFiles);
      if (truncated.length) setNotice(uiMessage("附件文本已截断：{{names}}", { names: truncated.join(", ") }));
      onQueued();
    } catch (failure) {
      if (isCurrentSubmission()) {
        if (hasAttachments) setFiles(nextFiles);
        setError(hasAttachments ? t("附件发送失败，草稿已保留：{{reason}}", { reason: errorMessage(failure) }) : errorMessage(failure));
      }
    }
    finally {
      if (submission.current === submissionId) {
        upload.current = undefined;
        sending.current = false;
        setBusy(false);
        setTransferring(false);
      }
    }
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current
      || (event.key === "Enter" && Date.now() - compositionEndAt.current < 50)) return;
    if (options.length) {
      if (event.key === "Escape") { setQuery(null); return; }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setSelected((current) => (current + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && !["/help", "/clear", "/reset"].includes(text.trim()))) {
        event.preventDefault(); choose(options[selected % options.length]); return;
      }
    }
    if (event.key === "Backspace" && snippets.length && event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0) {
      event.preventDefault();
      updateDraft({ snippets: snippets.slice(0, -1) });
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && (["/help", "/clear", "/reset"].includes(text.trim()) || !matchMedia("(max-width: 860px)").matches)) {
      event.preventDefault(); void submit();
    }
  }

  const used = role?.session?.lastPromptTokens || 0;
  const capacity = role?.session?.limit ?? role?.sessionContextLimit ?? 0;
  const canSend = !busy && (!!text.trim() || snippets.length > 0 || files.length > 0 || terminals.length > 0);

  return (
    <form
      style={{ borderTop: "1px solid var(--lobe-color-border)", padding: compact ? "6px 6px 8px" : "8px 12px 12px" }}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={(event) => { if (event.dataTransfer.files.length) { event.preventDefault(); stage(event.dataTransfer.files); } }}
    >
      <Feedback error={error || undefined} message={notice} onClose={() => { setError(""); setNotice(""); }} />
      <div style={{ position: "relative" }}>
        {options.length > 0 && (
          <Block
            id="chat-completions"
            role="listbox"
            aria-label={t("补全建议")}
            variant="outlined"
            shadow
            padding={4}
            style={{ position: "absolute", insetInlineStart: 0, bottom: "100%", zIndex: 20, width: "max-content", maxWidth: "100%", marginBottom: 8, maxHeight: 264, overflowY: "auto", background: "var(--lobe-color-bg-container)" }}
          >
            <Flexbox gap={2}>
              {options.map((option, index) => (
                <Button
                  key={`${option.category}-${option.value}-${index}`}
                  id={`chat-completion-${index}`}
                  htmlType="button"
                  role="option"
                  aria-selected={selected % options.length === index}
                  variant={selected % options.length === index ? "secondary" : "ghost"}
                  size="small"
                  style={{ justifyContent: "flex-start", width: "100%", height: "auto", minHeight: 38, paddingBlock: 7, lineHeight: 1.45 }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(option)}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: 1.45 }}>{option.label ?? option.value}</span>
                  <Tag>{option.category}</Tag>
                  {option.online !== undefined && <PeerOnlineDot peer={option.peer} online={option.online} />}
                  <Text type="secondary" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: 1.45, minWidth: 0, flex: 1, textAlign: "start", color: option.online === undefined ? undefined : option.online ? "var(--lobe-color-success)" : "var(--lobe-color-error)" }}>{option.description}{option.usage && option.usage !== option.value ? ` · ${t(option.usage)}` : ""}</Text>
                </Button>
              ))}
            </Flexbox>
          </Block>
        )}
        <Block variant="outlined" padding={0} style={{ borderRadius: 24, background: "var(--lobe-color-bg-container)" }}>
          {quote && (
            <Flexbox horizontal align="center" gap={8} className="mesh-composer-context">
              <Quote size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
              <Flexbox gap={1} style={{ flex: 1, minWidth: 0 }}>
                <Text strong fontSize={12} ellipsis>{t("引用 {{sender}}", { sender: quote.sender === "user" ? t("我") : quote.sender })}</Text>
                <Text type="secondary" fontSize={12} ellipsis>{quote.snippet || t("无文本正文")}</Text>
              </Flexbox>
              <Button htmlType="button" className="mesh-chat-icon" size="small" shape="circle" variant="ghost" icon={<X size={15} />}
                title={t("取消引用")} aria-label={t("取消引用")} disabled={busy} onClick={() => updateDraft({ quote: undefined })} />
            </Flexbox>
          )}
          {scope.mentioned && (
            <Flexbox horizontal align="center" gap={6} className="mesh-composer-context mesh-mention-scope">
              {scope.blocked ? <Text type="secondary" fontSize={12}>{t("找不到所提及的设备。请使用当前会话范围内的设备名。")}</Text>
              : scope.cloud || previewTargets.length ? <>
                <Text type="secondary" fontSize={12}>{t("将发给")}</Text>
                {scope.cloud && <Text fontSize={12} className="mesh-mention-peer">@{t("云端")}</Text>}
                {previewTargets.map((peer) => <Flexbox key={peer.serverId} horizontal align="center" gap={3} className="mesh-mention-peer">
                  <PeerOnlineDot peer={peer} />
                  <Text fontSize={12} ellipsis title={`@${peer.atName} · ${peer.online ? t("在线") : t("离线")}`}>
                    @{peer.atName}<span className="mesh-visually-hidden"> {peer.online ? t("在线") : t("离线")}</span>
                  </Text>
                </Flexbox>)}
                {scope.targets.length > previewTargets.length && <Text type="secondary" fontSize={12}>
                  {t("另有 {{count}} 台设备", { count: scope.targets.length - previewTargets.length })}
                </Text>}
              </> : <Text type="secondary" fontSize={12}>{t("未匹配到提及目标")}</Text>}
            </Flexbox>
          )}
          {(snippets.length > 0 || terminals.length > 0) && (
          <Flexbox horizontal align="center" gap={6} style={{ flexWrap: "wrap", padding: "8px 12px 0" }}>
          {snippets.length > 0 && (
            <Flexbox horizontal align="center" gap={6} role="list" aria-label={t("待发送片段")}>
              <Text type="secondary" fontSize={11} style={{ flexShrink: 0 }}>{t("片段")}</Text>
              {snippets.map((snippet) => (
                <Tag key={snippet.key} role="listitem" color="blue" size="small" closable title={snippet.title}
                  style={{ maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  onClose={() => { if (!sending.current) updateDraft({ snippets: draftRef.current.snippets.filter((entry) => entry.key !== snippet.key) }); }}>
                  {snippet.title}
                </Tag>
              ))}
            </Flexbox>
          )}
          {terminals.length > 0 && (
            <Flexbox horizontal align="center" gap={6} style={{ flexWrap: "wrap" }} role="list" aria-label={t("已附加终端")}>
              {terminals.map((session) => (
                <Tag key={session.sessionId} role="listitem" color="blue" size="small" closable
                  title={`${session.device} · ${session.cwd || t("工作目录未知")} · ${session.sessionId}`}
                  style={{ maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  onClose={() => { if (!sending.current) updateDraft({ terminals: draftRef.current.terminals?.filter((item) => item.sessionId !== session.sessionId) || [] }); }}>
                  <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: 16, height: 16, padding: "0 3px", borderRadius: 999, background: termMark(session.mark).color, color: "#fff", fontSize: 10, fontWeight: 700, marginInlineEnd: 4, verticalAlign: "-3px" }}>{termMark(session.mark).n || "·"}</span>{session.device} · {session.cwd || t("工作目录未知")}
                </Tag>
              ))}
            </Flexbox>
          )}
          </Flexbox>
          )}
          {files.length > 0 && (
            <Flexbox horizontal gap={8} style={{ flexWrap: "wrap", maxHeight: 112, overflowY: "auto", padding: "10px 12px 0", boxSizing: "border-box", width: "100%" }}>
              {files.map((entry) => (
                <Block key={entry.id} variant="outlined" horizontal align="center" gap={8} padding={4} style={{ borderRadius: 999, maxWidth: "100%" }}>
                  {entry.preview && <img src={entry.preview} style={{ width: 28, height: 28, borderRadius: 999, objectFit: "cover" }} alt="" />}
                  <Flexbox style={{ minWidth: 0 }}>
                    <Text fontSize={12} ellipsis>{entry.file.name}</Text>
                    <Text type="secondary" fontSize={11}>{entry.note || byteSize(entry.file.size)}{entry.progress !== undefined && busy && ` · ${Math.round(100 * entry.progress / (entry.file.size || 1))}%`}</Text>
                  </Flexbox>
                  <ActionIcon icon={X} size="small" title={t("移除 {{name}}", { name: entry.file.name })} aria-label={t("移除 {{name}}", { name: entry.file.name })} disabled={busy} onClick={() => {
                    removePreview(entry); setFiles((current) => current.filter((file) => file.id !== entry.id)); setError("");
                  }} />
                </Block>
              ))}
              {!busy && <Button htmlType="button" size="small" variant="ghost" onClick={() => { files.forEach(removePreview); setFiles([]); setError(""); }}>{t("清除附件")}</Button>}
            </Flexbox>
          )}
          <TextArea
            ref={input}
            variant="borderless"
            value={text}
            disabled={busy}
            role="combobox"
            placeholder={t("输入消息，使用 @ 提及或 / 命令")}
            aria-label={t("消息")}
            aria-expanded={options.length > 0}
            aria-autocomplete="list"
            aria-controls={options.length ? "chat-completions" : undefined}
            aria-activedescendant={options.length ? `chat-completion-${selected % options.length}` : undefined}
            autoSize={{ minRows: 2, maxRows: 6 }}
            style={{ padding: "10px 14px 2px", fontSize: 14 }}
            onChange={(event) => { updateDraft({ text: event.target.value }); compute(event.target.value, event.target.selectionStart); }}
            onClick={(event) => compute(event.currentTarget.value, event.currentTarget.selectionStart)}
            onFocus={() => clearTimeout(blurTimer.current)}
            onKeyDown={keyDown}
            onPaste={paste}
            onBlur={() => { blurTimer.current = setTimeout(() => setQuery(null), 150); }}
            onCompositionStart={() => { composing.current = true; setQuery(null); }}
            onCompositionEnd={(event) => {
              composing.current = false;
              compositionEndAt.current = Date.now();
              compute(event.currentTarget.value, event.currentTarget.selectionStart);
            }}
          />
          <Flexbox horizontal align="center" justify="space-between" gap={8} style={{ padding: "2px 8px 8px", flexWrap: "wrap", boxSizing: "border-box", width: "100%" }}>
            <Flexbox horizontal align="center" gap={2} style={{ flexShrink: 0 }}>
              <input ref={picker} hidden type="file" multiple onChange={(event) => { if (event.target.files) stage(event.target.files); event.target.value = ""; }} />
              <ActionIcon icon={Paperclip} title={t("添加附件")} aria-label={t("添加附件")} disabled={busy} onClick={() => picker.current?.click()} />
              <Popover trigger="click" placement="topLeft" open={terminalPickerOpen} onOpenChange={(open) => {
                setTerminalPickerOpen(open);
                if (open) void loadTerminalOptions();
              }} content={(
                <Flexbox gap={8} style={{ width: "min(22rem, calc(100vw - 40px))", maxHeight: "min(60dvh, 28rem)", overflow: "hidden" }}>
                  <Flexbox horizontal align="center" justify="space-between" gap={8}>
                    <Flexbox horizontal align="center" gap={6}>
                      <Text strong fontSize={13}>{t("添加已连接终端")}</Text>
                      <HelpTip label={t("添加已连接终端")} help={t("最多选择 {{count}} 个终端", { count: 8 })} />
                    </Flexbox>
                    <Button htmlType="button" size="small" variant="ghost" loading={terminalLoading} onClick={() => void loadTerminalOptions()}>{t("刷新")}</Button>
                  </Flexbox>
                  <Feedback inline error={terminalListError || undefined} />
                  {terminalLoading && !terminalOptions.length ? <Text type="secondary" fontSize={12}>{t("正在读取终端会话…")}</Text>
                    : terminalOptions.length ? <Flexbox gap={4} style={{ overflowY: "auto", minHeight: 0 }}>
                      {terminalOptions.map((session) => {
                        const checked = terminals.some((item) => item.sessionId === session.sessionId);
                        return <Checkbox key={session.sessionId} checked={checked} disabled={busy} onChange={() => toggleTerminalOption(session)}
                          styles={{ wrapper: { minWidth: 0, overflowWrap: "anywhere", padding: "6px 4px" } }}>
                          <Flexbox gap={2} style={{ minWidth: 0 }}>
                            <Text fontSize={12} ellipsis><span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: 16, height: 16, padding: "0 3px", borderRadius: 999, background: termMark(session.mark).color, color: "#fff", fontSize: 10, fontWeight: 700, marginInlineEnd: 5, verticalAlign: "-3px" }}>{termMark(session.mark).n || "·"}</span>{session.device} · {session.cwd || t("工作目录未知")}</Text>
                            <Text type="secondary" fontSize={11}>{t("实时")} · {session.sessionId}</Text>
                          </Flexbox>
                        </Checkbox>;
                      })}
                    </Flexbox>
                    : <Text type="secondary" fontSize={12}>{t("当前范围内没有已连接终端")}</Text>}
                </Flexbox>
              )}>
                <ActionIcon icon={Terminal} title={t("添加已连接终端")} aria-label={t("添加已连接终端")} disabled={busy} />
              </Popover>
              <ActionIcon icon={SlidersHorizontal} title={t("输入框设置")} aria-label={t("输入框设置")} aria-expanded={settingsOpen}
                onClick={() => { setScopeDraft(undefined); setSettingsOpen(true); }} />
              <Modal open={settingsOpen} onCancel={() => setSettingsOpen(false)} title={t("输入框设置")}
                footer={<Flexbox horizontal justify="flex-end" gap={8}>
                  <Button htmlType="button" onClick={() => setSettingsOpen(false)}>{t("关闭")}</Button>
                </Flexbox>}
                width="min(44rem, calc(100vw - 2rem))"
                styles={{ body: { minHeight: "min(600px, 90dvh)", maxHeight: "90dvh", overflowY: "auto" } }}>
                <Tabs items={[
                  { key: "scope", label: t("Agent 设备范围"), children: (
                    <Flexbox gap={8}>
                      <Flexbox horizontal align="center" gap={6}>
                        <Checkbox checked={scopeSelection === null} disabled={scopeSaving || !scopeLoaded}
                          onChange={(all) => setScopeDraft(all ? null : peers.map((peer) => peer.serverId))}>
                          {t("允许全部设备（含新设备）")}
                        </Checkbox>
                        <HelpTip label={t("Agent 设备范围")} help={t("仅允许勾选的设备。空选时只进行云端聊天。")} />
                      </Flexbox>
                      {scopeSelection !== null && <>
                        <Flexbox horizontal align="center" gap={2} style={{ flexWrap: "wrap" }}>
                          <Button htmlType="button" size="small" variant="ghost" disabled={scopeSaving || scopeSelection.length === peers.length}
                            onClick={() => setScopeDraft(peers.map((peer) => peer.serverId))}>{t("全选")}</Button>
                          <Button htmlType="button" size="small" variant="ghost" disabled={scopeSaving || !peers.length}
                            onClick={() => setScopeDraft(peers.filter((peer) => !scopeSelection.includes(peer.serverId)).map((peer) => peer.serverId))}>{t("反选")}</Button>
                          <Button htmlType="button" size="small" variant="ghost" disabled={scopeSaving || !scopeSelection.length}
                            onClick={() => setScopeDraft([])}>{t("清空选择")}</Button>
                          <Text fontSize={12} type="secondary" style={{ marginLeft: "auto" }}>{t("已选 {{count}}", { count: scopeSelection.length })} / {peers.length}</Text>
                        </Flexbox>
                        {scopeGroups.length > 0 && (
                          <Flexbox gap={6} role="group" aria-label={t("按分组")}>
                            <Flexbox horizontal align="center" gap={6}>
                              <Text fontSize={12} type="secondary">{t("按分组")}</Text>
                              <HelpTip label={t("按分组")} help={t("分组与设备可同时勾选，取并集")} />
                            </Flexbox>
                            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(10rem, 1fr))", gap: 8 }}>
                              {scopeGroups.map((group) => {
                                const members = peers.filter((peer) => peer.groups?.includes(group));
                                const selectedCount = members.filter((peer) => scopeSelection.includes(peer.serverId)).length;
                                const allIn = selectedCount === members.length && members.length > 0;
                                return (
                                  <Block key={group} variant="outlined" padding={10} style={{ borderColor: allIn ? "var(--lobe-color-primary)" : selectedCount > 0 ? "var(--lobe-color-warning)" : undefined }}>
                                    <Checkbox checked={allIn} indeterminate={selectedCount > 0 && !allIn} disabled={scopeSaving}
                                      onChange={(checked) => setScopeDraft(checked
                                        ? [...new Set([...scopeSelection, ...members.map((peer) => peer.serverId)])]
                                        : scopeSelection.filter((id) => !members.some((peer) => peer.serverId === id)))}>
                                      <span>{group}</span>
                                    </Checkbox>
                                    <Text fontSize={12} type="secondary" style={{ display: "block", marginTop: 4 }}>{selectedCount}/{members.length} {t("台已选")}</Text>
                                  </Block>
                                );
                              })}
                            </div>
                          </Flexbox>
                        )}
                        <Text fontSize={12} type="secondary">{t("按设备")}</Text>
                        <div role="group" aria-label={t("范围内设备")} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(13rem, 1fr))", gap: 8, maxHeight: "min(45dvh, 24rem)", overflowY: "auto" }}>
                          {peers.map((peer) => <Block key={peer.serverId} variant="outlined" padding={10} style={{ borderColor: scopeSelection.includes(peer.serverId) ? "var(--lobe-color-primary)" : undefined }}><Checkbox checked={scopeSelection.includes(peer.serverId)} disabled={scopeSaving}
                            styles={{ wrapper: { minWidth: 0, overflowWrap: "anywhere" } }}
                            onChange={(selected) => setScopeDraft(selected ? [...scopeSelection, peer.serverId] : scopeSelection.filter((id) => id !== peer.serverId))}>
                            <Flexbox horizontal align="center" gap={4} style={{ flexWrap: "wrap" }}>
                              <PeerOnlineDot peer={peer} />
                              <span>@{peer.atName} · {peer.name}</span>
                              {(peer.groups ?? []).map((group) => <Tag key={group} size="small">{group}</Tag>)}
                            </Flexbox>
                          </Checkbox></Block>)}
                        </div>
                      </>}
                      <Flexbox horizontal justify="flex-end" gap={8} style={{ paddingTop: 8 }}>
                        <Button htmlType="button" variant="outline" disabled={!scopeChanged || scopeSaving} onClick={() => setScopeDraft(undefined)}>{t("撤销修改")}</Button>
                        <Button htmlType="button" variant="primary" loading={scopeSaving} disabled={!scopeLoaded || !scopeChanged || scopeSaving || busy} onClick={() => {
                          if (scopeSelection !== null && (deviceScope === null || deviceScope?.some((id) => !scopeSelection.includes(id)))) {
                            setResetWithScope(false); setConfirmScope(true);
                          } else void saveDeviceScope(false).catch((failure) => {
                            if (activeConversation.current === conversationId) setError(errorMessage(failure));
                          });
                        }}>{t("保存")}</Button>
                      </Flexbox>
                    </Flexbox>) },
                  { key: "image", label: t("图片附件"), children: (
                    <Flexbox gap={12}>
                      <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                        <Text fontSize={12}>{t("图片质量 {{quality}}%", { quality: compression.quality })}</Text>
                        <Slider aria-label={t("图片质量 {{quality}}%", { quality: compression.quality })} min={30} max={95} step={5} value={compression.quality} disabled={busy} style={{ width: 160 }} onChange={(quality) => {
                          updateCompression({ ...compression, quality });
                        }} />
                      </label>
                      <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                        <Text fontSize={12}>{t("图片最长边")}</Text>
                        <Select aria-label={t("图片最长边")} value={compression.edge} disabled={busy} style={{ width: 130 }} onChange={(edge) => {
                          updateCompression({ ...compression, edge: Number(edge) });
                        }} options={[640, 960, 1280, 1600, 1920].map((edge) => ({ value: edge, label: `${edge} px` }))} />
                      </label>
                    </Flexbox>) },
                  { key: "run", label: t("运行条"), children: (
                    <Flexbox gap={12}>
                      <Flexbox horizontal align="center" justify="space-between" gap={12}>
                        <Text fontSize={12}>{t("显示来源消息")}</Text>
                        <Switch checked={runStrip.showSource} aria-label={t("运行条显示来源消息")}
                          onChange={(showSource) => onRunStripChange({ ...runStrip, showSource })} />
                      </Flexbox>
                      <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                        <Text fontSize={12}>{t("最多同时显示几个运行")}</Text>
                        <Select aria-label={t("最多同时显示几个运行")} value={runStrip.maxRuns} style={{ width: 90 }} onChange={(maxRuns) => onRunStripChange({ ...runStrip, maxRuns: Number(maxRuns) })}
                          options={Array.from({ length: RUN_STRIP_MAX_RUNS }, (_, index) => index + 1).map((count) => ({ value: count, label: String(count) }))} />
                      </label>
                    </Flexbox>) },
                ]} />
              </Modal>
              <ActionIcon icon={HelpCircle} title={t("聊天帮助")} aria-label={t("聊天帮助")} onClick={onHelp} />
              {scopeLoaded && allowed !== null && (
                <ActionIcon icon={Lock} style={{ color: "var(--lobe-color-warning)" }}
                  title={visiblePeers.length ? t("设备范围受限") : t("纯云端聊天")}
                  aria-label={visiblePeers.length ? t("设备范围受限") : t("纯云端聊天")}
                  onClick={() => { setScopeDraft(undefined); setSettingsOpen(true); }} />
              )}
            </Flexbox>
            <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
              {expanded.length >= 3200 && (
                <Text
                  fontSize={11}
                  style={{
                    fontVariantNumeric: "tabular-nums",
                    whiteSpace: "nowrap",
                    color: expanded.length > 4000 ? "var(--lobe-color-error)" : "var(--lobe-color-warning)",
                  }}
                  aria-live="polite"
                >
                  {expanded.length.toLocaleString()} / 4,000
                </Text>
              )}
              <Text type={capacity > 0 && used >= capacity ? "danger" : "secondary"} fontSize={11} style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }} title={t("云端上下文占用 / 上限")} aria-label={t("云端上下文占用 / 上限")}>
                {used.toLocaleString()} / {capacity > 0 ? capacity.toLocaleString() : t("不限")}
              </Text>
              {transferring && <Button htmlType="button" size="small" variant="outline" onClick={() => upload.current?.abort()}>{t("取消传输")}</Button>}
              <Text type="secondary" fontSize={11} className="composer-hint">{t("↵ 发送 · ⇧↵ 换行")}</Text>
              <Button htmlType="button" variant="primary" shape="circle" icon={<ArrowUp size={14} />} disabled={!canSend} loading={busy} title={t("发送")} aria-label={t("发送")} className="mesh-chat-icon" onClick={() => void submit()} />
            </Flexbox>
          </Flexbox>
        </Block>
      </div>
      {confirmScope && <ConfirmAction title={t("收紧设备范围")} label={t("保存设备范围")} danger={false}
        description={t("历史上下文可能已包含范围外的设备信息。保留上下文时，Agent 从现在起无法读取或操作这些设备，但仍可能记得旧信息。")}
        onClose={() => setConfirmScope(false)} action={() => saveDeviceScope(resetWithScope)}>
        <Checkbox checked={resetWithScope} disabled={scopeSaving} onChange={setResetWithScope}>{t("同时重置上下文")}</Checkbox>
      </ConfirmAction>}
      {confirmClear && <ConfirmAction title={t("清空聊天记录")} description={t("将删除当前会话的全部聊天记录并重置 Agent 上下文，此操作不可撤销。与待审批、未消费通知或活动批次关联的消息会保留。")} label={t("确认清空")} onClose={() => setConfirmClear(false)} action={async () => {
        const clearing = draftRef.current;
        await api("/api/messages/clear", "POST", { clientId: `cm-${crypto.randomUUID()}`, conversationId });
        if (activeConversation.current === conversationId) {
          if (draftRef.current === clearing) clearDraft();
          refresh();
        }
      }} />}
    </form>
  );
}
