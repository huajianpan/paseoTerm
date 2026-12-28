import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type MeshFrame = { type: string; [field: string]: unknown };
type Listener = (frame: MeshFrame) => void;
type Connection = "idle" | "connecting" | "connected" | "reconnecting";

export function useMesh(enabled: boolean, refreshPeers: () => void) {
  const current = useRef<WebSocket | null>(null);
  const listeners = useRef(new Set<Listener>());
  const waiters = useRef(new Set<(ready: boolean) => void>());
  const kickRef = useRef<(() => void) | null>(null);
  const [status, setStatus] = useState<Connection>("idle");
  const [generation, setGeneration] = useState(0);
  const [healthy, setHealthy] = useState(false);

  const subscribe = useCallback((listener: Listener) => {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }, []);

  const send = useCallback((frame: MeshFrame) => {
    const socket = current.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }, []);

  // 操作发起时调用：已连接立即返回；未连接立刻触发重连（不等退避）并等到连上或超时
  const waitReady = useCallback((timeoutMs = 20000) => {
    if (current.current?.readyState === WebSocket.OPEN) return Promise.resolve(true);
    kickRef.current?.();
    return new Promise<boolean>((resolve) => {
      const waiter = (ready: boolean) => { clearTimeout(timer); waiters.current.delete(waiter); resolve(ready); };
      const timer = setTimeout(() => waiter(current.current?.readyState === WebSocket.OPEN), timeoutMs);
      waiters.current.add(waiter);
    });
  }, []);

  useEffect(() => {
    setHealthy(false);
    if (!enabled) {
      setStatus("idle");
      return;
    }

    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let peerTimer: ReturnType<typeof setTimeout> | undefined;
    let pongTimer: ReturnType<typeof setTimeout> | undefined;
    let backoff = 1000;
    let consecutiveFailures = 0;
    setStatus("connecting");

    function refreshVisiblePeers() {
      if (!document.hidden) refreshPeers();
    }

    function detachAndClose(socket: WebSocket | null) {
      if (!socket) return;
      socket.onopen = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.onmessage = null;
      try { socket.close(); } catch {}
    }

    function ping() {
      clearTimeout(pongTimer);
      const socket = current.current;
      if (document.hidden || !socket || socket.readyState !== WebSocket.OPEN) return;
      if (!send({ type: "ping" })) {
        socket.close();
        return;
      }
      pongTimer = setTimeout(() => {
        if (stopped || document.hidden || current.current !== socket) return;
        setHealthy(false);
        socket.close();
      }, 8000);
    }

    function onVisibilityChange() {
      if (document.hidden) return;
      kickRef.current?.();
      ping();
      refreshVisiblePeers();
    }

    function onOnline() {
      kickRef.current?.();
      refreshVisiblePeers();
    }

    function retry() {
      if (stopped) return;
      clearTimeout(timer);
      clearTimeout(pongTimer);
      setHealthy(false);
      setStatus("reconnecting");
      timer = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 15000);
    }

    kickRef.current = () => {
      if (stopped) return;
      const socket = current.current;
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
      clearTimeout(timer);
      backoff = 1000;
      connect();
    };

    function connect() {
      if (stopped) return;
      clearTimeout(timer);
      clearTimeout(pongTimer);
      const previous = current.current;
      current.current = null;
      detachAndClose(previous);

      let socket: WebSocket;
      try {
        const url = new URL("/ws", location.href);
        url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        socket = new WebSocket(url.href);
      } catch {
        consecutiveFailures += 1;
        if (consecutiveFailures >= 3) {
          consecutiveFailures = 0;
          refreshVisiblePeers();
        }
        retry();
        return;
      }
      current.current = socket;
      let opened = false;

      socket.onopen = () => {
        if (stopped || current.current !== socket) return;
        opened = true;
        backoff = 1000;
        consecutiveFailures = 0;
        setStatus("connected");
        setGeneration((previousGen) => previousGen + 1);
        for (const waiter of [...waiters.current]) waiter(true);
        refreshVisiblePeers();
        ping();
      };
      socket.onclose = () => {
        if (stopped || current.current !== socket) return;
        current.current = null;
        if (!opened) {
          consecutiveFailures += 1;
          if (consecutiveFailures >= 3) {
            consecutiveFailures = 0;
            refreshVisiblePeers();
          }
        }
        retry();
      };
      socket.onerror = () => {
        if (stopped || current.current !== socket) return;
        socket.close();
      };
      socket.onmessage = (event) => {
        if (stopped || current.current !== socket || typeof event.data !== "string") return;
        let frame: MeshFrame;
        try { frame = JSON.parse(event.data); } catch { return; }
        if (typeof frame?.type !== "string") return;
        if (frame.type === "pong") {
          clearTimeout(pongTimer);
          setHealthy(true);
          return;
        }
        if (!document.hidden && ["peer", "agent_run", "backup_imported"].includes(frame.type)) {
          clearTimeout(peerTimer);
          peerTimer = setTimeout(refreshVisiblePeers, 200);
        }
        for (const listener of [...listeners.current]) {
          try { listener(frame); } catch {}
        }
      };
    }

    connect();
    const sessionPoll = setInterval(refreshVisiblePeers, 60000);
    const heartbeat = setInterval(ping, 30000);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      clearInterval(sessionPoll);
      clearInterval(heartbeat);
      clearTimeout(timer);
      clearTimeout(peerTimer);
      clearTimeout(pongTimer);
      kickRef.current = null;
      for (const waiter of [...waiters.current]) waiter(false);
      const socket = current.current;
      current.current = null;
      detachAndClose(socket);
    };
  }, [enabled, refreshPeers, send]);

  return useMemo(() => ({ status, healthy, generation, send, subscribe, waitReady }), [status, healthy, generation, send, subscribe, waitReady]);
}

export type Mesh = ReturnType<typeof useMesh>;
