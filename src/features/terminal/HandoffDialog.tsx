import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useController } from "../../app/controllerContext";
import { CLI_KIND_LABELS } from "../profiles/types";
import { formatLaunchError } from "../workloads/managedRunErrors";
import { RpcClientError, type HandoffContext } from "../daemon/client";
import { agentActivityFromStatus } from "./agentNames";
import { usePreferences, validHandoffModel } from "../../store/preferences";
import { currentPlatform } from "./shortcuts";
import { quoteDropPath } from "./dropPaste";
import { HandoffModelFields, routeNames } from "./HandoffModelFields";
import { handoffTargetName } from "./agentNames";
import { abbreviateHome } from "./displayPath";
import { syncHandoffs, useHandoffRules } from "./autoHandoff";
import { drivingRule } from "./handoffRule";
import { useAutomationStore } from "../automation/automationStore";
import { withHandoffModel, handoffCandidates, supportsHandoffReservation, sourceAtLimit, sourceStillOpen, type HandoffCandidate, type HandoffSource } from "./handoff";

// 현재 상태는 화면에서 직접 안내하므로 작업이 끝난 뒤에도 남는 오류로 표시하지 않는다.
const sourceNotReady = Symbol("sourceNotReady");

export function HandoffDialog({ source, automationRuleId }: { source: HandoffSource; automationRuleId?: string }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const close = useWorkbenchStore(s => s.closeModal);
  const pane = useWorkbenchStore(s => s.panes[source.leafId]);
  const homeDir = useWorkbenchStore(s => s.homeDir);
  const [drafts, setDrafts] = useState(() => usePreferences.getState().handoffModels);
  const rememberModel = usePreferences(s => s.setHandoffModel);
  const armed = useHandoffRules(s => s.rules[source.sessionId]);
  // A one-shot launch leaves this terminal's auto-input rule behind; only the rule's own switch carries it.
  const driving = useAutomationStore(s => drivingRule(s.rules, source.sessionId));
  const [data, setData] = useState<{ context: HandoffContext; choices: HandoffCandidate[] } | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [resumeOnExit, setResumeOnExit] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [reservingTarget, setReservingTarget] = useState<string | null>(null);
  const lock = useRef(false);
  const attempts = useRef(new Map<string, { id: string; context: HandoffContext; target: HandoffCandidate }>());
  const reservationAttempt = useRef<{ key: string; id: string } | null>(null);
  const mounted = useRef(false);
  const launchButton = useRef<HTMLButtonElement | null>(null);
  const launchError = useRef<HTMLParagraphElement>(null);
  const choiceId = useId();
  useEffect(() => {
    if (submitting || !error || !launchButton.current) return;
    const button = launchButton.current;
    launchButton.current = null;
    // Disabling a focused button can send focus to the document body. Do not
    // steal focus if the user deliberately moved to another control.
    if (button.isConnected && !button.disabled &&
        (document.activeElement === document.body || document.activeElement === button)) {
      button.focus();
      launchError.current?.scrollIntoView?.({ block: "center" });
      button.scrollIntoView?.({ block: "nearest" });
    }
  }, [error, submitting]);
  useEffect(() => {
    mounted.current = true;
    let active = true;
    setLoading(true);
    setError("");
    setData(null);
    Promise.all([controller.readHandoff(source), handoffCandidates(source, reload > 0)]).then(([context, choices]) => {
      if (active) setData({ context, choices });
    }).catch(err => { if (active) setError(formatLaunchError(err)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; mounted.current = false; };
  }, [controller, source, reload]);

  const cancel = (reason: "disarm" | "launch") => syncHandoffs(() => {
    // 미리보기와 앞선 예약 조회가 끝난 뒤, 실제 취소 요청 직전에 다시 확인한다.
    if (reason === "launch") {
      if (!mounted.current || !sourceStillOpen(source)) throw sourceNotReady;
      const current = useWorkbenchStore.getState().panes[source.leafId];
      if (agentActivityFromStatus(current?.agent?.session_status) === "working") throw sourceNotReady;
    }
    return controller.handoffRules({
      action: "cancel", source_id: source.sessionId, request_id: armed.request_id,
    });
  });
  const cancelReservation = async () => {
    if (lock.current || !armed) return;
    lock.current = true;
    setSubmitting(true);
    setCancelling(true);
    setError("");
    try {
      await cancel("disarm");
    } catch (err) {
      if (mounted.current) setError(formatLaunchError(err));
      else controller.toast(formatLaunchError(err));
    } finally {
      lock.current = false;
      if (mounted.current) {
        setSubmitting(false);
        setCancelling(false);
      }
    }
  };
  const reserve = async (choice: HandoffCandidate, name: string) => {
    if (lock.current) return;
    lock.current = true;
    setError("");
    setReservingTarget(name);
    setSubmitting(true);
    try {
      const key = JSON.stringify([choice.program, choice.provider, choice.selection, resumeOnExit]);
      const attempt = reservationAttempt.current?.key === key ? reservationAttempt.current : { key, id: crypto.randomUUID() };
      reservationAttempt.current = attempt;
      await syncHandoffs(() => controller.reserveHandoff(source, choice, attempt.id, resumeOnExit, automationRuleId));
      reservationAttempt.current = null;
      rememberModel(choice.provider, choice.selection);
      if (mounted.current) close();
      controller.toast(t("handoff.armed", { name }));
    } catch (err) {
      if (mounted.current) setError(formatLaunchError(err));
      void syncHandoffs(() => controller.handoffRules({ action: "list" })).catch(() => {});
    }
    finally {
      lock.current = false;
      if (mounted.current) {
        setReservingTarget(null);
        setSubmitting(false);
      }
    }
  };
  const launch = async (choice: HandoffCandidate) => {
    if (lock.current || !data) return;
    lock.current = true;
    setSubmitting(true);
    setError("");
    try {
      if (!armed) {
        // Resolve a pending offline transfer before issuing a separate manual launch.
        const rows = await syncHandoffs(() => controller.handoffRules({ action: "list" })).catch(err => {
          if (err instanceof RpcClientError && /unknown method|not allowed through the bridge/.test(err.message)) return [];
          throw err;
        });
        if (rows.some(r => r.source_id === source.sessionId)) throw new Error(t("handoff.inFlight"));
      }
      // A transport retry of this choice must refer to the same launch.
      const key = JSON.stringify([choice.provider, choice.program, choice.selection]);
      let attempt = attempts.current.get(key);
      if (!attempt || armed) {
        // Replacing a reservation needs a fresh login check, even if the preview was cached.
        const choices = await handoffCandidates(source, Boolean(armed));
        if (!mounted.current) return;
        const current = choices.find(c => c.program === choice.program && c.provider === choice.provider);
        if (!current) throw new Error(t("handoff.changed"));
        const target = withHandoffModel(current, choice.selection);
        if (target.quota === "login" || target.quota === "blocked") {
          setData({ context: data.context, choices });
          throw new Error(t(target.quota === "login" ? "handoff.loginRequired" : "handoff.unavailable"));
        }
        if (!attempt) {
          const preview = data.context;
          setSummarizing(Boolean(preview.summary_available && preview.recent.trim() && !preview.brief));
          const latest = await controller.readHandoff(source, preview.brief ? undefined : preview);
          if (!mounted.current) return;
          setSummarizing(false);
          if (latest.cwd !== preview.cwd || BigInt(latest.first_seq) > BigInt(preview.first_seq)) {
            setData({ context: latest, choices });
            throw new Error(t("handoff.previewChanged"));
          }
          const context = { ...preview, children: latest.children, brief: preview.brief ?? latest.brief };
          setData({ context, choices });
          attempt = { id: crypto.randomUUID(), context, target };
        }
      }
      if (armed) {
        await cancel("launch");
        if (!mounted.current) return;
      }
      attempts.current.set(key, attempt);
      try {
        await controller.launchHandoff(source, attempt.target, attempt.context, attempt.id);
      } catch (err) {
        // A known rejection can be corrected. A lost reply could represent
        // a successful launch, so keep its arguments and id for replay.
        if (err instanceof RpcClientError && ["INVALID_STATE", "INVALID_ARGUMENT", "CWD_UNAVAILABLE",
          "PROGRAM_NOT_FOUND", "CAPABILITY_UNAVAILABLE", "SESSION_LIMIT"].includes(err.code)) attempts.current.delete(key);
        throw err;
      }
      rememberModel(choice.provider, choice.selection);
      if (mounted.current) close();
    } catch (err) {
      if (err === sourceNotReady) return;
      if (mounted.current) setError(formatLaunchError(err));
      else controller.toast(formatLaunchError(err));
    } finally {
      lock.current = false;
      if (mounted.current) {
        setSummarizing(false);
        setSubmitting(false);
      }
    }
  };
  const reader = data?.context.reader_argv ?? [];
  const kimiHookCommand = [...reader.slice(0, reader.lastIndexOf("handoff-history")), "hook", "--agent", "kimi"]
    .map(token => quoteDropPath(token, currentPlatform())).join(" ");
  const stale = !sourceStillOpen(source);
  const working = agentActivityFromStatus(pane?.agent?.session_status) === "working";
  const cwd = data?.context.cwd ?? source.cwd;
  const canArm = source.pid !== null && supportsHandoffReservation(source.agent, pane?.agent?.session_source, automationRuleId != null) && (automationRuleId != null || !sourceAtLimit(pane));
  return (
    <div className="handoff-dialog">
      <h2 id="handoff-title">{t(automationRuleId ? "automation.handoff.choose" : "handoff.title")}</h2>
      {automationRuleId && <p>{t("automation.handoff.help")}</p>}
      <p id="handoff-folder" title={cwd}>{t("handoff.folder", { cwd: abbreviateHome(cwd, homeDir) })}</p>
      {driving && !automationRuleId && <>
        <p>{t("handoff.drivingRule")}</p>
        <div className="modal-actions">
          <button type="button" disabled={stale} onClick={() =>
            useWorkbenchStore.getState().openModal({ kind: "handoff", source, automationRuleId: driving.rule_id })}>
            {t("handoff.withRule")}
          </button>
        </div>
      </>}
      {loading && <p role="status">{t("handoff.loading")}</p>}
      {data && <>
        <details>
          <summary id="handoff-excerpt">{t("handoff.excerpt")}</summary>
          <pre tabIndex={0} role="region" aria-labelledby="handoff-excerpt">{data.context.recent || t("handoff.emptyExcerpt")}</pre>
        </details>
        {data.context.summary_available && <p role="status">{t(summarizing ? "handoff.summarizing" : "handoff.summaryHint")}</p>}
        {data.context.children?.length ? <p>{t("handoff.processes", { list: data.context.children.join(", ") })}</p> : null}
        {data.context.children === null && <p>{t("handoff.processUnknown")}</p>}
        {working && !automationRuleId && <p role="status">{t("handoff.busy")}</p>}
        {(source.agent === "kimi" ? pane?.agent?.session_source !== "hook" : data.choices.some(c => c.kind === "kimi")) && reader.includes("handoff-history") &&
          <details><summary>{t("handoff.kimiHook")}</summary>
            <p>{t("handoff.kimiHookHelp")}</p>
            <pre>{["SessionStart", "TurnStarted", "StopFailure", "Stop", "SessionEnd", "PostToolUse", "UserPromptSubmit"].map(event =>
              `[[hooks]]\nevent = "${event}"\ncommand = ${JSON.stringify(kimiHookCommand)}`).join("\n\n")}</pre>
          </details>}
        {automationRuleId && !canArm && <p role="status">{t("automation.handoff.sourceHook")}</p>}
        {data.choices.length === 0 && <p>{t("handoff.noTargets")}</p>}
        {!automationRuleId && canArm && !armed && data.choices.length > 0 && <label htmlFor={choiceId + "-resume"}>
          <input id={choiceId + "-resume"} type="checkbox" checked={resumeOnExit} disabled={submitting} onChange={event => setResumeOnExit(event.target.checked)} />
          {t("handoff.resumeOnExit")}
        </label>}
        {data.choices.map(candidate => {
          const choice = withHandoffModel(candidate, drafts[candidate.provider] ?? candidate.selection);
          const name = choice.kind === "claude" ? routeNames[choice.provider] : CLI_KIND_LABELS[choice.kind];
          const disabled = !validHandoffModel(choice.provider, choice.selection) || stale || submitting || choice.quota === "blocked" || choice.quota === "login";
          // 버튼 목록에서는 그룹 이름이 빠지므로 예약 버튼 자체에도 전환 대상을 표시한다.
          const quotaId = `${choiceId}-${choice.kind}-quota`;
          return <div className="handoff-choice" key={choice.kind} role="group" aria-label={name}>
            <HandoffModelFields provider={choice.provider} value={choice.selection} disabled={submitting}
              onChange={value => setDrafts(prev => ({ ...prev, [choice.provider]: value }))} />
            <span id={quotaId}>{t(`handoff.quota.${choice.quota}`)}</span>
            {choice.kind === "opencode" && choice.quota === "unknown" && <p>{t("handoff.opencodeQuota")}</p>}
            {choice.kind === "kimi" && <p>{t("handoff.kimiPrompt")}</p>}
            <div className="modal-actions">
              {canArm && !armed && <button type="button" aria-label={`${t("handoff.arm")} — ${name}`} aria-describedby={quotaId}
                disabled={disabled || choice.quota !== "available"} onClick={() => void reserve(choice, name)}>{t("handoff.arm")}</button>}
              {!automationRuleId && <button type="button" className="primary" aria-describedby={quotaId} disabled={disabled || working} onClick={event => { launchButton.current = event.currentTarget; void launch(choice); }}>
                {t("handoff.launch", { name })}
              </button>}
            </div>
          </div>;
        })}
      </>}
      {automationRuleId && armed && <p role="status">{t("automation.handoff.reserved", { name: handoffTargetName(armed.provider) })}</p>}
      {armed && (!automationRuleId || armed.automation_rule_id === automationRuleId) && <button type="button" disabled={submitting || armed.status !== "armed"} onClick={() => void cancelReservation()}>{t("handoff.disarm")}</button>}
      {cancelling && <p role="status">{t("handoff.cancelling")}</p>}
      {reservingTarget && <p role="status">{t("handoff.arming", { name: reservingTarget })}</p>}
      {stale && <p role="alert">{t("handoff.changed")}</p>}
      {error && <p ref={launchError} role="alert">{error}</p>}
      <div className="modal-actions">
        <button type="button" disabled={submitting || stale} aria-disabled={loading || undefined}
          onClick={() => { if (!loading) setReload(n => n + 1); }}>{t("handoff.refresh")}</button>
        <button type="button" aria-keyshortcuts="Escape" onClick={close}>{t("handoff.close")}</button>
      </div>
    </div>
  );
}
