import { useEffect, useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Monitor, RotateCw } from "lucide-react";
import { ActionIcon, Alert, Button, Flexbox, InputPassword, Skeleton, Text } from "@lobehub/ui";
import { useConsoleShell } from "@lobehub/ui/dashboard";
import { HelpTip } from "@/components/form-tools";
import { Pager } from "@/components/page-tools";
import { PeerOnlineDot } from "@/components/peer-online-dot";
import type { usePeers } from "@/hooks/use-peers";

export function SessionForm({ onSignedIn }: { onSignedIn: () => void }) {
  const { t } = useTranslation();
  const inputId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const token = String(new FormData(form).get("token") ?? "").trim();
    if (!token) {
      setError(t("请输入 PaseoTerm 令牌"));
      return;
    }
    setError("");
    setPending(true);
    let succeeded = false;
    try {
      const response = await fetch("/api/session", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (!response.ok) {
        setError(response.status === 401 ? t("令牌无效，请重试") : t("登录失败（HTTP {{status}}）", { status: response.status }));
        return;
      }
      succeeded = true;
      form.reset();
      const params = new URLSearchParams(window.location.search);
      const dommapHost = params.get("dommap_host");
      if (dommapHost) {
        const ticket = new URLSearchParams({ host: dommapHost, next: params.get("dommap_next") || "/" });
        window.location.assign(`/api/dommap/ticket?${ticket}`);
        return;
      }
      onSignedIn();
    } catch {
      setError(t("无法连接到登录接口，请重试"));
    } finally {
      if (!succeeded) setPending(false);
    }
  }

  return (
    <form onSubmit={signIn}>
      <Flexbox gap={8}>
        <Flexbox horizontal align="center" gap={4}>
          <label htmlFor={inputId} style={{ fontSize: 13, fontWeight: 500 }}>{t("PaseoTerm 令牌")}</label>
          <HelpTip label={t("PaseoTerm 令牌")} text={t("输入现有 PaseoTerm 令牌以访问控制台。")} />
        </Flexbox>
        <InputPassword id={inputId} name="token" autoComplete="off" placeholder={t("PaseoTerm 令牌")} required disabled={pending} />
        {error && <Alert type="error" title={error} showIcon />}
        <Button variant="primary" htmlType="submit" block loading={pending} disabled={pending}>
          {pending ? t("正在登录…") : t("登录")}
        </Button>
      </Flexbox>
    </form>
  );
}

export function PeerPanel({ state, refresh }: ReturnType<typeof usePeers>) {
  const { t } = useTranslation();
  const { collapsed } = useConsoleShell();
  const headingId = useId();
  const [page, setPage] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => setRefreshing(false), [state]);
  const online = state.status === "ready" ? state.peers.filter((peer) => peer.online).length : null;
  // 抽屉设备列表只显示在线设备（用户 2026-12-03 定规）；离线设备在「设备」页管理
  const listed = state.status === "ready" ? state.peers.filter((peer) => peer.online) : [];
  const currentPage = state.status === "ready" ? Math.min(page, Math.max(0, Math.ceil(listed.length / 30) - 1)) : 0;

  if (collapsed) {
    const status = online === null ? t("设备") : online ? t("{{count}} 台在线", { count: online }) : t("暂无在线设备。");
    return (
      <section aria-label={t("设备")}>
        <Flexbox gap={2} align="center" style={{ minWidth: 0, paddingInline: 2 }}>
          <span title={status} aria-label={status} role="img" style={{ position: "relative", display: "inline-flex", alignItems: "center", justifyContent: "center", width: 30, height: 30, borderRadius: 8, flexShrink: 0, background: "var(--lobe-color-fill-secondary, rgba(127,127,127,0.10))" }}>
            <Monitor size={16} style={{ opacity: 0.65 }} aria-hidden="true" />
            {online !== null && <PeerOnlineDot online={online > 0} label={status} style={{ position: "absolute", insetInlineEnd: 4, insetBlockEnd: 4, boxShadow: "0 0 0 2px var(--lobe-color-bg-container)" }} />}
          </span>
          {(state.status === "ready" || state.status === "error") && (
            <ActionIcon icon={RotateCw} title={t("刷新设备列表")} aria-label={t("刷新设备列表")} size="small" loading={refreshing} onClick={() => { setRefreshing(true); refresh(); }} />
          )}
        </Flexbox>
      </section>
    );
  }

  return (
    <section aria-labelledby={headingId}>
      <Flexbox gap={8} paddingInline={10}>
        <Flexbox horizontal align="center" gap={8}>
          <Text id={headingId} as="h2" fontSize={14} strong style={{ margin: 0 }}>{t("设备")}</Text>
          {online !== null && <Text type="secondary" fontSize={12}>{t("{{count}} 台在线", { count: online })}</Text>}
          {(state.status === "ready" || state.status === "error") && (
            <ActionIcon icon={RotateCw} title={t("刷新设备列表")} aria-label={t("刷新设备列表")} size="small" loading={refreshing} onClick={() => { setRefreshing(true); refresh(); }} style={{ marginInlineStart: "auto" }} />
          )}
        </Flexbox>
        {state.status === "loading" && (
          <Flexbox gap={8} role="status">
            <span className="mesh-visually-hidden">{t("正在加载设备")}</span>
            <Skeleton width="100%" height={36} />
            <Skeleton width="100%" height={36} />
          </Flexbox>
        )}
        {state.status === "unauthorized" && <Flexbox><Text type="secondary">{t("登录后查看设备")}</Text></Flexbox>}
        {state.status === "error" && <Alert type="error" title={state.message} showIcon />}
        {state.status === "ready" && state.warning && <Alert type="warning" title={state.warning} showIcon />}
        {state.status === "ready" && (listed.length ? (
          <>
            <Flexbox as="ul" gap={2} style={{ margin: 0, padding: 0, listStyle: "none" }}>
              {listed.slice(currentPage * 30, (currentPage + 1) * 30).map((peer) => (
                <Flexbox as="li" horizontal key={peer.serverId} align="center" gap={8} paddingBlock={3} paddingInline={6} className="mesh-hover-row" style={{ borderRadius: 8 }}>
                  <Monitor size={15} style={{ flexShrink: 0, opacity: 0.55 }} aria-hidden="true" />
                  <span title={`${peer.name} · @${peer.atName}`} style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 13 }}>
                    <span style={{ fontWeight: 500 }}>{peer.name}</span>
                    {peer.name !== peer.atName && <span style={{ color: "var(--lobe-color-text-secondary)", fontSize: 12 }}> @{peer.atName}</span>}
                  </span>
                  <PeerOnlineDot peer={peer} />
                </Flexbox>
              ))}
            </Flexbox>
            <Pager page={currentPage} count={listed.length} size={30} onPage={setPage} />
          </>
        ) : <Flexbox><Text type="secondary">{t("暂无在线设备。")}</Text></Flexbox>)}
      </Flexbox>
    </section>
  );
}
