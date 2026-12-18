import { useCallback, useContext, useLayoutEffect, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ControllerContext } from "../../app/controllerContext";
import { activeEditor, subscribeEditor } from "../../store/projectFiles";
import type { AutomationContextRequest } from "../../generated/AutomationContextRequest";
import type { AutomationContextResult } from "../../generated/AutomationContextResult";
import type { ContextStatus } from "../../generated/ContextStatus";
import { useI18n } from "../../i18n";
import { metadataText } from "../../store/metadata";
import { RpcClientError, type AutomationRuleSnapshot, type DaemonClient } from "../daemon/client";
import { contextFailureText } from "./automationSpec";
import { refreshReviewIfCurrent, registerRateLimitPanel } from "./automationStore";

type Preview = Extract<AutomationContextResult, { kind: "preview" }>;
const documents = ["README.md", "README_KR.md", "AGENTS.md", "CONTRIBUTING.md", "CHANGELOG.md"];
const maxRate = 10000;
type Phase = ContextStatus | "idle" | "loading" | "unknown" | "source" | "limit" | "unsupported";
type Review = { active?: AutomationContextRequest["action"]; ticket?: string; editor?: ReturnType<typeof activeEditor> };
const canInterrupt = (action: Review["active"]) => action === "approve" || action === "status";

// Keep the ordering across panel remounts without persisting any source data.
let windowId: string | undefined;
let previewSequence = 0;
function nextPreviewOrder(): [string, number] {
  windowId ??= crypto.randomUUID();
  return [windowId, ++previewSequence];
}

function cancelTicket(client: Pick<DaemonClient, "automationContext"> | null, ticket: string) {
  // The issuing connection may already have disconnected. Never retry on a new one.
  void client?.automationContext?.({ action: "cancel", ticket }).catch(() => {});
}

export function ContextReview({ client, rule, labelFor, blocked }: {
  client: Pick<DaemonClient, "automationContext" | "automationList"> | null;
  rule: AutomationRuleSnapshot;
  labelFor: (id: string) => string;
  blocked: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const [session, setSession] = useState(rule.targets[0]?.session_id ?? "");
  const [output, setOutput] = useState(false);
  const [docs, setDocs] = useState<string[]>([]);
  const [paths, setPaths] = useState("");
  // 규칙보다 첫 세션이 늦게 도착할 수 있다. 기존 선택이나 작성 중인 자료는 다른 대상에 넘기지 않는다.
  const soleSession = rule.targets.length === 1 ? rule.targets[0].session_id : undefined;
  useLayoutEffect(() => {
    if (!session && soleSession && !output && !docs.length && !paths) setSession(soleSession);
  }, [session, soleSession, output, docs.length, paths]);
  // 같은 상대 경로도 세션마다 다른 파일을 가리킨다. 미리보기나 승인은 보관하지 않는다.
  const selections = useRef(new Map<string, { output: boolean; docs: string[]; paths: string }>());
  function selectSession(next: string) {
    selections.current.set(session, { output, docs, paths });
    const saved = selections.current.get(next);
    setSession(next);
    setOutput(saved?.output ?? false);
    setDocs(saved?.docs ?? []);
    setPaths(saved?.paths ?? "");
  }
  useLayoutEffect(() => {
    selections.current.clear();
    setOutput(false);
    setDocs([]);
    setPaths("");
  }, [client, rule.rule_id, rule.rule_revision]);
  const [rates, setRates] = useState(["1", "4"]);
  const [preview, setPreview] = useState<Preview>();
  const [phase, setPhase] = useState<Phase>("idle");
  const [failureCode, setFailureCode] = useState<string>();
  const [confirmed, setConfirmed] = useState(false);
  const [active, setActive] = useState<Review["active"]>();
  const [open, setOpen] = useState(false);
  const projects = useContext(ControllerContext)?.projects;
  const buffer = useSyncExternalStore(subscribeEditor, () => open ? activeEditor(projects) : undefined);
  const [includeEditor, setIncludeEditor] = useState(false);
  const selected = includeEditor ? buffer : undefined;
  const busy = active !== undefined;
  const panel = useRef<HTMLDetailsElement>(null);
  const review = useRef<Review>({});
  const previewSection = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const focusPreview = useRef(false);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const statusButton = useRef<HTMLButtonElement>(null);
  const restoreStatus = useRef(false);
  const target = rule.targets.find(x => x.session_id === session);
  const sessionOptions = useMemo(() => rule.targets.map(x => (
    <option key={x.session_id} value={x.session_id}>
      {metadataText(labelFor(x.session_id))} · {x.session_id.slice(0, 8)}
    </option>
  )), [rule.targets, labelFor]);
  const pending = phase === "queued" || phase === "sending";
  const announcesRateLimit = open && (pending || active === "approve" || active === "status" ||
    (phase === "failed" && failureCode === "ai-rate-limited"));
  useLayoutEffect(() => {
    if (announcesRateLimit) return registerRateLimitPanel(rule.rule_id, session);
  }, [announcesRateLimit, rule.rule_id, session]);
  const retry = ["failed", "expired", "source", "limit"].includes(phase);
  const frozen = busy || pending || phase === "unknown";
  // 데몬은 문서와 추가 파일을 합쳐 중복 경로를 거절한다. 선택한 문서를 우선한다.
  const files = [...new Set(paths.split(/\r?\n/).map(s => s.trim()))]
    .filter(path => path && !docs.includes(path));
  const fileCount = files.length + docs.length + Number(!!selected);
  const rateErrors = rates.map((rate, index) =>
    rate && Number.isFinite(+rate) && +rate >= 0 && +rate <= maxRate
      ? undefined : id + "-rate-error-" + index);
  const rateErrorIds = rateErrors.filter(Boolean).join(" ");
  const disabled = blocked || !target || !!target.in_flight || target.phase === "done" || target.phase === "paused" ||
    fileCount > 4 || !!rateErrorIds;

  const retire = useCallback(() => {
    const previous = review.current;
    review.current = {};
    if (previous.ticket && previous.active !== "cancel") cancelTicket(client, previous.ticket);
  }, [client]);

  function clearReview(next: Phase = "idle") {
    focusPreview.current = false;
    setActive(undefined);
    setFailureCode(undefined);
    setPreview(undefined);
    setConfirmed(false);
    setPhase(next);
  }
  function reset() {
    retire();
    clearReview();
  }
  useLayoutEffect(() => {
    setIncludeEditor(false);
    clearReview();
    return retire;
  }, [retire, rule.rule_id, rule.rule_revision, target?.session_id]);

  // Consent is for one named file. Edits require a fresh preview before approval.
  useLayoutEffect(() => { setIncludeEditor(false); }, [projects, buffer?.id, buffer?.name]);
  useLayoutEffect(() => {
    const owner = review.current;
    if (owner.editor && owner.editor !== buffer && (owner.active === "preview" || (!owner.active && phase === "ready"))) {
      retire();
      clearReview("expired");
    }
  }, [buffer, phase, retire]);

  useLayoutEffect(() => {
    if (phase !== "ready") return;
    if (focusPreview.current && panel.current?.open && document.activeElement === status.current) {
      title.current?.focus();
    }
    focusPreview.current = false;
  }, [preview, phase]);

  useLayoutEffect(() => {
    if (!panel.current?.open) return;
    if (!restoreStatus.current || (busy && active !== "approve")) return;
    restoreStatus.current = false;
    const focused = document.activeElement;
    if (focused === document.body || panel.current?.contains(focused)) status.current?.focus();
  }, [active, busy, phase, open]);

  const applyStatus = useCallback((result: Extract<AutomationContextResult, { kind: "status" }>) => {
    const { status } = result;
    // 상태가 비었으면 완료로 간주하지 않고 같은 티켓으로 다시 조회한다.
    if (!status?.trim()) {
      setPhase("unknown");
      return;
    }
    const terminal = status !== "ready" && status !== "queued" && status !== "sending";
    // A terminal poll removes Cancel. Recover only if the user was still on it.
    if (terminal && cancelButton.current === document.activeElement) restoreStatus.current = true;
    setPhase(status);
    setFailureCode(status === "failed" ? result.reason_code : undefined);
    if (!terminal) return;
    review.current.ticket = undefined;
    if (client) void refreshReviewIfCurrent(client);
  }, [client]);

  // Polling only reads status. A late poll cannot replace a cancellation.
  useEffect(() => {
    if (!open || !preview || !pending || !client?.automationContext || busy) return;
    const owner = review.current;
    let retired = false;
    const current = () => !retired && owner === review.current && !owner.active && panel.current?.open;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!current()) return;
      try {
        const result = await client.automationContext!({ action: "status", ticket: preview.ticket });
        if (!current()) return;
        if (result.kind !== "status") throw Error();
        applyStatus(result);
        if (result.status === "queued" || result.status === "sending") timer = setTimeout(poll, 800);
      } catch { if (current()) setPhase("unknown"); }
    };
    timer = setTimeout(poll, 450);
    return () => { retired = true; clearTimeout(timer); };
  }, [open, preview, pending, client, busy, applyStatus]);
  useEffect(() => {
    if (!preview || phase !== "ready") return;
    const owner = review.current;
    const timer = setTimeout(() => {
      if (owner !== review.current || owner.active || !panel.current?.open) return;
      // 만료로 미리보기와 취소 버튼이 사라지기 전에 초점 위치를 확인한다.
      const focused = document.activeElement;
      if (previewSection.current?.contains(focused) || focused === cancelButton.current) restoreStatus.current = true;
      setPhase("expired");
    }, preview.expires_in_seconds * 1000);
    return () => clearTimeout(timer);
  }, [preview, phase]);

  if (!client?.automationContext || rule.rule_revision == null) return <p role="alert">{t("context.unsupported")}</p>;
  async function run(action: AutomationContextRequest["action"]) {
    if (!panel.current?.open || !client?.automationContext || rule.rule_revision == null) return;
    if (action !== "preview" && (!preview || preview.ticket !== review.current.ticket)) return;
    if (review.current.active) {
      if (action !== "cancel" || !canInterrupt(review.current.active)) return;
      // Keep the ticket but revoke the outstanding RPC's authority to update or unlock the panel.
      review.current = { ticket: review.current.ticket };
    }
    if (action === "approve" && (!confirmed || disabled || phase !== "ready")) return;
    const editor = includeEditor ? activeEditor(projects) : undefined;
    if (action === "approve" && review.current.editor !== editor) {
      reset();
      return;
    }
    if (action === "preview") {
      if (disabled || frozen) return;
      reset();
      if (includeEditor && (!editor || editor.id !== buffer?.id || editor.name !== buffer.name)) return;
      if (editor && (editor.text.length > 8192 || new TextEncoder().encode(editor.text).length > 8192)) {
        setPhase("limit");
        return;
      }
      review.current.editor = editor;
      focusPreview.current = document.activeElement === previewButton.current;
      if (focusPreview.current) status.current?.focus({ preventScroll: true });
    }
    const owner = review.current;
    const current = () => owner === review.current;
    // 곧 비활성화될 버튼에서 상태 안내로 옮겨 키보드 위치를 유지한다.
    if ((action === "cancel" && document.activeElement === cancelButton.current)
      || (action === "status" && document.activeElement === statusButton.current)) {
      status.current?.focus({ preventScroll: true });
    }
    // 승인 시작 때 한 번만 옮긴다. 늦은 toggle이 취소 버튼의 초점을 빼앗지 않게 한다.
    if (action === "approve") restoreStatus.current = true;
    owner.active = action;
    setActive(action);
    setConfirmed(false);
    if (action === "preview") setPhase("loading");
    try {
      const result = await client.automationContext(action === "preview" ? {
        action, rule_id: rule.rule_id, revision: rule.rule_revision, session_id: session,
        request_order: nextPreviewOrder(),
        ...(editor && { editor: { name: editor.name, text: editor.text } }),
        documents: docs, output, files, input_rate: +rates[0], output_rate: +rates[1],
      } : { action, ticket: preview!.ticket });
      // 승인과 취소 모두 미리보기 티켓이 필요하다.
      if (result.kind === "preview" && (typeof result.ticket !== "string" || !result.ticket.trim())) throw Error();
      if (!current()) {
        if (result.kind === "preview") cancelTicket(client, result.ticket);
        return;
      }
      if (action === "preview" && result.kind === "preview") {
        owner.ticket = result.ticket;
        setPreview(result);
        setPhase("ready");
      } else if (result.kind === "status") {
        applyStatus(result);
        restoreStatus.current = true;
      } else throw Error();
    } catch (error) {
      if (!current()) return;
      if (action === "preview") focusPreview.current = false;
      restoreStatus.current = true;
      const code = error instanceof RpcClientError && error.details?.reason_code;
      setPhase(code === "context_incompatible" ? "unsupported"
        : code === "context_limit" ? "limit" : code === "context_source" ? "source"
        : code === "context_stale" || (error instanceof RpcClientError && error.code === "REVISION_CONFLICT") ? "expired"
        : action === "preview" ? "failed" : "unknown");
    } finally {
      if (current()) {
        owner.active = undefined;
        setActive(undefined);
      }
    }
  }
  return <details className="context-review" ref={panel} onToggle={event => {
    if (event.target !== event.currentTarget) return;
    const isOpen = event.currentTarget.open;
    setOpen(isOpen);
    if (!isOpen && !pending && phase !== "unknown" && !canInterrupt(review.current.active)
      && review.current.active !== "cancel") reset();
  }}>
    <summary>{t("context.open")}</summary>
    <p>{t("context.hint")} {t("context.dismiss")}</p>
    <fieldset disabled={frozen} onChange={reset} aria-describedby={id}>
      <legend>{t("context.select")}</legend>
      <label>{t("context.session")}
        <select value={session} onChange={e => selectSession(e.target.value)}>
          {!target && <option value={session}>{t("context.choose")}</option>}
          {sessionOptions}
        </select>
      </label>
      <label className="automation-check"><input type="checkbox" checked={output} onChange={e => setOutput(e.target.checked)} />
        {t("context.output")}</label>
      {projects && <label className="automation-check"><input type="checkbox" disabled={!buffer}
        checked={!!selected} onChange={e => setIncludeEditor(e.target.checked)} />
        {buffer ? t("context.editor", { name: buffer.name }) : t("context.editorEmpty")}</label>}
      <strong>{t("context.docs")}</strong>
      <div className="context-docs" role="group" aria-label={t("context.docs")}>
        {documents.map(path => <label key={path} className="automation-check">
          <input type="checkbox" checked={docs.includes(path)} onChange={e => setDocs(e.target.checked
            ? [...docs, path] : docs.filter(p => p !== path))} />{path}
        </label>)}
      </div>
      <label>{t("context.files")}
        <textarea rows={2} maxLength={500} spellCheck={false} autoComplete="off" placeholder="src/main.ts" value={paths}
          aria-describedby={id} onChange={e => setPaths(e.target.value)} />
      </label>
      <small id={id}>{t("context.limits")} ({fileCount}/4)</small>
      {fileCount > 4 && <div role="alert">{t("context.limit")}</div>}
      <details>
        <summary aria-describedby={rateErrorIds || undefined}>{t("context.rates")}</summary>
        {rates.map((rate, i) => <label key={i}>{t(i ? "context.outRate" : "context.inRate")}
          <input type="number" min="0" max={maxRate} step="any" value={rate}
            aria-invalid={rateErrors[i] ? true : undefined} aria-describedby={rateErrors[i]}
            onChange={e => setRates(rates.map((s, j) => i === j ? e.target.value : s))} />
        </label>)}
      </details>
      {rateErrors.map((errorId, i) => errorId && <div key={errorId} id={errorId} role="alert">
        {t("context.rateError", { field: t(i ? "context.outRate" : "context.inRate"), max: maxRate })}
      </div>)}
      <button ref={previewButton} type="button" disabled={disabled || phase === "unsupported"}
        aria-describedby={rateErrorIds || (retry ? id + "-status" : undefined)}
        onClick={() => void run("preview")}>
        {t(retry ? "context.retry" : "context.preview")}
      </button>
    </fieldset>
    {preview && phase === "ready" && <section ref={previewSection} aria-labelledby={id + "-title"}>
      <h4 tabIndex={-1} id={id + "-title"} ref={title}>{t("context.final")}</h4>
      <strong id={id + "-provider"}>{preview.provider} · {preview.model}</strong>
      <p>{t("context.estimate")} {preview.input_tokens} + {preview.output_tokens} ≈ {"$"}{preview.cost_usd.toFixed(6)}</p>
      <small>{t("context.rateNote")} ({"$"}{rates[0]} / {"$"}{rates[1]})</small>
      <ul>{preview.sources.map(s => <li key={s.label}>{s.label === "session" ? t("context.output") : s.label}
        {" · "}{s.bytes} B {s.masked && t("context.masked")} {s.truncated && t("context.shortened")}</li>)}</ul>
      {!preview.sources.length && <p>{t("context.none")}</p>}
      <pre tabIndex={0} role="group" aria-labelledby={id + "-title"} aria-describedby={id + "-status"}>system{"\n"}{preview.system}{"\n\n"}user{"\n"}{preview.user}</pre>
      <label className="automation-check"><input type="checkbox" checked={confirmed} disabled={busy}
        aria-describedby={`${id}-provider ${id}-status`}
        onChange={e => setConfirmed(e.target.checked)} />{t("context.confirm")}</label>
      <button type="button" className="primary" disabled={!confirmed || disabled || busy} onClick={() => void run("approve")}>
        {t("context.approve")}
      </button>
    </section>}
    <p id={id + "-status"} tabIndex={-1} role="status" aria-live="polite" aria-atomic="true" ref={status}>
      {active === "approve" ? t("context.approving") : active === "cancel" ? t("context.cancelling")
        : active === "status" ? t("context.checking")
        : phase === "failed" ? contextFailureText(failureCode, t) ?? t("context.failed")
        : phase !== "idle" && t("context." + phase)}
    </p>
    {phase === "loading" && <button type="button" onClick={() => {
      retire();
      clearReview("cancelled");
      status.current?.focus();
    }}>{t("context.cancel")}</button>}
    {phase === "unknown" && <button ref={statusButton} type="button" disabled={busy} onClick={() => void run("status")}>{t("context.status")}</button>}
    {preview && (phase === "ready" || frozen) && <button ref={cancelButton} type="button"
      disabled={busy && !canInterrupt(active)} onClick={() => void run("cancel")}>
      {t("context.cancel")}
    </button>}
  </details>;
}
