import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { shallow } from "zustand/shallow";
import { useShallow } from "zustand/react/shallow";
import type { TerminalProject } from "../generated/TerminalProject";
import type { DeletedProject } from "../generated/DeletedProject";
import { appReloading, setAppReloading } from "../features/app/appReload";
import { useAutomationStore } from "../features/automation/automationStore";
import { isUnsavedAiDraft } from "../features/automation/reviewReload";
import { isTauri } from "../features/bridge/ipc";
import { RpcClientError } from "../features/daemon/client";
import { resolveLanguage, useI18n, useI18nStore } from "../i18n";
import { registerCatalog } from "../i18n/core";
import { projectDialogCatalog } from "../i18n/projectDialogCatalog";
import { metadataText, safeEnvironment } from "../store/metadata";
import type { TerminalProjects } from "../store/terminalProjects";
import { useWorkbenchStore } from "../store/workbenchStore";
import { useController } from "./controllerContext";
import { cyclePanelTab } from "./dialogFocus";
import { pendingFileWrite, ProjectFiles } from "./ProjectFiles";
import "./projects.css";

registerCatalog("projectDialog", projectDialogCatalog);

const MAX_PROJECTS = 16; // crates/iyagi-termd/src/terminal_project/mod.rs
const MAX_DELETED = 32; // crates/iyagi-termd/src/terminal_project/recovery.rs
const RESTORE_BUTTON = "li button:first-of-type:not(:disabled)";
// 대화상자를 닫아도 같은 작업 공간에서만 이름 입력을 이어간다. 디스크에는 저장하지 않는다.
const nameDrafts = new WeakMap<TerminalProjects, { id: string; original: string; value: string }>();
// 셸 언어는 프로젝트 안에서도 창마다 다르므로 다른 창의 초안을 적용하지 않는다.
type LocaleDraft = { id: string; original: string; value: string };
const localeDrafts = new WeakMap<TerminalProjects, Map<string, LocaleDraft>>();
type ProjectRow = TerminalProject | { id: string; name: string; revision: null };

// 화면에서 같은 이름으로 보이는 연속 공백과 분리된 한글 자모는 비교할 때만 정규화한다.
function normalizeProjectLabel(value: string) {
  return value.trim().replace(/\s+/g, " ").normalize("NFC");
}

// 삭제 확인을 열거나 취소한 Enter가 초점을 넘겨받은 버튼까지 누르지 않게 한다.
function preventRepeatedEnter(event: React.KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "Enter" && event.repeat && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
    event.preventDefault();
  }
}

function normalizeProjectSearch(value: string) {
  return normalizeProjectLabel(value).toLowerCase();
}

function projectDetails(row: TerminalProject, tabsLabel: string, dates: Map<number, string>, duplicate: boolean, id?: string) {
  return <small id={id}>{tabsLabel} {row.tabs} · {Math.ceil(row.bytes / 1024)} KiB · {dates.get(row.updated_ms)}
    {duplicate && ` · ID ${row.id}`}</small>;
}

export function ProjectDialog() {
  const projects = useController().projects!;
  const { t, language } = useI18n();
  const conflict = useSyncExternalStore(projects.subscribe, projects.failed);
  const pane = useWorkbenchStore(useShallow(s => {
    const current = s.panes[s.focusedLeafId ?? ""];
    return current && { leafId: current.leafId, viewId: current.viewId, lang: current.environment?.LANG };
  }));
  const starting = useWorkbenchStore(s => Object.values(s.panes).some(p => p.phase === "starting"));
  const [draftName, setDraftName] = useState<string | undefined>(() => {
    const saved = nameDrafts.get(projects);
    return saved?.id === projects.id && saved.original === projects.name ? saved.value : undefined;
  });
  const savedLang = pane?.lang ?? "";
  const [locales, setLocales] = useState(() => localeDrafts.get(projects) ?? new Map<string, LocaleDraft>());
  const draft = pane && locales.get(pane.viewId);
  const lang = draft && draft.id === projects.id && draft.original === savedLang ? draft.value : savedLang;
  const [{ rows, dates }, setList] = useState(() => ({ rows: [] as ProjectRow[], dates: new Map<number, string>() }));
  // 날짜는 다른 화면처럼 앱 언어로 적는다 — 시스템 로캘을 따라 영어 화면에 "오전 7:38"이 섞였다. 언어를 바꾸면 다시 적는다.
  useEffect(() => {
    setList(previous => ({ rows: previous.rows,
      dates: new Map([...previous.dates.keys()].map(at => [at, new Date(at).toLocaleString(language)])) }));
  }, [language]);
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const searchStatus = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const filter = normalizeProjectSearch(query);
  const searchNames = useMemo(() => rows.map(row => normalizeProjectSearch(row.name)), [rows]);
  const namesById = useMemo(() => new Map(rows.map(row => [row.id, row.name])), [rows]);
  const currentName = namesById.get(projects.id) ?? projects.name;
  const name = draftName ?? currentName;
  const [busy, setBusy] = useState(true);
  const [settingsLocked, setSettingsLocked] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const unconfirmedName = useRef("");
  const [refreshAlsoFailed, setRefreshAlsoFailed] = useState(false);
  const [completion, setCompletion] = useState<"project.saved" | "project.deleted" | "project.recovered">();
  const [deleted, setDeleted] = useState<DeletedProject[]>([]);
  const [expiredNames, setExpiredNames] = useState("");
  const recoveryConflicts = useMemo(() => new Set(deleted.filter(item =>
    item.id === projects.id || namesById.has(item.id)).map(item => item.id)), [deleted, namesById, projects.id]);
  const recoveryTimes = useMemo(() => deleted.map(row => new Date(row.expires_ms).toLocaleTimeString(language)), [deleted, language]);
  const recoveryFull = deleted.length >= MAX_DELETED;
  useEffect(() => {
    if (busy || !deleted.length) return;
    const deadline = Math.min(...deleted.map(row => row.expires_ms));
    const timer = setTimeout(() => {
      const now = Date.now();
      const expired = deleted.filter(row => row.expires_ms <= now);
      if (expired.some(row => document.activeElement?.id === `recover-${row.revision}`)) {
        input.current?.focus();
      }
      setExpiredNames(expired.map(row => row.name).join(", "));
      setDeleted(rows => rows.filter(row => row.expires_ms > now));
    }, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deleted, busy]);
  const editVersion = useRef(0);
  const markEdited = () => {
    editVersion.current += 1;
    setCompletion(undefined);
  };
  const [confirm, setConfirm] = useState<{ row: TerminalProject; remove: boolean }>();
  const [overwriteArmed, setOverwriteArmed] = useState(false);
  const pending = useRef<"switch" | "rename" | "other" | null>(null);
  useLayoutEffect(() => () => {
    if (pending.current === "switch") projects.cancelPendingSwitch();
  }, [projects]);
  const input = useRef<HTMLInputElement>(null);
  const clearSearch = () => {
    setQuery("");
    // 재조회 결과가 비어 있으면 검색어를 지울 때 검색창도 사라진다.
    (rows.length ? search : input).current?.focus();
  };
  const cancel = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const run = async (action?: () => Promise<void>, operation?: "create" | "copy" | "save" | "delete" | "open" | "recover") => {
    if (pending.current) return;
    // 실행 단추가 비활성화되어도 확인 영역에 키보드 초점을 유지한다.
    if (confirm) cancel.current?.focus();
    const trigger = document.activeElement;
    const submittedVersion = editVersion.current;
    const switching = operation === "create" || operation === "copy" || operation === "open";
    pending.current = switching ? "switch"
      : operation === "save" && !sameName ? "rename" : "other";
    setExpiredNames("");
    setBusy(true);
    setSettingsLocked(switching);
    setFailed(null);
    setRefreshAlsoFailed(false);
    setCompletion(undefined);
    let actionCompleted = false;
    try {
      // 전환은 앱을 다시 로드한다. 저장하지 못한 초안은 편집기로 돌려보낸다.
      const write = switching && pendingFileWrite(projects);
      if (write) {
        try {
          await write;
        } catch {
          setConfirm(undefined);
          return;
        }
        if (!input.current) return;
      }
      // 여기서부터는 앱이 스스로 다시 로드한다: 이 창이 이미 알렸으므로 브라우저의 이탈 확인을 겹치지 않는다.
      if (switching) setAppReloading(true);
      await action?.();
      if (!input.current) return;
      actionCompleted = true;
      const next = await projects.list(setDeleted);
      // 생성 응답을 놓친 뒤 목록으로 확인할 때, 기존 검색이 해당 이름을 가리면 필터만 해제한다.
      if (!action && (failed === "project.createUnconfirmed" || failed === "project.copyUnconfirmed")) {
        const target = unconfirmedName.current;
        if (filter && !target.includes(filter) && next.some(row => normalizeProjectSearch(row.name) === target)) {
          setQuery(current => current === query ? "" : current);
        }
      }
      setList(previous => {
        if (previous.rows.length === next.length && next.every((row, i) => shallow(row, previous.rows[i]))) return previous;
        // 목록 순서가 바뀌어도 같은 시각의 표시는 재사용하고 현재 목록의 값만 보관한다.
        const dates = new Map<number, string>();
        // 조회 중에 언어를 바꿨을 수 있어 요청 때의 언어가 아니라 지금의 언어로 적는다.
        const shown = resolveLanguage(useI18nStore.getState().language);
        for (const { updated_ms } of next) {
          if (!dates.has(updated_ms)) dates.set(updated_ms, previous.dates.get(updated_ms) ?? new Date(updated_ms).toLocaleString(shown));
        }
        return { rows: next, dates };
      });
      // 저장과 목록 조회 중에도 입력할 수 있으므로 이후 편집까지 저장됐다고 알리지 않는다.
      if (operation === "delete") setCompletion("project.deleted");
      else if (operation === "recover") setCompletion("project.recovered");
      else if (action && submittedVersion === editVersion.current) setCompletion("project.saved");
      // 복원 실패 후 목록만 갱신한 경우에는 선택했던 행으로 돌아간다.
      if (action) origin.current = null;
      setConfirm(undefined);
    } catch (error) {
      if (!actionCompleted) {
        setAppReloading(false);
        if (operation === "create" || operation === "copy") unconfirmedName.current = normalizeProjectSearch(name);
        // 데몬은 프로젝트 DB 접근 실패도 연결 장애와 같은 코드로 보낸다.
        const storageUnavailable = error instanceof RpcClientError && error.code === "DAEMON_UNAVAILABLE"
          && error.message === "project storage unavailable";
        setFailed(operation === "delete" ? "project.deleteUnconfirmed"
          : operation === "recover" ? "project.recoverUnconfirmed"
          : operation === "open" && storageUnavailable ? "project.openStorageFailed"
          : operation === "open" ? "project.openFailed"
          : operation === "create" ? "project.createUnconfirmed"
          : operation === "copy" ? "project.copyUnconfirmed" : "project.saveFailed");
        return;
      }
      // 목록 조회도 실패하면 원래 요청의 처리 여부와 재시도 안내를 함께 남긴다.
      if (!action && (failed === "project.createUnconfirmed" || failed === "project.copyUnconfirmed"
        || failed === "project.deleteUnconfirmed" || failed === "project.recoverUnconfirmed" || failed === "project.saveFailed")) {
        setFailed(failed);
        setRefreshAlsoFailed(true);
        return;
      }
      // 목록만 다시 조회하다 실패해도 이미 끝난 저장·삭제를 반복하지 않도록 안내한다.
      if (!action && (failed === "project.savedListFailed" || failed === "project.deletedListFailed" || failed === "project.recoveredListFailed")) {
        setFailed(failed);
        return;
      }
      // 저장된 이름은 확정됐지만 이전 리비전과 상세 정보는 다시 조회해야 한다.
      if (operation === "save") {
        setList(previous => ({ ...previous, rows: previous.rows.map(row => row.id === projects.id
          ? { id: projects.id, name: projects.name, revision: null } : row) }));
      }
      if (operation === "delete" && confirm) {
        setList(previous => ({ ...previous, rows: previous.rows.filter(row => row.id !== confirm.row.id) }));
      }
      if (operation && operation !== "open") {
        origin.current = null;
        setConfirm(undefined);
      }
      setFailed(operation === "save" ? "project.savedListFailed"
        : operation === "recover" ? "project.recoveredListFailed"
        : operation === "delete" ? "project.deletedListFailed"
        : rows.length ? "project.refreshFailed" : "project.listFailed");
    } finally {
      pending.current = null;
      setSettingsLocked(false);
      setBusy(false);
      // 입력 칸은 항상 열려 있다. 저장 중 사용자가 옮긴 초점은 그대로 둔다.
      if (action && !origin.current && (document.activeElement === trigger || document.activeElement === document.body)) {
        input.current?.focus();
      }
    }
  };
  useEffect(() => { void run(); }, []);
  useLayoutEffect(() => {
    if (confirm) {
      const focusCancel = () => cancel.current?.focus();
      focusCancel();
      // 제목 클릭으로 모달 자체가 초점을 받아도 Tab과 Esc는 확인 단계에서 처리한다.
      const dialog = cancel.current?.closest('[role="dialog"]');
      dialog?.addEventListener("focus", focusCancel);
      return () => dialog?.removeEventListener("focus", focusCancel);
    }
    const opener = origin.current;
    if (opener) (opener.isConnected && !opener.disabled ? opener : input.current)?.focus();
    origin.current = null;
  }, [confirm]);
  // 제목 클릭으로 바깥 대화상자가 초점을 받아도 Escape는 먼저 검색어를 지운다.
  const searching = !confirm && !!query;
  useLayoutEffect(() => {
    if (!searching) return;
    const dialog = search.current?.closest('[role="dialog"]');
    const focusSearch = () => search.current?.focus({ preventScroll: true });
    dialog?.addEventListener("focus", focusSearch);
    return () => dialog?.removeEventListener("focus", focusSearch);
  }, [searching]);
  const dismiss = () => {
    if (failed === "project.openFailed" || failed === "project.openStorageFailed") setFailed(null);
    setConfirm(undefined);
  };
  const nameBytes = new TextEncoder().encode(name.trim()).length;
  const nameTooLong = nameBytes > 128;
  // 데몬의 프로젝트 이름 검사는 공백과 관계없이 첫 :// 뒤의 첫 /까지를 호스트로 본다.
  const scheme = name.indexOf("://");
  const unsafeHost = scheme >= 0 && name.slice(scheme + 3).split("/", 1)[0].includes("@");
  // 폭 없는 공백만 붙여 넣은 이름은 비어 보인다. 조합 이모지 안의 연결 문자는 그대로 둔다.
  const hasVisibleName = /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(name);
  const nameErrorId = !hasVisibleName ? "project-name-required"
    : nameTooLong ? "project-name-length"
    : unsafeHost || metadataText(name) !== name ? "project-name-unsafe" : undefined;
  const valid = !nameErrorId;
  const full = rows.length >= MAX_PROJECTS;
  const sameName = name.trim().normalize("NFC") === currentName.normalize("NFC");
  useLayoutEffect(() => {
    // 이름 변경이 완료되면 이전 이름으로 되돌린 입력도 새 초안이 된다.
    if (valid && (!sameName || (busy && pending.current === "rename")) && draftName !== undefined) {
      nameDrafts.set(projects, { id: projects.id, original: currentName, value: draftName });
    } else {
      nameDrafts.delete(projects);
    }
  }, [projects, currentName, draftName, valid, sameName, busy]);
  const localeChanged = !!pane && lang !== savedLang;
  const setLocaleDraft = (value?: string) => {
    if (!pane) return;
    const next = new Map(locales);
    if (value === undefined || value === savedLang) next.delete(pane.viewId);
    else next.set(pane.viewId, { id: projects.id, original: savedLang, value });
    localeDrafts.set(projects, next);
    setLocales(next);
  };
  const unsavedSettings = (draftName !== undefined && !sameName) || localeChanged;
  const otherLocaleChanged = useWorkbenchStore(s => locales.size > 0 &&
    Object.values(s.panes).some(other => {
      if (other.viewId === pane?.viewId) return false;
      const pendingLocale = locales.get(other.viewId);
      return pendingLocale?.id === projects.id && pendingLocale.original === (other.environment?.LANG ?? "");
    }));
  useEffect(() => {
    // 생성·복사·복원으로 프로젝트를 전환할 때는 앱이 직접 다시 로드한다.
    if (settingsLocked || !(unsavedSettings || otherLocaleChanged) || isTauri()) return;
    const warn = (event: BeforeUnloadEvent) => {
      // WebKit은 다시 로드를 요청한 뒤에 이 이벤트를 보낸다. 그 사이 잠금이 풀려 이 확인이 되살아나면 전환한 뒤의 다시 로드를 막는다.
      if (appReloading()) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [settingsLocked, unsavedSettings, otherLocaleChanged]);
  const unchangedHint = valid && sameName && name !== currentName;
  const canCreate = valid && !busy && !full && !starting && !sameName;
  const warnLocale = !confirm && valid && !sameName && (localeChanged || otherLocaleChanged);
  // 새로 열기·복원은 문서를 다시 로드한다. 앱의 웹뷰에는 브라우저의 이탈 확인이 없어, 저장하지 않는 자동 입력 초안은 여기서 알린다.
  const draftLost = useAutomationStore(s => isUnsavedAiDraft(s.draft)) && (confirm ? !confirm.remove : valid && !sameName);
  const createDescription = (error: "project.createUnconfirmed" | "project.copyUnconfirmed") => [
    unchangedHint && "project-name-help", full && "project-full", starting && "project-save-status",
    warnLocale && "project-create-locale", draftLost && "project-create-draft", failed === error && "project-error"]
    .filter(Boolean).join(" ") || undefined;
  const create = (event: React.MouseEvent<HTMLButtonElement>, action: () => Promise<void>, operation: "create" | "copy" = "create") => {
    // 첫 요청이 즉시 실패해도 같은 더블클릭으로 재시도하지 않는다.
    if (event.detail > 1) return;
    // 생성 중에도 읽기 전용 이름 칸에서 키보드 탐색을 이어갈 수 있다.
    if (document.activeElement === event.currentTarget) input.current?.focus();
    void run(action, operation);
  };
  const save = async () => {
    if (pane && localeChanged) {
      const current = useWorkbenchStore.getState().panes[pane.leafId];
      if (current?.viewId !== pane.viewId) throw Error("switched");
      const environment = safeEnvironment({ ...current.environment, LANG: lang });
      setLocaleDraft();
      useWorkbenchStore.setState(s => ({ panes: { ...s.panes, [pane.leafId]: { ...current, environment } } }));
    }
    const projectId = projects.id;
    const submittedName = draftName?.trim();
    await projects.save(useWorkbenchStore.getState(), submittedName);
    // 저장 중 창을 닫으면 목록 갱신 효과가 실행되지 않아 이후 편집의 기준 이름을 직접 갱신한다.
    const latest = nameDrafts.get(projects);
    if (latest?.id === projectId && projects.id === projectId && latest.original === currentName
      && projects.name === submittedName && latest.value.trim() !== submittedName) {
      nameDrafts.set(projects, { ...latest, original: submittedName });
    }
  };
  const refresh = (full || recoveryFull || recoveryConflicts.size > 0 || failed || conflict) && <button type="button" disabled={busy}
    aria-describedby={failed ? "project-error" : undefined} onClick={() => {
    // 새로고침 버튼이 사라지기 전에 검색 중이던 입력란으로 돌아간다.
    if (!confirm) (searching ? search : input).current?.focus();
    void run();
  }}>{t("project.refresh")}</button>;
  // 요청 중에는 fieldset으로 목록 전체를 잠가 각 행을 다시 렌더링하지 않는다.
  const activeId = projects.id;
  const hasDuplicateName = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      const key = normalizeProjectLabel(row.name);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return (name: string) => (counts.get(normalizeProjectLabel(name)) ?? 0) > 1;
  }, [rows]);
  const projectRows = useMemo(() => rows.map(row => <li key={row.id} aria-current={row.id === activeId ? "true" : undefined}>
    <div><strong>{row.name}</strong>{row.id === activeId && <> · <span id="project-current">{t("project.active")}</span></>}
      {row.revision !== null && projectDetails(row, t("project.tabs"), dates, hasDuplicateName(row.name), `project-details-${row.id}`)}
    </div>
    <button type="button" disabled={row.revision === null} aria-label={t("project.restore") + " " + row.name}
      aria-describedby={row.id === activeId ? "project-current"
        : row.revision !== null && hasDuplicateName(row.name) ? `project-details-${row.id}` : undefined}
      onClick={e => {
        if (row.revision === null) return;
        origin.current = e.currentTarget;
        setCompletion(undefined);
        setConfirm({ row, remove: false });
      }}>{t("project.restore")}</button>
    {row.revision !== null && row.id !== activeId && row.id !== "default" &&
      <button type="button" aria-label={t("project.delete") + " " + row.name}
        aria-describedby={`project-details-${row.id}`}
        onKeyDown={preventRepeatedEnter}
        onClick={e => {
          origin.current = e.currentTarget;
          setCompletion(undefined);
          setConfirm({ row, remove: true });
        }}>{t("project.delete")}</button>}
  </li>), [rows, dates, activeId, hasDuplicateName, t]);
  // 검색어가 바뀌어도 행과 날짜 표시는 재사용한다.
  const visibleRows = useMemo(() => filter
    ? projectRows.filter((_, i) => searchNames[i].includes(filter)) : projectRows, [projectRows, searchNames, filter]);
  useLayoutEffect(() => {
    // 검색창 아래에 지우기 버튼이 생기거나 빈 결과 안내가 줄바꿈되면 함께 보이게 한다.
    if (searching && document.activeElement === search.current) {
      searchStatus.current?.scrollIntoView({ block: "nearest" });
    }
  }, [searching, visibleRows.length === 0]);
  return <section className="projects" aria-busy={busy} onKeyDown={e => {
    if ((!confirm && !query) || e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    e.preventDefault();
    if (e.repeat) return;
    if (!confirm) clearSearch();
    else if (!busy) dismiss();
  }}>
    <header><h2 id="projects-title">{t("project.title")}</h2>
      <button type="button" aria-keyshortcuts={confirm || query ? undefined : "Escape"}
        onClick={() => useWorkbenchStore.getState().closeModal()}>{t("project.close")}</button>
    </header>
    <p id="projects-hint" className="muted">{t("project.hint")}</p>
    <label htmlFor="project-name">{t("project.name")}
      <input id="project-name" ref={input} readOnly={settingsLocked} autoFocus autoComplete="off" value={name} aria-invalid={!valid}
        aria-required="true"
        aria-describedby={nameErrorId ? `project-name-help ${nameErrorId}` : "project-name-help"}
        aria-errormessage={nameErrorId}
        onChange={e => { setDraftName(e.target.value); markEdited(); }} />
    </label>
    <small id="project-name-help">
      {t("project.nameHelp")}
      <span role="status">{unchangedHint && ` ${t("project.nameUnchanged")}`}</span>
    </small>
    {nameErrorId ? <small id={nameErrorId} className="setting-error" role="alert">
      {!hasVisibleName ? t("project.nameRequired")
        : nameTooLong ? t("project.nameTooLong", { bytes: nameBytes }) : t("project.nameUnsafe")}
    </small> : null}
    {pane && <label htmlFor="project-locale">{t("project.locale")}
      <select id="project-locale" disabled={settingsLocked} value={lang} onChange={e => { setLocaleDraft(e.target.value); markEdited(); }}>
        <option value="">{t("project.inherit")}</option>
        {[...new Set(["ko_KR.UTF-8", "en_US.UTF-8", "ja_JP.UTF-8", "C.UTF-8", savedLang])].map(v =>
          v && <option key={v}>{v}</option>)}
      </select>
    </label>}
    {warnLocale && <small id="project-create-locale" role="status">{t("project.createLocaleWarning")}</small>}
    {draftLost && !confirm && <small id="project-create-draft" role="status">{t("automation.leave.notStored")}</small>}
    <div className="project-actions">
      {conflict && <button type="button" disabled={!canCreate} aria-describedby={createDescription("project.copyUnconfirmed")}
        onClick={event => create(event, () => projects.open(useWorkbenchStore.getState(), name.trim(), true), "copy")}>{t("project.copy")}</button>}
      <button type="button" disabled={!valid || busy || starting}
        aria-describedby={starting ? "project-save-status" : failed === "project.saveFailed" ? "project-error" : undefined}
        onClick={event => {
          // 저장 단추가 비활성화되기 전에 초점을 편집 가능한 이름 칸으로 옮긴다.
          if (document.activeElement === event.currentTarget) input.current?.focus();
          void run(save, "save");
        }}>{t("project.save")}</button>
      <button type="button" disabled={!canCreate} aria-describedby={createDescription("project.createUnconfirmed")}
        onClick={event => create(event, () => projects.open(useWorkbenchStore.getState(), name.trim()))}>{t("project.create")}</button>
    </div>
    <div id="project-save-status" role="status">{busy ? t("project.loading") : starting ? t("project.starting") : completion ? t(completion) : null}</div>
    <div role="status">{expiredNames && t("project.undoExpired", { name: expiredNames })}</div>
    {full && <div id="project-full" role="status">{t("project.full", { max: MAX_PROJECTS })}</div>}
    {(failed || conflict) && <div id="project-error" role="alert">
      {t(failed === "project.savedListFailed" && unsavedSettings
        ? "project.savedListFailedWithEdits" : failed ?? "project.failed")}
      {refreshAlsoFailed && <div>{t(rows.length ? "project.refreshFailed" : "project.listFailed")}</div>}
    </div>}
    {!(confirm && failed) && refresh}
    {/* 무시는 안내만 거둔다: 배치는 이 기기에 계속 저장되고, 직접 저장하거나 실패가 풀리면 다시 알린다. */}
    {conflict && !confirm && <>{" "}<button type="button" aria-describedby="project-error" onClick={() => {
      projects.ignoreIssue();
      useWorkbenchStore.getState().closeModal();
      // 창을 연 안내 단추도 함께 사라져 초점이 돌아갈 곳이 없다: 배치 편집은 제목으로, 그 밖에는 선택된 탭으로 보낸다(터미널이 받을 수 있으면 곧 가져간다).
      (document.getElementById("layout-editor-title")
        ?? document.querySelector<HTMLElement>('.tab-bar [role="tab"][aria-selected="true"]'))?.focus();
    }}>{t("project.ignore")}</button></>}
    {/* 덮어쓰기는 다른 창이 저장한 배치를 버린다: 한 번 더 눌러야 실행하고, 같은 누름의 연속(더블클릭·Enter 반복)은 받지 않는다. */}
    {conflict && !confirm && <>{" "}<button type="button" disabled={busy || starting}
      aria-describedby={starting ? "project-save-status" : "project-error"}
      onKeyDown={preventRepeatedEnter} onBlur={() => setOverwriteArmed(false)}
      onClick={event => {
        if (event.detail > 1) return;
        if (!overwriteArmed) return setOverwriteArmed(true);
        setOverwriteArmed(false);
        // 단추가 비활성화되기 전에 초점을 편집 가능한 이름 칸으로 옮긴다.
        if (document.activeElement === event.currentTarget) input.current?.focus();
        void run(() => projects.overwrite(useWorkbenchStore.getState()));
      }}>{t(overwriteArmed ? "project.overwriteConfirm" : "project.overwrite")}</button></>}
    {!confirm && deleted.map((row, index) => (
      <div key={row.revision} className="project-actions">
        <span id={`undo-${row.revision}`}>{t("project.undoUntil", {
          name: row.name, time: recoveryTimes[index],
        })} · ID {row.id}
          {recoveryConflicts.has(row.id) && <small>{t("project.undoIdConflict")}</small>}
        </span>
        <button type="button" id={`recover-${row.revision}`} disabled={busy || full || recoveryConflicts.has(row.id)}
          aria-describedby={`undo-${row.revision}${full ? " project-full" : ""}`}
          onClick={event => void run(async () => {
            // 복구 직후 단추가 사라져도 목록을 다시 읽는 동안 초점을 유지한다.
            if (document.activeElement === event.currentTarget) input.current?.focus();
            await projects.undoDelete(row);
            setDeleted(previous => previous.filter(p => p.revision !== row.revision));
          }, "recover")}>{t("project.undoDelete")}</button>
      </div>
    ))}
    {confirm ? <div role="group" tabIndex={-1} aria-labelledby="project-confirm" onKeyDown={cyclePanelTab}>
      <p id="project-confirm"><strong>{confirm.row.name}</strong> · {t(confirm.remove ? "project.deleteHelp"
        : confirm.row.id === projects.id ? "project.restoreHelp" : "project.switchHelp")}
        {confirm.row.id !== activeId && hasDuplicateName(confirm.row.name)
          && projectDetails(confirm.row, t("project.tabs"), dates, true)}
        {confirm.remove && recoveryFull && <small role="alert">{t("project.recoveryFull")}</small>}
        {!confirm.remove && unsavedSettings && <small>{t("project.unsavedSettings")}</small>}
        {!confirm.remove && otherLocaleChanged && <small>{t("project.unsavedOtherLocale")}</small>}
        {draftLost && <small>{t("automation.leave.notStored")}</small>}
      </p>
      <div className="project-actions">
        <button ref={cancel} type="button" aria-keyshortcuts="Escape" aria-describedby="project-confirm"
          onKeyDown={confirm.remove ? preventRepeatedEnter : undefined}
          aria-disabled={busy} onClick={() => { if (!busy) dismiss(); }}>{t("terminal.close.cancel")}</button>
        <button type="button" aria-describedby={starting && !confirm.remove ? "project-confirm project-save-status" : "project-confirm"}
          disabled={busy || (confirm.remove ? recoveryFull : starting)} onClick={() => confirm.remove
          ? void run(() => projects.remove(confirm.row), "delete")
          : void run(() => projects.open(useWorkbenchStore.getState(), confirm.row), "open")}>
          {t(confirm.remove ? "project.delete" : "project.restore")}
        </button>
        {failed && refresh}
      </div>
    </div> : null}
    {!confirm && (rows.length > 0 || query) && <>
      <label htmlFor="project-search">{t("project.search")}
        <input id="project-search" type="search" ref={search} autoComplete="off" value={query}
          aria-controls="project-list" aria-keyshortcuts="ArrowDown ArrowUp"
          onChange={e => e.target.value ? setQuery(e.target.value) : clearSearch()}
          onKeyDown={e => {
            if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
                e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            const buttons = list.current?.querySelectorAll<HTMLButtonElement>(RESTORE_BUTTON);
            if (!buttons?.length) return;
            e.preventDefault();
            buttons[e.key === "ArrowDown" ? 0 : buttons.length - 1].focus();
          }} />
      </label>
      {query && <button type="button" aria-keyshortcuts="Escape" onClick={clearSearch}>{t("library.clearSearch")}</button>}
    </>}
    <div ref={searchStatus} role="status" aria-atomic="true">
      {!confirm && !busy && (!!filter || rows.length > 0 || !failed) &&
        (filter && !visibleRows.length ? t("project.noMatches") : t("project.resultCount", { count: visibleRows.length }))}
    </div>
    <fieldset disabled={busy} role="presentation" style={{ display: "contents" }}>
      <ul id="project-list" ref={list} hidden={!!confirm} onKeyDown={e => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
        if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
            e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        // 방향키는 복원 대상만 이동하고 삭제 버튼은 기존 Tab 순서로 접근한다.
        const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(RESTORE_BUTTON));
        const index = buttons.findIndex(button => button === e.target);
        if (index < 0) return;
        e.preventDefault();
        const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1
          : index + (e.key === "ArrowDown" ? 1 : -1);
        (buttons[next] ?? search.current)?.focus();
      }}>
        {visibleRows}
        {!rows.length && !filter && !busy && !failed && <li>{t("project.empty")}</li>}
      </ul>
    </fieldset>
    {!confirm && <ProjectFiles key={activeId} projects={projects} id={activeId} switching={settingsLocked} />}
  </section>;
}
