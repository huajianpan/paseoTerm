import { useEffect, useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen } from "lucide-react";
import { ActionIcon, Button, Checkbox, Flexbox, Input, Text } from "@lobehub/ui";
import { HelpTip } from "@/components/form-tools";
import { Modal } from "@/components/page-dialogs";
import { PeerOnlineDot } from "@/components/peer-online-dot";
import { Feedback, Pager } from "@/components/page-tools";
import type { Peer } from "@/hooks/use-peers";
import { errorMessage } from "@/lib/api";
import { directoryKey, normalizePath, relativePath, rootPath, separator, type Directory, type FileRef } from "@/lib/files";
import { FileTree } from "@/pages/files/file-tree";

export type DestinationMode = "copy" | "cut";
export type CrossTarget = { peerId: string; path: string };

export function isAbsolutePath(path: string, peer: Peer) {
  const clean = path.trim();
  if (!clean) return false;
  const sep = separator(peer, clean);
  return !!rootPath(normalizePath(clean, sep), sep);
}

export function NameDialog({ title, description, initial = "", label, confirm, onSubmit, onClose }: {
  title: string; description?: string; initial?: string; label?: string; confirm?: string;
  onSubmit: (value: string) => Promise<void>; onClose: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    const name = value.trim();
    if (!name) { setError(t("名称不能为空")); return; }
    if (name.includes("/") || name.includes("\\") || name === "." || name === "..") { setError(t("名称不能包含路径分隔符")); return; }
    setBusy(true); setError("");
    try { await onSubmit(name); onClose(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }

  return (
    <Modal
      open
      onCancel={() => { if (!busy) onClose(); }}
      title={title}
      footer={(
        <>
          <Button htmlType="button" variant="outline" disabled={busy} onClick={onClose}>{t("取消")}</Button>
          <Button htmlType="submit" form="name-dialog-form" variant="primary" loading={busy} disabled={busy}>{busy ? t("处理中…") : (confirm ?? t("确定"))}</Button>
        </>
      )}
    >
      <form id="name-dialog-form" onSubmit={submit}>
        <Flexbox gap={12}>
          <Flexbox gap={6}>
            <Flexbox horizontal align="center" gap={6}>
              <label htmlFor={id} style={{ fontSize: 14, fontWeight: 500 }}>{label ?? t("名称")}</label>
              {description && <HelpTip label={label ?? t("名称")} help={description} />}
            </Flexbox>
            <Input id={id} autoFocus value={value} maxLength={255} disabled={busy} onChange={(event) => setValue(event.target.value)} />
          </Flexbox>
          <Feedback inline error={error} />
        </Flexbox>
      </form>
    </Modal>
  );
}

export function SamePeerDestinationDialog({ peer, mode, count, initialPath, root, cache, load, onSubmit, onClose }: {
  peer: Peer; mode: DestinationMode; count: number; initialPath: string; root: string;
  cache: Record<string, Directory>; load: (peerId: string, path: string) => Promise<Directory>;
  onSubmit: (path: string) => void; onClose: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [path, setPath] = useState(initialPath);
  const [error, setError] = useState("");

  useEffect(() => { if (root && !cache[directoryKey(peer.serverId, root)]) void load(peer.serverId, root).catch(() => {}); }, [cache, load, peer.serverId, root]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const target = path.trim();
    if (!isAbsolutePath(target, peer)) { setError(t("请输入目标设备上的绝对目录")); return; }
    const sep = separator(peer, target);
    setError(""); onSubmit(normalizePath(target, sep));
  }

  return (
    <Modal
      open
      onCancel={onClose}
      title={(
        <Flexbox horizontal align="center" gap={6}>
          <span>{mode === "cut" ? t("移动到…") : t("复制到…")}</span>
          <HelpTip label={t("目标目录")} help={t("选择 @{{name}} 上的目标目录（{{count}} 项）。", { name: peer.atName, count })} />
        </Flexbox>
      )}
      footer={(
        <>
          <Button htmlType="button" variant="outline" onClick={onClose}>{t("取消")}</Button>
          <Button htmlType="submit" form="same-peer-dest-form" variant="primary">{mode === "cut" ? t("移动") : t("复制")}</Button>
        </>
      )}
    >
      <form id="same-peer-dest-form" onSubmit={submit}>
        <Flexbox gap={12}>
          <Flexbox gap={6}>
            <label htmlFor={id} style={{ fontSize: 14, fontWeight: 500 }}>{t("目标目录")}</label>
            <Input id={id} value={path} onChange={(event) => setPath(event.target.value)} placeholder={t("绝对路径")} autoComplete="off" />
          </Flexbox>
          {root && <div style={{ maxHeight: "45dvh", overflowY: "auto" }}><FileTree roots={[{ peer, paths: [root] }]} cache={cache} selected={{ peerId: peer.serverId, path }} onOpen={(_peerId, next) => setPath(next)} load={load} /></div>}
          <Feedback inline error={error} />
        </Flexbox>
      </form>
    </Modal>
  );
}

export function CrossPeerDestinationDialog({ source, mode, items, preferred, rows, rowPath, rowRoot, resolveHome, cache, load, onSubmit, onClose }: {
  source: Peer; mode: DestinationMode; items: FileRef[]; preferred?: CrossTarget;
  rows: Peer[]; rowPath: (peer: Peer) => string; rowRoot: (peer: Peer) => string;
  resolveHome: (peer: Peer) => Promise<string>;
  cache: Record<string, Directory>; load: (peerId: string, path: string) => Promise<Directory>;
  onSubmit: (targets: CrossTarget[]) => void; onClose: () => void;
}) {
  const { t } = useTranslation();
  const legacyReady = mode === "copy" && !!source.fsRoot && items.every((item) =>
    item.kind !== "directory" && relativePath(item.path, source.fsRoot!, separator(source, item.path)),
  );
  const direct = (peer: Peer) => !!(peer.cloud?.enabled && source.cloud?.enabled);
  const canUse = (peer: Peer) => peer.online && (direct(peer) || (legacyReady && !!peer.fsRoot));
  const defaultPath = (peer: Peer) => direct(peer) ? rowPath(peer) : peer.fsRoot || "";
  const [checked, setChecked] = useState<Record<string, boolean>>(() => {
    const first = preferred ? rows.find((peer) => peer.serverId === preferred.peerId && canUse(peer)) : rows.find(canUse);
    return first ? { [first.serverId]: true } : {};
  });
  const [paths, setPaths] = useState<Record<string, string>>(() => Object.fromEntries(rows.map((peer) => [
    peer.serverId, preferred?.peerId === peer.serverId ? preferred.path : defaultPath(peer),
  ])));
  const [browse, setBrowse] = useState("");
  const [page, setPage] = useState(() => Math.floor(Math.max(0, rows.findIndex((peer) => peer.serverId === preferred?.peerId)) / 8));
  const [error, setError] = useState("");
  // 目标设备的目录树根：页面只预加载过当前设备的 home，其他设备的根要在打开浏览时现查，
  // 否则根为空、浏览按钮被禁用，用户根本选不了对方目录（2026-12-03 用户报障）
  const [roots, setRoots] = useState<Record<string, string>>({});
  const [resolving, setResolving] = useState("");
  const effectiveRoot = (peer: Peer) => roots[peer.serverId] || rowRoot(peer);
  const displayed = Math.min(page, Math.max(0, Math.ceil(rows.length / 8) - 1));
  const visible = rows.slice(displayed * 8, (displayed + 1) * 8);

  useEffect(() => {
    if (!browse) return;
    const peer = rows.find((item) => item.serverId === browse);
    const root = peer && effectiveRoot(peer);
    if (peer && root && !cache[directoryKey(peer.serverId, root)]) void load(peer.serverId, root).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browse, cache, load, roots, rows]);

  function toggleBrowse(peer: Peer) {
    if (browse === peer.serverId) { setBrowse(""); return; }
    setBrowse(peer.serverId);
    if (effectiveRoot(peer)) return;
    setResolving(peer.serverId);
    void resolveHome(peer).then((home) => {
      if (home) {
        setRoots((current) => ({ ...current, [peer.serverId]: home }));
        setPaths((current) => ({ ...current, [peer.serverId]: current[peer.serverId] || home }));
      } else setError(t("无法取得 @{{name}} 的主目录", { name: peer.atName }));
    }).catch(() => setError(t("无法取得 @{{name}} 的主目录", { name: peer.atName })))
      .finally(() => setResolving(""));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const targets: CrossTarget[] = [];
    for (const peer of rows) {
      if (!checked[peer.serverId]) continue;
      if (!canUse(peer)) { setError(t("@{{name}} 当前无法接收这些文件", { name: peer.atName })); return; }
      const path = (paths[peer.serverId] ?? "").trim();
      if (!isAbsolutePath(path, peer)) { setError(t("请输入 @{{name}} 上的绝对目标目录", { name: peer.atName })); return; }
      const sep = separator(peer, path);
      const target = normalizePath(path, sep);
      if (!direct(peer)) {
        const root = normalizePath(peer.fsRoot || "", sep);
        const matches = sep === "\\" ? target.toLowerCase() === root.toLowerCase() : target === root;
        if (!matches) { setError(t("旧通道仅支持传输到 @{{name}} 的 {{root}}", { name: peer.atName, root: peer.fsRoot })); return; }
      }
      targets.push({ peerId: peer.serverId, path: target });
    }
    if (!targets.length) { setError(t("先勾选至少一个目标设备")); return; }
    setError(""); onSubmit(targets);
  }

  const crossHelp = `${t("来自 @{{name}} 的 {{count}} 项。勾选目标并填写绝对目录。", { name: source.atName, count: items.length })}${mode === "cut" ? t("全部写入成功后才会删除源。") : t("旧通道写入设备配置的传输目录。")}`;

  return (
    <Modal
      open
      onCancel={onClose}
      title={(
        <Flexbox horizontal align="center" gap={6}>
          <span>{mode === "cut" ? t("跨设备剪切") : t("复制到其他设备")}</span>
          <HelpTip label={mode === "cut" ? t("跨设备剪切") : t("复制到其他设备")} help={crossHelp} />
        </Flexbox>
      )}
      width="min(100vw - 2rem, 42rem)"
      footer={(
        <>
          <Button htmlType="button" variant="outline" onClick={onClose}>{t("取消")}</Button>
          <Button htmlType="submit" form="cross-peer-dest-form" variant="primary">{mode === "cut" ? t("开始剪切") : t("开始复制")}</Button>
        </>
      )}
    >
      <form id="cross-peer-dest-form" onSubmit={submit}>
        <Flexbox gap={12}>
          {!rows.length && <Text type="secondary" fontSize={14}>{t("暂无其他设备")}</Text>}
          {visible.map((peer) => {
            const useDirect = direct(peer);
            const usable = canUse(peer);
            const root = effectiveRoot(peer);
            return (
              <Flexbox key={peer.serverId} gap={8} style={{ borderBottom: "1px solid var(--lobe-color-border)", paddingBottom: 12 }}>
                <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                  <Checkbox id={`cross-${peer.serverId}`} checked={!!checked[peer.serverId]} disabled={!usable} onChange={(value) => setChecked((current) => ({ ...current, [peer.serverId]: value }))} />
                  <label htmlFor={`cross-${peer.serverId}`} style={{ minWidth: 0, flex: 1, wordBreak: "break-all", fontSize: 14, display: "inline-flex", alignItems: "center", gap: 8 }}>@{peer.atName}<PeerOnlineDot peer={peer} /></label>
                  <Text type="secondary" fontSize={12}>{useDirect ? t("云端直连") : usable ? t("旧通道") : t("需要云端直连")}</Text>
                </Flexbox>
                <Flexbox horizontal gap={8}>
                  <Input aria-label={t("@{{name}} 目标目录", { name: peer.atName })} value={paths[peer.serverId] ?? ""} placeholder={t("绝对路径")} autoComplete="off" disabled={!usable} style={{ flex: 1 }} onChange={(event) => setPaths((current) => ({ ...current, [peer.serverId]: event.target.value }))} />
                  {usable && <ActionIcon icon={FolderOpen} title={t("浏览 @{{name}} 的目录", { name: peer.atName })} aria-label={t("浏览 @{{name}} 的目录", { name: peer.atName })} aria-expanded={browse === peer.serverId} disabled={!usable} loading={resolving === peer.serverId} onClick={() => toggleBrowse(peer)} />}
                  {usable && !useDirect && paths[peer.serverId] !== peer.fsRoot && <Button htmlType="button" variant="outline" size="small" onClick={() => setPaths((current) => ({ ...current, [peer.serverId]: peer.fsRoot || "" }))}>{t("使用传输目录")}</Button>}
                </Flexbox>
                {browse === peer.serverId && root && <div style={{ maxHeight: "32dvh", overflowY: "auto" }}><FileTree roots={[{ peer, paths: [root] }]} cache={cache} selected={{ peerId: peer.serverId, path: paths[peer.serverId] ?? "" }} onOpen={(_peerId, next) => setPaths((current) => ({ ...current, [peer.serverId]: next }))} load={load} /></div>}
                {browse === peer.serverId && !root && resolving === peer.serverId && <Text type="secondary" fontSize={12}>{t("正在读取 @{{name}} 的主目录…", { name: peer.atName })}</Text>}
              </Flexbox>
            );
          })}
          <Pager page={displayed} count={rows.length} size={8} onPage={setPage} />
          <Feedback inline error={error} />
        </Flexbox>
      </form>
    </Modal>
  );
}
