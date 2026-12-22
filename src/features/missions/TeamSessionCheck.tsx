import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import type { Binding } from "../../generated/Binding";
import type { Role } from "../../generated/Role";
import {
  canRecheckSession, canSwitchSessionModel, checkTeamSessions, sessionLabel, sessionSelections, sessionTargets,
  stoppedSummary, TeamSessionError,
  type SessionPolicy, type TeamCheckPlan, type TeamCheckProgress,
} from "./codexSession";
import { missionError, StaleActionError, withSupportedActions, type MissionUiError } from "./errors";
import { MissionErrorNotice } from "./MissionErrorNotice";
import { missionReadGuard, useMissionConnectionStore } from "./missionConnection";
import { subscribeBindingCatalog } from "./usePendingBinding";

export type TeamCheckAttention = { kind: "failed" | "reload"; focus: () => void };
export type TeamCheckOptions = {
  policy: SessionPolicy;
  onAttention?: (attention: TeamCheckAttention | null) => void;
  retryAt?: { source: "launch" | "save"; host: HTMLElement; stopped: TeamCheckProgress & { connected: () => boolean } };
  // Share the parent form's synchronous submit lock, including keyboard shortcuts.
  begin: () => (() => void) | undefined;
};

type SessionIssue = ReturnType<TeamSessionError["describe"]>;
type CheckResult =
  | { kind: "ready"; ids: string[]; fromSave: boolean }
  | { kind: "reloaded" }
  | { kind: "changed" }
  | { kind: "failed"; error: MissionUiError; issue?: SessionIssue; reload: boolean; stopped?: TeamCheckProgress; fromSave: boolean };

type Props = TeamCheckOptions & {
  client: DaemonClient;
  disabled: boolean;
  selection: string;
  plan: TeamCheckPlan | ((current: () => boolean) => Promise<TeamCheckPlan | null>);
  onReload: (bindings: Binding[]) => void;
  onChecked?: (bindings: ReadonlyMap<Role, Binding>) => void;
  onRepair: (issue: SessionIssue, reset: boolean) => void;
  onSettings?: (id: string, reason: string | null) => void;
  canEditAccess: boolean;
  canReset?: boolean;
  hasAlternative?: (role: Role) => boolean;
};

// An explicit diagnostic never uploads the goal or creates a team. Only the
// preparation path may persist connections, so give it a distinct action.
export function TeamSessionCheck(props: Props) {
  const { t } = useI18n();
  const { client, policy, selection, disabled, plan } = props;
  const reconnects = useMissionConnectionStore(s => s.reconnects);
  const offline = useMissionConnectionStore(s => s.status === "disconnected");
  const [progress, setProgress] = useState("");
  const [result, setResult] = useState<CheckResult>();
  const button = useRef<HTMLButtonElement>(null);
  const notice = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const generation = useRef(0);
  const prepare = typeof plan === "function";
  const failure = result?.kind === "failed" ? result : null;
  const needsReload = result?.kind === "changed" || !!failure?.reload;
  const issue = failure?.issue;
  const stopped = failure?.stopped;
  // Signing in or repairing settings can affect every role on the same CLI.
  const resume = canRecheckSession(issue) && !prepare && stopped && stopped.index > 0 ? stopped : undefined;
  // A shortcut beside a failed save or launch must never prepare new
  // connections or check a replacement under the original model's name.
  const retry = props.retryAt;
  const canRecheck = retry && retry.stopped.connected() && !prepare && !needsReload &&
    JSON.stringify(sessionSelections(sessionTargets(plan.assigned, plan.bindings))) === JSON.stringify(retry.stopped.sessions);
  const attention = needsReload ? "reload" : failure ? "failed" : null;
  const { onAttention } = props;
  useLayoutEffect(() => {
    if (!attention || !onAttention) return;
    const target = attention === "reload" ? button : notice;
    onAttention({ kind: attention, focus: () => target.current?.focus() });
    return () => onAttention(null);
  }, [attention, onAttention]);
  useEffect(() => {
    if (!disabled && result && result.kind !== "changed" && document.activeElement === document.body) {
      (notice.current ?? button.current)?.focus();
    }
  }, [disabled, result]);
  useLayoutEffect(() => {
    setResult(undefined);
    return () => { generation.current++; };
  }, [client, selection, reconnects, offline, policy.full_access, policy.allow_network]);
  useEffect(() => {
    if (!result) return;
    if (disabled && !progress) { setResult(undefined); return; }
    // A correction offered for the old model must expire with that connection.
    const ids = result.kind === "ready" ? result.ids : resume ? resume.sessions.map(item => item.id)
      : issue ? [issue.session.id] : [];
    if (ids.length) return subscribeBindingCatalog(id => {
      if (ids.includes(id)) setResult({ kind: "changed" });
      else if (result.kind === "failed" && stopped?.sessions.some(item => item.id === id)) {
        // No resume offered. Keep the failing model's own repair actions.
        setResult(previous => previous === result ? { ...result, stopped: undefined } : previous);
      }
    });
  }, [result, disabled, progress, issue, resume, stopped]);
  const check = async (from?: TeamCheckProgress, fromSave = failure?.fromSave ?? false) => {
    if (busy.current || disabled || offline) return;
    const release = props.begin();
    if (!release) return;
    busy.current = true;
    const version = generation.current;
    const connected = missionReadGuard(client);
    const current = () => version === generation.current && connected();
    setResult(undefined);
    const reload = needsReload;
    let unsubscribe: (() => void) | undefined;
    let edited = false;
    setProgress(t(reload ? "missions.codexSession.reloading" : "missions.codexSession.checking"));
    try {
      if (!current()) throw new StaleActionError();
      // Never check or persist a replacement model under the old selection.
      if (reload) {
        const { bindings } = await client.bindingList();
        if (current()) {
          props.onReload(bindings);
          setResult({ kind: "reloaded" });
        }
        return;
      }
      const resolved = typeof plan === "function" ? await plan(current) : plan;
      if (!current()) throw new StaleActionError();
      if (!resolved) return;
      // The result listener is inactive while checking. Invalidate even a
      // late failure so we never offer a repair for an edited connection.
      unsubscribe = subscribeBindingCatalog(id => {
        if (resolved.assigned.some(entry => entry.primary_binding_id === id)) edited = true;
      });
      const targets = await checkTeamSessions(client, resolved, policy, () => current() && !edited, {
        resume: from,
        progress({ index, sessions }) {
          setProgress(t("missions.codexSession.progress", {
            index: index + 1, total: sessions.length, role: sessionLabel(t, sessions[index]),
          }));
        },
      });
      if (!current() || edited || !targets.length) throw new StaleActionError();
      if (props.onChecked) {
        const checked = new Map<Role, Binding>();
        for (const { binding, roles } of targets) for (const role of roles) checked.set(role, binding);
        props.onChecked(checked);
      }
      setResult({ kind: "ready", ids: targets.map(item => item.binding.id), fromSave });
    } catch (cause) {
      if (!current()) return;
      const issue = cause instanceof TeamSessionError ? cause.describe(t) : undefined;
      const error = issue ?? missionError(t, cause);
      const stale = edited || cause instanceof StaleActionError || error.code === "REVISION_CONFLICT" ||
        error.reasonCode === "binding_revision_changed" || error.code === "NOT_FOUND";
      setResult({ kind: "failed", issue, reload: reload || stale, fromSave,
        stopped: !stale && cause instanceof TeamSessionError ? cause.stopped : undefined,
        error: stale ? { ...error, action: null, message: t("missions.codexSession.changed") } : error });
    } finally {
      unsubscribe?.();
      busy.current = false;
      setProgress("");
      release();
    }
  };
  const unavailable = disabled || offline || !!progress;
  const effort = issue?.reasonCode === "codex_effort";
  const permissions = props.canEditAccess && issue?.reasonCode === "codex_permissions";
  const buttonLabel = needsReload ? "missions.codexSession.reload" : prepare ? "missions.codexSession.prepareCheck"
    : resume ? "missions.codexSession.restartCheck"
    : failure ? "missions.codexSession.retryCheck" : "missions.codexSession.checkTeam";
  const status = () => {
    if (offline) return t("missions.codexSession.offline");
    if (progress) return progress;
    if (result?.kind === "ready") return t(result.fromSave ? "missions.codexSession.saveReady" : "missions.codexSession.teamReady",
      { count: result.ids.length });
    if (result?.kind === "changed") return t("missions.codexSession.changed");
    if (prepare && !needsReload) return t("missions.codexSession.prepareHint");
    if (result?.kind === "reloaded") return t("missions.codexSession.reloaded");
    return null;
  };
  return <div className="mission-team-session-check">
    {retry && canRecheck && createPortal(
      <button type="button" disabled={unavailable} data-testid={retry.source === "save" ? "check-save-session" : "check-launch-session"}
        onClick={event => {
          if (event.detail > 1 || !retry.stopped.connected()) return;
          button.current?.focus();
          void check(retry.stopped, retry.source === "save");
        }}>
        {t(retry.stopped.index > 0 ? "missions.codexSession.resumeOnly" : "missions.codexSession.recheckOnly")}
      </button>, retry.host)}
    {failure && <div className="mission-create-notice" ref={notice} tabIndex={-1} data-testid="create-error">
      <MissionErrorNotice heading={stoppedSummary(t, stopped)} error={withSupportedActions(failure.error, !issue ? [] :
          props.onSettings ? ["change_model", "open_settings"] : ["change_model"])}
        loginBinding={typeof plan !== "function" ? plan.bindings.find(item => item.id === issue?.session.id) : null}
        actionText={effort ? t("missions.teamPicker.effort") : permissions ? t("missions.create.planMode") : undefined}
        onAction={unavailable || !issue ? undefined : action => {
          if (action === "change_model") props.onRepair(issue, false);
          if (action === "open_settings") props.onSettings?.(issue.session.id, issue.reasonCode);
        }} />
      {!failure.reload && issue && canSwitchSessionModel(issue.reasonCode) &&
        (!props.hasAlternative || issue.session.roles.some(props.hasAlternative)) &&
        <button type="button" className="link" disabled={unavailable} data-testid="switch-session-model"
          onClick={() => props.onRepair(issue, false)}>
          {t("missions.codexSession.switchModel")}
        </button>}
      {!failure.reload && issue?.rejectedEffort && props.canReset !== false &&
        <button type="button" disabled={unavailable} data-testid="reset-rejected-effort"
          onClick={() => props.onRepair(issue, true)}>
          {t("missions.teamPicker.resetUnavailable", { count: issue.rejectedEffort.roles.length })}
        </button>}
    </div>}
    {resume && <button type="button" data-testid="resume-team-session" disabled={unavailable}
      onClick={event => { if (event.detail <= 1) void check(resume); }}>
      {t("missions.codexSession.resumeCheck")}
    </button>}
    <button ref={button} type="button" className="link" data-testid="check-team-session"
      disabled={unavailable}
      onClick={event => { if (event.detail <= 1) void check(); }}>
      {t(buttonLabel)}
    </button>
    <small role="status">{status()}</small>
  </div>;
}
