import i18n, { i18nReady } from "@/lib/i18n";
type InstallPrompt = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

const SKIP_REGISTRATION = "meshPwaSkipRegistration";
const observers = new Set<() => void>();
let prompt: InstallPrompt | undefined;
let installed = window.matchMedia("(display-mode: standalone)").matches
  || (navigator as Navigator & { standalone?: boolean }).standalone === true;

function notify() {
  for (const update of observers) update();
}

export function initializePwa() {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    prompt = event as InstallPrompt;
    notify();
  });
  window.addEventListener("appinstalled", () => {
    installed = true;
    prompt = undefined;
    notify();
  });

  let skipped = false;
  try { skipped = sessionStorage.getItem(SKIP_REGISTRATION) === "1"; } catch {}
  if (import.meta.env.PROD && "serviceWorker" in navigator && !skipped) {
    void navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch(() => {});
  }
}

export function observeInstall(update: () => void) {
  observers.add(update);
  return () => { observers.delete(update); };
}

export function installStatus() {
  return installed ? "installed" : prompt ? "available" : "browser-menu";
}

export async function installPwa() {
  if (!prompt) return;
  const event = prompt;
  prompt = undefined;
  notify();
  await event.prompt();
  const { outcome } = await event.userChoice;
  if (outcome === "accepted") installed = true;
  notify();
}

export type PwaVersionKey = "此浏览器不支持" | "未注册" | "版本不可用";

const PWA_VERSION_KEYS = new Set<string>(["此浏览器不支持", "未注册", "版本不可用"]);

export function formatPwaVersion(value: string): string {
  return PWA_VERSION_KEYS.has(value) ? i18n.t(value) : value;
}

export async function pwaVersion() {
  await i18nReady;
  if (!("serviceWorker" in navigator)) return i18n.t("此浏览器不支持");
  let active: ServiceWorker | null | undefined;
  try {
    active = (await navigator.serviceWorker.getRegistration("/"))?.active;
  } catch {
    return i18n.t("版本不可用");
  }
  if (!active) return i18n.t("未注册");
  return new Promise<string>((resolve) => {
    const channel = new MessageChannel();
    const finish = (version: string) => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(version);
    };
    const timeout = setTimeout(() => finish(i18n.t("版本不可用")), 1000);
    channel.port1.onmessage = (event) => finish(String(event.data?.version || i18n.t("版本不可用")));
    active.postMessage({ type: "GET_VERSION" }, [channel.port2]);
  });
}

export async function clearPwa() {
  if ("serviceWorker" in navigator) {
    const registration = await navigator.serviceWorker.getRegistration("/");
    await registration?.unregister();
  }
  if ("caches" in window) {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith("mesh-shell-")).map((name) => caches.delete(name)));
  }
  try { sessionStorage.setItem(SKIP_REGISTRATION, "1"); } catch {}
  location.reload();
}
