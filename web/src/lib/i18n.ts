import i18n from "i18next";
import { initReactI18next } from "react-i18next";

// i18n（用户 2026-12-03 要求，2026-12-07 增日/韩/法/德/俄）：以中文原文为 key，
// zh-CN 直接用 key 显示，其余语言按需懒加载 locales/*.ts 词典；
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

const LOADERS: Record<Exclude<Lang, "zh-CN">, () => Promise<Record<string, string>>> = {
  "zh-TW": () => import("@/lib/locales/zh-tw").then((module) => module.zhTW),
  "en-US": () => import("@/lib/locales/en").then((module) => module.en),
  "ja-JP": () => import("@/lib/locales/ja").then((module) => module.ja),
  "ko-KR": () => import("@/lib/locales/ko").then((module) => module.ko),
  "fr-FR": () => import("@/lib/locales/fr").then((module) => module.fr),
  "de-DE": () => import("@/lib/locales/de").then((module) => module.de),
  "ru-RU": () => import("@/lib/locales/ru").then((module) => module.ru),
};

const loaded = new Set<Lang>(["zh-CN"]);
const inflight = new Map<Lang, Promise<void>>();

export function savedLang(): Lang {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    return LANGUAGES.some((lang) => lang.value === saved) ? saved as Lang : "zh-CN";
  } catch { return "zh-CN"; }
}

const initialLang = savedLang();
let targetLang: Lang = initialLang;

void i18n.use(initReactI18next).init({
  lng: initialLang,
  fallbackLng: "zh-CN",
  resources: {
    "zh-CN": { translation: {} },
  },
  interpolation: { escapeValue: false },
  returnNull: false,
});

export function ensureLang(lang: Lang): Promise<void> {
  if (lang === "zh-CN" || loaded.has(lang)) return Promise.resolve();
  const pending = inflight.get(lang);
  if (pending) return pending;
  const task = LOADERS[lang]()
    .then((dict) => {
      i18n.addResourceBundle(lang, "translation", dict, true, true);
      loaded.add(lang);
    })
    .finally(() => {
      inflight.delete(lang);
    });
  inflight.set(lang, task);
  return task;
}

export const i18nReady: Promise<void> = initialLang === "zh-CN"
  ? Promise.resolve()
  : ensureLang(initialLang)
      .then(() => {
        if (targetLang === initialLang) return i18n.changeLanguage(initialLang).then(() => undefined);
      })
      .catch(() => {});

export async function setLang(lang: Lang) {
  targetLang = lang;
  try { localStorage.setItem(LANG_KEY, lang); } catch {}
  document.documentElement.lang = lang;
  try {
    await ensureLang(lang);
  } catch {
    return;
  }
  if (targetLang === lang) {
    await i18n.changeLanguage(lang);
  }
}

document.documentElement.lang = initialLang;

export default i18n;
