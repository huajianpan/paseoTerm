import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BookmarkMinus } from "lucide-react";
import { Block, Button, Flexbox, Spin, Text } from "@lobehub/ui";
import { Drawer } from "@/components/page-dialogs";
import { Feedback, timestamp } from "@/components/page-tools";
import { api, errorMessage } from "@/lib/api";
import { compareMessageCursor, type FavoriteMessage, type MessageCursor, type MessageReference } from "@/lib/chat";

const FAVORITES_PATH = "/api/message-favorites";

export function useChatFavorites(open: boolean) {
  const [items, setItems] = useState<FavoriteMessage[]>([]);
  const [known, setKnown] = useState<Set<string>>(() => new Set());
  const [next, setNext] = useState<MessageCursor | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [mutationError, setMutationError] = useState("");
  const [busy, setBusy] = useState("");
  const request = useRef<AbortController | undefined>(undefined);
  const writing = useRef(false);
  const itemsRef = useRef<FavoriteMessage[]>([]);

  const load = useCallback(async (cursor?: MessageCursor) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError("");
    if (!cursor) { setItems([]); setNext(null); }
    try {
      const path = cursor ? `${FAVORITES_PATH}?${new URLSearchParams({ before_ts: String(cursor.ts), before_id: cursor.id })}` : FAVORITES_PATH;
      const data = await api<{ favorites: FavoriteMessage[]; next: MessageCursor | null }>(path, "GET", undefined, controller.signal);
      if (controller.signal.aborted) return;
      const previousItems = itemsRef.current;
      setItems((current) => {
        const nextItems = cursor
          ? [...current, ...data.favorites.filter((item) => !current.some((existing) => existing.id === item.id))]
          : data.favorites;
        itemsRef.current = nextItems;
        return nextItems;
      });
      setKnown((current) => {
        const loadedIds = new Set(data.favorites.map((item) => item.id));
        if (!cursor && !data.next) return loadedIds;
        const updated = new Set(current);
        if (!cursor) {
          for (const prev of previousItems) {
            if (!loadedIds.has(prev.id) && (!data.next || compareMessageCursor(prev, data.next) > 0)) {
              updated.delete(prev.id);
            }
          }
        }
        for (const id of loadedIds) updated.add(id);
        return updated;
      });
      setNext(data.next);
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  const remember = useCallback((ids: Iterable<string>) => {
    const incoming = [...ids];
    if (!incoming.length) return;
    setKnown((current) => {
      if (incoming.every((id) => current.has(id))) return current;
      const updated = new Set(current);
      for (const id of incoming) updated.add(id);
      return updated;
    });
  }, []);

  useEffect(() => {
    if (open) void load();
    return () => request.current?.abort();
  }, [load, open]);

  async function change(id: string, saved: boolean) {
    if (writing.current) return false;
    writing.current = true;
    setBusy(id);
    setMutationError("");
    let changed = false;
    try {
      await api(`${FAVORITES_PATH}?${new URLSearchParams({ message_id: id })}`, saved ? "PUT" : "DELETE");
      setKnown((current) => {
        const updated = new Set(current);
        if (saved) updated.add(id);
        else updated.delete(id);
        return updated;
      });
      if (!saved) setItems((current) => {
        const nextItems = current.filter((item) => item.id !== id);
        itemsRef.current = nextItems;
        return nextItems;
      });
      changed = true;
    } catch (failure) {
      setMutationError(errorMessage(failure));
    } finally {
      writing.current = false;
      setBusy("");
    }
    return changed;
  }

  const clearMutationError = useCallback(() => setMutationError(""), []);
  const clearError = useCallback(() => setError(""), []);

  return { items, known, next, loading, error, mutationError, busy, load, remember, change, clearError, clearMutationError };
}

export function ChatFavoritesDrawer({ open, favorites, onClose, onLocate }: {
  open: boolean; favorites: ReturnType<typeof useChatFavorites>; onClose: () => void; onLocate: (item: MessageReference) => void;
}) {
  const { t } = useTranslation();
  return (
    <Drawer open={open} onClose={onClose} title={t("收藏")} placement="right" width="min(100vw, 28rem)"
      styles={{ bodyContent: { overflowY: "auto", overflowX: "hidden", minWidth: 0 } }}>
      <Flexbox gap={8} style={{ minWidth: 0 }}>
        <Feedback inline error={favorites.error} onClose={favorites.clearError} />
        <Feedback error={favorites.mutationError} onClose={favorites.clearMutationError} />
        {!favorites.loading && !favorites.error && !favorites.items.length && !favorites.next && (
          <Text type="secondary" fontSize={13}>{t("暂无收藏")}</Text>
        )}
        {favorites.items.map((item) => (
          <Block key={item.id} horizontal align="center" variant="outlined" padding={4} gap={4} style={{ minWidth: 0 }}>
            <Button htmlType="button" variant="ghost" className="mesh-favorite-target" onClick={() => onLocate(item)}>
              <Flexbox gap={4} style={{ minWidth: 0, width: "100%" }}>
                <Flexbox horizontal align="center" gap={6} style={{ minWidth: 0, justifyContent: "space-between", flexWrap: "wrap" }}>
                  <Text strong fontSize={12} ellipsis>{item.sender === "user" ? t("我") : item.sender === "云端" ? t("云端") : item.sender}</Text>
                  <Text type="secondary" fontSize={11}>{timestamp(item.ts)}</Text>
                </Flexbox>
                <Text fontSize={13} className="mesh-favorite-snippet">{item.snippet || t("无文本正文")}</Text>
              </Flexbox>
            </Button>
            <Button htmlType="button" size="small" shape="circle" variant="ghost" icon={<BookmarkMinus size={15} />}
              className="mesh-chat-icon" title={t("取消收藏")} aria-label={t("取消收藏")}
              loading={favorites.busy === item.id} disabled={favorites.loading || !!favorites.busy} onClick={() => void favorites.change(item.id, false)} />
          </Block>
        ))}
        {favorites.loading ? <Spin size="small" /> : (favorites.next || favorites.error) && (
          <Button htmlType="button" variant="outline" size="small" onClick={() => void favorites.load(favorites.next ?? undefined)}>
            {favorites.error ? t("重试") : t("加载更多收藏")}
          </Button>
        )}
      </Flexbox>
    </Drawer>
  );
}
