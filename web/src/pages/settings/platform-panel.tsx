import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Block, Button, Flexbox, Text } from "@lobehub/ui";
import { ConfirmAction, HelpTip } from "@/components/form-tools";
import { Feedback } from "@/components/page-tools";
import { useAction } from "@/hooks/use-resource";
import { request } from "@/lib/api";
import { uiMessage } from "@/lib/message";
import { clearPwa, installPwa, installStatus, observeInstall, pwaVersion } from "@/lib/pwa";

export function PlatformPanel() {
  const { t } = useTranslation();
  const status = useSyncExternalStore(observeInstall, installStatus);
  const result = useAction();
  const [version, setVersion] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    let mounted = true;
    function update() {
      void pwaVersion().then((value) => { if (mounted) setVersion(value); })
        .catch(() => { if (mounted) setVersion("unavailable"); });
    }
    const workers = navigator.serviceWorker;
    workers?.addEventListener("controllerchange", update);
    update();
    return () => { mounted = false; workers?.removeEventListener("controllerchange", update); };
  }, []);

  async function copySkill() {
    if (!navigator.clipboard?.writeText) throw new Error(t("当前浏览器环境不支持剪贴板写入"));
    const response = await request("/api/skills/mesh-platform/install");
    const text = await response.text();
    const credentialLike = /\bBearer\s+[A-Za-z0-9._~-]{16,}|\bsk-[A-Za-z0-9_-]{16,}\b|\bMESH_TOKEN\s*[:=]\s*["']?[A-Za-z0-9_-]{24,}/i;
    if (!text.trim() || credentialLike.test(text)) throw new Error(t("技能正文为空或包含疑似凭据，未复制。"));
    await navigator.clipboard.writeText(text);
  }

  return (
    <Flexbox gap={12}>
      <Block variant="outlined" padding={16}>
        <Flexbox gap={8}>
          <Flexbox horizontal align="center" gap={6}>
            <Text as="h2" fontSize={16} strong style={{ margin: 0 }}>{t("PWA 与离线缓存")}</Text>
            <HelpTip label={t("PWA 与离线缓存")} help={t("离线缓存提供应用界面和静态资源。设备、文件传输和终端仍需联网。")} />
          </Flexbox>
          <Text type="secondary" fontSize={14}>Service Worker · {version === "" ? t("检查中") : version === "unavailable" ? t("状态不可用") : version}</Text>
          <Text type="secondary" fontSize={14}>{status === "installed" ? t("此应用已安装。") : status === "browser-menu" ? t("可从浏览器菜单安装应用或添加到主屏幕。") : t("浏览器将确认安装。")}</Text>
          <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
            <Button htmlType="button" variant="secondary" disabled={status !== "available" || result.busy} onClick={() => void result.perform(installPwa)}>{t("安装为应用")}</Button>
            <Button htmlType="button" variant="outline" onClick={() => setConfirmClear(true)}>{t("清除缓存并注销 Service Worker")}</Button>
          </Flexbox>
        </Flexbox>
      </Block>
      <Block variant="outlined" padding={16}>
        <Flexbox gap={8}>
          <Flexbox horizontal align="center" gap={6}>
            <Text as="h2" fontSize={16} strong style={{ margin: 0 }}>{t("平台工具")}</Text>
            <HelpTip label={t("平台工具")} help={t("把平台技能安装话术发给外部 Agent，它即可按规程接入本平台。")} />
          </Flexbox>
          <Flexbox horizontal gap={8} style={{ flexWrap: "wrap" }}>
            <Button htmlType="button" variant="outline" disabled={result.busy} onClick={() => void result.perform(copySkill, uiMessage("完整安装话术已复制，请发送给外部 Agent"))}>{t("复制平台技能安装话术")}</Button>
          </Flexbox>
        </Flexbox>
      </Block>
      <Feedback error={result.error} message={result.message} />
      {confirmClear && <ConfirmAction title={t("清除离线缓存")} description={t("清除 PaseoTerm 的离线壳缓存，注销 Service Worker 并重新加载当前页面。")}
        label={t("清除并重新加载")} action={clearPwa} onClose={() => setConfirmClear(false)} />}
    </Flexbox>
  );
}
