import { useLayoutEffect, useRef, useState } from "react";
import { isTauri } from "../features/bridge/ipc";
import { useI18n } from "../i18n";
import { deleteFileDraft, listFiles, publishEditor, readFile, readFileDraft, saveFile, writeFileDraft, type FileDraft } from "../store/projectFiles";
import type { TerminalProjects } from "../store/terminalProjects";
import { useWorkbenchStore } from "../store/workbenchStore";

const FILES_PER_PAGE = 100;

function navigateFiles(event: React.KeyboardEvent<HTMLDivElement>) {
  const { key } = event;
  if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-file]"));
  const index = buttons.findIndex(button => button === event.target);
  if (index < 0) return;
  event.preventDefault();
  const next = key === "Home" ? 0 : key === "End" ? buttons.length - 1
    : index + (key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1);
  buttons[next]?.focus();
}

// 전환 확인이나 대화상자 닫기로 편집기가 사라져도 미완료·실패한 마지막 쓰기는 유지한다.
const unsaved = new WeakMap<TerminalProjects, {
  id: string; draft: FileDraft; write: Promise<void>; persisted: { current?: FileDraft };
  releaseWarning?: () => void;
}>();

function warnUntilPersisted() {
  if (isTauri()) return;
  const warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };
  window.addEventListener("beforeunload", warn);
  return () => window.removeEventListener("beforeunload", warn);
}

function clearPendingWrite(projects: TerminalProjects, write: Promise<void> | undefined) {
  const entry = unsaved.get(projects);
  if (!entry || entry.write !== write) return;
  entry.releaseWarning?.();
  unsaved.delete(projects);
}

export function pendingFileWrite(projects: TerminalProjects) {
  const entry = unsaved.get(projects);
  return entry?.id === projects.id ? entry.write : undefined;
}

// 입력마다 기본값까지 바꾸면 Chromium에서 연속 입력의 실행 취소가 글자별로 나뉜다.
function FileBody({ defaultValue, ...props }: React.ComponentPropsWithoutRef<"textarea">) {
  const initial = useRef(defaultValue);
  return <textarea {...props} defaultValue={initial.current} />;
}

export function ProjectFiles({ projects, id, switching = false }: { projects: TerminalProjects; id: string; switching?: boolean }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<FileDraft>();
  const [draftFailed, setDraftFailed] = useState(false);
  // Keep the last committed version for cleanup if the next autosave fails.
  const persisted = useRef<FileDraft>();
  const pending = useRef<Promise<void>>();
  const [draftLoaded, setDraftLoaded] = useState(false);
  useLayoutEffect(() => {
    if (draftLoaded) publishEditor(projects, id, draft);
  }, [projects, id, draftLoaded, draft]);
  const [names, setNames] = useState<string[]>([]);
  // 목록 갱신으로 순서가 달라져도 편집한 파일이 있는 페이지로 돌아간다.
  const [pageFile, setPageFile] = useState("");
  const page = Math.floor(Math.max(0, names.indexOf(pageFile)) / FILES_PER_PAGE);
  const start = page * FILES_PER_PAGE;
  const [operation, setOperation] = useState<"save" | "other" | null>(null);
  const busy = switching || operation !== null;
  const [error, setError] = useState("");
  const [retryFile, setRetryFile] = useState<string>();
  const [saved, setSaved] = useState("");
  const name = draft?.name.trim() ?? "";
  const duplicateName = error === "project.fileExists";
  const invalid = !name || /^\.{1,2}$|[\\/\p{Cc}]/u.test(name);

  const panel = useRef<HTMLDetailsElement>(null);
  const insertion = useWorkbenchStore(s => s.modal?.kind === "projects" && s.modal.editorInsert?.projectId === id
    ? s.modal.editorInsert : undefined);
  useLayoutEffect(() => {
    if (!insertion || !panel.current) return;
    panel.current.open = true;
    panel.current.querySelector("summary")?.focus();
  }, [insertion]);
  useLayoutEffect(() => {
    if (!switching && panel.current && unsaved.get(projects)?.id === id) panel.current.open = true;
  }, [projects, id, switching]);
  const focusAfterAction = useRef<string | null>(); // null이면 목록 재시도 후 초점 복구
  useLayoutEffect(() => {
    if (busy || focusAfterAction.current === undefined) return;
    const file = focusAfterAction.current;
    focusAfterAction.current = undefined;
    // Replacing the focused control can leave focus on body. Respect any
    // navigation the user made while IndexedDB was busy.
    const root = panel.current;
    if (!root?.open) return;
    // AI 삽입을 위해 자동으로 연 패널은 본문이 준비될 때까지 제목에 초점이 있다.
    const inserting = !!insertion && !!draft;
    if (document.activeElement !== document.body &&
        !(inserting && document.activeElement === root.querySelector("summary"))) return;
    if (draft) {
      const focusName = draft.original === undefined && !(inserting && (draft.name || draft.text));
      const field = root.querySelector<HTMLElement>(focusName ? "input" : "textarea");
      field?.focus();
      // 첫 줄만 보여도 브라우저는 초점 이동 시 나머지 본문을 가려 둘 수 있다.
      field?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    } else {
      const target = file === null
        ? root.querySelector<HTMLButtonElement>("button[data-retry], button[data-file]")
        : [...root.querySelectorAll<HTMLButtonElement>("button[data-file]")]
          .find(button => button.dataset.file === file);
      (target ?? root.querySelector("button"))?.focus();
    }
  }, [busy, draft, insertion]);

  function edit(next: FileDraft) {
    setDraft(next);
    // 본문 편집만으로는 저장 시 비교할 원본이 바뀌지 않는다.
    const conflict = error === "project.fileChanged" || (duplicateName && next.name.trim() === name);
    if (!conflict) setError("");
    setSaved("");
    setDraftFailed(false);
    const write = writeFileDraft(id, next);
    pending.current = write;
    const releaseWarning = unsaved.get(projects)?.releaseWarning ?? warnUntilPersisted();
    unsaved.set(projects, { id, draft: next, write, persisted, releaseWarning });
    void write.then(
      () => {
        persisted.current = next;
        clearPendingWrite(projects, write);
      },
      () => { if (pending.current === write) setDraftFailed(true); },
    );
  }

  async function run(action: () => Promise<void>, failure = "project.fileReadFailed", file?: string) {
    setOperation(action === save ? "save" : "other");
    setRetryFile(undefined);
    setError("");
    setSaved("");
    try {
      await action();
    } catch {
      setRetryFile(file);
      setError(failure);
    } finally {
      setOperation(null);
    }
  }

  async function reloadNames(anchor = pageFile) {
    const next = await listFiles(id);
    // 기준 파일이 사라졌으면 정렬상 다음 파일로, 마지막이었다면 직전 파일로 돌아간다.
    if (anchor && !next.includes(anchor)) {
      const nearby = next.find(file => file > anchor) ?? next.at(-1) ?? "";
      setPageFile(nearby);
      if (focusAfterAction.current === anchor) focusAfterAction.current = nearby;
    }
    setNames(next);
    return next;
  }

  async function openFile(file: string) {
    const text = await readFile(id, file);
    setDraft({ name: file, text, original: text });
  }

  function refresh(reopen?: string) {
    void run(async () => {
      setDraftLoaded(false);
      const entry = unsaved.get(projects);
      if (entry?.id === id) {
        try {
          await entry.write;
        } catch {
          persisted.current = entry.persisted.current;
          pending.current = entry.write;
          if (insertion) focusAfterAction.current = entry.draft.name;
          setDraft(entry.draft);
          setDraftFailed(true);
          setDraftLoaded(true);
          return;
        }
      }
      const restored = await readFileDraft(id);
      setDraftLoaded(true);
      persisted.current = restored;
      if (restored) {
        if (insertion) focusAfterAction.current = restored.name;
        setDraft(restored);
      } else {
        const files = await reloadNames();
        if (reopen && files.includes(reopen)) await openFile(reopen);
      }
    }, "project.fileReadFailed", reopen);
  }

  async function save() {
    if (!draft) return;
    focusAfterAction.current = name;
    await pending.current?.catch(() => undefined);
    if (!await saveFile(id, name, draft.text, draft.original, persisted.current)) {
      setError(draft.original === undefined ? "project.fileExists" : "project.fileChanged");
      return;
    }
    await finishEditing(name);
  }

  async function discard() {
    focusAfterAction.current = draft?.original === undefined ? "" : name;
    await pending.current?.catch(() => undefined);
    if (persisted.current) await deleteFileDraft(id, persisted.current);
    await finishEditing();
  }

  async function finishEditing(savedName = "") {
    insertUndo.current = undefined;
    const anchor = savedName || (draft?.original !== undefined ? name : pageFile);
    setPageFile(anchor);
    clearPendingWrite(projects, pending.current);
    persisted.current = undefined;
    pending.current = undefined;
    setDraftFailed(false);
    setDraft(undefined);
    setSaved(savedName);
    // A restored draft can be saved before the list has ever been loaded.
    try {
      await reloadNames(anchor);
    } catch {
      if (savedName) setNames(previous => Array.from(new Set([...previous, savedName])).sort());
      setError("project.fileReadFailed");
    }
  }

  const insertUndo = useRef<{
    field: HTMLTextAreaElement;
    before: string;
    text: string;
    corrected?: boolean;
    undoing?: boolean;
    skipped: number;
    selection: Parameters<HTMLTextAreaElement["setSelectionRange"]>;
  }>();

  useLayoutEffect(() => {
    const root = panel.current!;
    // WebKit은 직전 타이핑과 삽입을 한 묶음으로 취소하고 역순으로 다시 실행한다.
    // 본문을 직접 바꾸면 다시 실행 기록이 깨지므로 타이핑에 해당하는 이벤트 쌍만 막는다.
    function beforeInput(event: InputEvent) {
      const undo = insertUndo.current;
      if (!undo || event.target !== undo.field || !event.cancelable || undo.corrected ||
          undo.field.value !== undo.before) return;
      if (event.inputType === "historyUndo" && undo.undoing) {
        event.preventDefault();
        undo.skipped++;
      } else if (event.inputType === "historyRedo" && undo.skipped > 0) {
        event.preventDefault();
        undo.skipped--;
      }
    }
    root.addEventListener("beforeinput", beforeInput);
    return () => root.removeEventListener("beforeinput", beforeInput);
  }, []);

  function insertDraft() {
    const field = panel.current?.querySelector("textarea");
    if (!insertion || projects.id !== id || busy || !field || field.readOnly) return;
    field.focus();
    const before = field.value;
    const selection: Parameters<HTMLTextAreaElement["setSelectionRange"]> =
      [field.selectionStart, field.selectionEnd, field.selectionDirection];
    // 브라우저 편집 기록과 기존 input 경로로 한 번에 삽입한다. 본문 직접 대입은 실행 취소를 잃는다.
    if (document.activeElement !== field || !document.execCommand?.("insertText", false, insertion.text)) {
      setError("project.insertFailed");
      return;
    }
    insertUndo.current = { field, before, selection, text: insertion.text, skipped: 0 };
    useWorkbenchStore.getState().openModal({ kind: "projects" });
  }

  function submit() {
    if (draft && !busy && !invalid) void run(save, "project.fileSaveFailed");
  }

  return <details ref={panel} onToggle={event => {
    if (event.currentTarget.open && !draft && operation === null) refresh();
  }}>
    <summary>{t("project.files", { name: projects.name })}</summary>
    <small>{t("project.filesHelp")}</small>
    {insertion && <>
      <small id="file-insert-help">{t("project.insertHelp")}</small>
      <div dir="auto" style={{ whiteSpace: "pre-wrap", userSelect: "text", overflowWrap: "anywhere", maxHeight: "6em", overflow: "auto" }}>{insertion.text}</div>
    </>}
    {draft ? <>
      <label>{t("project.fileName")}
        <input value={draft.name} readOnly={busy || draft.original !== undefined}
          aria-invalid={invalid || duplicateName}
          aria-describedby={duplicateName ? "file-name-help file-name-error" : "file-name-help"}
          onChange={e => edit({ ...draft, name: e.target.value })} />
      </label>
      <small id="file-name-help">{t("project.fileNameHelp")}</small>
      <label>{t("project.fileBody")}
        <FileBody rows={8} defaultValue={draft.text} readOnly={busy} spellCheck={false}
          onKeyDown={e => {
            if (!(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return;
            const key = e.key.toLowerCase();
            const undo = insertUndo.current;
            // 본문 보정으로 WebKit의 다시 실행 기록이 지워진 경우에만 같은 삽입을 재현한다.
            if (undo?.corrected && undo.field === e.currentTarget && !busy && !e.altKey &&
                ((e.shiftKey && key === "z") || (e.ctrlKey && key === "y")) && undo.field.value === undo.before) {
              e.preventDefault();
              undo.field.setSelectionRange(...undo.selection);
              if (!document.execCommand("insertText", false, undo.text)) setError("project.insertFailed");
              return;
            }
            if (key !== "s") return;
            e.preventDefault();
            if (!e.repeat) submit();
          }}
          onChange={e => {
            const field = e.currentTarget;
            const undo = insertUndo.current;
            const type = (e.nativeEvent as InputEvent).inputType;
            // 삽입이 취소된 동안 이전 편집을 취소하거나 복구할 때는 그대로 통과시킨다.
            if (undo?.field === field && !undo.corrected && !undo.skipped && type === "historyUndo") {
              undo.undoing = true;
              // beforeinput을 취소할 수 없는 경우에만 직접 보정한다.
              if (field.value !== undo.before) {
                field.value = undo.before;
                field.setSelectionRange(...undo.selection);
                undo.corrected = true;
              }
              setTimeout(() => {
                undo.undoing = false;
                if (insertUndo.current === undo && !undo.corrected && !undo.skipped) insertUndo.current = undefined;
              }, 0);
            } else if (type !== "historyRedo" && type !== "historyUndo") insertUndo.current = undefined;
            edit({ ...draft, text: field.value });
          }} />
      </label>
      <div className="project-actions">
        {insertion && <button type="button" disabled={busy} aria-describedby="file-insert-help"
          onClick={insertDraft}>{t("project.insert")}</button>}
        <button type="button" disabled={busy || invalid} onClick={submit}>{t("project.fileSave")}</button>
        <button type="button" disabled={busy} onClick={() => void run(discard, "project.fileDiscardFailed")}>{t("project.fileDiscard")}</button>
      </div>
    </> : <div className="project-actions" onKeyDown={navigateFiles}>
      <button type="button" disabled={busy || !draftLoaded} onClick={() => {
        setError("");
        setSaved("");
        focusAfterAction.current = "";
        setDraft({ name: "", text: "" });
      }}>{t("project.fileNew")}</button>
      {error && <button type="button" data-retry disabled={busy} onClick={() => {
        focusAfterAction.current = null;
        refresh(retryFile);
      }}>{t("app.startup.retry")}</button>}
      {names.length > FILES_PER_PAGE && <select aria-label={t("project.filePage")} value={page}
        disabled={busy || !draftLoaded} onChange={e => setPageFile(names[Number(e.target.value) * FILES_PER_PAGE])}>
        {Array.from({ length: Math.ceil(names.length / FILES_PER_PAGE) }, (_, index) => {
          const first = index * FILES_PER_PAGE;
          return <option key={index} value={index}>
            {first + 1}–{Math.min(first + FILES_PER_PAGE, names.length)} / {names.length} · {names[first]}
          </option>;
        })}
      </select>}
      {names.slice(start, start + FILES_PER_PAGE).map(file => <button key={file} data-file={file} type="button" disabled={busy || !draftLoaded} onClick={() => {
        focusAfterAction.current = file;
        void run(() => openFile(file), "project.fileReadFailed", file);
      }}>{file}</button>)}
    </div>}
    <div role="status" aria-label={t("project.fileStatus")}>
      {operation === "save" ? t("project.fileSaving", { name: name || saved })
        : operation ? t("project.filesLoading") : switching ? t("project.loading")
        : saved ? t("project.fileSaved", { name: saved })
        : draftLoaded && !draft && !error && !names.length && t("project.filesEmpty")}
    </div>
    {draftFailed && <div role="alert" aria-label={t("project.fileDraftError")}>{t("project.fileDraftFailed")}</div>}
    {error && <div role="alert" id={duplicateName ? "file-name-error" : undefined}
      aria-label={t("project.fileError")}>{t(error)}</div>}
  </details>;
}
