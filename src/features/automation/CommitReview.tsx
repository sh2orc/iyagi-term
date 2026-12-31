import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AutomationCommitAction } from "../../generated/AutomationCommitAction";
import type { AutomationCommitProposal } from "../../generated/AutomationCommitProposal";
import type { AutomationCommitResult } from "../../generated/AutomationCommitResult";
import { useI18n } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import type { AutomationPageClient } from "./AutomationPage";
import { refreshReviewIfCurrent } from "./automationStore";

type Preview = Extract<AutomationCommitResult, { kind: "preview" }> & { expiresAt: number };
type Page = Extract<AutomationCommitResult, { kind: "files" }>;
// Start at request time so a slow response cannot extend the daemon's two-minute ticket.
const PREVIEW_MS = 120_000;
const visibleSubject = /[^\s\p{Default_Ignorable_Code_Point}]/u;

const Diff = memo(function Diff({ path, patch }: { path: string; patch: string }) {
  let added = 0;
  let removed = 0;
  let inHunk = false;
  const rows = patch.split("\n");
  const lines = rows.map((line, index) => {
    if (line.startsWith("@@ ")) inHunk = true;
    const sign = inHunk && line[0];
    if (sign === "+") added++;
    if (sign === "-") removed++;
    if (rows.length > 1500) return null;
    return <span key={index} className={sign === "+" ? "added" : sign === "-" ? "removed" : undefined}>
      {line}{index < rows.length - 1 ? "\n" : ""}
    </span>;
  });
  return <>
    <span className="automation-commit-stat"><span className="added">+{added}</span>{" "}
      <span className="removed">−{removed}</span></span>
    <pre tabIndex={0} aria-label={path}>{rows.length > 1500 ? patch : lines}</pre>
  </>;
});

function errorKey(error: unknown, approving: boolean) {
  switch (error instanceof RpcClientError ? error.details?.reason_code : undefined) {
    case "commit_stale": return "automation.commit.stale";
    case "commit_overlap": return "automation.commit.overlap";
    case "commit_mixed": return "automation.commit.mixed";
    case "commit_empty": return "automation.commit.empty";
    case "commit_limit": return "automation.commit.limit";
    case "commit_busy": return "automation.commit.busy";
    case "commit_message": return "automation.commit.invalid";
    case "commit_policy": return "automation.commit.policy";
    case "commit_index": return "automation.commit.index";
    case "commit_git": return "automation.commit.failed";
    default: return approving ? "automation.commit.unknown" : "automation.commit.failed";
  }
}

// Keep the patch in this view only. Never retain it in the automation store,
// client history, notifications or model requests.
export function CommitReview({ client, context, ruleId, sessionId, proposal, disabled }: {
  client: AutomationPageClient;
  context: string;
  ruleId: string;
  sessionId: string;
  proposal: AutomationCommitProposal;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const section = useRef<HTMLElement>(null);
  const editor = useRef<HTMLInputElement>(null);
  const approveButton = useRef<HTMLButtonElement>(null);
  const [edit, setEdit] = useState<{ text: string; pending: boolean } | null>(null);
  // 보이지 않는 문자만 있는 제안은 비워 두되, 실제 문구의 결합 문자 등은 보존한다.
  const suggestion = visibleSubject.test(proposal.message) ? proposal.message : "";
  const message = edit?.text ?? suggestion;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [page, setPage] = useState<Page | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [paths, setPaths] = useState<string[]>([]);
  const [error, setError] = useState<ReturnType<typeof errorKey> | "automation.commit.expired" | null>(null);
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState<string | null>(null);
  const active = useRef<symbol | null>(null);
  const locked = disabled || busy;
  const fileTrigger = useRef<HTMLButtonElement | null>(null);
  const failedFileTrigger = useRef<HTMLElement | null>(null);
  const showButton = useRef<HTMLButtonElement>(null);
  const restoreAfterCollapse = useRef(false);
  const invalidMessage = error === "automation.commit.invalid";

  useLayoutEffect(() => {
    if (invalidMessage && (document.activeElement === document.body || document.activeElement === approveButton.current)) {
      editor.current?.focus();
    }
  }, [invalidMessage]);

  useLayoutEffect(() => {
    if (restoreAfterCollapse.current) {
      restoreAfterCollapse.current = false;
      const button = showButton.current;
      (button?.disabled ? section.current : button)?.focus();
    }
    const trigger = fileTrigger.current;
    fileTrigger.current = null;
    // Disabling the opener during loading can move focus to the document.
    if (!trigger || (document.activeElement !== trigger && document.activeElement !== document.body)) return;
    const files = section.current?.querySelector<HTMLElement>(".automation-commit-files");
    // 선택 한도를 채워 새 페이지의 모든 파일이 비활성이면 목록 자체에서 탐색을 이어간다.
    (files?.querySelector<HTMLInputElement>("input:not([disabled])") ?? files)?.focus();
  }, [page, preview]);

  useLayoutEffect(() => {
    if (busy) return;
    const trigger = failedFileTrigger.current;
    failedFileTrigger.current = null;
    if (document.activeElement === document.body) trigger?.focus();
  }, [busy, error]);

  function close() {
    setPage(null);
    setChosen([]);
    setPreview(null);
    setPaths([]);
    setError(null);
  }

  // A new milestone invalidates the diff and ticket, but not the user's subject.
  // A completed commit starts a separate review (keyed by last_commit).
  useLayoutEffect(() => {
    setEdit(null);
  }, [client, ruleId, sessionId]);

  useLayoutEffect(() => {
    close();
    setBusy(false);
    setFinished(null);
    setEdit(current => current && {
      text: current.text,
      pending: !!suggestion && current.text !== suggestion,
    });
    return () => { active.current = null; };
  }, [client, ruleId, sessionId, proposal.id, suggestion]);

  function resolveSuggestion(text: string) {
    setEdit({ text, pending: false });
    (preview ? editor.current : section.current)?.focus({ preventScroll: true });
  }

  function expire() {
    // 만료로 사라지는 파일 목록·승인 버튼에 있던 초점은 문서로 빠진다. 누르던 키가 버튼을 누르지 않게 이 영역으로 돌린다.
    if (section.current?.contains(document.activeElement)) failedFileTrigger.current = section.current;
    setPreview(null);
    setPaths([]);
    setError("automation.commit.expired");
  }

  useEffect(() => {
    if (!preview || busy) return;
    const timer = setTimeout(expire, Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview, busy]);

  async function send(action: AutomationCommitAction) {
    if (locked || active.current || !client.automationCommit) return;
    const started = Date.now();
    if (action.kind === "approve" && (!preview || started >= preview.expiresAt)) return expire();
    const token = Symbol();
    const opener = document.activeElement;
    active.current = token;
    setBusy(true);
    setError(null);
    try {
      const target = { rule_id: ruleId, session_id: sessionId, proposal_id: proposal.id };
      let result: AutomationCommitResult;
      try {
        result = await client.automationCommit({ ...target, action });
      } catch (cause) {
        if (active.current !== token) return;
        // A large batch can still be reviewed in smaller groups. This fallback
        // reads candidate names only. Never retry a write or a selected preview.
        if (action.kind !== "preview" || action.paths || errorKey(cause, false) !== "automation.commit.limit") throw cause;
        setError("automation.commit.limit");
        result = await client.automationCommit({ ...target, action: { kind: "files", offset: 0 } });
      }
      if (active.current !== token) return;
      if ((result.kind === "files" || result.kind === "preview") &&
          opener instanceof HTMLButtonElement && section.current?.contains(opener)) {
        fileTrigger.current = opener;
      }
      if (result.kind === "files") {
        setPage(result);
        setPreview(null);
        setPaths([]);
      } else if (result.kind === "preview") {
        setPreview({ ...result, expiresAt: started + PREVIEW_MS });
        // Choosing paths to inspect never preselects a file for publication.
        setPaths([]);
      } else if (result.kind === "committed" || result.kind === "dismissed") {
        setFinished(result.kind === "committed" ? result.oid : "");
        setPreview(null);
      } else {
        // 종류를 알 수 없는 빈 응답은 닫힌 것으로 읽지 않는다: 결과를 모르는 채 검토 영역이 사라졌다.
        throw new Error("empty reply");
      }
    } catch (cause) {
      if (active.current !== token) return;
      const failure = errorKey(cause, action.kind === "approve");
      setError(failure);
      if (action.kind === "files" && opener instanceof HTMLButtonElement && section.current?.contains(opener)) {
        failedFileTrigger.current = opener;
      }
      if (failure !== "automation.commit.invalid") {
        if (action.kind === "approve" && opener === approveButton.current &&
            (document.activeElement === document.body || document.activeElement === opener)) {
          restoreAfterCollapse.current = true;
        }
        setPreview(null);
        setPaths([]);
      }
    } finally {
      if (active.current === token) {
        active.current = null;
        setBusy(false);
      }
      if (action.kind === "dismiss" || action.kind === "approve") void refreshReviewIfCurrent(client);
    }
  }

  const fileList = useMemo(() => preview && (
    <div className="automation-commit-files">
      {preview.files.map(([path, diff]) => (
        <div className="automation-commit-diff" key={path}>
          <label className="automation-check">
            <input type="checkbox" disabled={locked} checked={paths.includes(path)}
              onChange={event => setPaths(event.target.checked
                ? [...paths, path] : paths.filter(other => other !== path))} />
            <bdi>{path}</bdi>
          </label>
          <Diff path={path} patch={diff} />
        </div>
      ))}
    </div>
  ), [preview, locked, paths]);

  if (finished !== null) return finished ? <span role="status">
    {t("automation.commit.last", { oid: finished.slice(0, 10) })}
  </span> : null;

  const subject = message.trim();
  const scope = preview ?? page;
  const picking = page && !preview;
  // 만료 안내가 떠 있는 동안에는 입력란을 남긴다. 쓰던 글자가 끊기지 않고, 다시 불러오면 그대로 이어진다.
  const showEditor = !!preview || edit?.pending || error === "automation.commit.expired";
  const description = [id, !showEditor && message && id + "-message", scope && id + "-repo",
    edit?.pending && id + "-suggestion"].filter(Boolean).join(" ");
  return (
    <section ref={section} className="automation-commit" tabIndex={-1} data-commit-review=""
      aria-label={`${t("automation.commit.pending")} · ${context}`} aria-describedby={description} aria-busy={busy}>
      <strong id={id}>{t(suggestion ? "automation.commit.title" : "automation.commit.remaining", { n: proposal.count })}</strong>
      {!showEditor && message && <span id={id + "-message"}>{message}</span>}
      {scope && <div id={id + "-repo"}><bdi>{scope.repo}</bdi> · <bdi>{scope.branch}</bdi> · <code>{scope.head.slice(0, 10)}</code></div>}
      {picking && page && <>
        <small id={id + "-pick"}>{t("automation.commit.pickHint", { n: chosen.length, max: page.max_files })}</small>
        <div className="automation-commit-files" key={page.offset} tabIndex={-1} role="group" aria-labelledby={id + "-pick"}>
          {page.paths.map(path => (
            <label key={path} className="automation-check">
              <input type="checkbox" checked={chosen.includes(path)}
                disabled={busy || (chosen.length >= page.max_files && !chosen.includes(path))}
                onChange={event => setChosen(event.target.checked
                  ? [...chosen, path] : chosen.filter(other => other !== path))} />
              <bdi>{path}</bdi>
            </label>
          ))}
        </div>
        {page.total > page.max_files && <div className="automation-commit-actions">
          <button type="button" disabled={locked || !page.offset}
            onClick={() => void send({ kind: "files", offset: Math.max(0, page.offset - page.max_files) })}>
            {t("automation.commit.prev")}
          </button>
          <span>{page.offset + 1}–{page.offset + page.paths.length} / {page.total}</span>
          <button type="button" disabled={locked || page.offset + page.paths.length >= page.total}
            onClick={() => void send({ kind: "files", offset: page.offset + page.paths.length })}>
            {t("automation.commit.next")}
          </button>
        </div>}
      </>}
      {preview && <>
        <small>{t("automation.commit.review")}</small>
        {preview.excluded > 0 && <small>{t("automation.commit.excluded", { n: preview.excluded })}</small>}
        {fileList}
      </>}
      {showEditor && <label>
        {t("automation.commit.message")}
        <input ref={editor} type="text" maxLength={160} value={message} disabled={busy}
          aria-invalid={invalidMessage || undefined} aria-describedby={invalidMessage ? id + "-error" : undefined}
          onChange={event => {
            if (invalidMessage) setError(null);
            setEdit({ text: event.target.value, pending: edit?.pending ?? false });
          }} />
      </label>}
      {edit?.pending && <>
        <div role="status" id={id + "-suggestion"}>
          {t("automation.commit.suggestion")} <bdi>{suggestion}</bdi>
        </div>
        <div className="automation-commit-actions">
          <button type="button" disabled={busy} aria-describedby={id + "-suggestion"}
            onClick={() => resolveSuggestion(suggestion)}>{t("automation.commit.applySuggestion")}</button>
          <button type="button" disabled={busy} aria-describedby={id + "-suggestion"}
            onClick={() => resolveSuggestion(message)}>{t("automation.form.cancel")}</button>
        </div>
      </>}
      {error && <div id={id + "-error"} role="alert" className="automation-error">{t(error)}</div>}
      <div className="automation-commit-actions">
        {preview && <button ref={approveButton} type="button" disabled={locked || paths.length === 0 || !visibleSubject.test(subject)}
          onClick={() => void send({ kind: "approve", ticket: preview.ticket, paths, message: subject })}>
          {t("automation.commit.approve", { n: paths.length })}
        </button>}
        <button ref={showButton} type="button" disabled={locked || (!!page && !chosen.length)}
          onClick={() => void send(page ? { kind: "preview", paths: chosen } : { kind: "preview" })}>
          {t(preview ? "automation.commit.refresh" : page ? "automation.commit.reviewChosen" : "automation.commit.show")}
        </button>
        {!picking && proposal.count > 1 && <button type="button" disabled={locked}
          onClick={() => void send({ kind: "files", offset: page?.offset ?? 0 })}>
          {t("automation.commit.pick")}
        </button>}
        {scope && <button type="button" disabled={busy} onClick={() => {
          restoreAfterCollapse.current = true;
          close();
        }}>
          {t("automation.commit.close")}
        </button>}
        <button type="button" disabled={locked} onClick={() => void send({ kind: "dismiss" })}>
          {t("automation.commit.dismiss")}
        </button>
      </div>
    </section>
  );
}
