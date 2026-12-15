import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { PaletteEntry } from "../generated/PaletteEntry";
import type { PaletteScope } from "../generated/PaletteScope";
import type { PaletteRequest } from "../generated/PaletteRequest";
import type { PaletteResult } from "../generated/PaletteResult";
import type { DaemonClient } from "../features/daemon/client";
import { auditText } from "../features/automation/auditMask";
import { utf8ByteLength } from "../features/schedule/scheduleText";
import { useI18n } from "../i18n";
import { cyclePanelTab } from "./dialogFocus";
import "./commandLibrary.css";

type Page = Extract<PaletteResult, { kind: "page" }>;
type Preview = Extract<PaletteResult, { kind: "preview" }>;
type Client = Pick<DaemonClient, "terminalPalette"> | undefined;
type Scope = PaletteScope | "all";
export type LibraryView = { scope: Scope; edit?: PaletteEntry | "new" };
type Props = {
  client: Client;
  target: string;
  session?: string;
  view: LibraryView;
  navigate: (view: LibraryView) => void;
  libraryOnly?: boolean;
};

const TEMPLATE_NAME_MAX_BYTES = 160;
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

// Only the latest query/window can update the view, even if a remote daemon
// returns an older page last. No off-screen pages accumulate in memory.
export function usePaletteSearch(client: Client, scope: Scope, query: string, offset = 0) {
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify([scope, query, offset, revision]);
  const [result, setResult] = useState<{ key: string; client: Client; page?: Page; failedScope?: PaletteScope }>();
  useEffect(() => {
    if (!client?.terminalPalette || query === masked) return;
    let live = true;
    const read = async (section: PaletteScope) => {
      const page = await client.terminalPalette!({ action: "search", scope: section, query, offset,
        limit: scope === "all" ? 5 : 72 });
      if (page.kind !== "page") throw new Error("Unexpected page");
      return page;
    };
    const timer = setTimeout(async () => {
      try {
        if (scope === "all" && query.trim()) {
          const [templates, recent] = await Promise.all([
            read("templates").catch(() => undefined),
            read("recent").catch(() => undefined),
          ]);
          if (!live) return;
          const entries = [...(templates?.entries ?? []), ...(recent?.entries ?? [])];
          setResult({
            key, client,
            page: templates || recent ? { kind: "page", entries: entries.map(safeEntry),
              total: (templates?.total ?? 0) + (recent?.total ?? 0) } : undefined,
            failedScope: templates && !recent ? "recent" : recent && !templates ? "templates" : undefined,
          });
          return;
        }
        const page = await read(scope === "recent" ? "recent" : "templates");
        if (!live) return;
        const entries = scope === "all" ? page.entries.filter(e => e.pinned) : page.entries;
        setResult({ key, client, page: { ...page, entries: entries.map(safeEntry) } });
      } catch {
        if (live) setResult({ key, client });
      }
    }, query && !offset ? 180 : 40);
    return () => { live = false; clearTimeout(timer); };
  }, [client, key, scope, query, offset]);
  const current = result?.key === key && result.client === client;
  return {
    page: current ? result.page : undefined,
    failed: !client?.terminalPalette || (current && (!result.page || !!result.failedScope)),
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
export function CommandLibrary(props: Props) {
  const { view, navigate, client } = props;
  const { t, language } = useI18n();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [top, setTop] = useState(0);
  const [total, setTotal] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const start = Math.max(0, Math.floor(top / ROW) - 4);
  const offset = Math.floor(start / 32) * 32;
  const { page, failed, reload } = usePaletteSearch(client, view.scope, query, offset);
  useEffect(() => {
    if (page) setTotal(page.total);
  }, [page]);
  const count = page?.total ?? total;
  const rows = page?.entries.slice(start - offset, start - offset + 18) ?? [];
  const emptySearch = !!page && count === 0 && query.trim().length > 0;
  const changeQuery = (value: string) => {
    setQuery(safeCommand(value)); setSelected(0); setTop(0); setTotal(0);
    if (list.current) list.current.scrollTop = 0;
  };
  const keyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || !count) return;
    if (e.shiftKey && (e.key === "Home" || e.key === "End")) return;
    const box = list.current!;
    const delta = Math.max(1, Math.floor(box.clientHeight / ROW));
    const keys: Record<string, number> = { ArrowDown: selected + 1, ArrowUp: selected - 1,
      PageDown: selected + delta, PageUp: selected - delta, Home: 0, End: count - 1 };
    if (e.key === "Enter") {
      e.preventDefault();
      const entry = rows[selected - start];
      if (entry?.pattern && !e.repeat) navigate({ ...view, edit: entry });
    } else if (Object.hasOwn(keys, e.key)) {
      e.preventDefault();
      const next = Math.max(0, Math.min(count - 1, keys[e.key]));
      setSelected(next);
      if (next * ROW < box.scrollTop) box.scrollTop = next * ROW;
      if ((next + 1) * ROW > box.scrollTop + box.clientHeight) box.scrollTop = (next + 1) * ROW - box.clientHeight;
      setTop(box.scrollTop);
    }
  };
  return <div className="command-palette library">
    <LibraryNav scope={view.scope} navigate={navigate} libraryOnly={props.libraryOnly} />
    <label className="palette-query-label" htmlFor={id}>{t("library.search")}</label>
    <input id={id} autoFocus ref={input} className="palette-input" value={query} autoComplete="off"
      placeholder={t("library.search")} role="combobox"
      aria-invalid={query === masked || undefined} aria-describedby={id + "-status"}
      aria-errormessage={query === masked ? id + "-status" : undefined}
      aria-controls="library-list" aria-expanded="true" aria-autocomplete="list"
      aria-activedescendant={rows[selected - start] ? "library-item-" + selected : undefined}
      onKeyDown={keyDown} onChange={e => changeQuery(e.target.value)} />
    {query === masked ? <p id={id + "-status"} role="alert">{t("library.palette_sensitive")}</p> :
      failed ? <p role="alert"><span id={id + "-status"}>{t("library.error")}</span> <button type="button" onClick={() => {
      input.current?.focus(); reload();
    }}>{t("library.retry")}</button></p> :
      <p id={id + "-status"} role="status">{!page ? t("library.loading") :
        !count ? t(query.trim() ? "library.none" : view.scope === "recent" ? "library.noRecent" : "library.noTemplates")
          : t("library.count", { n: count })}
        {emptySearch ? <>{" "}<button type="button" onClick={() => {
          changeQuery("");
          input.current?.focus();
        }}>{t("library.clearSearch")}</button></> : null}</p>}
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
        {rows.map((row, i) => {
          const index = start + i;
          return <button type="button" key={row.id} id={"library-item-" + index} tabIndex={-1}
            role="option" aria-posinset={index + 1} aria-setsize={count} aria-selected={selected === index}
            style={{ top: index * ROW, height: ROW }} disabled={!row.pattern}
            onClick={() => navigate({ ...view, edit: row })}>
            <span>{row.pinned && t("library.pinned") + " · "}{row.name}</span>
            <small>{row.outcome && t("library.state." + row.outcome) + " · "}{new Date(row.at_ms).toLocaleString(language)}</small>
            <code>{row.pattern}</code>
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
  const [preview, setPreview] = useState<Preview>();
  const [confirmed, setConfirmed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const running = useRef(false);
  const previewRef = useRef<HTMLDivElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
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
  const hidden = [name, pattern, ...Object.values(values)].includes(masked);
  const invalid = keys.length > 12 || /\{\{|\}\}/.test(pattern.replace(/\{\{([a-zA-Z_][a-zA-Z_0-9]{0,31})\}\}/g, ""));
  const trimmedName = name.trim();
  const nameBytes = utf8ByteLength(trimmedName);
  const nameTooLong = nameBytes > TEMPLATE_NAME_MAX_BYTES;
  const nameErrorId = name === masked ? id + "-sensitive" : nameTooLong ? id + "-name-length" : undefined;
  const ready = !!pattern.trim() && !hidden && !invalid && !nameTooLong;
  const unchanged = entry && !entry.outcome && entry.name === name && entry.pattern === pattern;
  const title = trimmedName || t("library.quick");
  const reset = () => { setPreview(undefined); setConfirmed(false); setError(undefined); setNotice(undefined); setDeleting(false); };
  const cancelDelete = () => {
    if (running.current) return;
    setDeleting(false);
    deleteButton.current?.focus();
  };
  async function send(request: PaletteRequest) {
    if (running.current) return;
    const revision = accessRevision.current;
    running.current = true;
    setBusy(true);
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
        navigate({ scope: "templates" });
      }
    } catch (e) {
      if (request.action === "preview" && revision !== accessRevision.current) return;
      const code = (e as { details?: { reason_code?: string } })?.details?.reason_code;
      if (code === "palette_sensitive") setValues({});
      setError(code && ["palette_variables", "palette_sensitive", "palette_full", "palette_format",
        "palette_session", "palette_expired", "palette_confirm"].includes(code)
        ? code : request.action === "execute" ? "uncertain" : "error");
    } finally {
      if (request.action === "execute") { setPreview(undefined); setConfirmed(false); }
      running.current = false;
      setBusy(false);
    }
  }
  return <div className="library library-editor" onKeyDown={e => {
    if (e.key === "Enter" && e.repeat) e.preventDefault();
    if (deleting && e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
      e.preventDefault();
      if (!e.repeat) cancelDelete();
    }
  }}>
    <div className="library-nav">
      <button type="button" disabled={busy} onClick={() => navigate({ scope: view.scope })}>← {t("library.back")}</button>
      <strong id={id + "-editor"}>{entry ? t("library.reuse") : t("library.new")}</strong>
    </div>
    <p id={id + "-target"}>{session ? t("library.target", { target }) : t("library.palette_session")}</p>
    <fieldset disabled={busy} aria-labelledby={id + "-editor"} aria-describedby={id + "-target"}>
      <label htmlFor={id + "-name"}>{t("library.name")}
        <input id={id + "-name"} autoFocus={!entry} autoComplete="off" value={name} maxLength={TEMPLATE_NAME_MAX_BYTES}
          aria-invalid={!!nameErrorId || undefined} aria-describedby={nameErrorId} aria-errormessage={nameErrorId}
          onChange={e => { reset(); setName(safeCommand(e.target.value)); }} />
      </label>
      {nameTooLong && <p id={id + "-name-length"} role="alert">
        {t("library.nameTooLong", { max: TEMPLATE_NAME_MAX_BYTES, bytes: nameBytes })}
      </p>}
      <label htmlFor={id + "-pattern"}>{t("library.pattern")}
        <textarea id={id + "-pattern"} autoFocus={!!entry && keys.length === 0} rows={3} spellCheck={false} autoComplete="off" value={pattern}
          aria-invalid={pattern === masked || invalid || undefined}
          aria-errormessage={pattern === masked ? id + "-sensitive" : invalid ? id + "-invalid" : undefined}
          aria-describedby={[id + "-hint", pattern === masked && id + "-sensitive", invalid && id + "-invalid"].filter(Boolean).join(" ")}
          onChange={e => { reset(); setValues({}); setPattern(safeCommand(e.target.value)); }} />
      </label>
      <small id={id + "-hint"}>{t("library.hint")}</small>
      {keys.slice(0, 12).map((key, i) => <label key={key} htmlFor={id + "-variable-" + i}>{t("library.variable", { key })}
        <input id={id + "-variable-" + i} autoFocus={!!entry && i === 0} autoComplete="off" spellCheck={false} value={Object.hasOwn(values, key) ? values[key] : ""}
          aria-invalid={values[key] === masked || undefined} aria-describedby={values[key] === masked ? id + "-sensitive" : undefined}
          aria-errormessage={values[key] === masked ? id + "-sensitive" : undefined}
          onChange={e => { reset(); setValues({ ...values, [key]: safeCommand(e.target.value) }); }} />
      </label>)}
      {hidden && <p id={id + "-sensitive"} role="alert">{t("library.palette_sensitive")}</p>}
      {invalid && <p id={id + "-invalid"} role="alert">{t("library.palette_variables")}</p>}
      <div className="library-nav">
        {unchanged ? <>
          <button type="button" onClick={() => void send({ action: "pin", id: entry.id, pinned: !pinned })}>{t(pinned ? "library.unpin" : "library.pin")}</button>
          <button ref={deleteButton} type="button" aria-expanded={deleting} aria-controls={deleting ? id + "-delete" : undefined}
            onClick={() => { reset(); setDeleting(!deleting); }}>{t("library.delete")}</button>
        </> : <>
          <label htmlFor={id + "-pin"}><input id={id + "-pin"} type="checkbox" checked={pinned} onChange={e => setPinned(e.target.checked)} />{t("library.pin")}</label>
          <button type="button" disabled={!ready || !trimmedName} onClick={() => void send({ action: "save", name: title, pattern, pinned })}>
            {t(entry ? "library.copy" : "library.save")}
          </button>
        </>}
        <button type="button" className="library-add" disabled={!ready || !session || keys.some(k => !Object.hasOwn(values, k) || !values[k])}
          onClick={() => { reset(); if (session) void send({ action: "preview", session_id: session, name: title, pattern, values }); }}>
          {t("library.preview")}
        </button>
      </div>
      {deleting && entry && <div id={id + "-delete"} className="library-nav" role="group"
        aria-labelledby={id + "-delete-name"} onKeyDown={cyclePanelTab}>
        <strong id={id + "-delete-name"}>{title}</strong>
        <button type="button" autoFocus aria-keyshortcuts="Escape" onClick={cancelDelete}>{t("terminal.close.cancel")}</button>
        <button type="button" aria-describedby={id + "-delete-name"} onClick={() => void send({ action: "delete", id: entry.id })}>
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
    {busy && <p role="status">{t("library.loading")}</p>}
    {(error || notice) && <p ref={doneRef} tabIndex={-1} role={error ? "alert" : "status"}>{t("library." + (error ?? notice))}</p>}
    {notice || error === "uncertain" ? <button type="button" disabled={busy} onClick={() => navigate({ scope: "recent" })}>{t("library.recent")}</button> : null}
  </div>;
}
