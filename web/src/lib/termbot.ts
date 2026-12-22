export type TerminalOutputRequest = CustomEvent<{ sid: string; output?: string }>;

export function readTerminalOutput(sid: string) {
  const event: TerminalOutputRequest = new CustomEvent("mesh-term-read-output", { detail: { sid } });
  window.dispatchEvent(event);
  return event.detail.output || "";
}

export function focusTerminalSession(sid: string) {
  window.dispatchEvent(new CustomEvent("mesh-term-focus", { detail: sid }));
}

export function waitForTerminalOutput(sid: string) {
  return new Promise<void>((resolve) => {
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(fallbackTimer);
      clearTimeout(maximumTimer);
      if (idleTimer) clearTimeout(idleTimer);
      window.removeEventListener("mesh-term-output", onOutput);
      resolve();
    };
    const onOutput = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== sid) return;
      clearTimeout(fallbackTimer);
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(finish, 650);
    };
    const fallbackTimer = setTimeout(finish, 1400);
    const maximumTimer = setTimeout(finish, 5000);
    window.addEventListener("mesh-term-output", onOutput);
  });
}
