import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { TerminalProject } from "../generated/TerminalProject";
import { useI18n } from "../i18n";
import { metadataText, safeEnvironment } from "../store/metadata";
import { useWorkbenchStore } from "../store/workbenchStore";
import { useController } from "./controllerContext";
import { cyclePanelTab } from "./dialogFocus";
import "./projects.css";

export function ProjectDialog() {
  const projects = useController().projects!;
  const { t } = useI18n();
  const conflict = useSyncExternalStore(projects.subscribe, projects.failed);
  const pane = useWorkbenchStore(s => s.panes[s.focusedLeafId ?? ""]);
  const [name, setName] = useState(projects.name);
  const [lang, setLang] = useState(pane?.environment?.LANG ?? "");
  const [rows, setRows] = useState<TerminalProject[]>([]);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [saved, setSaved] = useState(false);
  const [confirm, setConfirm] = useState<{ row: TerminalProject; remove: boolean }>();
  const pending = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const run = async (action?: () => Promise<void>) => {
    if (pending.current) return;
    // 실행 단추가 비활성화되어도 확인 영역에 키보드 초점을 유지한다.
    if (confirm) cancel.current?.focus();
    const trigger = document.activeElement;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    setSaved(false);
    try {
      await action?.();
      setRows(await projects.list());
      setSaved(!!action);
      origin.current = null;
      setConfirm(undefined);
    } catch { setFailed(true); }
    finally {
      pending.current = false;
      setBusy(false);
      // 입력 칸은 항상 열려 있다. 저장 중 사용자가 옮긴 초점은 그대로 둔다.
      if (action && !origin.current && (document.activeElement === trigger || document.activeElement === document.body)) {
        input.current?.focus();
      }
    }
  };
  useEffect(() => { void run(); }, []);
  useLayoutEffect(() => {
    if (confirm) cancel.current?.focus();
    else {
      const opener = origin.current;
      if (opener) (opener.isConnected && !opener.disabled ? opener : input.current)?.focus();
      origin.current = null;
    }
  }, [confirm]);
  const dismiss = () => setConfirm(undefined);
  const nameBytes = new TextEncoder().encode(name.trim()).length;
  const nameTooLong = nameBytes > 128;
  const valid = !!name.trim() && metadataText(name) === name && !nameTooLong;
  const save = async () => {
    if (pane && lang !== (pane.environment?.LANG ?? "")) {
      const environment = safeEnvironment({ ...pane.environment, LANG: lang });
      useWorkbenchStore.setState(s => ({ panes: { ...s.panes, [pane.leafId]: { ...pane, environment } } }));
    }
    await projects.save(useWorkbenchStore.getState(), name.trim());
  };
  return <section className="projects" aria-busy={busy} onKeyDown={e => {
    if (!confirm || e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    e.preventDefault();
    if (!busy && !e.repeat) dismiss();
  }}>
    <header><h2 id="projects-title">{t("project.title")}</h2>
      <button type="button" aria-keyshortcuts={confirm ? undefined : "Escape"}
        onClick={() => useWorkbenchStore.getState().closeModal()}>{t("project.close")}</button>
    </header>
    <p id="projects-hint" className="muted">{t("project.hint")}</p>
    <label htmlFor="project-name">{t("project.name")}
      <input id="project-name" ref={input} autoFocus autoComplete="off" value={name} maxLength={128} aria-invalid={!valid}
        aria-describedby={`project-name-help${nameTooLong ? " project-name-length" : ""}`}
        aria-errormessage={nameTooLong ? "project-name-length" : undefined}
        onChange={e => { setName(e.target.value); setSaved(false); }} />
    </label>
    <small id="project-name-help">{t("project.nameHelp")}</small>
    {nameTooLong ? <small id="project-name-length" className="setting-error" role="alert">
      {t("project.nameTooLong", { bytes: nameBytes })}
    </small> : null}
    {pane && <label htmlFor="project-locale">{t("project.locale")}
      <select id="project-locale" value={lang} onChange={e => { setLang(e.target.value); setSaved(false); }}>
        <option value="">{t("project.inherit")}</option>
        {[...new Set(["ko_KR.UTF-8", "en_US.UTF-8", "ja_JP.UTF-8", "C.UTF-8", pane.environment?.LANG])].map(v =>
          v && <option key={v}>{v}</option>)}
      </select>
    </label>}
    <div className="project-actions">
      {conflict && <button type="button" disabled={!valid || busy || name.trim() === projects.name} onClick={() =>
        void run(() => projects.open(useWorkbenchStore.getState(), name.trim(), true))}>{t("project.copy")}</button>}
      <button type="button" disabled={!valid || busy} onClick={() => void run(save)}>{t("project.save")}</button>
      <button type="button" disabled={!valid || busy || name.trim() === projects.name} onClick={() =>
        void run(() => projects.open(useWorkbenchStore.getState(), name.trim()))}>{t("project.create")}</button>
    </div>
    <div role="status">{busy ? t("project.loading") : saved ? t("project.saved") : null}</div>
    {(failed || conflict) && <div role="alert">{t("project.failed")} <button type="button" onClick={() => void run()}>{t("project.refresh")}</button></div>}
    {confirm ? <div role="group" aria-labelledby="project-confirm" onKeyDown={cyclePanelTab}>
      <p id="project-confirm"><strong>{confirm.row.name}</strong> · {t(confirm.remove ? "project.deleteHelp" : "project.restoreHelp")}</p>
      <div className="project-actions">
        <button ref={cancel} type="button" aria-keyshortcuts="Escape" aria-describedby="project-confirm"
          aria-disabled={busy} onClick={() => { if (!busy) dismiss(); }}>{t("terminal.close.cancel")}</button>
        <button type="button" aria-describedby="project-confirm" disabled={busy} onClick={() => void run(() => confirm.remove
          ? projects.remove(confirm.row) : projects.open(useWorkbenchStore.getState(), confirm.row))}>
          {t(confirm.remove ? "project.delete" : "project.restore")}
        </button>
      </div>
    </div> : null}
    <ul hidden={!!confirm}>
      {rows.map(row => <li key={row.id} aria-current={row.id === projects.id ? "true" : undefined}>
        <div><strong>{row.name}</strong>{row.id === projects.id ? " · " + t("project.active") : ""}
          <small>{t("project.tabs")} {row.tabs} · {Math.ceil(row.bytes / 1024)} KiB · {new Date(row.updated_ms).toLocaleString()}</small>
        </div>
        <button type="button" disabled={busy} aria-label={t("project.restore") + " " + row.name}
          onClick={e => { origin.current = e.currentTarget; setConfirm({ row, remove: false }); }}>{t("project.restore")}</button>
        {row.id !== projects.id && row.id !== "default" &&
          <button type="button" disabled={busy} aria-label={t("project.delete") + " " + row.name}
            onClick={e => { origin.current = e.currentTarget; setConfirm({ row, remove: true }); }}>{t("project.delete")}</button>}
      </li>)}
      {!rows.length && !busy && !failed && <li>{t("project.empty")}</li>}
    </ul>
  </section>;
}
