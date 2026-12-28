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

  return { cache, load, home, isLoading };
}
