import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { de } from "@/lib/locales/de";
import { en } from "@/lib/locales/en";
import { fr } from "@/lib/locales/fr";
import { ja } from "@/lib/locales/ja";
import { ko } from "@/lib/locales/ko";
import { ru } from "@/lib/locales/ru";
import { zhTW } from "@/lib/locales/zh-tw";

// i18n（用户 2026-12-03 要求，2026-12-07 增日/韩/法/德/俄）：以中文原文为 key，
// zh-CN 直接用 key 显示，其余语言查 locales/*.ts 词典；
// 缺词时回退显示中文原文，不会露出 key 路径。
export const LANG_KEY = "paseoterm.lang";
export type Lang = "zh-CN" | "zh-TW" | "en-US" | "ja-JP" | "ko-KR" | "fr-FR" | "de-DE" | "ru-RU";

export const LANGUAGES: { value: Lang; label: string; short: string }[] = [
  { value: "zh-CN", label: "简体中文", short: "简体" },
  { value: "zh-TW", label: "繁體中文", short: "繁體" },
  { value: "en-US", label: "English", short: "EN" },
  { value: "ja-JP", label: "日本語", short: "日本語" },
  { value: "ko-KR", label: "한국어", short: "한국어" },
  { value: "fr-FR", label: "Français", short: "FR" },
  { value: "de-DE", label: "Deutsch", short: "DE" },
  { value: "ru-RU", label: "Русский", short: "RU" },
];

export function savedLang(): Lang {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    return LANGUAGES.some((lang) => lang.value === saved) ? saved as Lang : "zh-CN";
  } catch { return "zh-CN"; }
}

void i18n.use(initReactI18next).init({
  lng: savedLang(),
  fallbackLng: "zh-CN",
  resources: {
    "zh-CN": { translation: {} },
    "zh-TW": { translation: zhTW },
    "en-US": { translation: en },
    "ja-JP": { translation: ja },
    "ko-KR": { translation: ko },
    "fr-FR": { translation: fr },
    "de-DE": { translation: de },
    "ru-RU": { translation: ru },
  },
  interpolation: { escapeValue: false },
  returnNull: false,
});

export function setLang(lang: Lang) {
  try { localStorage.setItem(LANG_KEY, lang); } catch {}
  document.documentElement.lang = lang;
  void i18n.changeLanguage(lang);
}

document.documentElement.lang = savedLang();

export default i18n;
