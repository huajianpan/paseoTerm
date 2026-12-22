import type { TFunction } from "i18next";

export type UiMessageValue = string | number | boolean | undefined | UiMessage;
export type UiMessageParams = Record<string, UiMessageValue>;
export type UiMessage = string | { key: string; params?: UiMessageParams };

export function uiMessage(key: string, params?: UiMessageParams): UiMessage {
  return { key, params };
}

export function renderUiMessage(message: UiMessage | undefined, t: TFunction): string {
  if (!message) return "";
  if (typeof message === "string") return message;
  const params = message.params && Object.fromEntries(Object.entries(message.params).map(([name, value]) => [
    name,
    typeof value === "object" ? renderUiMessage(value, t) : value,
  ]));
  return (params ? t(message.key, params as never) : t(message.key)) as string;
}
