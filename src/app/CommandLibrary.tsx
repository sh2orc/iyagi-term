import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { PaletteEntry } from "../generated/PaletteEntry";
import type { PaletteScope } from "../generated/PaletteScope";
import type { PaletteRequest } from "../generated/PaletteRequest";
import type { PaletteResult } from "../generated/PaletteResult";
import type { DaemonClient } from "../features/daemon/client";
import { AUTOMATION_LIMITS } from "../features/automation/automationSpec";
import { auditText } from "../features/automation/auditMask";
import { utf8ByteLength } from "../features/schedule/scheduleText";
import { useI18n } from "../i18n";
import { cyclePanelTab } from "./dialogFocus";
import "./commandLibrary.css";
import "./commandPaletteContrast.css";

type Page = Extract<PaletteResult, { kind: "page" }>;
type Preview = Extract<PaletteResult, { kind: "preview" }>;
type Client = Pick<DaemonClient, "terminalPalette"> | undefined;
type Scope = PaletteScope | "all";
export type LibraryView = { scope: Scope; edit?: PaletteEntry | "new"; search?: { client: Client; query: string } };
type Props = {
  client: Client;
  target: string;
  session?: string;
  view: LibraryView;
  navigate: (view: LibraryView) => void;
  libraryOnly?: boolean;
};

const TEMPLATE_NAME_MAX_BYTES = 160;
const invalidLineCharacters = /[\p{Cc}\u2028-\u202e\u2066-\u2069]/u;
const VARIABLE_MAX_BYTES = 256;
const masked = "[redacted]";
export function safeCommand(value: string) {
  if (value.includes(masked) || (value.includes("://") && value.includes("@"))) return masked;
  for (const [, key] of value.matchAll(/\{\{(\w+)\}\}/g)) {
    if (auditText(key + "=x") === masked) return masked;
  }
  return auditText(value);
}

function safeEntry(row: PaletteEntry): PaletteEntry {
  return safeCommand(row.name) === masked || safeCommand(row.pattern) === masked
    ? { ...row, name: masked, pattern: "" } : row;
}

function isQueryLimitError(error: unknown) {
  return (error as { details?: { reason_code?: string } })?.details?.reason_code === "palette_format";
}

// Only the latest query/window can update the view, even if a remote daemon
// returns an older page last. No off-screen pages accumulate in memory.
export function usePaletteSearch(client: Client, scope: Scope, query: string, offset = 0) {
  const [revision, setRevision] = useState(0);
  // 검색어를 지웠다가 다시 입력해도 이전 조회 결과를 선택할 수 없도록 요청별로 구분한다.
  const search = useMemo(() => ({ client, scope, query }), [client, scope, query]);
  const key = useMemo(() => ({ search, offset, revision }), [search, offset, revision]);
  const [result, setResult] = useState<{ key: typeof key; page?: Page; failedScope?: PaletteScope; failedKey?: typeof key; invalidQuery?: boolean }>();
  useEffect(() => {
    if (!client?.terminalPalette || query === masked) return;
    let live = true;
    const read = async (section: PaletteScope) => {
      const page = await client.terminalPalette!({ action: "search", scope: section, query, offset,
        limit: scope === "all" ? 5 : 72 });
      if (page.kind !== "page" || !Array.isArray(page.entries) ||
          page.entries.some(entry => typeof entry?.name !== "string" || typeof entry.pattern !== "string")) {
        throw new Error("Unexpected page");
      }
      return page;
    };
    const timer = setTimeout(async () => {
      try {
        if (scope === "all" && query.trim()) {
          // 두 조회에 공통인 검색어 제한은 개별 목록의 연결 실패와 구분한다.
          const readSection = (section: PaletteScope) => read(section).catch(error => {
            if (isQueryLimitError(error)) throw error;
            return undefined;
          });
          const [templates, recent] = await Promise.all([readSection("templates"), readSection("recent")]);
          if (!live) return;
          const entries = [...(templates?.entries ?? []), ...(recent?.entries ?? [])];
          setResult({
            key,
            page: templates || recent ? { kind: "page", entries: entries.map(safeEntry),
              total: (templates?.total ?? 0) + (recent?.total ?? 0) } : undefined,
            failedScope: templates && !recent ? "recent" : recent && !templates ? "templates" : undefined,
          });
          return;
        }
        const page = await read(scope === "recent" ? "recent" : "templates");
        if (!live) return;
        const entries = scope === "all" ? page.entries.filter(e => e.pinned) : page.entries;
        setResult({ key, page: { ...page, entries: entries.map(safeEntry) } });
      } catch (error) {
        if (isQueryLimitError(error)) {
          if (live) setResult({ key, invalidQuery: true });
          return;
        }
        // 같은 검색의 마지막 정상 구간은 재시도 중에도 표시용으로 남긴다.
        if (live) setResult(last => last?.key.search === search && last.page
          ? { ...last, failedKey: key } : { key });
      }
    }, query && !offset ? 180 : 40);
    return () => { live = false; clearTimeout(timer); };
  }, [client, key, search, scope, query, offset]);
  const current = result?.key === key;
  return {
    page: current ? result.page : undefined,
    invalidQuery: current && result.invalidQuery,
    previous: !current && result?.key.search === search && result.page
      ? { offset: result.key.offset, entries: result.page.entries } : undefined,
    failed: !client?.terminalPalette || result?.failedKey === key || (current && (!result.page || !!result.failedScope)),
    failedScope: current ? result.failedScope : undefined,
    reload: () => setRevision(n => n + 1),
  };
}

export function LibraryNav({ scope, navigate, libraryOnly }: { scope: Scope; navigate: Props["navigate"]; libraryOnly?: boolean }) {
  const { t } = useI18n();
  return <div className="library-nav" role="group" aria-label={t("library.scope")}>
    {(["all", "templates", "recent"] as const).filter(key => !libraryOnly || key !== "all").map(key =>
      <button type="button" key={key} aria-pressed={scope === key} onClick={() => navigate({ scope: key })}>
        {t("library." + key)}
      </button>)}
    <button type="button" className="library-add" onClick={() => navigate({ scope, edit: "new" })}>
      + {t("library.new")}
    </button>
  </div>;
}

const ROW = 66;
function selectableEntry(entries: readonly PaletteEntry[], from: number, step: 1 | -1): number | null {
  for (let index = from; index >= 0 && index < entries.length; index += step) {
    if (entries[index].pattern) return index;
  }
  return null;
}

// 선택과 스크롤 위치가 바뀌어도 같은 명령의 표시 내용과 시각은 그대로 쓴다.
const CommandDetails = memo(function CommandDetails({ row }: { row: PaletteEntry }) {
  const { t, language } = useI18n();
  return <>
    <span>{row.pinned && t("library.pinned") + " · "}{row.name}</span>
    <small>{row.outcome && t("library.state." + row.outcome) + " · "}{new Date(row.at_ms).toLocaleString(language)}</small>
    <code>{row.pattern}</code>
  </>;
});

export function CommandLibrary(props: Props) {
  const { view, navigate, client } = props;
  const { t } = useI18n();
  // 편집기에서 목록으로 돌아올 때 다른 호스트에 이전 검색어를 보내지 않는다.
  const [query, setQuery] = useState(view.search && view.search.client === client ? view.search.query : "");
  const openEntry = (edit: PaletteEntry | "new") => navigate({
    scope: view.scope, edit, ...(query ? { search: { client, query } } : {}),
  });
  const [selected, setSelected] = useState(0);
  const [top, setTop] = useState(0);
  const [total, setTotal] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const start = Math.max(0, Math.floor(top / ROW) - 4);
  const offset = Math.floor(start / 32) * 32;
  const { page, previous, failed, invalidQuery, reload } = usePaletteSearch(client, view.scope, query, offset);
  const queryError = query === masked ? t("library.palette_sensitive") : invalidQuery ? t("library.searchLimit") : undefined;
  useEffect(() => {
    if (page) setTotal(page.total);
  }, [page]);
  const count = page?.total ?? total;
  const entries = page?.entries;
  const pageDirection = useRef<1 | -1 | null>(null);
  const nextSelectable = useCallback((from: number, step: 1 | -1) => {
    if (!entries) return null;
    const found = selectableEntry(entries, from, step);
    if (found !== null) return offset + found;
    // 겹쳐 읽는 구간에서도 원래 방향으로 계속 이동한다. 직접 탐색할 때만 다음 구간을 요청한다.
    const boundary = step === 1 ? offset + entries.length : offset - 1;
    if (pageDirection.current && boundary >= 0 && boundary < count) return boundary;
    const fallback = selectableEntry(entries, from, step === 1 ? -1 : 1);
    return fallback === null ? null : offset + fallback;
  }, [entries, offset, count]);
  const selectAndReveal = useCallback((next: number) => {
    setSelected(next);
    const box = list.current;
    if (!box) return;
    if (next * ROW < box.scrollTop) box.scrollTop = next * ROW;
    if ((next + 1) * ROW > box.scrollTop + box.clientHeight) box.scrollTop = (next + 1) * ROW - box.clientHeight;
    setTop(box.scrollTop);
  }, []);
  useEffect(() => {
    if (!entries || selected < offset || selected >= offset + entries.length) return;
    const current = selected - offset;
    if (entries[current].pattern) {
      pageDirection.current = null;
      return;
    }
    const next = nextSelectable(current, pageDirection.current ?? 1);
    if (next !== null) selectAndReveal(next);
  }, [entries, offset, selected, selectAndReveal, nextSelectable]);
  const rows = entries?.slice(start - offset, start - offset + 18) ?? [];
  // 이전 응답은 겹치는 구간의 표시 전용이다. 선택과 실행은 현재 응답만 사용한다.
  const first = previous ? Math.max(start, previous.offset) : start;
  const visible = previous
    ? previous.entries.slice(first - previous.offset, Math.max(0, start + 18 - previous.offset))
    : rows;
  const emptySearch = !!page && count === 0 && query.trim().length > 0;
  const changeQuery = (value: string) => {
    pageDirection.current = null;
    setQuery(safeCommand(value)); setSelected(0); setTop(0); setTotal(0);
    if (list.current) list.current.scrollTop = 0;
  };
  const clearSearch = <button type="button" onClick={() => {
    changeQuery("");
    input.current?.focus();
  }}>{t("library.clearSearch")}</button>;
  const keyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || failed || !count) return;
    // 검색어의 선택 범위를 바꾸는 동안 Enter로 불러올 명령은 유지한다.
    if (e.shiftKey && ["Home", "End", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    const box = list.current!;
    const delta = Math.max(1, Math.floor(box.clientHeight / ROW));
    const keys: Record<string, number> = { ArrowDown: selected + 1, ArrowUp: selected - 1,
      PageDown: selected + delta, PageUp: selected - delta, Home: 0, End: count - 1 };
    if (e.key === "Enter") {
      e.preventDefault();
      const entry = rows[selected - start];
      if (entry?.pattern && !e.repeat) openEntry(entry);
    } else if (Object.hasOwn(keys, e.key)) {
      e.preventDefault();
      let next = Math.max(0, Math.min(count - 1, keys[e.key]));
      const step = next < selected ? -1 : 1;
      pageDirection.current = step;
      const local = next - offset;
      if (entries && local >= 0 && local < entries.length && !entries[local].pattern) {
        const selectable = nextSelectable(local, step);
        if (selectable === null) return;
        next = selectable;
      }
      selectAndReveal(next);
    }
  };
  return <div className="command-palette library">
    <LibraryNav scope={view.scope} libraryOnly={props.libraryOnly}
      navigate={next => next.edit ? openEntry(next.edit) : navigate(next)} />
    <label className="palette-query-label" htmlFor={id}>{t("library.search")}</label>
    <input id={id} autoFocus ref={input} className="palette-input" value={query} autoComplete="off"
      placeholder={t("library.search")} role="combobox"
      aria-invalid={!!queryError || undefined} aria-describedby={id + "-status"}
      aria-errormessage={queryError ? id + "-status" : undefined}
      aria-controls="library-list" aria-expanded="true" aria-autocomplete="list"
      aria-activedescendant={rows[selected - start]?.pattern ? "library-item-" + selected : undefined}
      onKeyDown={keyDown} onChange={e => changeQuery(e.target.value)} />
    {queryError ? <p id={id + "-status"} role="alert">{queryError}{invalidQuery && <> {clearSearch}</>}</p> :
      failed ? <p role="alert"><span id={id + "-status"}>{t("library.error")}</span> <button type="button" onClick={() => {
      input.current?.focus(); reload();
    }}>{t("library.retry")}</button></p> :
      <p id={id + "-status"} role="status">{!page ? t("library.loading") :
        emptySearch ? t("library.none") :
        !count && view.scope === "recent" ? <>{t("library.noRecent")} {t(props.session ? "library.firstRun" : "library.palette_session")}</> :
        !count ? t("library.noTemplates")
          : t("library.count", { n: count })}
        {emptySearch && <> {clearSearch}</>}</p>}
    <div id="library-list" role="listbox" className="library-list" ref={list}
      aria-label={t("library." + view.scope)} aria-busy={!page && !failed && query !== masked}
      onScroll={e => {
        const { scrollTop, clientHeight } = e.currentTarget;
        setTop(scrollTop);
        if ((selected + 1) * ROW <= scrollTop || selected * ROW >= scrollTop + clientHeight) {
          setSelected(Math.ceil(scrollTop / ROW));
        }
      }}>
      <div style={{ height: count * ROW, position: "relative" }} role="presentation">
        {visible.map((row, i) => {
          const index = first + i;
          return <button type="button" key={row.id} id={"library-item-" + index} tabIndex={-1}
            role="option" aria-posinset={index + 1} aria-setsize={count} aria-selected={!previous && !!row.pattern && selected === index}
            style={{ top: index * ROW, height: ROW }} disabled={!!previous || !row.pattern}
            onClick={() => openEntry(row)}>
            <CommandDetails row={row} />
          </button>;
        })}
      </div>
    </div>
  </div>;
}

export function CommandEditor({ client, target, session, view, navigate }: Props) {
  const { t } = useI18n();
  const id = useId();
  const entry = view.edit === "new" ? undefined : view.edit;
  const [name, setName] = useState(entry?.name ?? "");
  const [pattern, setPattern] = useState(entry?.pattern ?? "");
  const [values, setValues] = useState<Record<string, string>>({});
  const [pinned, setPinned] = useState(entry?.pinned ?? false);
  // 저장된 템플릿의 고정 변경은 즉시 저장하고, 이름·본문 수정은 새 사본으로 저장한다.
  const templateChanged = entry
    ? name !== entry.name || pattern !== entry.pattern || (!!entry.outcome && pinned !== entry.pinned)
    : name !== "" || pattern !== "" || pinned;
  // 변수는 템플릿에 저장되지 않으므로 편집기를 떠나기 전에 입력 손실을 알린다.
  const dirty = templateChanged || Object.values(values).some(Boolean);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const [preview, setPreview] = useState<Preview>();
  const [confirmed, setConfirmed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pendingAction, setPendingAction] = useState<PaletteRequest["action"]>();
  const busy = pendingAction !== undefined;
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const running = useRef(false);
  const previewRef = useRef<HTMLDivElement>(null);
  const firstVariable = useRef<HTMLInputElement>(null);
  // 편집기를 열 때만 첫 변수로 이동한다. 본문에 변수를 추가하는 중에는 입력을 빼앗지 않는다.
  useLayoutEffect(() => { firstVariable.current?.focus(); }, []);
  const pinButton = useRef<HTMLButtonElement>(null);
  const restorePinFocus = useRef(false);
  useLayoutEffect(() => {
    if (!restorePinFocus.current) return;
    restorePinFocus.current = false;
    if (document.activeElement === document.body) pinButton.current?.focus();
  }, [pinned]);
  const deleteButton = useRef<HTMLButtonElement>(null);
  // 삭제를 누른 수단은 pointerdown에서 읽는다 — WebKit은 두드림의 클릭을 mouse로 알린다.
  const deletePointer = useRef("");
  const deleteTapAt = useRef(-Infinity);
  // 삭제 확인은 새로 누른 것만 받는다 — 더블클릭의 둘째 클릭이 확인을 도로 닫거나 그 자리에 온 '삭제 확인'을 누르지 않게 한다.
  // shortcut: 터치는 둘째 두드림이 누름 횟수 1로 오기도 해(WebKit) 터치로 띄운 뒤 0.5초 안의 누름도 받지 않는다, 횟수 2로 알리면 뺀다.
  const carriedPress = (event: { detail: number; timeStamp: number }) =>
    event.detail > 1 || (event.detail > 0 && event.timeStamp - deleteTapAt.current < 500);
  const deleteStatus = useRef<HTMLParagraphElement>(null);
  // 확인 단추가 비활성화돼도 Escape가 편집기를 거치도록 초점을 유지한다.
  useLayoutEffect(() => {
    if (busy && deleting) deleteStatus.current?.focus();
  }, [busy, deleting]);
  const doneRef = useRef<HTMLParagraphElement>(null);
  // 같은 세션에서 입력 권한이 바뀌면 초안은 남기고 이전 확인과 늦게 도착한 미리보기만 폐기한다.
  const accessRevision = useRef(0);
  useLayoutEffect(() => {
    accessRevision.current++;
    setPreview(undefined);
    setConfirmed(false);
    setDeleting(false);
  }, [session]);
  useEffect(() => { if (preview) previewRef.current?.focus(); }, [preview]);
  useEffect(() => { if (notice || error) doneRef.current?.focus(); }, [notice, error]);
  const keys = [...new Set([...pattern.matchAll(/\{\{([a-zA-Z_][a-zA-Z_0-9]{0,31})\}\}/g)].map(m => m[1]))];
  // palette.rs의 render와 같은 한도와 문자 범위. 변수 값은 저장하지 않으므로 미리보기에만 적용한다.
  const variables = keys.slice(0, 12).map((key, i) => {
    const value = Object.hasOwn(values, key) ? values[key] : "";
    const fieldId = id + "-variable-" + i;
    const bytes = utf8ByteLength(value);
    const message = value === masked ? undefined
      : bytes > VARIABLE_MAX_BYTES ? t("library.variableTooLong", { max: VARIABLE_MAX_BYTES, bytes })
      : /[^\p{Alphabetic}\p{Number}_.\/:@+-]/u.test(value) ? t("library.variableCharacters") : undefined;
    const errorId = value === masked ? id + "-sensitive" : message ? fieldId + "-error" : undefined;
    return { key, value, fieldId, message, errorId };
  });
  const hidden = [name, pattern, ...Object.values(values)].includes(masked);
  const invalid = keys.length > 12 || /\{\{|\}\}/.test(pattern.replace(/\{\{([a-zA-Z_][a-zA-Z_0-9]{0,31})\}\}/g, ""));
  const patternBytes = utf8ByteLength(pattern);
  const patternTooLong = patternBytes > AUTOMATION_LIMITS.TEXT_MAX_BYTES;
  const invalidLine = invalidLineCharacters.test(pattern);
  const onlySpaces = !!pattern && !pattern.trim() && !invalidLine;
  const patternErrorId = pattern === masked ? id + "-sensitive"
    : invalidLine ? id + "-line"
    : onlySpaces ? id + "-blank"
    : patternTooLong ? id + "-pattern-length" : invalid ? id + "-invalid" : undefined;
  const trimmedName = name.trim();
  const nameBytes = utf8ByteLength(trimmedName);
  const nameTooLong = nameBytes > TEMPLATE_NAME_MAX_BYTES;
  const invalidName = invalidLineCharacters.test(trimmedName);
  const nameErrorId = name === masked ? id + "-sensitive" : invalidName ? id + "-name-characters"
    : nameTooLong ? id + "-name-length" : undefined;
  const ready = !!pattern.trim() && !hidden && !patternErrorId && !nameErrorId;
  const unchanged = entry && !entry.outcome && entry.name === name && entry.pattern === pattern;
  const title = trimmedName || t("library.quick");
  const reset = () => { setPreview(undefined); setConfirmed(false); setError(undefined); setNotice(undefined); setDeleting(false); };
  const cancelDelete = () => {
    if (running.current) return;
    reset();
    deleteButton.current?.focus();
  };
  async function send(request: PaletteRequest) {
    if (running.current) return;
    const revision = accessRevision.current;
    running.current = true;
    setPendingAction(request.action);
    setError(undefined);
    setNotice(undefined);
    try {
      if (!client?.terminalPalette) throw new Error();
      const result = await client.terminalPalette(request);
      if (result.kind === "preview") {
        if (revision !== accessRevision.current) return;
        if (safeCommand(result.command) === masked) { setError("palette_sensitive"); setValues({}); return; }
        setPreview(result);
      } else if (result.kind === "execution") {
        if (result.outcome === "sent") setValues({});
        setNotice(result.outcome);
      } else if (result.kind === "saved") {
        // 고정은 변수 값을 저장하지 않으므로 입력 중이면 편집기를 유지한다.
        if (request.action === "pin" && variables.some(v => v.value)) {
          restorePinFocus.current = true;
          setPinned(request.pinned);
          setDeleting(false);
        } else {
          navigate({ scope: "templates", search: request.action === "pin" ? view.search : undefined });
        }
      }
    } catch (e) {
      if (request.action === "preview" && revision !== accessRevision.current) return;
      const code = (e as { details?: { reason_code?: string } })?.details?.reason_code;
      if (request.action === "execute" && code === "rpc_deadline") {
        setError("executionTimeout");
        return;
      }
      if (code === "palette_sensitive") setValues({});
      setError(code && ["palette_variables", "palette_sensitive", "palette_full", "palette_format",
        "palette_session", "palette_expired", "palette_confirm"].includes(code)
        ? code : request.action === "execute" ? "uncertain" : "error");
    } finally {
      if (request.action === "execute") { setPreview(undefined); setConfirmed(false); }
      running.current = false;
      setPendingAction(undefined);
    }
  }
  return <div className="library library-editor" data-unsaved-command={dirty || undefined} onKeyDown={e => {
    if (e.key === "Enter" && e.repeat) e.preventDefault();
    if (deleting && e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
      e.preventDefault();
      if (!e.repeat) cancelDelete();
    }
  }}>
    <div className="library-nav">
      <button type="button" disabled={busy} onClick={() => {
        if (!dirty || window.confirm(t("library.discardChanges"))) navigate({ scope: view.scope, search: view.search });
      }}>← {t("library.back")}</button>
      <strong id={id + "-editor"}>{entry ? t("library.reuse") : t("library.new")}</strong>
    </div>
    <p id={id + "-target"}>{session ? t("library.target", { target }) : t("library.palette_session")}</p>
    <fieldset disabled={busy} aria-labelledby={id + "-editor"} aria-describedby={id + "-target"}>
      <label htmlFor={id + "-name"}>{t("library.name")}
        <input id={id + "-name"} autoFocus={!entry} autoComplete="off" value={name}
          aria-invalid={!!nameErrorId || undefined} aria-describedby={trimmedName ? nameErrorId : id + "-name-hint"} aria-errormessage={nameErrorId}
          onChange={e => { reset(); setName(safeCommand(e.target.value)); }} />
      </label>
      {!trimmedName && <small id={id + "-name-hint"}>{t("library.nameForSave")}</small>}
      {invalidName && <p id={id + "-name-characters"} role="alert">{t("library.nameCharacters")}</p>}
      {nameTooLong && <p id={id + "-name-length"} role="alert">
        {t("library.nameTooLong", { max: TEMPLATE_NAME_MAX_BYTES, bytes: nameBytes })}
      </p>}
      <label htmlFor={id + "-pattern"}>{t("library.pattern")}
        <textarea id={id + "-pattern"} required autoFocus={!!entry && keys.length === 0} rows={3} spellCheck={false} autoComplete="off" value={pattern}
          aria-invalid={!!patternErrorId || undefined}
          aria-errormessage={patternErrorId}
          aria-describedby={[id + "-hint", patternErrorId].filter(Boolean).join(" ")}
          onChange={e => {
            const next = safeCommand(e.target.value);
            reset();
            setPattern(next);
            // 미리보기에는 수정한 본문에 남은 변수만 보낸다.
            setValues(previous => Object.fromEntries(
              Object.entries(previous).filter(([key]) => next.includes(`{{${key}}}`)),
            ));
          }} />
      </label>
      <small id={id + "-hint"}>
        {t("library.hint")} <span id={id + "-variable-hint"}>{t("library.variableHint")}</span>
      </small>
      {invalidLine && <p id={id + "-line"} role="alert">{t("library.singleLine")}</p>}
      {onlySpaces && <p id={id + "-blank"} role="alert">{t("library.commandRequired")}</p>}
      {variables.map(({ key, value, fieldId, message, errorId }, i) => <div key={key}>
        <label htmlFor={fieldId}>{t("library.variable", { key })}
          <input id={fieldId} ref={i === 0 ? firstVariable : undefined} autoComplete="off" spellCheck={false} value={value}
            aria-invalid={!!errorId || undefined} aria-errormessage={errorId}
            aria-describedby={[errorId, id + "-variable-hint"].filter(Boolean).join(" ")}
            onChange={e => { reset(); setValues({ ...values, [key]: safeCommand(e.target.value) }); }} />
        </label>
        {message && <p id={errorId} role="alert">{message}</p>}
      </div>)}
      {hidden && <p id={id + "-sensitive"} role="alert">{t("library.palette_sensitive")}</p>}
      {patternTooLong && <p id={id + "-pattern-length"} role="alert">
        {t("library.patternTooLong", { max: AUTOMATION_LIMITS.TEXT_MAX_BYTES, bytes: patternBytes })}
      </p>}
      {invalid && <p id={id + "-invalid"} role="alert">{t("library.palette_variables")}</p>}
      <div className="library-nav">
        {unchanged ? <>
          <button ref={pinButton} type="button" onClick={() => void send({ action: "pin", id: entry.id, pinned: !pinned })}>{t(pinned ? "library.unpin" : "library.pin")}</button>
          <button ref={deleteButton} type="button" aria-expanded={deleting} aria-controls={deleting ? id + "-delete" : undefined}
            onPointerDown={event => { deletePointer.current = event.pointerType; }}
            onClick={event => {
              if (carriedPress(event)) return;
              deleteTapAt.current = event.detail > 0 && deletePointer.current === "touch" ? event.timeStamp : -Infinity;
              reset(); setDeleting(!deleting);
            }}>{t("library.delete")}</button>
        </> : <>
          <label htmlFor={id + "-pin"}><input id={id + "-pin"} type="checkbox" checked={pinned} onChange={e => setPinned(e.target.checked)} />{t("library.pin")}</label>
          <button type="button" disabled={!ready || !trimmedName} onClick={() => void send({ action: "save", name: title, pattern, pinned })}>
            {t(entry ? "library.copy" : "library.save")}
          </button>
        </>}
        <button type="button" className="library-add" disabled={!ready || !session || variables.some(v => !v.value || v.errorId)}
          onClick={() => { reset(); if (session) void send({ action: "preview", session_id: session, name: title, pattern, values }); }}>
          {t("library.preview")}
        </button>
      </div>
      {deleting && entry && <div id={id + "-delete"} className="library-nav" role="group"
        aria-labelledby={id + "-delete-name"} onKeyDown={cyclePanelTab}
        onClickCapture={event => { if (carriedPress(event)) event.stopPropagation(); }}>
        <strong id={id + "-delete-name"}>{title}</strong>
        <button type="button" autoFocus aria-keyshortcuts="Escape" onClick={cancelDelete}>{t("terminal.close.cancel")}</button>
        <button type="button" aria-describedby={id + "-delete-name"} onClick={event => {
          if (event.defaultPrevented) return;
          void send({ action: "delete", id: entry.id });
        }}>
          {t("library.confirmDelete")}
        </button>
      </div>}
      {preview && session && <div className="library-preview" ref={previewRef} role="group" tabIndex={0}
        aria-labelledby={id + "-title"} aria-describedby={id + "-target " + id + "-command"}>
        <strong id={id + "-title"}>{t("library.check")}</strong>
        <pre id={id + "-command"}>{preview.command}</pre>
        {preview.high_risk && <label htmlFor={id + "-confirm"}><input id={id + "-confirm"} type="checkbox"
          aria-describedby={id + "-target " + id + "-command"} checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
          {t("library.confirm")}</label>}
        <button type="button" className="primary" disabled={preview.high_risk && !confirmed}
          aria-describedby={id + "-target " + id + "-command"}
          onClick={() => void send({ action: "execute", ticket: preview.ticket, session_id: session, risk_confirmed: confirmed })}>
          {t("library.execute")}
        </button>
      </div>}
    </fieldset>
    {busy && <p ref={deleteStatus} tabIndex={-1} role="status">
      {t(pendingAction === "execute" ? "library.sending" : pendingAction === "save" ? "library.saving" : "library.loading")}
    </p>}
    {(error || notice) && <p ref={doneRef} tabIndex={-1} role={error ? "alert" : "status"}>{t("library." + (error ?? notice))}</p>}
    {notice || error === "uncertain" || error === "executionTimeout" ? <button type="button" disabled={busy} onClick={() => navigate({ scope: "recent" })}>{t("library.recent")}</button> : null}
  </div>;
}
