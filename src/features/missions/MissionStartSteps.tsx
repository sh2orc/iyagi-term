import type { TeamTemplate } from "../../generated/TeamTemplate";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { findReadyTeam } from "./configuration";
import { openFailedMissionFleet, openMissionFleet, openMissionList, requestNewMission, useMissionEntryState } from "./entryPoints";
import { isFinishedMissionState } from "./missionStatus";
import { useMissionStore } from "./store";
import "./missionShell.css";

const usePrePaintEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

type Props = { cliMissing: boolean } & (
  | { location: "empty" }
  | { location: "settings"; onOpenSetup: () => void; team?: Pick<TeamTemplate, "id" | "label">; checkingTeam: boolean; teamLoadFailed?: boolean; preparedTeamId: string | null });

/** 기존 탐지·저장 결과만 사용한다. CLI가 보인다고 로그인이나 역할 연결이 끝난 것은 아니다. */
export function MissionStartSteps(props: Props) {
  const { t } = useI18n();
  const id = useId();
  const entry = useMissionEntryState();
  const dirty = useWorkbenchStore(s => s.profileDirty) && props.location === "settings";
  const management = useMissionStore(s => {
    let latest: (typeof s.missions)[string] | undefined;
    for (const mission of Object.values(s.missions)) {
      if (mission.archived_at !== null || mission.state === "draft") continue;
      if (!isFinishedMissionState(mission.state)) return "active";
      if (!latest || mission.updated_at > latest.updated_at) latest = mission;
    }
    return latest?.state === "failed" ? "failed" : null;
  });
  const terminal = useWorkbenchStore(s => s.page === "terminal");
  const creating = useWorkbenchStore(s => s.missionCreate !== null);
  const [focusRestored, setFocusRestored] = useState(false);
  const opener = useRef<{ button: HTMLButtonElement; tabId: string | null } | null>(null);
  usePrePaintEffect(() => {
    if (creating || !opener.current) return;
    const { button, tabId } = opener.current;
    opener.current = null;
    const state = useWorkbenchStore.getState();
    if (state.page === "terminal" && state.activeTabId === tabId && !state.modal && !state.renamingTabId &&
      document.activeElement === document.body && button.isConnected && !button.disabled) {
      button.focus();
      setFocusRestored(document.activeElement === button);
    }
  }, [creating]);
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  // null은 조회 전·진행 중, undefined는 조회 후 사용할 팀이 없는 경우다.
  const [savedTeam, setSavedTeam] = useState<Pick<TeamTemplate, "id" | "label"> | null | undefined | "failed">(null);
  // 설정과 작성 패널 모두 빠른 설정으로 팀을 만들 수 있다. 돌아오면 저장된 팀을 다시 확인한다.
  useEffect(() => {
    if (creating) return;
    setSavedTeam(null);
    if (props.location !== "empty" || !terminal || !entry.enabled || !client) return;
    let current = true;
    void Promise.all([client.templateList({ repository_id: null }), client.bindingList()])
      .then(([{ templates }, { bindings }]) => {
        if (!current) return;
        setSavedTeam(Array.isArray(templates) && Array.isArray(bindings)
          ? findReadyTeam(templates, bindings) : "failed");
      })
      .catch(() => {
        if (current) setSavedTeam("failed");
      });
    return () => { current = false; };
  }, [props.location, terminal, creating, entry.enabled, client]);
  if (entry.hidden) return null;
  const reason = entry.reasonKey ? t(entry.reasonKey) : dirty ? t("profile.closeUnsaved") : null;
  const blocked = !entry.enabled || dirty;
  const failed = !blocked && (props.location === "empty" ? savedTeam === "failed"
    : props.teamLoadFailed && !props.team && !props.checkingTeam);
  const team = props.location === "settings" ? props.team : savedTeam === "failed" ? undefined : savedTeam;
  const checking = props.location === "settings"
    ? props.checkingTeam && !team
    : terminal && !creating && entry.enabled && !!client && savedTeam === null;
  const justPrepared = props.location === "settings" && !!team && team.id === props.preparedTeamId;
  // 작성 화면은 저장된 팀이 없어도 로그인된 CLI로 시작한다. 설치된 CLI가 없을 때만 설정부터 안내한다.
  const setupOptional = !props.cliMissing && !team && !failed && !checking;
  const next = blocked ? null : management && !justPrepared ? "manage" : checking ? null
    : team || failed || setupOptional ? "create" : "setup";
  const recover = next === "manage" && management === "failed";
  const action = (step: string) => ({
    // 작성 패널을 닫고 초점을 돌려준 직후 팀을 다시 조회한다. disabled는 그 초점을 잃게 한다.
    disabled: blocked || (checking && step === "create" && !focusRestored),
    "aria-disabled": (checking && step === "create" && focusRestored) || undefined,
    "aria-describedby": reason ? id + "-reason" : (checking || failed) && step === "create" ? id + "-setup " + id + "-create" : id + "-" + step,
  });
  return (
    <section className={props.location === "empty" ? "mission-start empty-mission-card" : "mission-start"}
      aria-labelledby={id} data-testid={props.location === "empty" ? "empty-mission-card" : "mission-start"}>
      <h3 id={id}>{t("missions.start.title")}</h3>
      {reason && <p id={id + "-reason"}>{reason}</p>}
      <ol>
        <li aria-current={next === "setup" ? "step" : undefined}>
          <p id={id + "-setup"} role={failed ? "alert" : undefined}>{next === "setup" && <strong>{t("missions.start.next")} </strong>}{setupOptional && t("missions.start.optional") + " "}{checking
            ? <span role="status">{t("missions.create.submitReason.checking")}</span>
            : failed ? t("missions.start.teamFailed", { action: t("app.empty.missionNew") })
            : team ? t("missions.start.team", { team: team.label })
            : props.cliMissing ? t("missions.start.install") : t("missions.start.setup")}</p>
          {(props.location === "empty" || next === "setup" || setupOptional) && <button type="button" {...action("setup")}
            onClick={props.location === "settings" ? props.onOpenSetup : () => useWorkbenchStore.getState().openSettings("missions")}>
            {t("missions.start.openSetup")}
          </button>}
        </li>
        <li aria-current={next === "create" ? "step" : undefined}>
          <p id={id + "-create"}>{next === "create" && <strong>{t("missions.start.next")} </strong>}{t("missions.start.create")}</p>
          <button type="button" {...action("create")}
            onBlur={() => setFocusRestored(false)}
            onClick={event => {
              if (checking || blocked) return;
              if (requestNewMission(undefined, team?.id, justPrepared ? "select" : "suggest") && props.location === "empty") {
                opener.current = { button: event.currentTarget, tabId: useWorkbenchStore.getState().activeTabId };
              }
            }}>{t(justPrepared && creating ? "missions.teamPicker.applyToDraft" : "app.empty.missionNew")}</button>
        </li>
        <li aria-current={next === "manage" ? "step" : undefined}>
          <p id={id + "-manage"}>{next === "manage" && <strong>{t("missions.start.next")} </strong>}{t(recover ? "missions.start.recover" : "missions.start.manage")}</p>
          <div className="empty-mission-actions">
            <button type="button" {...action("manage")} onClick={recover ? openFailedMissionFleet : openMissionFleet}>{t("missions.fleet.title")}</button>
            {props.location === "empty" && <>
              <span hidden id={id + "-list"}>{t("missions.list.search")}</span>
              <button type="button" {...action("list")} onClick={openMissionList}>
                {t("app.empty.missionList")}
              </button>
            </>}
          </div>
        </li>
      </ol>
    </section>
  );
}
