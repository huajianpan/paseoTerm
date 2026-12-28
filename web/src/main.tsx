import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { motion } from "motion/react";
import { ConfigProvider } from "@lobehub/ui";
import { App } from "@/app";
import { MeshToastHost } from "@/components/toast-host";
import "@/lib/i18n";
import { initializePwa } from "@/lib/pwa";
import { preloadHintCatalog } from "@/lib/hint-catalog";
import "@/layers.css";
import "@/index.css";
// @lobehub/ui 的样式表含 @supports data-URI 探测规则，会被 Vite 的 CSS url 重写弄坏
// （url("data:…") 被截断成不闭合块，后面的规则整段失效），故一律以 ?url 原样拷贝、运行时按序挂 <link>。
import themeCss from "@lobehub/ui/theme.css?url";
import styleCss from "@lobehub/ui/style.css?url";
import consoleShellCss from "@lobehub/ui/css/dashboard/ConsoleShell.css?url";
import consoleNavCss from "@lobehub/ui/css/dashboard/ConsoleNav.css?url";
import authLayoutCss from "@lobehub/ui/css/dashboard/AuthLayout.css?url";
import chatItemCss from "@lobehub/ui/css/chat/ChatItem.css?url";
import tokenTagCss from "@lobehub/ui/css/chat/TokenTag.css?url";
import selectCss from "@lobehub/ui/css/Select.css?url";
import checkboxCss from "@lobehub/ui/css/Checkbox.css?url";
import switchCss from "@lobehub/ui/css/Switch.css?url";
import tabsCss from "@lobehub/ui/css/Tabs.css?url";
import modalCss from "@lobehub/ui/css/Modal.css?url";
import paginationCss from "@lobehub/ui/css/Pagination.css?url";
import dropdownMenuCss from "@lobehub/ui/css/DropdownMenu.css?url";
import contextMenuCss from "@lobehub/ui/css/ContextMenu.css?url";
import sortableListCss from "@lobehub/ui/css/SortableList.css?url";
import autoCompleteCss from "@lobehub/ui/css/AutoComplete.css?url";
import tooltipCss from "@lobehub/ui/css/Tooltip.css?url";
import toastCss from "@lobehub/ui/css/Toast.css?url";

const anchor = document.head.querySelector('style[data-vite-dev-id*="index.css"], link[rel="stylesheet"]')
  ?? document.head.querySelector("style");
const lobeLinks = document.createDocumentFragment();
for (const href of [themeCss, styleCss, consoleShellCss, consoleNavCss, authLayoutCss, chatItemCss, tokenTagCss, selectCss, checkboxCss, switchCss, tabsCss, modalCss, paginationCss, dropdownMenuCss, contextMenuCss, sortableListCss, autoCompleteCss, tooltipCss, toastCss]) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  lobeLinks.append(link);
}
if (anchor) document.head.insertBefore(lobeLinks, anchor);
else document.head.append(lobeLinks);

initializePwa();
window.addEventListener("load", () => preloadHintCatalog(), { once: true });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, "")}>
      <ConfigProvider motion={motion}>
        <App />
        <MeshToastHost />
      </ConfigProvider>
    </BrowserRouter>
  </StrictMode>,
);
