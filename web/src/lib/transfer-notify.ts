/* 传输桌面通知：本机偏好（localStorage），默认开。
   浏览器授权只引导一次（asked 标记），拒绝/忽略后不反复打扰；
   设置里可开关，抽屉里也可开关/补授权。 */
const PREF_KEY = "paseoterm.transferNotify";
const ASKED_KEY = "paseoterm.transferNotifyAsked";

export function transferNotifyEnabled(): boolean {
  try { return localStorage.getItem(PREF_KEY) !== "off"; } catch { return true; }
}
export function setTransferNotifyEnabled(enabled: boolean) {
  try { localStorage.setItem(PREF_KEY, enabled ? "on" : "off"); } catch {}
}
export function transferNotifyPermission(): NotificationPermission | "unsupported" {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}
/* 首次传输时引导授权一次；已问过/已决定/开关关闭则不再弹。 */
export function maybeAskTransferNotify(): Promise<NotificationPermission | "unsupported"> {
  if (!transferNotifyEnabled() || transferNotifyPermission() !== "default") return Promise.resolve(transferNotifyPermission());
  try {
    if (localStorage.getItem(ASKED_KEY)) return Promise.resolve(transferNotifyPermission());
    localStorage.setItem(ASKED_KEY, "1");
  } catch { return Promise.resolve(transferNotifyPermission()); }
  return Notification.requestPermission().catch(() => transferNotifyPermission());
}
export function requestTransferNotify() {
  if (transferNotifyPermission() !== "default") return Promise.resolve(transferNotifyPermission());
  try { localStorage.setItem(ASKED_KEY, "1"); } catch {}
  return Notification.requestPermission().catch(() => transferNotifyPermission());
}
export function notifyTransfer(title: string, body: string) {
  if (!transferNotifyEnabled() || transferNotifyPermission() !== "granted") return;
  try {
    const notification = new Notification(title, { body, tag: `paseoterm-transfer-${Date.now()}` });
    notification.onclick = () => { window.focus(); notification.close(); };
  } catch {}
}
