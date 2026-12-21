import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { cyclePanelTab } from "../../app/dialogFocus";
import type { DraftRepositoryChange } from "../../generated/DraftRepositoryChange";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { missionError, StaleActionError } from "./errors";
import { missionReadGuard, useMissionConnectionStore } from "./missionConnection";
import { syncMissionFromHint, useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";
import { newRequestId } from "./viewUtils";

export function DraftRepositoryEditor({ mission, disconnected, close }: {
  mission: Mission;
  disconnected: boolean;
  close: () => void;
}) {
  const { t } = useI18n();
  const draft = useMissionUiStore(s => s.perMission[mission.id]?.repositoryDraft);
  const path = draft?.base === mission.repository_path ? draft.path : mission.repository_path;
  const setPath = (value: string) => useMissionUiStore.getState().patchUi(mission.id, {
    repositoryDraft: value === mission.repository_path ? undefined : { base: mission.repository_path, path: value },
  });
  const cancel = () => {
    setPath(mission.repository_path);
    close();
  };
  const [checked, setChecked] = useState<{
    target: DraftRepositoryChange;
    revision: string;
    path: string;
    current: () => boolean;
  } | null>(null);
  const [error, setError] = useState<{ message: string; invalidPath: boolean } | null>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const errorId = useId();
  const missingPath = !path.trim();
  const message = missingPath ? t("missions.create.repoRequired") : error?.message;
  const [progress, setProgress] = useState<"missions.common.saving" | "missions.draft.checkingRepo" | null>(null);
  const busy = progress !== null;
  useEffect(() => {
    if (busy || (!error && !checked)) return;
    if (document.activeElement !== submitButton.current && document.activeElement !== document.body) return;
    // 비활성화로 잃은 초점을 경로 수정 또는 재확인·저장 동작으로 돌린다.
    if (error?.invalidPath) pathInput.current?.focus();
    else submitButton.current?.focus();
  }, [busy, error, checked]);
  const pending = useRef<(() => boolean) | null>(null);
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion, getMissionClientVersion);
  const reconnects = useMissionConnectionStore(state => state.reconnects);
  useEffect(() => {
    // Keep the typed path, but don't wait for an old connection to finish inspecting it.
    if (pending.current && !pending.current()) {
      pending.current = null;
      setProgress(null);
    }
    setChecked(previous => previous?.current() ? previous : null);
    setError(null);
  }, [clientVersion, reconnects]);
  const client = getMissionClient();
  const target = checked && checked.revision === mission.revision && checked.path === path && checked.current()
    ? checked.target : null;
  const verify = mission.policy.allowed_verification_ids.length > 0 || mission.requirements.some(r => r.verification_ids.length);

  const submit = async () => {
    if (pending.current || disconnected || !client) return;
    const current = missionReadGuard(client);
    if (!current() || (target && !checked?.current())) return;
    pending.current = current;
    setProgress(target ? "missions.common.saving" : "missions.draft.checkingRepo");
    setError(null);
    try {
      if (!target) {
        const info = await client.repositoryInspect({ path });
        if (!current()) return;
        if (useMissionStore.getState().missions[mission.id]?.revision !== mission.revision) {
          throw new StaleActionError();
        }
        if (!info.clean) return setError({ message: t("missions.error.reason.dirtyWorktree"), invalidPath: true });
        if (info.canonical_path === mission.repository_path) return setError({ message: t("missions.draft.sameRepo"), invalidPath: true });
        if (verify && info.repository_id !== mission.repository_id) return setError({ message: t("missions.draft.repoVerification"), invalidPath: true });
        const { canonical_path, repository_id, head_oid } = info;
        setChecked({ target: { canonical_path, repository_id, head_oid }, revision: mission.revision, path, current });
        return;
      }
      // Never retry a repository switch against a revision the user did not inspect.
      const result = await client.missionPolicyUpdate({
        request_id: newRequestId(), mission_id: mission.id, expected_revision: mission.revision,
        policy: mission.policy, role_bindings: mission.role_bindings, repository_change: target,
      });
      if (!current()) return;
      syncMissionFromHint(mission.id, result.event_seq);
      useWorkbenchStore.getState().setToast(t("missions.draft.repoSaved"));
      if (useMissionUiStore.getState().getUi(mission.id).repositoryDraft === draft) setPath(mission.repository_path);
      close();
    } catch (cause) {
      if (!current()) return;
      setChecked(null);
      const failure = missionError(t, cause);
      setError({
        invalidPath: failure.reasonCode === "not_a_repository" || failure.reasonCode === "repository_changed"
          || failure.reasonCode === "repository_verification_bound",
        message: failure.reasonCode === "repository_change_blocked" ? t("missions.draft.repoBlocked")
          : failure.reasonCode === "repository_verification_bound" ? t("missions.draft.repoVerification")
          : failure.reasonCode === "repository_target_changed" ? t("missions.draft.repoChanged")
          : failure.message,
      });
      if (failure.code === "REVISION_CONFLICT") {
        void useMissionStore.getState().syncMission(mission.id);
      }
    } finally {
      if (pending.current === current) {
        pending.current = null;
        setProgress(null);
      }
    }
  };

  return <div className="mission-inline-confirm mission-limits-popover" role="dialog"
    aria-label={t("missions.draft.changeRepo")} onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.defaultPrevented) return;
      if (event.key === "Tab") return cyclePanelTab(event);
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!busy && !event.repeat) cancel();
      }
    }}>
    <label className="mission-create-field">
      {t("missions.draft.changeRepo")}
      <input ref={pathInput} autoFocus required value={path} disabled={busy} data-testid="draft-repo-path"
        aria-invalid={missingPath || error?.invalidPath || undefined} aria-describedby={message ? errorId : undefined}
        onChange={event => { setPath(event.currentTarget.value); setChecked(null); setError(null); }} />
    </label>
    <p className="muted">{t(verify ? "missions.draft.repoVerification" : "missions.draft.repoHint")}</p>
    <div role="status" aria-atomic="true">
      {progress ? t(progress) : target && <code>{target.canonical_path} · {target.head_oid.slice(0, 12)}</code>}
    </div>
    {message && <p id={errorId} role="alert">{message}</p>}
    <button ref={submitButton} type="button" className="primary" data-testid="draft-repo-submit"
      disabled={busy || disconnected || !client || missingPath || path === mission.repository_path}
      onKeyDown={event => {
        // 검사 후 같은 버튼이 저장으로 바뀌므로, 누르고 있던 Enter로 저장하지 않는다.
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      }}
      onClick={() => void submit()}>
      {t(target ? "missions.draft.saveRepo" : "missions.create.inspect")}
    </button>
    <button type="button" disabled={busy} onClick={cancel}>{t("missions.common.cancel")}</button>
  </div>;
}
