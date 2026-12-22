export type ReplyOption = { label: string; content: string };
export function normalizeChatOptions(value: unknown): ReplyOption[];
