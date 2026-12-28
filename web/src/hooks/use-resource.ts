import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "@/lib/api";
import type { UiMessage } from "@/lib/message";

export function useResource<Data>(path: string | null) {
  const [snapshot, setSnapshot] = useState<{ path: string | null; data?: Data; error?: string }>();
  const data = snapshot?.path === path ? snapshot?.data : undefined;
  const error = snapshot?.path === path ? snapshot?.error ?? "" : "";
  const [revision, setRevision] = useState(0);
  const [fetching, setFetching] = useState(false);
  const generation = useRef(0);
  const reload = useCallback(() => setRevision((current) => current + 1), []);
  const setData = useCallback((value?: Data) => setSnapshot({ path, data: value }), [path]);

  useEffect(() => {
    if (!path) return;
    const mine = ++generation.current;
    setFetching(true);
    const controller = new AbortController();
    api<Data>(path, "GET", undefined, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setSnapshot({ path, data: result });
    }).catch((failure) => {
      if (!controller.signal.aborted) setSnapshot((current) => ({ path, data: current?.path === path ? current.data : undefined, error: errorMessage(failure) }));
    }).finally(() => { if (generation.current === mine) setFetching(false); });
    return () => controller.abort();
  }, [path, revision]);

  // refreshing：已有数据时的重新拉取进行中（刷新按钮据此显示 loading，避免点了没反应）
  return { data, error, reload, setData, loading: !!path && data === undefined && !error, refreshing: fetching && data !== undefined };
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessageState] = useState<UiMessage>("");
  const inFlight = useRef(0);
  const latestSeq = useRef(0);
  const messageSeq = useRef(0);

  const setMessage = useCallback((value: UiMessage) => {
    messageSeq.current = latestSeq.current;
    setMessageState(value);
  }, []);

  const perform = useCallback(async (operation: () => Promise<void>, success: UiMessage = "") => {
    const callSeq = ++latestSeq.current;
    inFlight.current += 1;
    setBusy(true);
    setError("");
    setMessageState("");
    try {
      await operation();
      if (latestSeq.current === callSeq && success && messageSeq.current !== callSeq) {
        setMessageState(success);
      }
      return true;
    } catch (failure) {
      if (latestSeq.current === callSeq) setError(errorMessage(failure));
      return false;
    } finally {
      inFlight.current = Math.max(0, inFlight.current - 1);
      if (inFlight.current === 0) setBusy(false);
    }
  }, []);

  return { busy, error, message, perform, setError, setMessage };
}
