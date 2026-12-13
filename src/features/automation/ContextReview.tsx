import { useCallback, useLayoutEffect, useEffect, useId, useRef, useState } from "react";
import type { AutomationContextRequest } from "../../generated/AutomationContextRequest";
import type { AutomationContextResult } from "../../generated/AutomationContextResult";
import type { ContextStatus } from "../../generated/ContextStatus";
import { useI18n } from "../../i18n";
import { metadataText } from "../../store/metadata";
import { RpcClientError, type AutomationRuleSnapshot, type DaemonClient } from "../daemon/client";
import { contextFailureText } from "./automationSpec";
import { refreshReviewIfCurrent } from "./automationStore";

type Preview = Extract<AutomationContextResult, { kind: "preview" }>;
const documents = ["README.md", "README_KR.md", "AGENTS.md", "CONTRIBUTING.md", "CHANGELOG.md"];
type Phase = ContextStatus | "idle" | "loading" | "unknown" | "source" | "limit" | "unsupported";
type Review = { active?: AutomationContextRequest["action"]; ticket?: string };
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
  const [rates, setRates] = useState(["1", "4"]);
  const [preview, setPreview] = useState<Preview>();
  const [phase, setPhase] = useState<Phase>("idle");
  const [failureCode, setFailureCode] = useState<string>();
  const [confirmed, setConfirmed] = useState(false);
  const [active, setActive] = useState<Review["active"]>();
  const busy = active !== undefined;
  const panel = useRef<HTMLDetailsElement>(null);
  const review = useRef<Review>({});
  const title = useRef<HTMLHeadingElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const restoreStatus = useRef(false);
  const target = rule.targets.find(x => x.session_id === session);
  const pending = phase === "queued" || phase === "sending";
  const retry = ["failed", "expired", "source", "limit"].includes(phase);
  const frozen = busy || pending || phase === "unknown";
  const files = paths.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const disabled = blocked || !target || !!target.in_flight || target.phase === "done" || target.phase === "paused" ||
    files.length + docs.length > 4 || rates.some(s => !s || !Number.isFinite(+s) || +s < 0 || +s > 10000);

  const retire = useCallback(() => {
    const previous = review.current;
    review.current = {};
    if (previous.ticket && previous.active !== "cancel") cancelTicket(client, previous.ticket);
  }, [client]);

  function clearReview(next: Phase = "idle") {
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
    clearReview();
    return retire;
  }, [retire, rule.rule_id, rule.rule_revision, target?.session_id]);

  useLayoutEffect(() => {
    if (phase === "ready" && panel.current?.open) title.current?.focus();
  }, [preview, phase]);

  useLayoutEffect(() => {
    if (active !== "approve" && (busy || !restoreStatus.current)) return;
    restoreStatus.current = false;
    const focused = document.activeElement;
    if (focused === document.body || panel.current?.contains(focused)) status.current?.focus();
  }, [active, busy, phase]);

  const applyStatus = useCallback((result: Extract<AutomationContextResult, { kind: "status" }>) => {
    const { status } = result;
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
    if (!preview || !pending || !client?.automationContext || busy) return;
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
  }, [preview, pending, client, busy, applyStatus]);
  useEffect(() => {
    if (!preview || phase !== "ready") return;
    const owner = review.current;
    const timer = setTimeout(() => {
      if (owner === review.current && !owner.active && panel.current?.open) setPhase("expired");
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
    if (action === "preview") {
      if (disabled || frozen) return;
      reset();
    }
    const owner = review.current;
    const current = () => owner === review.current && panel.current?.open;
    owner.active = action;
    setActive(action);
    setConfirmed(false);
    if (action === "preview") setPhase("loading");
    try {
      const result = await client.automationContext(action === "preview" ? {
        action, rule_id: rule.rule_id, revision: rule.rule_revision, session_id: session,
        request_order: nextPreviewOrder(),
        documents: docs, output, files, input_rate: +rates[0], output_rate: +rates[1],
      } : { action, ticket: preview!.ticket });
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
    if (event.target === event.currentTarget && !event.currentTarget.open) reset();
  }}>
    <summary>{t("context.open")}</summary>
    <p>{t("context.hint")} {t("context.dismiss")}</p>
    <fieldset disabled={frozen} onChange={reset} aria-describedby={id}>
      <legend>{t("context.select")}</legend>
      <label>{t("context.session")}
        <select value={session} onChange={e => setSession(e.target.value)}>
          {!target && <option value={session}>{t("context.choose")}</option>}
          {rule.targets.map(x => <option key={x.session_id} value={x.session_id}>
            {metadataText(labelFor(x.session_id))} · {x.session_id.slice(0, 8)}
          </option>)}
        </select>
      </label>
      <label className="automation-check"><input type="checkbox" checked={output} onChange={e => setOutput(e.target.checked)} />
        {t("context.output")}</label>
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
      <small id={id}>{t("context.limits")} ({docs.length + files.length}/4)</small>
      {files.length + docs.length > 4 && <div role="alert">{t("context.limit")}</div>}
      <details>
        <summary>{t("context.rates")}</summary>
        {rates.map((rate, i) => <label key={i}>{t(i ? "context.outRate" : "context.inRate")}
          <input type="number" min="0" max="10000" step="any" value={rate}
            onChange={e => setRates(rates.map((s, j) => i === j ? e.target.value : s))} />
        </label>)}
      </details>
      <button type="button" disabled={disabled || phase === "unsupported"} aria-describedby={retry ? id + "-status" : undefined}
        onClick={() => void run("preview")}>
        {t(retry ? "context.retry" : "context.preview")}
      </button>
    </fieldset>
    {preview && phase === "ready" && <section aria-labelledby={id + "-title"}>
      <h4 tabIndex={-1} id={id + "-title"} ref={title}>{t("context.final")}</h4>
      <strong>{preview.provider} · {preview.model}</strong>
      <p>{t("context.estimate")} {preview.input_tokens} + {preview.output_tokens} ≈ {"$"}{preview.cost_usd.toFixed(6)}</p>
      <small>{t("context.rateNote")} ({"$"}{rates[0]} / {"$"}{rates[1]})</small>
      <ul>{preview.sources.map(s => <li key={s.label}>{s.label === "session" ? t("context.output") : s.label}
        {" · "}{s.bytes} B {s.masked && t("context.masked")} {s.truncated && t("context.shortened")}</li>)}</ul>
      {!preview.sources.length && <p>{t("context.none")}</p>}
      <pre tabIndex={0} aria-label={t("context.final")}>system{"\n"}{preview.system}{"\n\n"}user{"\n"}{preview.user}</pre>
      <label className="automation-check"><input type="checkbox" checked={confirmed} disabled={busy}
        onChange={e => setConfirmed(e.target.checked)} />{t("context.confirm")}</label>
      <button type="button" className="primary" disabled={!confirmed || disabled || busy} onClick={() => void run("approve")}>
        {t("context.approve")}
      </button>
    </section>}
    <p id={id + "-status"} tabIndex={-1} role="status" aria-atomic="true" ref={status}>
      {active === "approve" ? t("context.approving") : active === "cancel" ? t("context.cancelling")
        : phase === "failed" ? contextFailureText(failureCode, t) ?? t("context.failed")
        : phase !== "idle" && t("context." + phase)}
    </p>
    {phase === "loading" && <button type="button" onClick={() => {
      retire();
      clearReview("cancelled");
      status.current?.focus();
    }}>{t("context.cancel")}</button>}
    {phase === "unknown" && <button type="button" disabled={busy} onClick={() => void run("status")}>{t("context.status")}</button>}
    {preview && (phase === "ready" || frozen) && <button ref={cancelButton} type="button"
      disabled={busy && !canInterrupt(active)} onClick={() => void run("cancel")}>
      {t("context.cancel")}
    </button>}
  </details>;
}
