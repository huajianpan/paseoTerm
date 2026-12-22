export type FilePreviewKind = "image" | "svg" | "pdf" | "text" | "binary";
export function inferFileMime(name: string): string;
export function normalizeFileMime(value: unknown): string;
export function classifyFile(name: string, mime?: string, hasText?: boolean): { kind: FilePreviewKind; mime: string };
