import { useCallback, useEffect, useRef, useState } from "react";
import type { Mesh } from "@/hooks/use-mesh";
import type { Peer } from "@/hooks/use-peers";
import i18n from "@/lib/i18n";
import { api } from "@/lib/api";
import { compareTermMark } from "@/lib/term-mark";

export type TermMeta = { sessionId: string; peerId: string; cwd?: string; createdAt?: number; attached?: boolean; cloud?: string; status?: string; mark?: number };
type TermLine = { seq?: number; data: string };
type TermOutput = { lastSeq: number; lines: TermLine[] };
type OutputListener = (data: string, reset?: boolean) => void;
export type TermSession = {
  sid: string;
  peerId: string;
  cwd: string;
  createdAt: number;
  mark: number;
  restored: boolean;
  opened: boolean;
  ended: boolean;
  parked: boolean;
  attachPending: boolean;
  reconnects: number;
  cols: number;
  rows: number;
  error: string;
};

const MAX_LINES = 2400;
const MAX_OUTPUT_CHARS = 512 * 1024;
const BACKOFF = [1000, 2000, 5000, 10000];
const CLOSED_KEY = "paseoTerm.termClosed";

function closedLoad(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(CLOSED_KEY) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, string> : {};
  } catch { return {}; }
}

function closedSave(ids: Record<string, string>) {
  try { localStorage.setItem(CLOSED_KEY, JSON.stringify(ids)); } catch {}
}

function fresh(sid: string, peerId: string, cwd = "", restored = false, createdAt = 0, parked = false, mark = 0): TermSession {
  return {
    sid, peerId, cwd, createdAt, mark, restored, opened: false, ended: false, parked, attachPending: false,
    reconnects: 0, cols: 0, rows: 0, error: "",
  };
}

export function useTerminals(mesh: Mesh, peers: Peer[]) {
  const { send, subscribe, status, generation } = mesh;
  const [sessions, setSessions] = useState<TermSession[]>([]);
  const [active, setActive] = useState("");
  const activeRef = useRef("");
  const mirror = useRef(new Map<string, TermSession>());
  const output = useRef(new Map<string, TermOutput>());
  const outputMeta = useRef(new Map<string, { chars: number; seqs: Set<number> }>());
  const outputListeners = useRef(new Map<string, OutputListener>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const pendingInput = useRef(new Map<string, string>());
  const watchdogs = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const everOpened = useRef(new Set<string>());
  const openSent = useRef(new Set<string>());
  const closed = useRef<Record<string, string>>(closedLoad());
  const peersRef = useRef(peers);
  peersRef.current = peers;

  function commit(session: TermSession) {
    mirror.current.set(session.sid, session);
    setSessions((current) => {
      const index = current.findIndex((item) => item.sid === session.sid);
      const next = index >= 0 ? current.map((item) => (item.sid === session.sid ? session : item)) : [...current, session];
      // Canonical order = server mark ascending, same as the chat
      // picker, so tab order and picker order always match.
      next.sort(compareTermMark);
      return next;
    });
  }

  function patch(sid: string, changes: Partial<TermSession>) {
    const current = mirror.current.get(sid);
    if (!current) return;
    commit({ ...current, ...changes });
  }

  function appendOutput(sid: string, data: string, seq?: number) {
    let buffer = output.current.get(sid);
    if (!buffer) {
      buffer = { lastSeq: 0, lines: [] };
      output.current.set(sid, buffer);
    }
    let meta = outputMeta.current.get(sid);
    if (!meta) {
      meta = { chars: 0, seqs: new Set<number>() };
      outputMeta.current.set(sid, meta);
    }
    if (seq !== undefined && (meta.seqs.has(seq) || seq <= buffer.lastSeq)) return;
    const chunk = data.length > MAX_OUTPUT_CHARS ? data.slice(-MAX_OUTPUT_CHARS) : data;
    buffer.lines.push({ seq, data: chunk });
    meta.chars += chunk.length;
    if (seq !== undefined) {
      meta.seqs.add(seq);
      buffer.lastSeq = Math.max(buffer.lastSeq, seq);
    }
    while (buffer.lines.length > MAX_LINES || (meta.chars > MAX_OUTPUT_CHARS && buffer.lines.length > 1)) {
      const removed = buffer.lines.shift();
      if (!removed) break;
      meta.chars -= removed.data.length;
      if (removed.seq !== undefined) meta.seqs.delete(removed.seq);
    }
    outputListeners.current.get(sid)?.(data);
  }

  // 全屏快照会从空终端开始解释绝对定位/清屏序列；它替换而不是追加当前屏幕。
  // 同时清掉本地回放缓冲，避免后续 sinceSeq 把重置前的旧字节再次带回来。
  function replaceOutput(sid: string) {
    output.current.set(sid, { lastSeq: 0, lines: [] });
    outputMeta.current.set(sid, { chars: 0, seqs: new Set<number>() });
    outputListeners.current.get(sid)?.("", true);
  }

  const subscribeOutput = useCallback((sid: string, listener: OutputListener) => {
    outputListeners.current.set(sid, listener);
    const buffer = output.current.get(sid);
    if (buffer?.lines.length) listener(buffer.lines.map((line) => line.data).join(""));
    return () => { outputListeners.current.delete(sid); };
  }, []);

  function sendOpen(session: TermSession) {
    if (send({ type: "term_open", sessionId: session.sid, peerId: session.peerId, ...(session.cwd ? { cwd: session.cwd } : {}) })) {
      openSent.current.add(session.sid);
      return true;
    }
    return false;
  }

  function clearWatchdog(sid: string) {
    const timer = watchdogs.current.get(sid);
    if (timer) { clearTimeout(timer); watchdogs.current.delete(sid); }
  }

  // 附着看门狗：attach 发出后若 7 秒内既无 term_opened 也无输出/错误回执，
  // 视为回执丢失（房间重建/连接抖动），清掉 attachPending 并按退避重试，
  // 避免恢复会话永久停在「已恢复但无输出」。
  function armWatchdog(sid: string) {
    clearWatchdog(sid);
    watchdogs.current.set(sid, setTimeout(() => {
      watchdogs.current.delete(sid);
      const live = mirror.current.get(sid);
      if (!live || live.ended || live.opened || !live.attachPending) return;
      patch(sid, { attachPending: false });
      schedule(sid);
    }, 7000));
  }

  function sendAttach(session: TermSession) {
    patch(session.sid, { attachPending: true });
    armWatchdog(session.sid);
    if (send({ type: "term_attach", sessionId: session.sid, peerId: session.peerId, ...(session.cwd ? { cwd: session.cwd } : {}), sinceSeq: output.current.get(session.sid)?.lastSeq ?? 0 })) return true;
    return false;
  }

  function schedule(sid: string) {
    if (timers.current.has(sid)) return;
    const session = mirror.current.get(sid);
    if (!session || session.ended) return;
    const delay = BACKOFF[Math.min(session.reconnects, BACKOFF.length - 1)];
    patch(sid, { reconnects: session.reconnects + 1 });
    timers.current.set(sid, setTimeout(() => {
      timers.current.delete(sid);
      const live = mirror.current.get(sid);
      if (!live || live.ended) return;
      const sent = live.restored || live.opened || everOpened.current.has(live.sid) || openSent.current.has(live.sid) ? sendAttach(live) : sendOpen(live);
      if (!sent) schedule(sid);
    }, delay));
  }

  const activate = useCallback((sid: string) => {
    activeRef.current = sid;
    setActive(sid);
    const session = mirror.current.get(sid);
    if (session?.restored && (!session.opened || session.parked) && !session.ended && !session.attachPending && !timers.current.has(sid)) {
      if (!sendAttach(session)) schedule(sid);
    }
  }, [send]);

  // 已结束会话保留页签（用户 2026-12-25 还原）：不自动移除、不切走正在看的
  // 页签，状态只在颜色点 title 显示；用户手动关闭或刷新重开才消失。
  // 群聊终端选择器只显示实时终端（2026-12-29），已停放/已结束只在终端页页签保留。
  function markEnded(sid: string, note?: string) {
    openSent.current.delete(sid);
    clearWatchdog(sid);
    pendingInput.current.delete(sid);
    const timer = timers.current.get(sid);
    if (timer) { clearTimeout(timer); timers.current.delete(sid); }
    const session = mirror.current.get(sid);
    if (!session || session.ended) return;
    patch(sid, { ended: true, opened: false, parked: false, attachPending: false });
    if (note) appendOutput(sid, `\r\n[${note}]\r\n`);
  }

  useEffect(() => {
    if (status !== "connected") {
      for (const timer of timers.current.values()) clearTimeout(timer);
      timers.current.clear();
      for (const timer of watchdogs.current.values()) clearTimeout(timer);
      watchdogs.current.clear();
      for (const session of mirror.current.values()) {
        if (!session.ended && (session.opened || session.attachPending)) {
          patch(session.sid, { opened: false, attachPending: false });
        }
      }
      return;
    }
    for (const [sid, peerId] of Object.entries(closed.current)) send({ type: "term_close", sessionId: sid, peerId });
    for (const session of mirror.current.values()) {
      if (session.ended) continue;
      const wasActive = session.sid === activeRef.current;
      const shouldReconnect = wasActive || session.opened || session.attachPending || everOpened.current.has(session.sid) || !session.restored;
      if (session.opened || session.attachPending) {
        clearWatchdog(session.sid);
        const timer = timers.current.get(session.sid);
        if (timer) { clearTimeout(timer); timers.current.delete(session.sid); }
        patch(session.sid, { opened: false, attachPending: false });
      }
      if (!shouldReconnect) continue;
      const live = mirror.current.get(session.sid);
      if (!live || live.ended) continue;
      if (wasActive) {
        const sent = live.restored || everOpened.current.has(live.sid) || openSent.current.has(live.sid) ? sendAttach(live) : sendOpen(live);
        if (!sent) schedule(live.sid);
      } else {
        schedule(live.sid);
      }
    }
    for (const peer of peersRef.current) {
      if (peer.online || !peer.lastSeen || Date.now() - peer.lastSeen <= (peer.onlineWindowMs || 90000)) {
        send({ type: "term_list", peerId: peer.serverId });
      }
    }
  }, [generation, send, status]);

  useEffect(() => {
    return subscribe((frame) => {
      const sid = String(frame.sessionId ?? "");
      if (frame.type === "term_list") {
        const list = Array.isArray(frame.sessions) ? frame.sessions as TermMeta[] : [];
        const peerId = String(frame.peerId ?? "");
        const seen = new Set(list.map((meta) => meta?.sessionId).filter(Boolean));
        let reconciled = false;
        for (const [sid, owner] of Object.entries(closed.current)) {
          if (owner && owner !== peerId) continue;
          if (seen.has(sid)) send({ type: "term_close", sessionId: sid, peerId });
          else { delete closed.current[sid]; reconciled = true; }
        }
        if (reconciled) closedSave(closed.current);
        for (const meta of list) {
          if (!meta?.sessionId || Object.hasOwn(closed.current, meta.sessionId)) continue;
          if (meta.status === "ended") { markEnded(meta.sessionId); continue; }
          const existing = mirror.current.get(meta.sessionId);
          if (existing) {
            if (!existing.opened && !existing.ended) {
              patch(meta.sessionId, {
                parked: meta.status === "parked",
                ...(meta.mark ? { mark: meta.mark } : {}),
                ...(existing.cwd ? {} : { cwd: meta.cwd || "" }),
                ...(existing.createdAt ? {} : { createdAt: meta.createdAt || 0 }),
              });
            }
            continue;
          }
          const session = fresh(meta.sessionId, meta.peerId || peerId, meta.cwd || "", true, meta.createdAt || 0, meta.status === "parked", meta.mark || 0);
          commit(session);
          if (!activeRef.current) activate(session.sid);
        }
        // 清理幽灵恢复项：服务端清单里已不存在、从未附着成功、也没有任何输出的
        // 恢复会话是注册表重建前的旧 id 残留，留着会显示成重复的「（恢复）」标签。
        for (const session of [...mirror.current.values()]) {
          if (session.peerId !== peerId || !session.restored || session.opened || output.current.has(session.sid)) continue;
          if (seen.has(session.sid) || session.sid === activeRef.current) continue;
          clearWatchdog(session.sid);
          mirror.current.delete(session.sid);
          setSessions((current) => current.filter((item) => item.sid !== session.sid));
        }
        return;
      }
      if (!sid) return;
      const session = mirror.current.get(sid);
      if (!session) return;
      if (frame.type === "term_output") {
        clearWatchdog(sid);
        if (session.ended) return;
        const data = String(frame.data ?? "");
        const seq = typeof frame.seq === "number" ? frame.seq : undefined;
        appendOutput(sid, data, seq);
        return;
      }
      if (frame.type === "term_reset") {
        if (session.ended) return;
        replaceOutput(sid);
        return;
      }
      if (frame.type === "term_opened") {
        clearWatchdog(sid);
        everOpened.current.add(sid);
        const timer = timers.current.get(sid);
        if (timer) { clearTimeout(timer); timers.current.delete(sid); }
        patch(sid, { opened: true, ended: false, parked: false, attachPending: false, reconnects: 0, error: "", ...(typeof frame.mark === "number" && frame.mark > 0 ? { mark: frame.mark } : {}) });
        if (session.cols && session.rows) send({ type: "term_input", sessionId: sid, data: "", resize: { cols: session.cols, rows: session.rows } });
        const queued = pendingInput.current.get(sid);
        if (queued) { pendingInput.current.delete(sid); send({ type: "term_input", sessionId: sid, data: queued }); }
        return;
      }
      if (frame.type === "term_closed") {
        markEnded(sid, i18n.t("会话已结束"));
        return;
      }
      if (frame.type === "term_error") {
        clearWatchdog(sid);
        const message = String(frame.error || i18n.t("终端错误"));
        if (message === "unknown session") {
          markEnded(sid, i18n.t("会话已结束"));
          return;
        }
        if (message === "duplicate sessionId") {
          // Session already exists server-side: attach to it rather
          // than resending term_open into the same error forever.
          patch(sid, { error: "", attachPending: false });
          if (!sendAttach(session)) schedule(sid);
          return;
        }
        const peer = peersRef.current.find((item) => item.serverId === session.peerId);
        const stale = !peer || (!peer.online && !!peer.lastSeen && Date.now() - peer.lastSeen > (peer.onlineWindowMs || 90000));
        if (stale) {
          markEnded(sid, `${i18n.t("终端错误")}: ${message}`);
          return;
        }
        patch(sid, { error: message, attachPending: false });
        if (!session.ended) schedule(sid);
      }
    });
  }, [activate, send, subscribe]);

  useEffect(() => () => {
    for (const timer of timers.current.values()) clearTimeout(timer);
    timers.current.clear();
    for (const timer of watchdogs.current.values()) clearTimeout(timer);
    watchdogs.current.clear();
  }, []);

  const open = useCallback((peerId: string, cwd = "") => {
    const sid = `ts-${crypto.randomUUID()}`;
    const session = fresh(sid, peerId, cwd, false, Date.now());
    commit(session);
    activate(sid);
    if (!sendOpen(session)) schedule(sid);
    return sid;
  }, [activate, send]);

  const restore = useCallback((sid: string, peerId: string, cwd = "", createdAt = 0) => {
    const existing = mirror.current.get(sid);
    if (existing && !existing.ended) {
      activate(sid);
      return sid;
    }
    output.current.delete(sid);
    const session = fresh(sid, peerId, cwd, true, createdAt);
    commit(session);
    activate(sid);
    return sid;
  }, [activate]);

  const close = useCallback((sid: string) => {
    const timer = timers.current.get(sid);
    if (timer) { clearTimeout(timer); timers.current.delete(sid); }
    clearWatchdog(sid);
    pendingInput.current.delete(sid);
    everOpened.current.delete(sid);
    openSent.current.delete(sid);
    const ordered = [...mirror.current.values()].sort(compareTermMark);
    const closingIndex = ordered.findIndex((item) => item.sid === sid);
    const closing = mirror.current.get(sid);
    mirror.current.delete(sid);
    output.current.delete(sid);
    outputMeta.current.delete(sid);
    if (closing) {
      closed.current[sid] = closing.peerId;
      const keys = Object.keys(closed.current);
      if (keys.length > 200) for (const key of keys.slice(0, keys.length - 200)) delete closed.current[key];
      closedSave(closed.current);
    }
    send({ type: "term_close", sessionId: sid, ...(closing ? { peerId: closing.peerId } : {}) });
    setSessions((current) => current.filter((session) => session.sid !== sid));
    if (activeRef.current === sid) {
      const remaining = ordered.filter((item) => item.sid !== sid);
      const nextSid = remaining.length
        ? remaining[Math.min(Math.max(0, closingIndex), remaining.length - 1)].sid
        : "";
      activate(nextSid);
    }
  }, [activate, send]);

  const resize = useCallback((sid: string, cols: number, rows: number) => {
    const session = mirror.current.get(sid);
    if (!session || !cols || !rows || (session.cols === cols && session.rows === rows)) return;
    patch(sid, { cols, rows });
    send({ type: "term_input", sessionId: sid, data: "", resize: { cols, rows } });
  }, [send]);

  const input = useCallback((sid: string, data: string) => {
    if (!data) return;
    const session = mirror.current.get(sid);
    if (!session) return;
    if (session.ended) {
      // Typing into an ended tab restarts it in place (same sid/mark);
      // the keystrokes queue until the new shell reports opened.
      pendingInput.current.set(sid, (pendingInput.current.get(sid) || "") + data);
      refreshRef.current(sid);
      return;
    }
    if (pendingInput.current.has(sid) || !session.opened) {
      pendingInput.current.set(sid, (pendingInput.current.get(sid) || "") + data);
      return;
    }
    send({ type: "term_input", sessionId: sid, data });
  }, [send]);

  const refreshRef = useRef<(sid: string) => void>(() => {});
  const refresh = useCallback((sid: string) => {
    const session = mirror.current.get(sid);
    if (!session) return;
    if (!session.ended) {
      patch(sid, { error: "" });
      replaceOutput(sid);
      if (!sendAttach(session)) schedule(sid);
      return;
    }
    // 会话已结束时刷新/输入 = 原地重启（用户 2026-12-25）：同一
    // sessionId、同一编号 mark、同一页签位置，只换新 shell。
    everOpened.current.delete(sid);
    openSent.current.delete(sid);
    patch(sid, { ended: false, opened: false, parked: false, restored: false, reconnects: 0, error: "" });
    replaceOutput(sid);
    const reopened = mirror.current.get(sid);
    if (reopened && !sendOpen(reopened)) schedule(sid);
  }, [activate, send]);
  refreshRef.current = refresh;

  // Server is the source of truth for which terminals exist: entering the
  // terminal page backfills tabs for live + parked sessions this browser
  // never opened. Local state only remembers the selected tab and tabs the
  // user explicitly closed here (closed.current), which stay closed.
  const syncFromServer = useCallback(async () => {
    let list: TermMeta[] = [];
    try {
      const result = await api<{ sessions: TermMeta[] }>("/api/term-sessions?all=1");
      list = Array.isArray(result.sessions) ? result.sessions : [];
    } catch { return; }
    for (const meta of list) {
      if (!meta?.sessionId || !meta.peerId) continue;
      const existing = mirror.current.get(meta.sessionId);
      if (Object.hasOwn(closed.current, meta.sessionId)) continue;
      if (meta.status === "ended") {
        if (existing) markEnded(meta.sessionId);
        else commit({ ...fresh(meta.sessionId, meta.peerId, meta.cwd || "", true, meta.createdAt || 0, false, meta.mark || 0), ended: true });
        continue;
      }
      if (existing) {
        if (meta.mark && existing.mark !== meta.mark) patch(meta.sessionId, { mark: meta.mark });
        if (!existing.opened && !existing.ended) {
          patch(meta.sessionId, {
            parked: meta.status === "parked",
            ...(meta.mark ? { mark: meta.mark } : {}),
            ...(existing.cwd ? {} : { cwd: meta.cwd || "" }),
            ...(existing.createdAt ? {} : { createdAt: meta.createdAt || 0 }),
          });
        }
        continue;
      }
      commit(fresh(meta.sessionId, meta.peerId, meta.cwd || "", true, meta.createdAt || 0, meta.status === "parked", meta.mark || 0));
    }
    if (!activeRef.current && mirror.current.size) {
      const tabs = [...mirror.current.values()].filter((item) => !item.ended)
        .sort((a, b) => a.createdAt - b.createdAt || a.sid.localeCompare(b.sid));
      const first = tabs.find((item) => !item.parked) ?? tabs[0];
      if (first) activate(first.sid);
    }
  }, [activate]);

  return { sessions, active, setActive: activate, open, restore, close, resize, input, refresh, subscribeOutput, syncFromServer };
}
