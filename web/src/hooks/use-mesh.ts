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
    let timer: ReturnType<typeof setTimeout>;
    let peerTimer: ReturnType<typeof setTimeout>;
    let pongTimer: ReturnType<typeof setTimeout>;
    let receivedPong = false;
    let backoff = 1000;
    setStatus("connecting");

    function refreshVisiblePeers() {
      if (!document.hidden) refreshPeers();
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
        if (stopped || document.hidden || current.current !== socket || !receivedPong) return;
        setHealthy(false);
        socket.close();
      }, 8000);
    }

    function onVisibilityChange() {
      ping();
      refreshVisiblePeers();
    }

    function retry() {
      if (stopped) return;
      clearTimeout(pongTimer);
      receivedPong = false;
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

    async function connect() {
      let socket: WebSocket;
      try {
        const url = new URL("/ws", location.href);
        url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        const target = url.href;
        socket = new WebSocket(target);
      } catch {
        retry();
        return;
      }
      current.current = socket;
      socket.onopen = () => {
        if (stopped) return;
        backoff = 1000;
        setStatus("connected");
        setGeneration((previous) => previous + 1);
        for (const waiter of [...waiters.current]) waiter(true);
        refreshVisiblePeers();
        ping();
      };
      socket.onclose = retry;
      socket.onerror = () => socket.close();
      socket.onmessage = (event) => {
        if (stopped || current.current !== socket || typeof event.data !== "string") return;
        let frame: MeshFrame;
        try { frame = JSON.parse(event.data); } catch { return; }
        if (typeof frame?.type !== "string") return;
        if (frame.type === "pong") {
          clearTimeout(pongTimer);
          receivedPong = true;
          setHealthy(true);
          return;
        }
        if (!document.hidden && ["peer", "agent_run", "backup_imported"].includes(frame.type)) {
          clearTimeout(peerTimer);
          peerTimer = setTimeout(refreshVisiblePeers, 200);
        }
        for (const listener of listeners.current) listener(frame);
      };
    }

    connect();
    const sessionPoll = setInterval(refreshVisiblePeers, 60000);
    const heartbeat = setInterval(ping, 30000);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearInterval(sessionPoll);
      clearInterval(heartbeat);
      clearTimeout(timer);
      clearTimeout(peerTimer);
      clearTimeout(pongTimer);
      kickRef.current = null;
      for (const waiter of [...waiters.current]) waiter(false);
      const socket = current.current;
      current.current = null;
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
    };
  }, [enabled, refreshPeers, send]);

  return useMemo(() => ({ status, healthy, generation, send, subscribe, waitReady }), [status, healthy, generation, send, subscribe, waitReady]);
}

export type Mesh = ReturnType<typeof useMesh>;
