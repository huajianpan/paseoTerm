import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, Pencil, Play, Plus, SquareTerminal, Trash2 } from "lucide-react";
import { ActionIcon, Block, Button, ConfigProvider, Flexbox, Input, Segmented, Select, SortableList, Tag, Text, TextArea } from "@lobehub/ui";
import { Modal } from "@/components/page-dialogs";
import { motion } from "motion/react";
import { Field } from "@/components/form-tools";
import { Feedback } from "@/components/page-tools";
import { api } from "@/lib/api";
import { uiMessage, type UiMessage } from "@/lib/message";
import {
  hasLocalTerminalShortcuts, isValidShortcutCommand, loadTerminalShortcuts, MAX_TERMINAL_SHORTCUT_COMMAND, MAX_TERMINAL_SHORTCUT_NAME,
  MAX_TERMINAL_SHORTCUTS, parseTerminalShortcuts, saveTerminalShortcuts, shortcutSummary, TERMINAL_SHORTCUT_KEYS,
  TERMINAL_SHORTCUT_MODIFIERS, TERMINAL_SHORTCUTS_KEY,
  type TerminalModifiers, type TerminalShortcut,
} from "@/lib/terminal-shortcuts";

const actionTarget = { width: 34, minWidth: 34, height: 34, flexShrink: 0 };
const modifierNames = Object.keys(TERMINAL_SHORTCUT_MODIFIERS) as (keyof TerminalModifiers)[];

function ShortcutManager({ open, shortcuts, onClose, onSave, getContainer }: {
  open: boolean;
  shortcuts: TerminalShortcut[];
  onClose: () => void;
  onSave: (shortcuts: TerminalShortcut[]) => void;
  getContainer?: () => HTMLElement;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const [draft, setDraft] = useState<TerminalShortcut>();
  const [error, setError] = useState("");
  const editing = !!draft && shortcuts.some((shortcut) => shortcut.id === draft.id);
  const canSave = draft && (draft.kind === "key" ? !!draft.key : !!draft.command.trim());
  const full = shortcuts.length >= MAX_TERMINAL_SHORTCUTS;
  const keyTitle = editing ? t("编辑组合键") : t("新建组合键");
  const commandTitle = editing ? t("编辑快捷命令") : t("新建快捷命令");
  const insertOnly = t("仅插入");
  const insertAndEnter = t("插入并回车");

  function discardDraft() {
    setDraft(undefined);
    setError("");
  }

  function edit(shortcut: TerminalShortcut) {
    setDraft(shortcut);
    setError("");
  }

  function add(kind: TerminalShortcut["kind"]) {
    const identity = { id: crypto.randomUUID(), name: "" };
    if (kind === "key") {
      edit({ ...identity, kind, key: "", modifiers: { ctrl: false, alt: false, shift: false } });
    } else {
      edit({ ...identity, kind, command: "", enter: false });
    }
  }

  function commit(next: TerminalShortcut[]) {
    try {
      onSave(next);
      setError("");
      return true;
    } catch {
      setError(t("无法保存终端快捷项，请检查浏览器存储设置。"));
      return false;
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !canSave) return;
    if (!editing && full) {
      setError(t("最多保存 {{limit}} 项", { limit: MAX_TERMINAL_SHORTCUTS }));
      return;
    }
    if (draft.kind === "command" && !isValidShortcutCommand(draft.command)) {
      setError(t("请输入有效的命令文本。可使用换行和制表符。"));
      return;
    }
    const item = { ...draft, name: draft.name.trim() };
    const next = editing ? shortcuts.map((shortcut) => shortcut.id === item.id ? item : shortcut) : [...shortcuts, item];
    if (commit(next)) discardDraft();
  }

  function move(index: number, offset: number) {
    const target = index + offset;
    if (target < 0 || target >= shortcuts.length) return;
    const next = shortcuts.slice();
    [next[index], next[target]] = [next[target], next[index]];
    commit(next);
  }

  function close() {
    discardDraft();
    onClose();
  }

  return (
    <Modal
      open={open}
      onCancel={close}
      getContainer={getContainer?.()}
      title={draft ? (draft.kind === "key" ? keyTitle : commandTitle) : t("管理终端快捷项")}
      width="min(calc(100vw - 2rem), 36rem)"
      className="mesh-term-shortcuts-dialog"
      classNames={{ body: "mesh-term-shortcuts-dialog-body" }}
      maskClosable={!draft}
      footer={draft ? (
        <>
          <Button htmlType="button" variant="outline" onClick={discardDraft}>{t("取消")}</Button>
          <Button htmlType="submit" form={formId} variant="primary" disabled={!canSave}>{t("保存")}</Button>
        </>
      ) : <Button htmlType="button" variant="outline" onClick={close}>{t("关闭")}</Button>}
    >
      {error && <Text role="alert" fontSize={13} style={{ color: "var(--lobe-color-error)" }}>{error}</Text>}
      {draft ? (
        <form className="mesh-term-shortcut-form" id={formId} onSubmit={submit}>
          <Field label={t("名称（可选）")} htmlFor={`${formId}-name`}>
            <Input id={`${formId}-name`} className="mesh-term-shortcut-control" value={draft.name} maxLength={MAX_TERMINAL_SHORTCUT_NAME} placeholder={shortcutSummary(draft) || undefined} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
          </Field>
          {draft.kind === "key" ? (
            <Flexbox gap={12}>
              <Field label={t("修饰键")}>
                <Flexbox horizontal gap={6} role="group" aria-label={t("修饰键")}>
                  {modifierNames.map((modifier) => (
                    <Button
                      key={modifier}
                      htmlType="button"
                      variant={draft.modifiers[modifier] ? "primary" : "outline"}
                      aria-pressed={draft.modifiers[modifier]}
                      style={{ flex: 1, minHeight: 40, fontFamily: "Menlo, Consolas, monospace" }}
                      onClick={() => setDraft({ ...draft, modifiers: { ...draft.modifiers, [modifier]: !draft.modifiers[modifier] } })}
                    >
                      {TERMINAL_SHORTCUT_MODIFIERS[modifier]}
                    </Button>
                  ))}
                </Flexbox>
              </Field>
              <Field label={t("主键")} htmlFor={`${formId}-key`}>
                <Select
                  id={`${formId}-key`}
                  aria-label={t("主键")}
                  value={draft.key || null}
                  options={TERMINAL_SHORTCUT_KEYS}
                  placeholder={t("选择主键")}
                  classNames={{ trigger: "mesh-term-shortcut-control", option: "mesh-term-shortcut-control" }}
                  listHeight={300}
                  onChange={(key) => { if (typeof key === "string") setDraft({ ...draft, key }); }}
                />
              </Field>
              {draft.key && (
                <Block variant="outlined" padding={10}>
                  <Flexbox horizontal align="center" gap={8}>
                    <Text type="secondary" fontSize={12}>{t("预览")}</Text>
                    <Tag>{shortcutSummary(draft)}</Tag>
                  </Flexbox>
                </Block>
              )}
            </Flexbox>
          ) : (
            <Flexbox gap={12}>
              <Field label={t("命令")} htmlFor={`${formId}-command`}>
                <TextArea
                  id={`${formId}-command`}
                  value={draft.command}
                  rows={4}
                  maxLength={MAX_TERMINAL_SHORTCUT_COMMAND}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  onChange={(event) => setDraft({ ...draft, command: event.target.value })}
                />
              </Field>
              <Field label={t("发送方式")} help={t("多行仅插入及制表符需要终端支持括号粘贴。")}>
                <Segmented
                  block
                  value={draft.enter ? "enter" : "insert"}
                  options={[{ label: insertOnly, value: "insert" }, { label: insertAndEnter, value: "enter" }]}
                  onChange={(mode) => setDraft({ ...draft, enter: mode === "enter" })}
                />
              </Field>
            </Flexbox>
          )}
        </form>
      ) : (
        <Flexbox gap={10}>
          <Flexbox horizontal gap={8}>
            <Button htmlType="button" variant="outline" className="mesh-term-shortcut-control" icon={Plus} disabled={full} style={{ flex: 1 }} onClick={() => add("key")}>{t("新建组合键")}</Button>
            <Button htmlType="button" variant="outline" className="mesh-term-shortcut-control" icon={Plus} disabled={full} style={{ flex: 1 }} onClick={() => add("command")}>{t("新建快捷命令")}</Button>
          </Flexbox>
          {full && <Text type="secondary" fontSize={12}>{t("最多保存 {{limit}} 项", { limit: MAX_TERMINAL_SHORTCUTS })}</Text>}
          {shortcuts.length ? (
            <SortableList
              items={shortcuts}
              gap={6}
              onChange={commit}
              renderOverlay={(shortcut) => (
                <Block variant="outlined" padding={6} aria-hidden="true" style={{ background: "var(--lobe-color-bg-container)" }}>
                  <Text fontSize={13} ellipsis>{shortcut.name || shortcutSummary(shortcut)}</Text>
                </Block>
              )}
              renderItem={(shortcut) => {
                const index = shortcuts.findIndex((item) => item.id === shortcut.id);
                const details = shortcutSummary(shortcut);
                const label = shortcut.name || details;
                return (
                  <SortableList.Item id={shortcut.id} variant="outlined" padding={6} gap={6}>
                    <SortableList.DragHandle title={t("拖拽排序")} aria-label={t("拖拽排序 {{name}}", { name: label })} style={{ ...actionTarget, cursor: "grab", touchAction: "none" }} />
                    <Tag color={shortcut.kind === "key" ? "blue" : "green"}>{shortcut.kind === "key" ? t("组合键") : t("命令")}</Tag>
                    <Flexbox gap={0} style={{ flex: 1, minWidth: 0 }}>
                      <Text fontSize={13} ellipsis>{label}</Text>
                      {(shortcut.name || shortcut.kind === "command") && (
                        <Text type="secondary" fontSize={11} ellipsis style={{ fontFamily: "Menlo, Consolas, monospace" }}>
                          {shortcut.name ? details : ""}{shortcut.kind === "command" ? `${shortcut.name ? " · " : ""}${shortcut.enter ? insertAndEnter : insertOnly}` : ""}
                        </Text>
                      )}
                    </Flexbox>
                    <Flexbox horizontal align="center" gap={0} style={{ flexShrink: 0 }}>
                      <ActionIcon icon={ArrowUp} size="small" title={t("上移")} aria-label={t("上移 {{name}}", { name: label })} disabled={index === 0} onClick={() => move(index, -1)} />
                      <ActionIcon icon={ArrowDown} size="small" title={t("下移")} aria-label={t("下移 {{name}}", { name: label })} disabled={index === shortcuts.length - 1} onClick={() => move(index, 1)} />
                      <ActionIcon icon={Pencil} size="small" title={t("编辑")} aria-label={t("编辑 {{name}}", { name: label })} onClick={() => edit(shortcut)} />
                      <ActionIcon icon={Trash2} size="small" title={t("删除")} aria-label={t("删除 {{name}}", { name: label })} danger onClick={() => commit(shortcuts.filter((item) => item.id !== shortcut.id))} />
                    </Flexbox>
                  </SortableList.Item>
                );
              }}
            />
          ) : (
            <Block variant="outlined" padding={16}>
              <Text type="secondary" fontSize={13}>{t("暂无终端快捷项")}</Text>
            </Block>
          )}
        </Flexbox>
      )}
    </Modal>
  );
}

export function TerminalShortcuts({ onActivate, manageOpen, onManageOpenChange, hidden = false, getContainer }: {
  onActivate: (shortcut: TerminalShortcut) => UiMessage | undefined;
  manageOpen: boolean;
  onManageOpenChange: (open: boolean) => void;
  hidden?: boolean;
  getContainer?: () => HTMLElement;
}) {
  const { t } = useTranslation();
  const [shortcuts, setShortcuts] = useState(loadTerminalShortcuts);
  const [notice, setNotice] = useState<UiMessage>();
  const locallyEditedRef = useRef(false);

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === TERMINAL_SHORTCUTS_KEY || event.key === null) setShortcuts(loadTerminalShortcuts());
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  /* 服务端存储（用户 2026-12-06）：以服务端为准跨设备同步；服务端为空且本机
     有旧配置时把本机配置迁上去。localStorage 只作缓存/离线兜底。 */
  useEffect(() => {
    let cancelled = false;
    api<{ shortcuts: unknown }>("/api/terminal-shortcuts").then(({ shortcuts: saved }) => {
      if (cancelled || locallyEditedRef.current) return;
      const parsed = parseTerminalShortcuts(saved);
      if (parsed) {
        setShortcuts(parsed);
        try { saveTerminalShortcuts(parsed); } catch { /* 缓存失败不影响使用 */ }
      } else if (hasLocalTerminalShortcuts()) {
        void api("/api/terminal-shortcuts", "PUT", { shortcuts: loadTerminalShortcuts() }).catch(() => {});
      }
    }).catch(() => { /* 离线时用本机缓存 */ });
    return () => { cancelled = true; };
  }, []);

  const manager = (
    <ShortcutManager
      open={manageOpen}
      shortcuts={shortcuts}
      getContainer={getContainer}
      onClose={() => onManageOpenChange(false)}
      onSave={(next) => {
        locallyEditedRef.current = true;
        saveTerminalShortcuts(next);
        setShortcuts(next);
        void api("/api/terminal-shortcuts", "PUT", { shortcuts: next })
          .catch(() => setNotice(uiMessage("已保存在本机，同步到服务端失败，联网后重新保存一次即可")));
      }}
    />
  );

  return (
    <>
      <div className="mesh-term-shortcut-bar" style={hidden ? { display: "none" } : undefined}>
        <div className="mesh-term-shortcut-strip" role="group" aria-label={t("终端快捷项")}>
          {shortcuts.map((shortcut) => {
            const label = shortcut.name || shortcutSummary(shortcut);
            const isCommand = shortcut.kind === "command";
            const autoEnter = isCommand && shortcut.enter;
            const actionLabel = isCommand ? t(autoEnter ? "运行命令 {{name}}" : "插入命令 {{name}}", { name: label }) : label;
            return (
              <Button
                key={shortcut.id}
                htmlType="button"
                variant="outline"
                size="small"
                className="mesh-term-shortcut-tap"
                icon={isCommand ? (autoEnter ? Play : SquareTerminal) : undefined}
                title={actionLabel}
                aria-label={actionLabel}
                tabIndex={-1}
                onPointerDown={(event) => event.preventDefault()}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setNotice(onActivate(shortcut))}
              >
                <span>{label}</span>
              </Button>
            );
          })}
        </div>
      </div>
      <Feedback placement="top" message={notice} />
      {document.fullscreenElement ? <ConfigProvider motion={motion}>{manager}</ConfigProvider> : manager}
    </>
  );
}
