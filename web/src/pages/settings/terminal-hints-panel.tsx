import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, ListPlus, Pencil, Plus, Search, SlidersHorizontal, Sparkles, Trash2 } from "lucide-react";
import { ActionIcon, Block, Button, Flexbox, Input, Popover, Switch, Tabs, Tag, Text, TextArea } from "@lobehub/ui";
import { ConfirmAction, Field, HelpTip } from "@/components/form-tools";
import { Modal } from "@/components/page-dialogs";
import { Feedback } from "@/components/page-tools";
import { useAction, useResource } from "@/hooks/use-resource";
import { api, errorMessage, request } from "@/lib/api";
import { loadHintCatalog } from "@/lib/hint-catalog";
import type { HintCatalog, HintSlimFlag, HintSlimNode } from "@/lib/hint-engine";
import { termCandidateDesc } from "@/lib/term-desc";
import {
  defaultTerminalHintSets, formatHintCatalogJSON, hintCatalogForSet,
  hintCommandsFromCatalog, MAX_HINT_COMMAND_LENGTH, MAX_HINT_SET_COMMANDS, MAX_HINT_SET_NAME, MAX_HINT_SET_SOURCE,
  normalizeHintCatalog, parseHintCatalogJSON, rememberTerminalHintSets, type TerminalHintCustomSet, type TerminalHintSetsStore,
} from "@/lib/terminal-hint-sets";

const DIALOG_WIDTH = "min(calc(100vw - 2rem), 52rem)";
const SMALL_DIALOG_WIDTH = "min(calc(100vw - 2rem), 32rem)";

function sourceLabel(source: string, manual: string, ai: string) {
  if (!source) return "";
  if (source === "manual") return manual;
  if (source === "ai") return ai;
  try { return new URL(source).hostname; } catch { return source.slice(0, 120); }
}

function rootCount(item: TerminalHintCustomSet) {
  return item.catalog?.commands.length ?? item.commands.length;
}

function flagLabel(flag: HintSlimFlag) {
  if (flag.l) return `--${flag.l}`;
  return flag.s ? `-${flag.s}` : "";
}

function valuesToText(flag: HintSlimFlag) {
  return (flag.vs || []).map((value) => value.desc ? `${value.text}|${value.desc}` : value.text).join("\n");
}

function textToValues(text: string) {
  const values: NonNullable<HintSlimFlag["vs"]> = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const index = line.indexOf("|");
    const value = (index >= 0 ? line.slice(0, index) : line).trim();
    const desc = index >= 0 ? line.slice(index + 1).trim() : "";
    if (!value || seen.has(value)) continue;
    seen.add(value);
    values.push(desc ? { text: value, desc } : { text: value });
  }
  return values;
}

function CompactAction({ label, icon, danger, onClick }: {
  label: string;
  icon: typeof Plus;
  danger?: boolean;
  onClick: () => void;
}) {
  return <ActionIcon size="small" icon={icon} title={label} aria-label={label} danger={danger} onClick={onClick} />;
}

function Step({ children }: { children: ReactNode }) {
  return <div style={{ marginInlineStart: 3, borderInlineStart: "1px solid var(--lobe-color-border)", paddingInlineStart: 0 }}>{children}</div>;
}

function NodeDialog({ initial, onSave, onClose }: {
  initial?: HintSlimNode;
  onSave: (node: HintSlimNode) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const [token, setToken] = useState(initial?.t ?? "");
  const [desc, setDesc] = useState(initial?.d ?? "");
  const [aliases, setAliases] = useState((initial?.a || []).join(", "));
  const [hidden, setHidden] = useState(!!initial?.h);
  const [error, setError] = useState("");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    event.stopPropagation();
    const nextToken = token.trim();
    if (!nextToken || /[\s\x00-\x1f\x7f]/.test(nextToken) || nextToken.length > 80) {
      setError(t("命令标识不能为空且不能包含空白"));
      return;
    }
    const nextAliases = aliases.split(",").map((item) => item.trim()).filter(Boolean);
    const node: HintSlimNode = { ...initial, t: nextToken };
    if (desc.trim()) node.d = desc.trim().slice(0, 500); else delete node.d;
    if (nextAliases.length) node.a = [...new Set(nextAliases)].slice(0, 16); else delete node.a;
    if (hidden) node.h = 1; else delete node.h;
    onSave(node);
  }

  return (
    <Modal open onCancel={onClose} title={initial ? t("编辑节点") : t("添加命令")} width={SMALL_DIALOG_WIDTH}
      footer={(
        <>
          <Button htmlType="button" variant="outline" onClick={onClose}>{t("取消")}</Button>
          <Button htmlType="submit" form={formId} variant="primary">{t("保存")}</Button>
        </>
      )}>
      <form id={formId} onSubmit={submit}>
        <Flexbox gap={12}>
          <Field label={t("命令标识")} htmlFor={`${formId}-token`}>
            <Input id={`${formId}-token`} value={token} maxLength={80} autoFocus onChange={(event) => setToken(event.target.value)} />
          </Field>
          <Field label={t("命令简介")} htmlFor={`${formId}-desc`}>
            <Input id={`${formId}-desc`} value={desc} maxLength={500} onChange={(event) => setDesc(event.target.value)} />
          </Field>
          <Field label={t("别名（逗号分隔）")} htmlFor={`${formId}-aliases`}>
            <Input id={`${formId}-aliases`} value={aliases} maxLength={400} onChange={(event) => setAliases(event.target.value)} />
          </Field>
          <Flexbox horizontal align="center" justify="space-between" gap={12}>
            <Text fontSize={13}>{t("隐藏命令")}</Text>
            <Switch checked={hidden} onChange={setHidden} aria-label={t("隐藏命令")} />
          </Flexbox>
          <Feedback inline error={error} />
        </Flexbox>
      </form>
    </Modal>
  );
}

function FlagDialog({ initial, persistent, onSave, onClose }: {
  initial?: HintSlimFlag;
  persistent: boolean;
  onSave: (flag: HintSlimFlag, persistent: boolean) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const [long, setLong] = useState(initial?.l ?? "");
  const [short, setShort] = useState(initial?.s ?? "");
  const [desc, setDesc] = useState(initial?.d ?? "");
  const [takesValue, setTakesValue] = useState(!!initial?.v);
  const [optional, setOptional] = useState(!!initial?.o);
  const [repeatable, setRepeatable] = useState(!!initial?.r);
  const [persistentFlag, setPersistentFlag] = useState(persistent);
  const [values, setValues] = useState(valuesToText(initial ?? {}));
  const [error, setError] = useState("");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    event.stopPropagation();
    const longName = long.trim().replace(/^--/, "");
    const shortName = short.trim().replace(/^-/, "");
    if (!longName && !shortName) { setError(t("参数至少需要长名或短名")); return; }
    if (longName && !/^[A-Za-z0-9?][A-Za-z0-9_.-]*$/.test(longName)) { setError(t("参数长名无效")); return; }
    if (shortName && !/^[A-Za-z0-9?]$/.test(shortName)) { setError(t("参数短名无效")); return; }
    const flag: HintSlimFlag = {};
    if (longName) flag.l = longName;
    if (shortName) flag.s = shortName;
    if (takesValue) flag.v = 1;
    if (optional) flag.o = 1;
    if (repeatable) flag.r = 1;
    if (desc.trim()) flag.d = desc.trim().slice(0, 300);
    const parsedValues = textToValues(values);
    if (parsedValues.length) flag.vs = parsedValues;
    onSave(flag, persistentFlag);
  }

  return (
    <Modal open onCancel={onClose} title={initial ? t("编辑参数") : t("添加参数")} width={SMALL_DIALOG_WIDTH}
      footer={(
        <>
          <Button htmlType="button" variant="outline" onClick={onClose}>{t("取消")}</Button>
          <Button htmlType="submit" form={formId} variant="primary">{t("保存")}</Button>
        </>
      )}>
      <form id={formId} onSubmit={submit}>
        <Flexbox gap={12}>
          <Flexbox horizontal gap={10}>
            <Flexbox style={{ flex: 1, minWidth: 0 }}>
              <Field label={t("参数长名")} htmlFor={`${formId}-long`}>
                <Input id={`${formId}-long`} value={long} maxLength={80} autoFocus onChange={(event) => setLong(event.target.value)} />
              </Field>
            </Flexbox>
            <div style={{ width: 110 }}>
              <Field label={t("参数短名")} htmlFor={`${formId}-short`}>
                <Input id={`${formId}-short`} value={short} maxLength={1} onChange={(event) => setShort(event.target.value)} />
              </Field>
            </div>
          </Flexbox>
          <Field label={t("参数简介")} htmlFor={`${formId}-desc`}>
            <Input id={`${formId}-desc`} value={desc} maxLength={300} onChange={(event) => setDesc(event.target.value)} />
          </Field>
          <Flexbox gap={8}>
            {([
              ["需要值", takesValue, setTakesValue],
              ["值可选", optional, setOptional],
              ["可重复", repeatable, setRepeatable],
              ["对子命令同样生效", persistentFlag, setPersistentFlag],
            ] as const).map(([label, checked, update]) => (
              <Flexbox key={label} horizontal align="center" justify="space-between" gap={12}>
                <Text fontSize={13}>{t(label)}</Text>
                <Switch checked={checked} onChange={update} aria-label={t(label)} />
              </Flexbox>
            ))}
          </Flexbox>
          <Field label={t("可选值（每行 value|说明）")} htmlFor={`${formId}-values`}>
            <TextArea id={`${formId}-values`} value={values} autoSize={{ minRows: 3, maxRows: 8 }} maxLength={12000}
              style={{ fontFamily: "Menlo, Consolas, monospace" }} spellCheck={false}
              onChange={(event) => setValues(event.target.value)} />
          </Field>
          <Feedback inline error={error} />
        </Flexbox>
      </form>
    </Modal>
  );
}

function CatalogNodeView({ node, readOnly, onChange, onDelete, path = "", depth = 0 }: {
  node: HintSlimNode;
  readOnly?: boolean;
  onChange: (node: HintSlimNode) => void;
  onDelete: () => void;
  path?: string;
  depth?: number;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [nodeEditor, setNodeEditor] = useState<HintSlimNode | null | undefined>(undefined);
  const [flagEditor, setFlagEditor] = useState<{ flag: HintSlimFlag; persistent: boolean } | null>(null);

  function replaceFlags(persistent: boolean, flags: HintSlimFlag[]) {
    const next: HintSlimNode = { ...node };
    if (flags.length) next[persistent ? "p" : "f"] = flags;
    else delete next[persistent ? "p" : "f"];
    onChange(next);
  }

  function saveFlag(flag: HintSlimFlag, persistent: boolean, original?: { flag: HintSlimFlag; persistent: boolean }) {
    if (original && original.persistent !== persistent) {
      const next: HintSlimNode = { ...node };
      const fromKey = original.persistent ? "p" : "f";
      const toKey = persistent ? "p" : "f";
      const from = (node[fromKey] || []).filter((item) => item !== original.flag);
      if (from.length) next[fromKey] = from; else delete next[fromKey];
      next[toKey] = [...(node[toKey] || []), flag];
      onChange(next);
    } else {
      const list = node[persistent ? "p" : "f"] || [];
      replaceFlags(persistent, original
        ? list.map((item) => item === original.flag ? flag : item)
        : [...list, flag]);
    }
    setFlagEditor(null);
  }

  function renderFlags(persistent: boolean) {
    const list = node[persistent ? "p" : "f"] || [];
    return list.map((flag) => (
      <Flexbox key={`${persistent ? "p" : "f"}-${flagLabel(flag)}`} horizontal align="center" gap={6}
        style={{ minWidth: 0, paddingInlineStart: 10, flexWrap: "wrap" }}>
        <Text fontSize={12} style={{ fontFamily: "Menlo, Consolas, monospace", flexShrink: 0 }}>{flagLabel(flag)}</Text>
        {flag.v ? <Tag>{t("需要值")}</Tag> : null}
        {flag.r ? <Tag>{t("可重复")}</Tag> : null}
        <Text type="secondary" fontSize={11.5} ellipsis style={{ minWidth: 0, flex: 1 }}>{flag.d || (persistent ? t("对子命令同样生效") : "")}</Text>
        {!!flag.vs?.length && (
          <Popover trigger="click" placement="bottomRight" content={(
            <Flexbox gap={4} style={{ width: "min(20rem, calc(100vw - 3rem))", maxHeight: "min(50dvh, 20rem)", overflowY: "auto" }}>
              {flag.vs.map((value) => (
                <Flexbox key={value.text} horizontal gap={8} align="center">
                  <Text fontSize={12} strong style={{ fontFamily: "Menlo, Consolas, monospace", flexShrink: 0 }}>{value.text}</Text>
                  <Text type="secondary" fontSize={12} style={{ minWidth: 0 }}>{value.desc || ""}</Text>
                </Flexbox>
              ))}
            </Flexbox>
          )}>
            <Button htmlType="button" size="small" variant="outline" style={{ flexShrink: 0 }}>
              {t("{{count}} 个可选值", { count: flag.vs.length })}
            </Button>
          </Popover>
        )}
        {!readOnly && (
          <Flexbox horizontal gap={2} style={{ marginLeft: "auto", flexShrink: 0 }}>
            <CompactAction label={t("编辑参数")} icon={Pencil} onClick={() => setFlagEditor({ flag, persistent })} />
            <CompactAction label={t("删除参数")} icon={Trash2} danger
              onClick={() => replaceFlags(persistent, list.filter((item) => item !== flag))} />
          </Flexbox>
        )}
      </Flexbox>
    ));
  }

  const flagCount = (node.f?.length || 0) + (node.p?.length || 0);
  const childCount = node.c?.length || 0;
  const expandable = flagCount > 0 || childCount > 0;
  return (
    <div style={depth === 0
      ? { display: "flex", flexDirection: "column", gap: 2, border: "1px solid var(--lobe-color-border)", borderRadius: 10, padding: "5px 10px", lineHeight: "20px", background: "var(--lobe-color-bg-container)" }
      : { display: "flex", flexDirection: "column", gap: 2, padding: "2px 6px", lineHeight: "20px", borderRadius: 6 }}>
      <Flexbox horizontal align="center" gap={6} style={{ minWidth: 0, flexWrap: "wrap", cursor: expandable ? "pointer" : undefined }}
        onClick={() => expandable && setOpen((v) => !v)}>
        {expandable
          ? (open ? <ChevronDown size={15} /> : <ChevronRight size={15} />)
          : <span style={{ width: 15, flexShrink: 0 }} />}
        <Text strong fontSize={13} style={{ fontFamily: "Menlo, Consolas, monospace", flexShrink: 0 }}>{node.t}</Text>
        {node.h ? <Tag>{t("隐藏")}</Tag> : null}
        {node.a?.length ? <Text type="secondary" fontSize={11}>{node.a.join(", ")}</Text> : null}
        <Text type="secondary" fontSize={11.5} ellipsis style={{ minWidth: 0, flex: 1 }}>{node.d || termCandidateDesc(path ? `${path} ${node.t}` : node.t).desc || termCandidateDesc(node.t).desc || ""}</Text>
        {(childCount > 0 || flagCount > 0) && (
          <Text type="secondary" fontSize={11} style={{ flexShrink: 0 }}>
            {childCount > 0 ? t("{{count}} 个子命令", { count: childCount }) : ""}
            {childCount > 0 && flagCount > 0 ? " · " : ""}
            {flagCount > 0 ? t("{{count}} 个参数", { count: flagCount }) : ""}
          </Text>
        )}
        {!readOnly && (
          <Flexbox horizontal gap={2} style={{ marginLeft: "auto" }} onClick={(event) => event.stopPropagation()}>
            <CompactAction label={t("添加子命令")} icon={ListPlus} onClick={() => setNodeEditor(null)} />
            <CompactAction label={t("添加参数")} icon={SlidersHorizontal} onClick={() => setFlagEditor({ flag: {}, persistent: false })} />
            <CompactAction label={t("编辑节点")} icon={Pencil} onClick={() => setNodeEditor(node)} />
            <CompactAction label={t("删除节点")} icon={Trash2} danger onClick={onDelete} />
          </Flexbox>
        )}
      </Flexbox>
      {open && flagCount > 0 && (
        <Flexbox gap={2} style={{ paddingInlineStart: 21, marginInlineStart: 0 }}>
          <Text type="secondary" fontSize={11} strong>{t("参数")}</Text>
          {renderFlags(false)}
          {renderFlags(true)}
        </Flexbox>
      )}
      {open && !!node.c?.length && (
        <Text type="secondary" fontSize={11} strong style={{ paddingInlineStart: 21, marginInlineStart: 0 }}>{t("子命令")}</Text>
      )}
      {open && !!node.c?.length && (
        <Step>
          {node.c.map((child, index) => (
            <CatalogNodeView key={`${child.t}-${index}`} node={child} readOnly={readOnly} depth={depth + 1} path={path ? `${path} ${node.t}` : node.t}
              onChange={(next) => onChange({ ...node, c: (node.c || []).map((item, itemIndex) => itemIndex === index ? next : item) })}
              onDelete={() => onChange({ ...node, c: (node.c || []).filter((_, itemIndex) => itemIndex !== index) })} />
          ))}
        </Step>
      )}
      {nodeEditor !== undefined && (
        <NodeDialog initial={nodeEditor ?? undefined} onClose={() => setNodeEditor(undefined)}
          onSave={(next) => {
            if (nodeEditor === null) onChange({ ...node, c: [...(node.c || []), next] });
            else onChange(next);
            setNodeEditor(undefined);
          }} />
      )}
      {flagEditor && (
        <FlagDialog initial={flagEditor.flag.l || flagEditor.flag.s ? flagEditor.flag : undefined} persistent={flagEditor.persistent}
          onClose={() => setFlagEditor(null)}
          onSave={(flag, persistent) => saveFlag(flag, persistent, flagEditor.flag.l || flagEditor.flag.s ? flagEditor : undefined)} />
      )}
    </div>
  );
}

function CatalogTree({ catalog, readOnly, onChange }: {
  catalog: HintCatalog;
  readOnly?: boolean;
  onChange: (catalog: HintCatalog) => void;
}) {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const visibleAll = catalog.commands
    .map((node, index) => ({ node, index }))
    .filter(({ node }) => !query.trim() || node.t.toLowerCase().includes(query.trim().toLowerCase()) || (node.d || "").includes(query.trim()));
  const PAGE = 30;
  const [page, setPage] = useState(0);
  const pageCount = Math.max(1, Math.ceil(visibleAll.length / PAGE));
  const safePage = Math.min(page, pageCount - 1);
  const visible = visibleAll.slice(safePage * PAGE, safePage * PAGE + PAGE);
  return (
    <Flexbox gap={6}>
      {(catalog.commands.length > 6 || !readOnly) && (
        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
          {catalog.commands.length > 6 && (
            <div style={{ flex: 1, minWidth: 160 }}>
              <Input prefix={<Search size={14} />} placeholder={t("搜索命令")} value={query} allowClear
                onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
            </div>
          )}
          <HelpTip label={t("命令列表")} help={t("点命令展开它的子命令和参数；终端里输入时按这份规格提示下一步。")} />
          {!readOnly && (
            <Button htmlType="button" size="small" variant="outline" icon={Plus} onClick={() => setAdding(true)}>{t("添加命令")}</Button>
          )}
        </Flexbox>
      )}
      {!catalog.commands.length && <Text type="secondary" fontSize={13}>{t("至少添加一个命令")}</Text>}
      {!!catalog.commands.length && !visibleAll.length && <Text type="secondary" fontSize={13}>{t("没有匹配的命令")}</Text>}
      <Flexbox gap={5}>
        {visible.map(({ node, index }) => (
          <CatalogNodeView key={`${node.t}-${index}`} node={node} readOnly={readOnly}
            onChange={(next) => onChange({ ...catalog, commands: catalog.commands.map((item, itemIndex) => itemIndex === index ? next : item) })}
            onDelete={() => onChange({ ...catalog, commands: catalog.commands.filter((_, itemIndex) => itemIndex !== index) })} />
        ))}
      </Flexbox>
      {pageCount > 1 && (
        <Flexbox horizontal align="center" justify="center" gap={8}>
          <Button htmlType="button" size="small" variant="outline" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>{t("上一页")}</Button>
          <Text type="secondary" fontSize={12}>{safePage + 1} / {pageCount} · {t("共 {{count}} 条", { count: visibleAll.length })}</Text>
          <Button htmlType="button" size="small" variant="outline" disabled={safePage >= pageCount - 1} onClick={() => setPage(safePage + 1)}>{t("下一页")}</Button>
        </Flexbox>
      )}
      {adding && (
        <NodeDialog onClose={() => setAdding(false)}
          onSave={(node) => { onChange({ ...catalog, commands: [...catalog.commands, node] }); setAdding(false); }} />
      )}
    </Flexbox>
  );
}

type CatalogEditorHandle = {
  resolve: () => { name: string; catalog: HintCatalog };
};

const CatalogEditor = forwardRef<CatalogEditorHandle, {
  name: string;
  onNameChange: (name: string) => void;
  catalog: HintCatalog;
  onCatalogChange: (catalog: HintCatalog) => void;
  readOnly?: boolean;
  error?: string;
  onAiBusyChange?: (busy: boolean) => void;
}>(function CatalogEditor({ name, onNameChange, catalog, onCatalogChange, readOnly, error, onAiBusyChange }, ref) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"tree" | "source" | "ai">("tree");
  const [source, setSource] = useState(() => formatHintCatalogJSON(name, catalog));
  const [sourceError, setSourceError] = useState("");
  const [notice, setNotice] = useState("");
  const [guideOpen, setGuideOpen] = useState(false);
  const [aiText, setAiText] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const aiAbort = useRef<AbortController | null>(null);

  useEffect(() => () => { aiAbort.current?.abort(); }, []);

  function setAiBusyState(next: boolean) {
    setAiBusy(next);
    onAiBusyChange?.(next);
  }

  async function aiEdit() {
    if (!aiText.trim() || aiBusy) return;
    aiAbort.current?.abort();
    const controller = new AbortController();
    aiAbort.current = controller;
    setAiBusyState(true); setSourceError(""); setNotice("");
    try {
      const input = `要求：${aiText.trim()}\n当前集合：\n${formatHintCatalogJSON(name, catalog)}`;
      const resp = await request("/api/terminal-hint-sets/ai", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, input, mode: "patch", stream: true }),
        signal: controller.signal,
      });
      if (!resp.body) throw new Error(t("AI 编辑失败"));
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (controller.signal.aborted) return;
        text += decoder.decode(value, { stream: true });
        setNotice(`${t("AI 正在生成…")} ${text.length}`);
      }
      if (controller.signal.aborted) return;
      const match = text.match(/\{[\s\S]*\}/);
      const parsed = match ? JSON.parse(match[0]) : null;
      if (!parsed || (!Array.isArray(parsed.upserts) && !Array.isArray(parsed.deletes))) throw new Error(t("AI 未返回有效的增量修改"));
      const result = { patch: { name: parsed.name || "", upserts: parsed.upserts || [], deletes: parsed.deletes || [] } };
      const commands: HintSlimNode[] = JSON.parse(JSON.stringify(catalog.commands || []));
      const findList = (path: string[], create: boolean): HintSlimNode[] | undefined => {
        let list = commands;
        for (const seg of path.slice(0, -1)) {
          let node = list.find((item) => item.t === seg);
          if (!node) {
            if (!create) return undefined;
            node = { t: seg, c: [] };
            list.push(node);
          }
          node.c = node.c || [];
          list = node.c;
        }
        return list;
      };
      for (const del of result.patch.deletes || []) {
        if (!del.length) continue;
        const list = findList(del, false);
        if (list) {
          const at = list.findIndex((item) => item.t === del[del.length - 1]);
          if (at >= 0) list.splice(at, 1);
        }
      }
      for (const up of result.patch.upserts || []) {
        if (!up.path?.length || !up.node?.t) continue;
        const list = findList(up.path, true);
        if (!list) continue;
        const at = list.findIndex((item) => item.t === up.path[up.path.length - 1]);
        if (at >= 0) list[at] = up.node; else list.push(up.node);
      }
      onNameChange(result.patch.name || name);
      onCatalogChange(normalizeHintCatalog({ name: result.patch.name || name, commands }));
      setNotice(t("AI 已修改，确认无误后点保存"));
      setTab("tree");
    } catch (failure) {
      if (!controller.signal.aborted) {
        setSourceError(errorMessage(failure) || t("AI 编辑失败"));
      }
    } finally {
      if (aiAbort.current === controller) aiAbort.current = null;
      setAiBusyState(false);
    }
  }

  function validateSource() {
    try {
      parseHintCatalogJSON(source);
      setSourceError("");
      setNotice(t("JSON 有效"));
      return true;
    } catch (failure) {
      setNotice("");
      setSourceError(failure instanceof Error ? failure.message : t("JSON 格式无效"));
      return false;
    }
  }

  function applySource(showNotice: boolean) {
    try {
      const parsed = parseHintCatalogJSON(source);
      const nextName = parsed.name || name;
      onNameChange(nextName);
      onCatalogChange(parsed.catalog);
      setSource(formatHintCatalogJSON(nextName, parsed.catalog));
      setSourceError("");
      if (showNotice) setNotice(t("JSON 已格式化"));
      return { name: nextName, catalog: parsed.catalog };
    } catch (failure) {
      setNotice("");
      setSourceError(failure instanceof Error ? failure.message : t("JSON 格式无效"));
      return null;
    }
  }

  function changeTab(next: string) {
    if (next !== "tree" && next !== "source" && next !== "ai") return;
    if (next === tab) return;
    if (next === "source") {
      setSource(formatHintCatalogJSON(name, catalog));
      setSourceError("");
      setNotice("");
      setTab("source");
      return;
    }
    if (next === "ai") { if (tab === "source" && !applySource(false)) return; setTab("ai"); return; }
    if (readOnly || tab !== "source" || applySource(false)) setTab("tree");
  }

  useImperativeHandle(ref, () => ({
    resolve() {
      if (tab === "source") {
        const parsed = applySource(false);
        if (!parsed) throw new Error(t("请修正 JSON 后再保存"));
        return parsed;
      }
      return { name: name.trim(), catalog };
    },
  }), [catalog, name, source, tab]);

  return (
    <Flexbox gap={10}>
      <Tabs activeKey={tab} onChange={changeTab} items={readOnly ? [
        { key: "tree", label: t("命令列表") },
        { key: "source", label: t("查看源码") },
      ] : [
        { key: "tree", label: t("命令列表") },
        { key: "source", label: t("编辑源码") },
        { key: "ai", label: t("AI 编辑") },
      ]} />
      {tab === "ai" ? (
        <Flexbox gap={8}>
          <Field
            label={t("修改要求")}
            help={t("描述要怎么改：增删命令/参数、补全说明、按链接或关键词扩充。AI 修改后先回命令列表确认，再点保存。")}
          >
            <TextArea value={aiText} autoSize={{ minRows: 5, maxRows: 12 }} maxLength={20000}
              placeholder={t("例如：给所有命令补中文简介；再加上 watch 子命令和 --port 参数")}
              onChange={(event) => setAiText(event.target.value)} />
          </Field>
          <Flexbox horizontal justify="flex-end">
            <Button htmlType="button" size="small" variant="primary" icon={Sparkles} loading={aiBusy} disabled={!aiText.trim() || aiBusy} onClick={() => void aiEdit()}>{t("AI 编辑")}</Button>
          </Flexbox>
        </Flexbox>
      ) : tab === "tree" ? (
        <Flexbox gap={8}>
          {readOnly ? <Text strong fontSize={14}>{name}</Text> : (
            <Field label={t("集合名称")} htmlFor="hint-catalog-name">
              <Input id="hint-catalog-name" value={name} maxLength={MAX_HINT_SET_NAME} required onChange={(event) => onNameChange(event.target.value)} />
            </Field>
          )}
          <CatalogTree catalog={catalog} readOnly={readOnly} onChange={onCatalogChange} />
        </Flexbox>
      ) : (
        <Flexbox gap={8}>
          <div><Button htmlType="button" size="small" variant="outline" onClick={() => setGuideOpen(true)}>{t("JSON 结构说明")}</Button></div>
          {guideOpen && (
            <Modal open title={t("JSON 结构说明")} width={SMALL_DIALOG_WIDTH} onCancel={() => setGuideOpen(false)} footer={null}>
              <Flexbox gap={10}>
                <Text type="secondary" fontSize={12.5}>{t("集合就是一份命令规格：根命令 → 子命令 → 参数。终端输入时按它提示下一步。")}</Text>
                <pre style={{ margin: 0, padding: 12, borderRadius: 10, overflowX: "auto", background: "var(--lobe-color-fill-quaternary, rgba(127,127,127,.08))", fontFamily: "Menlo, Consolas, monospace", fontSize: 12, lineHeight: "19px" }}>
                  {JSON.stringify({
                    name: t("集合名称"),
                    commands: [{
                      t: "docker", d: t("容器管理"), a: ["d"],
                      p: [{ l: "help", s: "h", d: t("显示帮助") }],
                      f: [
                        { l: "port", v: 1, d: t("端口，需要值") },
                        { l: "env", v: 1, r: 1, d: t("可重复") },
                        { l: "format", v: 1, vs: [{ text: "json", desc: t("JSON 输出") }] },
                      ],
                      c: [{ t: "ps", d: t("列出容器"), f: [{ l: "all", s: "a", d: t("含已停止") }] }],
                    }],
                  }, null, 2)}
                </pre>
                <Flexbox gap={4}>
                  <Text fontSize={12.5} strong>{t("字段说明")}</Text>
                  <Text type="secondary" fontSize={12.5}>t {t("命令名")}，d {t("简介")}，a {t("别名")}，h:1 {t("隐藏")}</Text>
                  <Text type="secondary" fontSize={12.5}>p persistent {t("参数（子命令都继承）")}，f {t("本级参数")}，c {t("子命令（可嵌套）")}</Text>
                  <Text type="secondary" fontSize={12.5}>{t("参数")}：l {t("长名（不带 --）")}，s {t("短名（不带 -）")}，v:1 {t("带值")}，o:1 {t("可选值")}，r:1 {t("可重复")}，vs {t("字面候选值")}</Text>
                </Flexbox>
              </Flexbox>
            </Modal>
          )}
          <TextArea value={source} readOnly={readOnly} autoSize={{ minRows: 14, maxRows: 24 }} maxLength={160000}
            style={{ fontFamily: "Menlo, Consolas, monospace", fontSize: 12 }} spellCheck={false} autoCapitalize="off" autoCorrect="off"
            aria-label={t("集合 JSON")} onChange={(event) => { setSource(event.target.value); setSourceError(""); setNotice(""); }} />
          {!readOnly && (
            <Flexbox horizontal gap={6} justify="flex-end">
              <Button htmlType="button" size="small" variant="outline" onClick={() => applySource(true)}>{t("格式化")}</Button>
              <Button htmlType="button" size="small" variant="outline" onClick={() => validateSource()}>{t("校验")}</Button>
            </Flexbox>
          )}
        </Flexbox>
      )}
      <Feedback inline error={sourceError || error} message={notice || undefined} />
    </Flexbox>
  );
});

function ManualAddDialog({ onClose, onAdd, busy, saveError, initial }: {
  onClose: () => void;
  onAdd: (name: string, catalog: HintCatalog) => Promise<boolean>;
  busy: boolean;
  saveError?: string;
  initial?: TerminalHintCustomSet;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const editor = useRef<CatalogEditorHandle>(null);
  const [name, setName] = useState(initial?.name ?? "");
  const [catalog, setCatalog] = useState<HintCatalog>(() => initial ? hintCatalogForSet(initial) : { version: 1, commands: [] });
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const locked = busy || submitting || aiBusy;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (aiBusy) return;
    try {
      const resolved = editor.current?.resolve();
      if (!resolved) return;
      if (!resolved.name) { setError(t("请输入集合名称")); return; }
      if (!resolved.catalog.commands.length) { setError(t("至少添加一个命令")); return; }
      if (resolved.catalog.commands.length > MAX_HINT_SET_COMMANDS) {
        setError(t("命令最多 {{count}} 条，每条最多 {{length}} 字符", { count: MAX_HINT_SET_COMMANDS, length: MAX_HINT_COMMAND_LENGTH }));
        return;
      }
      const normalized = normalizeHintCatalog({ name: resolved.name, commands: resolved.catalog.commands });
      setError("");
      setSubmitting(true);
      if (await onAdd(resolved.name, normalized)) onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("集合格式无效"));
    } finally { setSubmitting(false); }
  }

  return (
    <Modal open onCancel={() => { if (!locked) onClose(); }} title={initial ? t("编辑集合") : t("手动添加")} width={DIALOG_WIDTH}
      maskClosable={!locked}
      footer={(
        <>
          <Button htmlType="button" variant="outline" disabled={locked} onClick={onClose}>{t("取消")}</Button>
          <Button htmlType="submit" form={formId} variant="primary" loading={submitting || busy} disabled={locked}>{initial ? t("保存") : t("添加集合")}</Button>
        </>
      )}>
      <form id={formId} onSubmit={submit}>
        <CatalogEditor ref={editor} name={name} onNameChange={setName} catalog={catalog} onCatalogChange={setCatalog}
          error={error || saveError} onAiBusyChange={setAiBusy} />
      </form>
    </Modal>
  );
}

function AiAddDialog({ onClose, onAdd, busy, saveError }: {
  onClose: () => void;
  onAdd: (name: string, catalog: HintCatalog, source: string) => Promise<boolean>;
  busy: boolean;
  saveError?: string;
}) {
  const { t } = useTranslation();
  const sourceForm = useId();
  const draftForm = useId();
  const editor = useRef<CatalogEditorHandle>(null);
  const [name, setName] = useState("");
  const [input, setInput] = useState("");
  const [draftName, setDraftName] = useState("");
  const [draftCatalog, setDraftCatalog] = useState<HintCatalog>({ version: 1, commands: [] });
  const [source, setSource] = useState("ai");
  const [stage, setStage] = useState<"source" | "draft">("source");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [error, setError] = useState("");
  const extractAbort = useRef<AbortController | null>(null);
  useEffect(() => () => { extractAbort.current?.abort(); }, []);

  async function extract(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!input.trim()) { setError(t("请输入资料链接或文本")); return; }
    extractAbort.current?.abort();
    const controller = new AbortController();
    extractAbort.current = controller;
    setError("");
    setLoading(true);
    try {
      const answer = await api<{ draft: { name: string; commands: HintSlimNode[] } }>("/api/terminal-hint-sets/ai", "POST", {
        name: name.trim(), input: input.trim(),
      }, controller.signal);
      if (controller.signal.aborted) return;
      setDraftName(answer.draft.name);
      setDraftCatalog(normalizeHintCatalog({ name: answer.draft.name, commands: answer.draft.commands }));
      try {
        const parsed = new URL(input.trim());
        setSource((parsed.origin + parsed.pathname).slice(0, MAX_HINT_SET_SOURCE));
      } catch { setSource("ai"); }
      setStage("draft");
    } catch (failure) { if (!controller.signal.aborted) setError(errorMessage(failure)); }
    finally {
      if (extractAbort.current === controller) extractAbort.current = null;
      setLoading(false);
    }
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (aiBusy) return;
    try {
      const resolved = editor.current?.resolve();
      if (!resolved) return;
      if (!resolved.name) { setError(t("请输入集合名称")); return; }
      if (!resolved.catalog.commands.length) { setError(t("至少添加一个命令")); return; }
      const normalized = normalizeHintCatalog({ name: resolved.name, commands: resolved.catalog.commands });
      setError("");
      setSaving(true);
      if (await onAdd(resolved.name, normalized, source)) onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("集合格式无效"));
    } finally { setSaving(false); }
  }

  const locked = busy || loading || saving || aiBusy;
  return (
    <Modal open onCancel={() => { if (!locked) onClose(); }} title={stage === "source" ? t("AI 添加") : (
      <Flexbox horizontal align="center" gap={6}>
        <span>{t("AI 提炼结果")}</span>
        <HelpTip label={t("AI 提炼结果")} help={t("可修改名称、命令树和 JSON，确认后才会保存。")} />
      </Flexbox>
    )}
      width={DIALOG_WIDTH} maskClosable={!locked}
      footer={stage === "source" ? (
        <>
          <Button htmlType="button" variant="outline" disabled={locked} onClick={onClose}>{t("取消")}</Button>
          <Button htmlType="submit" form={sourceForm} variant="primary" loading={loading} disabled={locked}>
            {loading ? t("AI 正在提炼命令…") : t("提炼命令")}
          </Button>
        </>
      ) : (
        <>
          <Button htmlType="button" variant="outline" disabled={locked} onClick={onClose}>{t("取消")}</Button>
          <Button htmlType="submit" form={draftForm} variant="primary" loading={saving || busy} disabled={locked}>
            {t("确认新增")}
          </Button>
        </>
      )}>
      {stage === "source" ? (
        <form id={sourceForm} onSubmit={extract}>
          <Flexbox gap={12}>
            <Field label={t("集合名称")} htmlFor={`${sourceForm}-name`} help={t("名称可选；留空时由模型或链接生成。")}>
              <Input id={`${sourceForm}-name`} value={name} maxLength={MAX_HINT_SET_NAME}
                onChange={(event) => setName(event.target.value)} />
            </Field>
            <Field label={t("链接或资料文本")} htmlFor={`${sourceForm}-input`}
              help={t("支持公开的 http/https 链接，或直接粘贴资料文本。AI 只生成草稿，确认前不会保存。")}>
              <TextArea id={`${sourceForm}-input`} value={input} autoSize={{ minRows: 8, maxRows: 18 }} maxLength={100000}
                spellCheck={false} onChange={(event) => setInput(event.target.value)} />
            </Field>
            <Feedback inline error={error || saveError} />
          </Flexbox>
        </form>
      ) : (
        <form id={draftForm} onSubmit={confirm}>
          <Flexbox gap={12}>
            <CatalogEditor ref={editor} name={draftName} onNameChange={setDraftName} catalog={draftCatalog}
              onCatalogChange={setDraftCatalog} error={error || saveError} onAiBusyChange={setAiBusy} />
          </Flexbox>
        </form>
      )}
    </Modal>
  );
}

function CommandsDialog({ item, onClose }: { item: TerminalHintCustomSet; onClose: () => void }) {
  const { t } = useTranslation();
  const catalog = hintCatalogForSet(item);
  return (
    <Modal open onCancel={onClose} title={t("查看命令")} width={DIALOG_WIDTH}
      footer={<Button htmlType="button" variant="outline" onClick={onClose}>{t("关闭")}</Button>}>
      <Flexbox gap={8}>
        <Text type="secondary" fontSize={12}>{t("{{count}} 个根命令", { count: catalog.commands.length })}</Text>
        <CatalogEditor readOnly name={item.name} onNameChange={() => {}} catalog={catalog} onCatalogChange={() => {}} />
      </Flexbox>
    </Modal>
  );
}

export function TerminalHintSetsPanel() {
  const { t } = useTranslation();
  const resource = useResource<TerminalHintSetsStore>("/api/terminal-hint-sets");
  const action = useAction();
  const [manualOpen, setManualOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [viewing, setViewing] = useState<TerminalHintCustomSet>();
  const [deleting, setDeleting] = useState<TerminalHintCustomSet>();
  const [editing, setEditing] = useState<TerminalHintCustomSet>();
  const [tab, setTab] = useState("motty");
  const [motty, setMotty] = useState<HintCatalog | null>(null);
  useEffect(() => { let live = true; void loadHintCatalog().then((value) => { if (live) setMotty(value); }); return () => { live = false; }; }, []);
  const store = resource.data ?? defaultTerminalHintSets();

  async function persist(next: TerminalHintSetsStore) {
    const saved = await api<TerminalHintSetsStore>("/api/terminal-hint-sets", "PUT", next);
    const remembered = rememberTerminalHintSets(saved);
    resource.setData(remembered);
    return remembered;
  }

  function save(next: TerminalHintSetsStore, message: string) {
    return action.perform(() => persist(next).then(() => undefined), message);
  }

  function addCustom(name: string, catalog: HintCatalog, source: string) {
    return action.perform(async () => {
      const item: TerminalHintCustomSet = {
        id: `hint-${crypto.randomUUID()}`, name, enabled: true, commands: hintCommandsFromCatalog(catalog), catalog,
        descriptions: {}, source,
      };
      await persist({ ...store, custom: [...store.custom, item] });
    }, t("已添加自定义集合"));
  }

  function toggleCustom(id: string, enabled: boolean) {
    if (action.busy) return;
    void save({
      ...store,
      custom: store.custom.map((item) => item.id === id ? { ...item, enabled } : item),
    }, t("终端提示命令集已保存"));
  }

  async function deleteCustom(item: TerminalHintCustomSet) {
    await persist({ ...store, custom: store.custom.filter((entry) => entry.id !== item.id) });
    action.setMessage(t("集合已删除"));
  }

  return (
    <Block variant="outlined" padding={16}>
      <Flexbox gap={12}>
        <Flexbox horizontal align="center" gap={6}>
          <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("终端提示命令集")}</Text>
          <HelpTip label={t("终端提示命令集")} help={t("启用集合的整行命令继续和历史记录合并；目录就绪后，子命令与参数提示由内置引擎提供。")} />
        </Flexbox>
        <Feedback inline error={resource.error || undefined} />
        <Feedback error={action.error || undefined} message={action.message} />
        {resource.error && (
          <div><Button htmlType="button" size="small" variant="outline" loading={resource.refreshing} onClick={resource.reload}>{t("重试")}</Button></div>
        )}

        <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
          <div style={{ flex: "0 1 auto", minWidth: 0 }}>
            <Tabs activeKey={tab} onChange={setTab} items={[
              { key: "motty", label: t("内置集合") },
              { key: "custom", label: t("自定义集合") },
            ]} />
          </div>
          {tab === "custom" && (
          <Flexbox horizontal gap={6} style={{ marginLeft: "auto", flexWrap: "wrap" }}>
            <Button htmlType="button" size="small" variant="outline" icon={Plus} disabled={action.busy}
              onClick={() => { action.setError(""); setManualOpen(true); }}>{t("手动添加")}</Button>
            <Button htmlType="button" size="small" variant="outline" icon={Sparkles} disabled={action.busy}
              onClick={() => { action.setError(""); setAiOpen(true); }}>{t("AI 添加")}</Button>
          </Flexbox>
          )}
        </Flexbox>
        {tab === "motty" ? (
          motty
            ? <CatalogTree catalog={motty} readOnly onChange={() => {}} />
            : <Text type="secondary" fontSize={13}>{t("目录加载中…")}</Text>
        ) : (
          <Flexbox gap={12}>
            {!store.custom.length && !resource.error && <Text type="secondary" fontSize={13}>{t("暂无自定义集合")}</Text>}
            {store.custom.map((item) => (
              <Flexbox key={item.id} gap={8}
                style={{ borderTop: "1px solid var(--lobe-color-border)", paddingTop: 8 }}>
                <Flexbox horizontal align="center" gap={8} style={{ flexWrap: "wrap" }}>
                  <Flexbox gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <Text strong fontSize={14} style={{ wordBreak: "break-all" }}>{item.name}</Text>
                    <Text type="secondary" fontSize={12}>
                      {t("{{count}} 个根命令", { count: rootCount(item) })}
                      {sourceLabel(item.source, t("手动"), "AI") ? ` · ${sourceLabel(item.source, t("手动"), "AI")}` : ""}
                    </Text>
                  </Flexbox>
                  <Switch checked={item.enabled} disabled={action.busy} aria-label={t("启用 {{name}}", { name: item.name })}
                    onChange={(enabled) => toggleCustom(item.id, enabled)} />
                  <Button htmlType="button" size="small" variant="outline" onClick={() => setViewing(item)}>{t("查看命令")}</Button>
                  <Button htmlType="button" size="small" variant="outline" disabled={action.busy} onClick={() => { action.setError(""); setEditing(item); }}>{t("编辑")}</Button>
                  <Button htmlType="button" size="small" variant="ghost" danger disabled={action.busy}
                    onClick={() => setDeleting(item)}>{t("删除")}</Button>
                </Flexbox>
              </Flexbox>
            ))}
          </Flexbox>
        )}
      </Flexbox>
      {editing && <ManualAddDialog busy={action.busy} saveError={action.error} initial={editing} onClose={() => setEditing(undefined)}
        onAdd={(name, catalog) => action.perform(async () => {
          await persist({
            ...store,
            custom: store.custom.map((set) => set.id === editing.id ? {
              ...set, name, catalog, commands: hintCommandsFromCatalog(catalog),
            } : set),
          });
        }, t("已保存集合"))} />}
      {manualOpen && <ManualAddDialog busy={action.busy} saveError={action.error} onClose={() => setManualOpen(false)}
        onAdd={(name, catalog) => addCustom(name, catalog, "manual")} />}
      {aiOpen && <AiAddDialog busy={action.busy} saveError={action.error} onClose={() => setAiOpen(false)} onAdd={addCustom} />}
      {viewing && <CommandsDialog item={viewing} onClose={() => setViewing(undefined)} />}
      {deleting && (
        <ConfirmAction title={t("删除")} description={t("删除「{{name}}」？", { name: deleting.name })}
          label={t("删除")} onClose={() => setDeleting(undefined)}
          action={async () => {
            await deleteCustom(deleting);
          }}>
          <Text type="secondary" fontSize={13}>{t("该集合及其中的命令将被移除。")}</Text>
        </ConfirmAction>
      )}
    </Block>
  );
}
