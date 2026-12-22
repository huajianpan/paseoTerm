/// <reference types="vite/client" />

declare module "*cron-rules.js" {
  export const CRON_VARIABLES: Record<"common" | "command" | "agent", [string, string, unknown][]>;
  export function parseCron(expression: string): unknown;
  export function cronBuilder(parsed: unknown): { frequency: string; every?: number; minute?: number; time?: string; date?: number; weekdays?: number[] } | null;
}
