import { useCallback, useEffect, useRef, useState } from "react";
import type { Mesh } from "@/hooks/use-mesh";
import type { Peer } from "@/hooks/use-peers";
import { directoryKey, fsRequest, normalizePath, rootPath, separator, type Directory } from "@/lib/files";
import i18n from "@/lib/i18n";

export function useDirectories({ send, subscribe, waitReady }: Mesh) {
  const [cache, setCache] = useState<Record<string, Directory>>({});
  const [loadingKeys, setLoadingKeys] = useState<Set<string>>(() => new Set());
  const directories = useRef(new Map<string, Directory>());
  const loading = useRef(new Map<string, Promise<Directory>>());
  const scope = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    scope.current = new AbortController();
    return () => { scope.current?.abort(); };
  }, []);

  const load = useCallback(async (peerId: string, path: string, force = false) => {
    const key = directoryKey(peerId, path);
    const existing = loading.current.get(key);
    if (existing && !force) return existing;
    const cached = directories.current.get(key);
    if (cached && !force) return cached;
    const signal = scope.current?.signal;
    const operation = fsRequest<Directory>({ send, subscribe, waitReady }, peerId, "list", { path }, { signal });
    loading.current.set(key, operation);
    setLoadingKeys((current) => {
      if (current.has(key)) return current;
      const next = new Set(current);
      next.add(key);
      return next;
    });
    try {
      const response = await operation;
      if (!signal?.aborted && loading.current.get(key) === operation) {
        const data = { path, entries: response.entries ?? [] };
        directories.current.set(key, data);
        setCache((previous) => ({ ...previous, [key]: data }));
      }
      return response;
    } finally {
      if (loading.current.get(key) === operation) {
        loading.current.delete(key);
        setLoadingKeys((current) => {
          if (!current.has(key)) return current;
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }
    }
  }, [send, subscribe, waitReady]);

  const home = useCallback(async (peer: Peer) => {
    const signal = scope.current?.signal;
    const response = await fsRequest<{ path: string }>({ send, subscribe, waitReady }, peer.serverId, "home", {}, { signal }).catch(() => null);
    const path = response?.path || peer.fsHome || "";
    const sep = separator(peer, path);
    const normalized = normalizePath(path, sep);
    if (!rootPath(normalized, sep)) throw new Error(i18n.t("设备尚未报告可用的主目录"));
    return normalized;
  }, [send, subscribe, waitReady]);

  const isLoading = useCallback((peerId: string, path: string) => !!path && loadingKeys.has(directoryKey(peerId, path)), [loadingKeys]);

  // 乐观移除（删除非阻塞）：先从父目录缓存摘掉条目并丢弃其子目录缓存，
  // 后台删除失败时由调用方 refresh 恢复真实列表。
  const evictEntries = useCallback((peerId: string, paths: string[]) => {
    if (!paths.length) return;
    const drop = (record: Record<string, Directory>) => {
      const next = { ...record };
      for (const path of paths) {
        const sep = path.includes("\\") && !path.startsWith("/") ? "\\" : "/";
        const idx = path.lastIndexOf(sep);
        const parent = idx > 0 ? path.slice(0, idx) : sep;
        const name = path.slice(idx + 1);
        const parentKey = directoryKey(peerId, parent);
        if (next[parentKey]) next[parentKey] = { ...next[parentKey], entries: next[parentKey].entries.filter((entry) => entry.name !== name) };
        for (const key of Object.keys(next)) {
          const dir = next[key];
          if (dir.path === path || dir.path.startsWith(path + sep)) delete next[key];
        }
      }
      return next;
    };
    directories.current = new Map(Object.entries(drop(Object.fromEntries(directories.current))));
    setCache((previous) => drop(previous));
  }, []);

  return { cache, load, home, isLoading, evictEntries };
}
