import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { termMark } from "@/lib/term-mark";
import i18n from "@/lib/i18n";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ArrowDownToLine, Bot, FolderOpen, FolderTree, Globe, History, Maximize, MoreHorizontal, PanelLeftClose, PanelRightClose, Plus, RotateCw, SquareTerminal, Upload, X } from "lucide-react";
import { ActionIcon, Block, Button, DropdownMenu, Flexbox, Text } from "@lobehub/ui";
import { HelpTip } from "@/components/form-tools";
import { Feedback, PageHeading, Pager } from "@/components/page-tools";
import { PeerOnlineDot } from "@/components/peer-online-dot";
import { pruneSessionHistory, TerminalPane } from "@/components/terminal-pane";
import { PeerLabel } from "@/components/device-picker";
import type { Mesh } from "@/hooks/use-mesh";
import type { Peer } from "@/hooks/use-peers";
import { usePageActive } from "@/hooks/use-page-active";
import { useTerminals } from "@/hooks/use-terminals";
import type { TermSession } from "@/hooks/use-terminals";
import { errorMessage } from "@/lib/api";
import { uploadFile } from "@/lib/file-transfer";
import { joinPath, separator } from "@/lib/files";
import { uiMessage, type UiMessage } from "@/lib/message";
import { TerminalBotDrawer, TerminalFileDrawer } from "@/components/terminal-drawers";
import { TermBotHistoryDialog } from "@/components/termbot-history";
import { Modal } from "@/components/page-dialogs";
import { DeviceServices } from "@/pages/services-page";

function available(peer: Peer) {
  return peer.online || !peer.lastSeen || Date.now() - peer.lastSeen <= (peer.onlineWindowMs || 90000);
}

// 词典平台按设备运行时公告的信息判定（路径分隔符/家目录/shell 命令），不写死到具体机器。
function peerPlatform(peer?: Peer): "windows" | "unix" {
  if (!peer) return "unix";
  if (peer.fsSep === "\\" || /^[A-Za-z]:\\/.test(peer.fsHome || "") || /powershell|cmd\.exe/i.test(peer.termCfg?.shellCmd || "")) return "windows";
  return "unix";
}

// 页签状态圆点：绿=已连接，黄=连接中（打开/附着/重连中），灰=已停放，红=已结束；状态文案只在圆点 title 显示，标签不带括号文案（用户 2026-12-25）
function sessionState(session: { ended: boolean; opened: boolean; parked: boolean }, meshStatus: string) {
  if (session.ended) return { color: "var(--lobe-color-error)", label: i18n.t("已结束") };
  if (session.parked && !session.opened) return { color: "var(--lobe-color-text-quaternary, #999)", label: i18n.t("已停放") };
  if (session.opened && meshStatus === "connected") return { color: "var(--lobe-color-success)", label: i18n.t("已连接") };
  return { color: "var(--lobe-color-warning)", label: i18n.t("连接中") };
}

export default function TerminalPage({ mesh, peers }: { mesh: Mesh; peers: Peer[] }) {
  const { t } = useTranslation();
  const visible = usePageActive();
  const navigate = useNavigate();
  const [query, setQuery] = useSearchParams();
  const terminals = useTerminals(mesh, peers);
  const termBox = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState<UiMessage>("");
  const uploadPicker = useRef<HTMLInputElement>(null);
  const uploadTarget = useRef<{ peerId: string; dir: string } | null>(null);
  const [page, setPage] = useState(0);
  const [filesOpen, setFilesOpen] = useState(false);
  const [botOpen, setBotOpen] = useState(false);
  const [botMounted, setBotMounted] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [servicesPeerId, setServicesPeerId] = useState("");
  const [initialSyncDone, setInitialSyncDone] = useState(false);
  const openedQuery = useRef<URLSearchParams | undefined>(undefined);
  const [appliedQuery, setAppliedQuery] = useState<URLSearchParams>();
  const requested = query.get("peer") || "";
  const cwd = query.get("cwd") || "";
  const active = terminals.sessions.find((session) => session.sid === terminals.active);
  const activePeer = peers.find((item) => item.serverId === active?.peerId);
  const servicesPeer = peers.find((item) => item.serverId === servicesPeerId);
  const activeIndex = terminals.sessions.findIndex((session) => session.sid === terminals.active);
  const pageSize = 12;
  const displayed = Math.min(page, Math.max(0, Math.ceil(terminals.sessions.length / pageSize) - 1));

  useEffect(() => { if (activeIndex >= 0) setPage(Math.floor(activeIndex / pageSize)); }, [activeIndex]);

  /* 标签口径（用户 2026-12-23/29）：服务端会话为准，进终端页拉全部
     会话补齐标签（实时+已停放，已结束保留）；群聊选择器只显示实时。 */
  const syncFromServer = terminals.syncFromServer;
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    void syncFromServer().finally(() => {
      if (!cancelled) setInitialSyncDone(true);
    });
    return () => { cancelled = true; };
  }, [syncFromServer, visible]);

  /* 路由状态（用户 2026-12-06）：当前会话同步进 URL，刷新后回到同一页签。 */
  useEffect(() => {
    if (!visible || appliedQuery === query) return;
    const peer = peers.find((item) => item.serverId === requested);
    if (requested && !peer && !peers.length) return;
    if (peer && openedQuery.current !== query && (cwd || query.has("peer"))) {
      // 设备列表终端图标可能只带 peer（设备未报告 fsHome 时无 cwd）：
      // 同样要打开该设备终端，不能停留在上一台设备的页签（用户 2026-12-25）。
      openedQuery.current = query;
      try { terminals.open(requested, cwd || peer.fsHome || ""); }
      catch (failure) { setError(errorMessage(failure)); }
      setAppliedQuery(query);
      return;
    }
    const wanted = query.get("session");
    if (wanted && !terminals.sessions.some((session) => session.sid === wanted) && !initialSyncDone) return;
    if (wanted && terminals.active !== wanted && terminals.sessions.some((session) => session.sid === wanted)) terminals.setActive(wanted);
    setAppliedQuery(query);
  }, [appliedQuery, cwd, initialSyncDone, peers, query, requested, terminals, visible]);
  useEffect(() => {
    if (!visible || appliedQuery !== query) return;
    if (!terminals.active) {
      if (initialSyncDone && query.has("session") && !query.get("peer") && !query.get("cwd")) {
        setQuery({}, { replace: true });
      }
      return;
    }
    if (query.get("session") === terminals.active && !query.get("peer") && !query.get("cwd")) return;
    setQuery({ session: terminals.active }, { replace: true });
  }, [appliedQuery, initialSyncDone, query, setQuery, terminals.active, visible]);

  function openBot() {
    setBotMounted(true);
    setBotOpen(true);
  }

  function closeSession(session: TermSession) {
    pruneSessionHistory(session.peerId, session.sid);
    terminals.close(session.sid);
  }

  function requestSessionFullscreen(sid: string) {
    terminals.setActive(sid);
    setTimeout(() => window.dispatchEvent(new CustomEvent("mesh-term-toggle-fullscreen", { detail: sid })), 60);
  }

  async function pasteFilesToTerminal(session: TermSession, files: File[], currentCwd: string): Promise<string[]> {
    const peer = peers.find((item) => item.serverId === session.peerId);
    const isWin = peerPlatform(peer) === "windows";
    const sep = separator(peer, peer?.fsHome || (isWin ? "C:\\" : "/"));
    // 落点必须在终端当前工作目录内（<cwd>/.paseo_term/upload_files）：
    // Claude Code 开了 permissions.blockReadsOutsideWorkingDirectories 时，
    // 工作目录外的图片路径 bracketed paste 只会回退成路径文本、不识别
    // [Image]（2026-12-29 本机 Claude 2.1.330 实测：目录内 [Image#1]、
    // 目录外路径文本）；Read 工具同样读不了目录外文件。cwd 未知时才走
    // 设备默认上传目录，cwd 落点上传失败（只读/不存在）也回退默认目录。
    const cwd = (currentCwd || session.cwd || "").trim();
    const destDir = cwd ? joinPath(joinPath(cwd, ".paseo_term", sep), "upload_files", sep) : "";
    const displayDir = destDir || "~/.paseo_term/upload_files";
    const uploadedPaths: string[] = [];
    const failures: string[] = [];
    setError("");
    for (const file of files) {
      setMessage(uiMessage("正在上传 {{name}} 到 {{dir}}…", { name: file.name, dir: displayDir }));
      try {
        const progress = (sent: number) => setMessage(uiMessage("正在上传 {{name}}（{{percent}}%）…", { name: file.name, percent: file.size ? Math.floor((sent / file.size) * 100) : 100 }));
        let answer = await uploadFile(mesh, file, [session.peerId], {
          ...(destDir ? { destination: { destDirs: { [session.peerId]: destDir } } } : {}),
          progress,
        });
        let result = answer[session.peerId];
        let landedDir = destDir;
        if (result?.status !== "done" && destDir) {
          answer = await uploadFile(mesh, file, [session.peerId], { progress });
          result = answer[session.peerId];
          landedDir = "";
        }
        if (result?.status !== "done") throw new Error(result?.error || t("上传未完成"));
        const fallbackDir = landedDir || (peer?.fsHome ? joinPath(joinPath(peer.fsHome, ".paseo_term", sep), "upload_files", sep) : "");
        const remotePath = result.path || (fallbackDir ? joinPath(fallbackDir, file.name, sep) : "");
        if (!remotePath) throw new Error(t("无法确定目标上传目录"));
        uploadedPaths.push(remotePath);
      } catch (failure) {
        failures.push(`${file.name}: ${errorMessage(failure)}`);
      }
    }
    if (failures.length) setError(failures.join("；"));
    if (uploadedPaths.length) {
      setMessage(uiMessage("已上传并插入路径：{{path}}", { path: uploadedPaths.join(", ") }));
    } else {
      setMessage("");
    }
    return uploadedPaths;
  }

  async function uploadToDir(files: FileList) {
    const target = uploadTarget.current;
    if (!target) return;
    setError("");
    for (const file of Array.from(files)) {
      setMessage(uiMessage("正在上传 {{name}} 到 {{dir}}…", { name: file.name, dir: target.dir }));
      try {
        const answer = await uploadFile(mesh, file, [target.peerId], {
          destination: { destDirs: { [target.peerId]: target.dir } },
          progress: (sent) => setMessage(uiMessage("正在上传 {{name}}（{{percent}}%）…", { name: file.name, percent: file.size ? Math.floor(sent / file.size * 100) : 100 })),
        });
        const result = answer[target.peerId];
        if (result.status !== "done") throw new Error(result.error || t("上传未完成"));
        setMessage(uiMessage("已上传 {{name}} 到 {{path}}", { name: file.name, path: result.path || target.dir }));
      } catch (failure) {
        setError(errorMessage(failure));
        setMessage("");
      }
    }
  }

  function openTerminal(peerId: string) {
    const peer = peers.find((item) => item.serverId === peerId);
    if (!peer) { setError(t("请选择设备")); return; }
    if (!available(peer)) { setError(t("@{{name}} 当前离线，无法打开终端", { name: peer.atName })); return; }
    setError(peer.online ? "" : t("@{{name}} 当前显示离线（可能正在重连），仍尝试打开…", { name: peer.atName }));
    terminals.open(peer.serverId);
  }

  function openTermBotSession(sessionId: string, targetPeerId: string, targetCwd: string) {
    setFilesOpen(false);
    terminals.restore(sessionId, targetPeerId, targetCwd);
    openBot();
  }

  function startTermBotTerminal(targetPeerId: string, targetCwd: string) {
    const peer = peers.find((item) => item.serverId === targetPeerId);
    if (!peer?.online) throw new Error(t("所选设备当前离线"));
    return terminals.open(targetPeerId, targetCwd);
  }

  return (
    <Flexbox gap={12} className="mesh-page-pad mesh-terminal-page" style={{ flex: 1, minHeight: 0 }}>
      <PageHeading title={t("终端")}>
        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
          <Button variant="outline" size="middle" icon={<History size={16} />} onClick={() => setHistoryOpen(true)}>{t("termBot 历史")}</Button>
          <DropdownMenu
            placement="bottomRight"
            items={peers.map((peer) => ({
              key: peer.serverId,
              label: <PeerLabel peer={peer} />,
              onClick: () => openTerminal(peer.serverId),
            }))}
          >
            <Button variant="primary" size="middle" icon={<Plus size={17} />} disabled={!peers.length}>{t("打开终端")}</Button>
          </DropdownMenu>
        </Flexbox>
      </PageHeading>
      {!peers.length && <Feedback inline message={uiMessage("暂无设备。在设置中添加设备后即可打开终端。")} />}
      {/* 上传进度悬浮 Toast 同 id 刷新，不占布局流（用户 2026-12-29） */}
      <Feedback placement="top" toastId="mesh-terminal-upload" error={error} message={message} />
      {servicesPeer && (
        <Modal open onCancel={() => setServicesPeerId("")} title={`${t("服务")} · @${servicesPeer.atName}`} footer={null} width="min(56rem, 94vw)">
          <div style={{ maxHeight: "72vh", overflowY: "auto" }}><DeviceServices key={servicesPeer.serverId} peer={servicesPeer} /></div>
        </Modal>
      )}
      <TermBotHistoryDialog open={historyOpen} peers={peers} sessions={terminals.sessions} onClose={() => setHistoryOpen(false)} onOpenSession={openTermBotSession} onStartTerminal={startTermBotTerminal} onStopTerminal={(sid) => {
        const target = terminals.sessions.find((item) => item.sid === sid);
        if (target) closeSession(target);
        else terminals.close(sid);
      }} />
      <input ref={uploadPicker} hidden type="file" multiple onChange={(event) => { if (event.target.files?.length) void uploadToDir(event.target.files); event.target.value = ""; }} />
      <Flexbox horizontal gap={4} className="no-scrollbar" style={{ flexWrap: "nowrap", overflowX: "auto", scrollbarWidth: "none", flexShrink: 0 }} role="tablist" aria-label={t("终端会话")}>
        {terminals.sessions.slice(displayed * pageSize, (displayed + 1) * pageSize).map((session) => {
          const peer = peers.find((item) => item.serverId === session.peerId);
          const index = terminals.sessions.findIndex((item) => item.sid === session.sid);
          const state = sessionState(session, mesh.status);
          const name = `@${peer?.atName || session.peerId}`;
          return (
            <Block key={session.sid} variant={session.sid === terminals.active ? "filled" : "outlined"} horizontal align="center" gap={2} padding={2} style={{ borderRadius: 8, flexShrink: 0 }}>
              <Button
                htmlType="button"
                variant="ghost"
                size="small"
                role="tab"
                aria-selected={session.sid === terminals.active}
                style={{ maxWidth: "16rem" }}
                onClick={() => terminals.setActive(session.sid)}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <span title={state.label} aria-label={state.label} style={{ width: 8, height: 8, borderRadius: "50%", background: state.color, flexShrink: 0 }} />
                  <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: 18, height: 18, padding: "0 4px", borderRadius: 999, background: session.ended ? "#8c8c8c" : termMark(session.mark).color, color: "#fff", fontSize: 11, fontWeight: 700, flexShrink: 0 }}>{termMark(session.mark).n || "·"}</span>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
                  {peer && <PeerOnlineDot peer={peer} />}
                </span>
              </Button>
              <DropdownMenu
                placement="bottomLeft"
                items={[
                  { key: "open-services", label: t("打开服务"), icon: <Globe size={14} />, disabled: !peer, onClick: () => setServicesPeerId(session.peerId) },
                  { key: "open-dir", label: t("在文件管理打开起始目录"), icon: <FolderOpen size={14} />, disabled: !(session.cwd || peer?.fsHome), onClick: () => {
                    const dir = session.cwd || peer?.fsHome;
                    if (dir) navigate(`/files?peer=${encodeURIComponent(session.peerId)}&path=${encodeURIComponent(dir)}`);
                  } },
                  { key: "upload", label: t("上传文件到起始目录"), icon: <Upload size={14} />, disabled: !(session.cwd || peer?.fsHome), onClick: () => {
                    const dir = session.cwd || peer?.fsHome;
                    if (!dir) return;
                    uploadTarget.current = { peerId: session.peerId, dir };
                    uploadPicker.current?.click();
                  } },
                  { key: "scroll-bottom", label: t("滚动到底部"), icon: <ArrowDownToLine size={14} />, disabled: session.ended, onClick: () => {
                    terminals.setActive(session.sid);
                    setTimeout(() => window.dispatchEvent(new CustomEvent("mesh-term-scroll-bottom", { detail: session.sid })), 300);
                  } },
                  { key: "terminal-files", label: t("目录文件"), icon: <FolderTree size={14} />, onClick: () => {
                    terminals.setActive(session.sid);
                    setFilesOpen(true);
                  } },
                  { key: "termbot", label: t("AI（termBot）"), icon: <Bot size={14} />, onClick: () => {
                    terminals.setActive(session.sid);
                    openBot();
                  } },
                  { key: "refresh", label: session.ended ? t("重新打开") : t("刷新"), icon: <RotateCw size={14} />, onClick: () => terminals.refresh(session.sid) },
                  { key: "fullscreen", label: t("全屏"), icon: <Maximize size={14} />, onClick: () => requestSessionFullscreen(session.sid) },
                  { key: "close-left", label: t("关闭左侧页签"), icon: <PanelLeftClose size={14} />, disabled: index <= 0, onClick: () => terminals.sessions.slice(0, index).forEach(closeSession) },
                  { key: "close-right", label: t("关闭右侧页签"), icon: <PanelRightClose size={14} />, disabled: index < 0 || index >= terminals.sessions.length - 1, onClick: () => terminals.sessions.slice(index + 1).forEach(closeSession) },
                  { key: "close", label: t("关闭"), icon: <X size={14} />, danger: true, onClick: () => closeSession(session) },
                ]}
              >
                <ActionIcon icon={MoreHorizontal} size="small" title={t("{{name}} 页签操作", { name })} aria-label={t("{{name}} 页签操作", { name })} />
              </DropdownMenu>
            </Block>
          );
        })}
      </Flexbox>
      <Pager page={displayed} count={terminals.sessions.length} size={pageSize} onPage={setPage} />
      {!terminals.sessions.length ? (
        <Block variant="outlined" align="center" justify="center" gap={8} padding={32} style={{ flex: 1, textAlign: "center" }}>
          <SquareTerminal size={32} aria-hidden="true" style={{ color: "var(--lobe-color-text-secondary)" }} />
          <Flexbox horizontal align="center" gap={6}>
            <Text type="secondary" fontSize={14}>{t("暂无终端会话")}</Text>
            <HelpTip label={t("终端")} help={t("还没有终端会话。选择设备后点「打开终端」；已有会话会在这里恢复并继续输出。")} />
          </Flexbox>
        </Block>
      ) : (
        <div ref={termBox} className="mesh-terminal-screen" style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: "12rem", width: "100%", minWidth: 0, position: "relative", background: "var(--lobe-color-bg-container)" }}>
          <Block variant="outlined" padding={0} style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, overflow: "hidden", width: "100%", minWidth: 0 }}>
            {active?.error && <Feedback key={active.sid} placement="top" error={active.error} />}
            {active && <TerminalPane key={active.sid} session={active} peer={activePeer} peerAt={activePeer?.atName} platform={peerPlatform(activePeer)} mesh={mesh} meshStatus={mesh.status} onInput={terminals.input} onResize={terminals.resize} onReconnect={() => terminals.refresh(active.sid)} onPasteFiles={(files, currentCwd) => pasteFilesToTerminal(active, files, currentCwd)} subscribeOutput={terminals.subscribeOutput}
              filesOpen={filesOpen}
              botOpen={botOpen}
              onOpenFiles={() => setFilesOpen((v) => !v)}
              onOpenTermBot={() => { if (botOpen) setBotOpen(false); else openBot(); }}
              leftPanel={filesOpen ? <TerminalFileDrawer key={`files-${active.peerId}:${active.sid}`} mesh={mesh} peer={activePeer} session={active} inline open={filesOpen} otherDrawerOpen={botOpen} onClose={() => setFilesOpen(false)}
                onInput={terminals.input} onOpenTerminalHere={(peerId, cwd) => terminals.open(peerId, cwd)}
                onAskBot={(path, kind) => { openBot(); setTimeout(() => window.dispatchEvent(new CustomEvent("mesh-termbot-ask", { detail: { path, kind } })), 50); }} /> : undefined}
              rightPanel={botMounted ? <div style={{ display: botOpen ? "flex" : "none", minWidth: 0 }}><TerminalBotDrawer key={`bot-${active.peerId}:${active.sid}`} mesh={mesh} peer={activePeer} session={active} onInput={terminals.input} inline open={botOpen} otherDrawerOpen={filesOpen} onClose={() => setBotOpen(false)} /></div> : undefined} />}
          </Block>
        </div>
      )}
    </Flexbox>
  );
}
