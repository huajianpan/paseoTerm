import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type MeshFrame = { type: string; [field: string]: unknown };
type Listener = (frame: MeshFrame) => void;
type Connection = "idle" | "connecting" | "connected" | "reconnecting";

export function useMesh(enabled: boolean, refreshPeers: () => void) {
  const current = useRef<WebSocket | null>(null);
  const listeners = useRef(new Set<Listener>());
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
      const socket = current.current;
      current.current = null;
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
    };
  }, [enabled, refreshPeers, send]);

  return useMemo(() => ({ status, healthy, generation, send, subscribe }), [status, healthy, generation, send, subscribe]);
}

export type Mesh = ReturnType<typeof useMesh>;
