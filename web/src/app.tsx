import { ConfirmAction } from "@/components/form-tools";
import { Component, lazy, memo, Suspense, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Activity, Check, Folder, History, Languages, LogOut, MessageSquare, MonitorSmartphone, Moon, Plug,
  Settings, SquareTerminal, Sun, Terminal,
} from "lucide-react";
import { Link, Navigate, Route, Routes, matchPath, useLocation, useNavigate, type Location } from "react-router-dom";
import { useCompactScreen } from "@/hooks/use-compact";
import {
  ActionIcon, Alert, Block, Button, ContextMenuHost, DropdownMenu, Flexbox, ModalHost, Tag, Text, closeContextMenu, setLobeTheme,
} from "@lobehub/ui";
import { AuthLayout, ConsoleBrand, ConsoleNav, ConsoleShell, useConsoleShell } from "@lobehub/ui/dashboard";
import { PeerPanel, SessionForm } from "@/components/peer-panel";
import { Feedback } from "@/components/page-tools";
import { usePeers, type Peer, type Role } from "@/hooks/use-peers";
import { useMesh, type Mesh } from "@/hooks/use-mesh";
import { PageActiveContext } from "@/hooks/use-page-active";
import { errorMessage, request, SESSION_EXPIRED } from "@/lib/api";
import { LANGUAGES, setLang, type Lang } from "@/lib/i18n";

const ChatPage = lazy(() => import("@/pages/chat-page").then((module) => ({ default: module.ChatPage })));
const DevicesPage = lazy(() => import("@/pages/devices-page"));
const SettingsPage = lazy(() => import("@/pages/settings-page"));
const RunsPage = lazy(() => import("@/pages/runs-page"));
const ServicesPage = lazy(() => import("@/pages/services-page"));
const FilesPage = lazy(() => import("@/pages/files-page"));
const TerminalPage = lazy(() => import("@/pages/terminal-page"));
const MonitorPage = lazy(() => import("@/pages/monitor-page"));

const pages = [
  { path: "chat", label: "聊天", icon: MessageSquare, fill: true, component: ChatPage },
  { path: "files", label: "文件", icon: Folder, fill: true, component: FilesPage },
  { path: "terminal", label: "终端", icon: Terminal, fill: true, component: TerminalPage },
  { path: "devices", label: "设备", icon: MonitorSmartphone, fill: false, component: DevicesPage },
  { path: "services", label: "服务", icon: Plug, fill: false, component: ServicesPage },
  { path: "monitor", label: "监控", icon: Activity, fill: false, component: MonitorPage },
  { path: "runs", label: "运行", icon: History, fill: false, component: RunsPage },
  { path: "settings", label: "设置", icon: Settings, fill: false, component: SettingsPage },
] as const;

type PagePath = (typeof pages)[number]["path"];
type PageInputs = { mesh: Mesh; peers: Peer[]; roles: Role[]; refreshPeers: () => void; refresh: () => void };
type KeptPageProps = {
  path: PagePath;
  component: ComponentType<PageInputs>;
  location: Location;
  active: boolean;
  inputs: PageInputs;
};

function PageErrorFallback({ error, onReset }: { error: Error; onReset: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="mesh-page-pad">
      <Block variant="outlined" padding={24}>
        <Flexbox gap={12}>
          <Text as="h2" fontSize={18} strong style={{ margin: 0 }}>{t("页面加载出错")}</Text>
          <Text type="secondary" fontSize={13}>{errorMessage(error)}</Text>
          <div>
            <Button htmlType="button" variant="primary" onClick={onReset}>{t("重新加载页面")}</Button>
          </div>
        </Flexbox>
      </Block>
    </div>
  );
}

class PageErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return <PageErrorFallback error={this.state.error} onReset={() => this.setState({ error: null })} />;
    }
    return this.props.children;
  }
}

const KeptPage = memo(function KeptPage({ path, component: Page, location, active, inputs }: KeptPageProps) {
  const { t } = useTranslation();
  return (
    <PageActiveContext.Provider value={active}>
      <div className="mesh-kept-page" data-page={path} hidden={!active}>
        <PageErrorBoundary>
          <Suspense fallback={<div className="mesh-page-pad"><Text type="secondary" role="status">{t("正在打开页面…")}</Text></div>}>
            <Routes location={location}>
              <Route path={path} element={<Page {...inputs} />} />
            </Routes>
          </Suspense>
        </PageErrorBoundary>
      </div>
    </PageActiveContext.Provider>
  );
}, (before, after) => before.location === after.location && before.active === after.active && (
  after.active ? before.inputs === after.inputs : after.path !== "terminal" || before.inputs.mesh === after.inputs.mesh
));

function LangToggle() {
  const { i18n, t } = useTranslation();
  const current = (i18n.resolvedLanguage ?? i18n.language) as Lang;
  const active = LANGUAGES.find((lang) => lang.value === current) ?? LANGUAGES[0];
  return (
    <DropdownMenu
      placement="bottomRight"
      items={LANGUAGES.map((lang) => ({
        key: lang.value,
        label: lang.label,
        icon: lang.value === current ? <Check size={14} /> : <span style={{ width: 14 }} />,
        onClick: () => { void setLang(lang.value); },
      }))}
    >
      <Button variant="ghost" size="small" icon={<Languages size={15} />} title={t("切换语言")} aria-label={t("切换语言")}
        style={{ minWidth: 52 }}>
        {active.short}
      </Button>
    </DropdownMenu>
  );
}

function ThemeToggle() {
  const { t } = useTranslation();
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === "dark");
  const label = dark ? t("切换到浅色主题") : t("切换到深色主题");

  function toggleTheme() {
    const nextDark = !dark;
    setLobeTheme({ appearance: nextDark ? "dark" : "light" });
    document.documentElement.classList.toggle("dark", nextDark);
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.setAttribute("content", nextDark ? "#09090b" : "#ffffff");
    setDark(nextDark);
    try {
      localStorage.setItem("paseoterm-v2-theme", nextDark ? "dark" : "light");
    } catch {}
  }

  return <ActionIcon icon={dark ? Sun : Moon} title={label} aria-label={label} onClick={toggleTheme} />;
}

function UnknownPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <div className="mesh-page-pad">
      <Block variant="outlined" padding={24}>
        <Flexbox gap={12}>
          <Text as="h1" fontSize={20} strong style={{ margin: 0 }}>{t("页面不存在")}</Text>
          <div><Button htmlType="button" variant="outline" onClick={() => navigate("/chat")}>{t("返回聊天")}</Button></div>
        </Flexbox>
      </Block>
    </div>
  );
}

function SidebarFooter({ switching, onSwitch }: { switching: boolean; onSwitch: () => void }) {
  const { t } = useTranslation();
  const { collapsed } = useConsoleShell();
  if (collapsed) return (
    <Flexbox gap={6} align="center">
      <ActionIcon icon={LogOut} title={t("退出登录")} aria-label={t("退出登录")} loading={switching} onClick={onSwitch} />
    </Flexbox>
  );
  return (
    <Flexbox gap={4}>
      <Button htmlType="button" variant="ghost" block icon={<LogOut size={16} />} loading={switching} onClick={onSwitch}>
        {t("退出登录")}
      </Button>
    </Flexbox>
  );
}

export function App() {
  const { t } = useTranslation();
  const peers = usePeers();
  const state = peers.state;
  const mesh = useMesh(state.status === "ready", peers.refresh);
  const location = useLocation();
  const { pathname } = location;
  const activePage = pages.find(({ path }) => matchPath(`/${path}`, pathname));
  const [pageLocations, setPageLocations] = useState<Partial<Record<PagePath, Location>>>({});
  if (state.status === "ready" && activePage && pageLocations[activePage.path] !== location) {
    setPageLocations({ ...pageLocations, [activePage.path]: location });
  } else if ((state.status === "unauthorized" || state.status === "error") && Object.keys(pageLocations).length) {
    setPageLocations({});
  }
  const pageInputs = useMemo<PageInputs>(() => ({
    mesh,
    peers: state.status === "ready" ? state.peers : [],
    roles: state.status === "ready" ? state.roles : [],
    refreshPeers: peers.refresh,
    refresh: peers.refresh,
  }), [mesh, peers.refresh, state]);
  const compact = useCompactScreen();
  const [switching, setSwitching] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [sessionError, setSessionError] = useState("");
  const dommapRedirected = useRef(false);
  const initialDommap = useRef<{ host: string; next: string } | null | undefined>(undefined);
  if (initialDommap.current === undefined) {
    const params = new URLSearchParams(window.location.search);
    const host = params.get("dommap_host");
    initialDommap.current = host ? { host, next: params.get("dommap_next") || "/" } : null;
  }

  useEffect(() => closeContextMenu(), [pathname]);
  useEffect(() => {
    if (state.status === "ready" || state.status === "unauthorized") setSessionError("");
  }, [state.status]);
  useEffect(() => {
    if (state.status !== "ready" || dommapRedirected.current) return;
    const params = new URLSearchParams(window.location.search);
    const liveHost = params.get("dommap_host");
    const target = liveHost
      ? { host: liveHost, next: params.get("dommap_next") || "/" }
      : initialDommap.current;
    if (!target) return;
    dommapRedirected.current = true;
    const ticket = new URLSearchParams({ host: target.host, next: target.next });
    window.location.assign(`/api/dommap/ticket?${ticket}`);
  }, [state.status]);
  const connection = { idle: t("未连接"), connecting: t("连接中"), connected: t("已连接"), reconnecting: t("断线重连中") }[mesh.status];

  async function switchToken() {
    setSwitching(true);
    setSessionError("");
    try {
      await request("/api/session", { method: "DELETE" });
      window.dispatchEvent(new Event(SESSION_EXPIRED));
    } catch (failure) {
      setSessionError(errorMessage(failure));
      throw failure;
    } finally {
      setSwitching(false);
    }
  }

  const brand = (
    <ConsoleBrand
      title="PaseoTerm"
      logo={(
        <Block variant="filled" align="center" justify="center" width={32} height={32} style={{ borderRadius: 8, flexShrink: 0 }}>
          <SquareTerminal size={18} aria-hidden="true" />
        </Block>
      )}
      renderLink={(props) => <Link to="/chat" {...props} />}
    />
  );

  const navigation = (
    <Flexbox gap={10} style={{ height: "100%" }}>
      <div style={{ flexShrink: 0 }}>
        <ConsoleNav
          pathname={activePage ? `/${activePage.path}` : pathname}
          items={pages.map(({ path, label, icon }) => ({ href: `/${path}`, label: t(label), icon }))}
          renderLink={(props) => {
            const { href, external, ...rest } = props;
            if (external) return <a href={href} target="_blank" rel="noopener noreferrer" {...rest} />;
            const saved = pageLocations[href.slice(1) as PagePath];
            return <Link to={saved ? { pathname: href, search: saved.search, hash: saved.hash } : href} {...rest} />;
          }}
        />
      </div>
      <div style={{ marginTop: "auto", minHeight: 0 }}>
        <PeerPanel {...peers} />
      </div>
    </Flexbox>
  );

  const tools = (
    <Flexbox horizontal align="center" gap={8}>
      <Tag color={mesh.status === "connected" ? "green" : "default"} role="status">{connection}</Tag>
      {compact && state.status === "ready" && (
        <ActionIcon icon={LogOut} title={t("退出登录")} aria-label={t("退出登录")} loading={switching} onClick={() => setConfirmLogout(true)} />
      )}
      <LangToggle />
      <ThemeToggle />
    </Flexbox>
  );

  const footer = state.status === "ready" ? <SidebarFooter switching={switching} onSwitch={() => setConfirmLogout(true)} /> : undefined;
  const fillMain = activePage?.fill;

  let content: React.ReactNode;
  if (state.status === "unauthorized") {
    content = (
      <AuthLayout
        brand={brand}
        description={t("多设备统一控制台")}
        alert={sessionError ? <Alert type="error" title={sessionError} showIcon /> : undefined}
      >
        <Flexbox gap={16}>
          <Flexbox horizontal align="center" justify="space-between">
            <Text as="h1" fontSize={22} strong style={{ margin: 0 }}>{t("登录 PaseoTerm")}</Text>
            <Flexbox horizontal align="center" gap={8}>
              <LangToggle />
              <ThemeToggle />
            </Flexbox>
          </Flexbox>
          <SessionForm onSignedIn={peers.refresh} />
        </Flexbox>
      </AuthLayout>
    );
  } else if (state.status === "error") {
    content = (
      <ConsoleShell brand={brand} tools={tools} navigation={navigation}>
        <Flexbox gap={12} padding={24}>
          <Feedback inline error={state.message} />
          <div><Button htmlType="button" variant="primary" onClick={peers.refresh}>{t("重试")}</Button></div>
        </Flexbox>
      </ConsoleShell>
    );
  } else {
    content = (
      <ConsoleShell
        brand={brand}
        tools={tools}
        navigation={navigation}
        footer={footer}
        storageKey="paseoterm-shell"
        loading={state.status === "loading"}
      >
        <div style={{ width: "100%", minWidth: 0, padding: 0, boxSizing: "border-box", ...(fillMain ? { height: "100%", display: "flex", flexDirection: "column" as const } : {}) }}>
          <Flexbox gap={activePage?.path === "chat" && compact ? 6 : 12} style={fillMain ? { flex: 1, minHeight: 0 } : undefined}>
            <Feedback inline error={sessionError} onClose={() => setSessionError("")} />
            {pages.map(({ path, component }) => {
              const saved = pageLocations[path];
              return saved && <KeptPage key={path} path={path} component={component} location={saved} active={activePage?.path === path} inputs={pageInputs} />;
            })}
            {state.status === "ready" && !activePage && (
              <Routes>
                <Route index element={<Navigate to={location.search ? `/chat${location.search}` : "/chat"} replace />} />
                <Route path="*" element={<UnknownPage />} />
              </Routes>
            )}
          </Flexbox>
        </div>
      </ConsoleShell>
    );
  }

  return (
    <>
      {content}
      <ModalHost />
      {confirmLogout && <ConfirmAction title={t("退出登录")} danger={false} label={t("退出登录")}
        description={t("确定要退出登录吗？退出后需要重新输入令牌。")}
        onClose={() => setConfirmLogout(false)} action={async () => { await switchToken(); }} />}
      <ContextMenuHost />
    </>
  );
}
