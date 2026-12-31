import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createStore, useStore, type StoreApi } from "zustand";
import { shallow } from "zustand/shallow";
import type { DaemonClient } from "../daemon/client";
import { modelEfforts } from "../codexModels";
import type { Binding } from "../../generated/Binding";
import type { BindingProbeResult } from "../../generated/BindingProbeResult";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import type { TemplateSaveParams } from "../../generated/TemplateSaveParams";
import type { ProbeModel } from "../../generated/ProbeModel";
import type { InstallationStatus } from "../../generated/InstallationStatus";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import type { Role } from "../../generated/Role";
import type { RuntimeKind } from "../../generated/RuntimeKind";
import type { VerificationCommand } from "../../generated/VerificationCommand";
import type { VerificationSaveParams } from "../../generated/VerificationSaveParams";
import type { RepositoryInspectResult } from "../../generated/RepositoryInspectResult";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { errorText, isDeterministicIntegration, newRequestId } from "./viewUtils";
import { CUSTOM_MODEL_OPTION, bindingForSave, findReadyTeam, dollarsToMicros, missionPolicy, newBinding, parseCommandArgs, suggestedTeamName, validConnectionRefs } from "./configuration";
import { microsToDollars } from "./costs";
import { MissionStartSteps } from "./MissionStartSteps";
import { MissionGuide } from "./MissionGuide";
import { ConnectionKey, canRegisterKey } from "./ConnectionKey";
import { isFailureAlternative } from "./retryBindings";
import { openMissionRecoveryList, requestNewMission, useMissionEntryState } from "./entryPoints";
import { isFinishedMissionState } from "./missionStatus";
import { notifyBindingAvailability, notifyBindingEdited, sameAuthSettings } from "./usePendingBinding";
import { openMissionTabAndSync, useMissionStore, type MissionStoreState } from "./store";
import { getMissionClientVersion } from "./clientAccess";
import { missionError } from "./errors";
import { withSessionEffort } from "./codexSession";
import { displayRun, selectPrimaryRun, selectTaskActionGuard, taskActionGuardHolds, type TaskActionGuard } from "./selectors";
import { useMissionUiStore } from "./uiStore";
import { QuickSetup, anthropicModelId, detectedGrade, isUnverifiedGrade, minimaxModelChoices, MINIMAX_PROVIDER_ID, missingCli, modelChoices, prepareRouteBinding, runtimeNames, savedEffortLevels, withEffort, zaiModelChoices } from "./QuickSetup";
import { bindingSupportsRole, bindingTrust, canAssignTask, effortVariant, installationCheckFailed, localEvidenceSummary, preferredBinding, sameBindingSelection, sameLaunchTarget, TeamBindingChecks, validResourcePolicy, type BindingTrust } from "./bindingSupport";
import { bindingLabel, distinctBindingNames, repeatedMissionTitles, roleLabel } from "./labels";
import "./missions.css";
import "./createFlow.css";

const roles: Role[]=["lead","builder","reviewer","integrator"];
/** Value of the disabled row shown while a route has no stored connection to launch on. */
const BLOCKED_CHOICE="blocked:needs-connection";

/**
 * A role pick that is not a saved connection yet: a detected model, with the provider route it runs
 * on, that the team save turns into one. Routes that launch only on stored credentials — OpenCode,
 * and Claude Code on every provider but its own Anthropic login — name the connection to reuse.
 */
interface NewConnectionChoice { runtime: RuntimeKind; provider: string; model: string; from?: string }
function choiceValue(choice: NewConnectionChoice): string { return JSON.stringify(choice); }
/** Saved connections are picked by id; a new-connection pick is its JSON, which no id starts with. */
function parseChoice(value: string): NewConnectionChoice | null {
  if (!value.startsWith("{")) return null;
  try {
    const parsed=JSON.parse(value) as Partial<NewConnectionChoice>;
    return typeof parsed.runtime==="string" && typeof parsed.provider==="string" && typeof parsed.model==="string" ? parsed as NewConnectionChoice : null;
  } catch { return null; }
}
/** One route's candidates in the role pickers: a label, its models, or a blocked row with a hint. */
interface ProviderGroup { key: string; label: string; choices: NewConnectionChoice[]; blocked: boolean; hintKey: string | null }
/** 모델 목록은 표시 이름이나 선택한 모델이 아니라 실제 조회 대상에 종속된다. */
function sameCatalogSource(a: Binding, b: Binding): boolean {
  return sameAuthSettings(a,b)===true;
}

function sameTarget(a: Binding, b: Binding): boolean {
  return sameCatalogSource(a,b) && a.model_id===b.model_id;
}

function matchesRetryTarget(item:Binding, target:Binding) {
  return item.enabled && sameTarget(item,target) && item.effort===target.effort &&
    item.estimated_run_cost_usd_micros===target.estimated_run_cost_usd_micros &&
    shallow(item.resource_policy,target.resource_policy);
}

// Only a "change model" decision requires a different launch. Login recovery may reuse the original.
function acceptsRetryChoice(run:Run | null, task:Task, guard:TaskActionGuard | undefined, candidate:Binding) {
  if (!guard?.requireFailureAlternative) return true;
  return !!run && run.id===guard.failedRunId && run.task_id===task.id && run.mission_id===task.mission_id && run.state==="failed" &&
    run.attempt===task.attempt_count && isFailureAlternative(candidate,task.binding_id,run.binding_snapshot);
}

function matchingRetryChoices(run:Run | null, task:Task, guard:TaskActionGuard | undefined,
  bindings:Binding[], draft:Binding) {
  const matches=bindings.filter(item=>matchesRetryTarget(item,draft));
  const options=matches.filter(item=>acceptsRetryChoice(run,task,guard,item));
  return {options,needsChange:matches.length>0 && !options.length};
}

function shortConnectionLabel(binding: Binding): string {
  return [binding.label, binding.label.includes(binding.model_id) ? "" : binding.model_id,
    binding.effort && "Effort " + binding.effort].filter(Boolean).join(" · ");
}

function providerModels(runtime: DetectedRuntime | undefined, provider: string) {
  return (runtime?.suggested_provider_id === provider ? runtime.models
    : runtime?.alt_models?.find(item => item.provider_id === provider)?.models) ?? [];
}

const TRUST_TONE: Record<BindingTrust, "is-verified" | "is-partial" | "is-blocked">=
  {shipped:"is-verified",local:"is-verified",experimental:"is-partial",unverified:"is-blocked"};

/**
 * 연결 하나의 신뢰 칩과 그 근거 한 줄(11 §8) — 필수 기능이 어느 증거 층으로 열렸는지 하나로
 * 말하고, 데몬이 이 PC에서 측정한 조각(프로토콜·sandbox·성공 실행·확인 시각)만 그 아래 잇는다.
 * 모델이 CLI 목록에 없다는 경고는 알리기만 하고 막지 않는다.
 */
function TrustChip({binding}:{binding: Binding}): JSX.Element {
  const {t,language}=useI18n();
  const trust=bindingTrust(binding);
  const summary=localEvidenceSummary(binding);
  const when=(at: string): string=>{
    const date=new Date(at);
    return Number.isFinite(date.getTime()) ? date.toLocaleString(language) : at;
  };
  const reasons=summary ? [
    // 진단을 안 한 것(runs만 있음)과 진단이 실패한 것(local_probe_failed)은 다르게 보인다 —
    // 후자는 `지금 확인`을 다시 눌러도 바뀌지 않으므로 그 사실을 알려야 한다.
    summary.probed ? t(summary.protocolOk ? "missions.trust.protocolOk" : "missions.trust.protocolFailed") : null,
    summary.sandboxPassed!==null && summary.sandboxTotal!==null ? t("missions.trust.sandbox",{passed:summary.sandboxPassed,total:summary.sandboxTotal}) : null,
    summary.runs>0 ? t("missions.trust.runs",{count:summary.runs}) : null,
    summary.probedAt ? t("missions.trust.probedAt",{at:when(summary.probedAt)}) : null,
  ].filter((piece): piece is string=>piece!==null) : [];
  return <div className="mission-trust" data-testid="mission-binding-trust" data-trust={trust}>
    <p className={`mission-trust-chip ${TRUST_TONE[trust]}`}>{t(`missions.trust.${trust}`)}
      {binding.experimental_version
        ?<span className="muted"> · {t("missions.settings.experimentalVersion",{version:binding.experimental_version})}</span>:null}</p>
    {reasons.length>0?<p className="mission-trust-reason" data-testid="mission-binding-trust-reason">{reasons.join(" · ")}</p>:null}
    {summary?.modelListed===false
      ?<p className="mission-quick-setup-warning" data-testid="mission-binding-model-unlisted">{t("missions.trust.modelNotListed")}</p>:null}
  </div>;
}

/**
 * 설정 한 칸 — 라벨 → 보조 설명 → 컨트롤 순서로 쌓아 모든 항목이 같은 리듬을 갖게 한다.
 * 라벨은 반드시 label의 첫 자식이어야 한다(DOM 시험이 그 텍스트로 항목을 찾는다).
 *
 * span  = 한 줄을 통째로 쓴다(경로·참조처럼 값이 긴 항목).
 * short = 줄은 통째로 쓰되 입력칸만 좁게 둔다(금액·짧은 경로).
 */
function Field({label, hint, span, short, children}:{
  label: string; hint?: string; span?: boolean; short?: boolean; children: ReactNode;
}): JSX.Element {
  return <label className={`mission-field${span?" is-wide":""}${short?" is-short":""}`}>
    <span className="mission-field-label">{label}</span>
    {hint?<span className="mission-field-hint">{hint}</span>:null}
    {children}
  </label>;
}

type TeamFields = { teamName: string; team: Record<string,string>; pickEfforts: Partial<Record<Role,string>> };
function rolePick(team: TeamFields["team"], role: Role) {
  return team[role] ?? (role==="integrator" ? team.builder : undefined) ?? "";
}
const emptyTeam: TeamFields = {teamName:"",team:{},pickEfforts:{}};
// 설정 화면은 이탈하면 언마운트된다. 같은 클라이언트에서만 편집을 이어가며 동의는 복원하지 않는다.
const emptyCommand = { repositoryPath: "", commandTitle: "", program: "", args: "", cwd: "" };
type SettingsSession = {
  command: StoreApi<typeof emptyCommand | null>;
  pendingCommand: { key: string; params: VerificationSaveParams } | null;
  draft: StoreApi<TeamFields | null>;
  pending: { key: string; params: TemplateSaveParams } | null;
};
const settingsDrafts = new WeakMap<DaemonClient, SettingsSession>();
function settingsDraftFor(client: DaemonClient) {
  let store = settingsDrafts.get(client);
  if (!store) {
    store = {
      draft: createStore<TeamFields | null>(()=>null), pending: null,
      command: createStore<typeof emptyCommand | null>(()=>null), pendingCommand: null,
    };
    settingsDrafts.set(client, store);
  }
  return store;
}

// Leave settings without carrying a suggested connection into a later attempt.
function BackToTask({missionId,taskId,busy,discard}:{
  missionId:string;taskId:string;busy:boolean;discard:boolean;
}) {
  const {t}=useI18n();
  const mission=useMissionStore(s=>s.missions[missionId]);
  const task=useMissionStore(s=>s.tasks[taskId]);
  const profileDirty=useWorkbenchStore(s=>s.profileDirty);
  const creating=useWorkbenchStore(s=>!!s.missionCreate);
  const entry=useMissionEntryState();
  if (creating) return null;
  if (!mission || mission.archived_at) {
    if (entry.hidden) return null;
    const reason=entry.reasonKey ? t(entry.reasonKey) : profileDirty ? t("profile.closeUnsaved") : null;
    return <>
      <span role="status" className="mission-settings-actions-note">
        {mission ? t("missions.settings.originArchived",{title:mission.title}) : t("missions.settings.originMissing")}
      </span>
      <button type="button" className="link" disabled={busy || !entry.enabled || profileDirty}
        data-testid="settings-open-mission-list" onClick={()=>openMissionRecoveryList(mission?.id)}>
        {t(mission ? "missions.list.showArchived" : "missions.error.action.openList")}
      </button>
      {reason && <span className="mission-settings-actions-note">{reason}</span>}
    </>;
  }
  const hasTask=task?.mission_id===missionId;
  const label=hasTask
    ? discard ? "missions.settings.retryDiscardAndBack" : "missions.settings.retryBack"
    : discard ? "missions.settings.discardAndBackToBoard" : "missions.flow.back";
  return <>
    <button type="button" className="link" disabled={busy || profileDirty} data-testid="retry-back-to-task"
      onClick={()=>{
        if (openMissionTabAndSync(missionId,mission.title)===null) return;
        const ui=useMissionUiStore.getState();
        if (hasTask) return ui.openTaskDetail(missionId,taskId);
        const previous=ui.getUi(missionId);
        ui.patchUi(missionId,{
          rightPane:"board",sheetOpen:false,narrowView:"team",
          ...(previous.selectedTaskId===taskId && {selectedTaskId:null,selectedRunId:null,selectedByUser:false}),
          ...(previous.retryBindingHint?.guard.taskId===taskId && {retryBindingHint:undefined}),
          ...(previous.boardOrigin?.taskId===taskId && {boardOrigin:undefined}),
          ...(previous.boardJump?.taskId===taskId && {boardJump:undefined}),
          ...(previous.officeReturn?.taskId===taskId && {officeReturn:undefined}),
        });
      }}>
      {t(label)}
    </button>
    {profileDirty && <span className="mission-settings-actions-note">{t("profile.closeUnsaved")}</span>}
  </>;
}

function canOfferRetry(mission: Mission, task: Task, candidate: Binding, review: boolean) {
  return task.state === "failed" && !task.active_run_id && task.kind !== "verify" && !isDeterministicIntegration(task) &&
    (mission.state === "running" || mission.state === "paused" ||
      (review && mission.state === "pausing" && mission.policy.allowed_binding_ids.includes(candidate.id)));
}

// The picker rechecks the exact connection revision. This transition grants no permissions and dispatches no task.
function openTaskFromSettings(mission: Mission, taskId: string, candidate: Binding | null,
  guard: TaskActionGuard | undefined, review: boolean) {
  if (openMissionTabAndSync(mission.id, mission.title) === null) return;
  useMissionUiStore.getState().openTaskDetail(mission.id, taskId, undefined, candidate && guard ? {
    id: candidate.id, revision: candidate.revision, guard, openPicker: review,
  } : undefined);
}

function ReturnToTask({missionId,taskId,busy,candidates,openPicker=false,retryGuard,needsCheck=false}:{
  missionId:string;taskId:string;busy:boolean;candidates:readonly Binding[];openPicker?:boolean;retryGuard:TaskActionGuard | undefined;
  needsCheck?:boolean;
}) {
  const {t}=useI18n();
  const hintId=useId();
  const mission=useMissionStore(s=>s.missions[missionId]);
  const task=useMissionStore(s=>s.tasks[taskId]);
  const current=useMissionStore(s=>!!retryGuard && retryGuard.taskId===taskId && taskActionGuardHolds(s,retryGuard));
  const profileDirty=useWorkbenchStore(s=>s.profileDirty);
  const creating=useWorkbenchStore(s=>s.missionCreate!==null);
  const failedRun=useMissionStore(s=>current && retryGuard?.failedRunId ? s.runs[retryGuard.failedRunId] : null);
  if (!mission || mission.archived_at || task?.mission_id!==missionId || creating) return null;
  const compatible=candidates.filter(candidate=>canAssignTask(candidate,task.kind));
  if (needsCheck || !compatible.length) {
    const stale=(retryGuard && !current) || isFinishedMissionState(mission.state) ||
      task.state==="succeeded" || task.state==="cancelled" || task.state==="superseded";
    return <span className="mission-settings-actions-note" role="status">
      {stale ? t("missions.settings.retryStale")
        : needsCheck ? t("missions.settings.checkBeforeReturn",{action:t("missions.settings.probeNow")})
        : t("missions.settings.taskConnectionNeeded",{task:task.title})}
    </span>;
  }
  // 복귀는 상세만 연다. 설정에서 고른 연결을 기존 할 일에 자동 배정하지 않는다.
  const candidate=compatible.length===1 ? compatible[0] : null;
  const needsChange=current && !!candidate && !acceptsRetryChoice(failedRun,task,retryGuard,candidate);
  const review=current && openPicker && !needsChange;
  const staleReview=openPicker && !!retryGuard && !current;
  const replacement=current && !needsChange && candidate && (openPicker || candidate.id!==task.binding_id) &&
    canOfferRetry(mission,task,candidate,review) ? candidate : null;
  return <>
    {(staleReview || needsChange) && <span id={hintId} className="mission-settings-actions-note" role="status">
      {t(staleReview ? "missions.settings.retryStale" : "missions.detail.reviewChangeRequired")}
    </span>}
    {replacement && <span id={hintId} className="mission-settings-actions-note" role="status">
      {t(mission.policy.allowed_binding_ids.includes(replacement.id)
        ? review ? "missions.settings.reviewRetryModel" : "missions.settings.returnRetryModel"
        : review ? "missions.settings.reviewAllowModel" : "missions.settings.returnAllowModel",
        {model:bindingLabel(replacement),action:t("missions.detail.actionReassign"),allow:t("missions.detail.allowBinding")})}
    </span>}
    <button type="button" className={review ? "primary" : undefined} disabled={busy || profileDirty} data-testid="binding-return-task"
      aria-describedby={replacement || staleReview || needsChange ? hintId : undefined}
      onClick={()=>openTaskFromSettings(mission,taskId,replacement,retryGuard,review)}>
      {t(review && replacement ? "missions.settings.reviewTask" : "missions.settings.returnToTask",{task:task.title})}
    </button>
    {profileDirty && <span className="mission-settings-actions-note">{t("profile.closeUnsaved")}</span>}
  </>;
}

export function MissionSettings({client}:{client:DaemonClient}): JSX.Element {
  const {t}=useI18n();
  const [bindings,setBindings]=useState<Binding[]>([]),[templates,setTemplates]=useState<TeamTemplate[]>([]);
  const [binding,setBinding]=useState<Binding>(()=>newBinding());
  const initialBinding=useRef(binding);
  const setupHeading = useRef<HTMLHeadingElement>(null);
  const advancedForm=useRef<HTMLDetailsElement>(null);
  const savedModels=useRef<HTMLSelectElement>(null);
  const [bindingGone,setBindingGone]=useState(false);
  const bindingGoneId=useId();
  const resourceRepairId=useId();
  const retryHintId=useId();
  const requestedBinding=useWorkbenchStore(s=>s.page==="settings" && s.settingsGroup==="missions" ? s.settingsBindingId : null);
  const settingsOrigin=useWorkbenchStore(s=>s.page==="settings" && s.settingsGroup==="missions" ? s.settingsBindingOrigin : null);
  const requestedOrigin=requestedBinding ? settingsOrigin : null;
  const addOrigin=requestedBinding ? null : settingsOrigin;
  // 목록을 기다리는 사이 다른 창에서 재시도해도 새 시도를 복구 대상으로 삼지 않는다.
  const initialFailure=useRef<TaskActionGuard | undefined>(undefined);
  useEffect(()=>{
    const state=useMissionStore.getState();
    const task=settingsOrigin && state.tasks[settingsOrigin.taskId];
    // 재편집할 때는 확인 중인 후보와 실제 배정이 다르므로 처음 실패한 시도를 유지한다.
    initialFailure.current=settingsOrigin?.retryGuard ?? (task?.state==="failed" && task.mission_id===settingsOrigin?.missionId &&
      (settingsOrigin?.retryAttempt===undefined || task.binding_id===requestedBinding)
      ? selectTaskActionGuard(state,task) : undefined);
  },[settingsOrigin,requestedBinding]);
  const [recovery,setRecovery]=useState<{bindingId:string|null;missionId:string;taskId:string;client:DaemonClient;
    retryAttempt?:number;retryGuard?:TaskActionGuard;reviewOnReturn?:boolean;editShared?:boolean;focusEffort?:boolean} | null>(null);
  // 요청을 비우는 동기 렌더(외부 스토어)와 복구 상태가 반영되는 렌더 사이에도 재시도 화면을 유지한다.
  // 없으면 그 한 렌더가 팀 목록과 OpenCode 모델을 불필요하게 조회한다.
  const consumedRetry=useRef<typeof requestedOrigin>(null);
  useEffect(()=>{consumedRetry.current=null;});
  const retryOrigin=requestedOrigin?.retryAttempt!==undefined ? requestedOrigin
    : recovery?.client===client && recovery.retryAttempt!==undefined ? recovery : consumedRetry.current;
  const retryMode = recovery?.client===client && recovery.retryAttempt!==undefined && !!recovery.bindingId && !recovery.editShared;
  const [moreSettings,setMoreSettings]=useState(false);
  const focusedRetry=!!retryOrigin && !moreSettings;
  // 새 연결을 고르거나 편집하기 전에도 원래 할 일로 돌아갈 수 있다.
  const backOrigin=settingsOrigin ?? (recovery?.client===client ? recovery : null);
  const retryTask=useMissionStore(state=>{
    if (!backOrigin) return undefined;
    const mission=state.missions[backOrigin.missionId];
    const task=state.tasks[backOrigin.taskId];
    return mission && !mission.archived_at && task?.mission_id===mission.id ? task : undefined;
  });
  const retryCurrent=(state:MissionStoreState)=>{
    if (!retryMode || !recovery) return false;
    const task=state.tasks[recovery.taskId], mission=state.missions[recovery.missionId];
    return !!mission && !mission.archived_at && ["running","paused","pausing"].includes(mission.state) &&
      task?.mission_id===mission.id && task.state==="failed" && !task.active_run_id &&
      task.attempt_count===recovery.retryAttempt && recovery.retryGuard?.taskId===task.id &&
      taskActionGuardHolds(state,recovery.retryGuard);
  };
  const currentAttempt=useMissionStore(retryCurrent);
  const failedRun=useMissionStore(state=>{
    if (!currentAttempt || !retryTask) return null;
    const run=displayRun(retryTask,selectPrimaryRun(state,retryTask));
    return run?.state==="failed" ? run : null;
  });
  const failedAuth=failedRun?.failure_code==="AUTH_REQUIRED" ? failedRun.binding_snapshot : null;
  const needsAlternative=(item:Binding)=>!!retryTask && currentAttempt &&
    !acceptsRetryChoice(failedRun,retryTask,recovery?.retryGuard,item);
  const retryHeading=useRef<HTMLParagraphElement>(null);
  const retryEffort=useRef<HTMLSelectElement>(null);
  const focusEffort=retryMode && recovery?.focusEffort;
  useEffect(()=>{
    if (!retryMode) return;
    const field=retryEffort.current;
    const target=focusEffort && field && !field.disabled ? field : retryHeading.current;
    target?.focus({preventScroll:true});
    target?.scrollIntoView?.({block:"center"});
  },[retryMode,focusEffort]);
  useEffect(()=>{
    if (!addOrigin || useWorkbenchStore.getState().settingsBindingOrigin!==addOrigin) return;
    useWorkbenchStore.setState({settingsBindingOrigin:null});
    setRecovery({...addOrigin,bindingId:null,client,retryGuard:initialFailure.current,reviewOnReturn:!!addOrigin.retryGuard});
  },[addOrigin,client]);
  const programInput=useRef<HTMLInputElement>(null);
  const programSelect=useRef<HTMLSelectElement>(null);
  const [manualProgramId,setManualProgramId]=useState<string>();
  const runtimeSelect=useRef<HTMLSelectElement>(null);
  const [estimatedCost,setEstimatedCost]=useState("");
  useEffect(()=>{setEstimatedCost(binding.estimated_run_cost_usd_micros ? microsToDollars(BigInt(binding.estimated_run_cost_usd_micros)) : "");},[binding.id,binding.revision]);
  const session=settingsDraftFor(client);
  const draftStore=session.draft;
  const teamDraft=useStore(draftStore);
  const [savedFields,setSavedFields]=useState(emptyTeam);
  const {teamName,team,pickEfforts}=teamDraft ?? savedFields;
  const editTeam=(patch:Partial<TeamFields>)=>{
    if (teamIssue && (patch.team || patch.pickEfforts)) setError(null);
    const next={...(teamDraft ?? savedFields),...patch};
    if (patch.team && !patch.pickEfforts) {
      next.pickEfforts={...pickEfforts};
      for (const role of roles) {
        if (rolePick(next.team,role)!==rolePick(team,role)) delete next.pickEfforts[role];
      }
    }
    const unchanged=next.teamName===savedFields.teamName && roles.every(role=>{
      const value=rolePick(next.team,role);
      return value===rolePick(savedFields.team,role) && next.pickEfforts[role]===savedFields.pickEfforts[role];
    });
    draftStore.setState(unchanged?null:next,true);
  };
  // 입력만 복원하고 저장소 확인 결과는 재사용하지 않는다.
  const commandDraft = useStore(session.command);
  const [savedCommand, setSavedCommand] = useState(emptyCommand);
  const commandFields = commandDraft ?? savedCommand;
  const { repositoryPath, commandTitle, program, args, cwd } = commandFields;
  const editCommand = (patch: Partial<typeof emptyCommand>) => {
    if (error && typeof error !== "string" && error.field!=="team" && (error.field in patch || "repositoryPath" in patch)) setError(null);
    session.command.setState({...commandFields, ...patch}, true);
  };
  const [repository,setRepository]=useState<RepositoryInspectResult|null>(null),[commands,setCommands]=useState<VerificationCommand[]|null>(null);
  const commandRows=useMemo(()=>commands?.map(command=><li key={command.id}>
    <strong>{command.title}</strong><code>{command.program} {command.argv.join(" ")}</code>
  </li>),[commands]);
  type CommandField = "commandTitle" | "program" | "args";
  const [error,setError]=useState<string | { field: CommandField; message: string }
    | { field:"team"; roles: Role[]; message: string } | null>(null);
  const teamIssue=error && typeof error!=="string" && error.field==="team" ? error : null;
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState<string|{installation:InstallationStatus}|null>(null);
  const errorId = useId();
  const noticeId = useId();
  const installation = typeof notice === "string" ? undefined : notice?.installation;
  const probeFailed = installation !== undefined && installation !== "verified";
  const invalidCommand = useRef<HTMLInputElement>(null);
  const commandError = (field: CommandField) => error && typeof error !== "string" && error.field === field
    ? { ref: invalidCommand, "aria-invalid": true, "aria-describedby": errorId } : {};
  useEffect(() => {
    if (!busy && error) invalidCommand.current?.focus();
  }, [busy, error]);
  const [catalogs,setCatalogs]=useState<Record<string,BindingProbeResult>>({});
  // A failed recheck must not expose a previous successful check as ready to retry.
  const [unconfirmed,setUnconfirmed]=useState<Set<string>>(()=>new Set());
  const markConfirmed=(id:string)=>setUnconfirmed(current=>{
    if (!current.has(id)) return current;
    const next=new Set(current);
    next.delete(id);
    return next;
  });
  const rememberCatalog=useCallback((result:BindingProbeResult)=>{
    setCatalogs(current=>({...current,[result.binding.id]:result}));
  },[]);
  const probedModels=useMemo(()=>{
    const models:Record<string,ProbeModel[]>={};
    for (const saved of bindings) {
      const catalog=catalogs[saved.id];
      if (catalog && sameCatalogSource(catalog.binding,saved)) models[saved.id]=catalog.models ?? [];
    }
    return models;
  },[bindings,catalogs]);
  // What runtime.detect reported per runtime, by way of quick setup's detection (see
  // `runtimesDetected`): model candidates exist before (and without) a probe, and the CLI's own
  // configured and evidence-pinned models come along even when the advertised list omits them.
  const [detectedRuntimes,setDetectedRuntimes]=useState<Partial<Record<Binding["runtime"], DetectedRuntime>>>({});
  const [cliMissing,setCliMissing]=useState(false);
  // Manual entry is a mode, not a value: the select stays on "enter manually" while it is on, so a
  // typed id that happens to match a catalog entry does not make the text field vanish mid-word.
  const [modelManual,setModelManual]=useState(false);
  // One consent for every new connection the roles name that would run experimentally.
  const [consentedTeam,setConsentedTeam]=useState<string | null>(null);
  // OpenCode connections whose catalog the role pickers already asked a probe for (once each).
  const catalogRequested=useRef(new Map<string,Binding>());
  const [bindingStatus,setBindingStatus]=useState<"loading"|"ready"|"failed">("loading");
  const [bindingRequest,setBindingRequest]=useState(0);
  const [templateStatus,setTemplateStatus]=useState<"loading"|"ready"|"failed">("loading");
  const [templateRequest,setTemplateRequest]=useState(0);
  const checkingTeam=bindingStatus==="loading" || templateStatus==="loading";
  const mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const currentBindings=useRef(bindings);
  useEffect(()=>{currentBindings.current=bindings;},[bindings]);
  // 자동 모델 조회와 수동 설치 확인은 같은 연결을 동시에 갱신할 수 있다.
  // 같은 렌더 전에 두 응답이 도착해도 데몬이 발급한 최신 버전만 반영한다.
  const bindingRevisions=useRef(new Map<string,bigint>());
  const acceptProbe=useCallback((id:string,result:Binding)=>{
    const current=currentBindings.current.find(item=>item.id===id);
    if (!mounted.current || !current || result.id!==id) return false;
    const revision=BigInt(result.revision);
    if (revision<BigInt(current.revision) || revision<(bindingRevisions.current.get(id)??0n)) return false;
    bindingRevisions.current.set(id,revision);
    return true;
  },[]);
  // 연결 복구는 팀 목록이 늦거나 실패해도 진행한다.
  useEffect(()=>{
    let alive=true;
    const atRequest=currentBindings.current;
    setBindingStatus("loading");
    void client.bindingList().then(b=>{
      if (!alive) return;
      setBindings(current=>{
        if (current===atRequest) return b.bindings;
        // 조회 중 저장·설치 확인이 끝난 연결만 병합한다. 기존 목록에서 삭제된 항목은 되살리지 않는다.
        const previous=new Set(atRequest);
        const merged=new Map(b.bindings.map(item=>[item.id,item]));
        for (const saved of current) {
          if (previous.has(saved)) continue;
          const listed=merged.get(saved.id);
          if (!listed || BigInt(saved.revision)>BigInt(listed.revision)) merged.set(saved.id,saved);
        }
        return [...merged.values()];
      });
      setBindingStatus("ready");
    },()=>{if(alive)setBindingStatus("failed");});
    return()=>{alive=false;};
  },[client,bindingRequest]);
  useEffect(()=>{
    if (focusedRetry) return;
    let alive=true;
    setTemplateStatus("loading");
    void client.templateList({repository_id:null}).then(list=>{
      if (!alive) return;
      setTemplates(list.templates);
      setTemplateStatus("ready");
    },()=>{if(alive)setTemplateStatus("failed");});
    return()=>{alive=false;};
  },[client,templateRequest,focusedRetry]);
  const [preparedTeam, setPreparedTeam] = useState<{id:string;source:"quick"|"manual"} | null>(null);
  const preparedTeamId=preparedTeam?.id ?? null;
  // Quick setup writes through the daemon; re-read so the sections below show its connection and team.
  const reloadSaved = useCallback((template: TeamTemplate) => {
    setPreparedTeam({id:template.id,source:"quick"});
    setTemplates(list => list.some(item => item.id === template.id) ? list : [...list, template]);
    setTemplateRequest(value=>value+1);
    setBindingRequest(value=>value+1);
  }, []);
  // Keep each confirmed connection even if quick setup or team creation stops before saving the team.
  const bindingSaved=useCallback((saved: Binding, result?:BindingProbeResult)=>{
    if (!mounted.current) return;
    if (result) rememberCatalog(result);
    notifyBindingAvailability(client, saved.id);
    setBindings(list=>list.some(b=>b.id===saved.id)?list.map(b=>b.id===saved.id?saved:b):[...list,saved]);
  },[client,rememberCatalog]);
  // Quick setup above already ran runtime.detect for its own cards, so this screen reuses that
  // result rather than issuing a second one (every run spawns the installed CLIs). Candidates are
  // a convenience: a failed detect never calls back, the lists stay empty, and nothing errors here.
  const runtimesDetected=useCallback((detected: DetectedRuntime[])=>{
    if (!mounted.current) return;
    const byRuntime: Partial<Record<Binding["runtime"], DetectedRuntime>>={};
    for (const runtime of detected) byRuntime[runtime.runtime]=runtime;
    setDetectedRuntimes(byRuntime);
    setCliMissing(detected.every(missingCli));
  },[]);
  // 일하는 동안 칸·단추가 비활성이 되어 브라우저가 초점을 뺀다(저장소 칸 Enter 뒤 다음 Tab이 엉뚱한 곳으로 갔다) — 끝나면 누른 곳으로 돌려준다.
  const busyFocus=useRef<HTMLElement|null>(null);
  useEffect(()=>{
    const target=busyFocus.current;
    if(busy||!target)return;
    busyFocus.current=null;
    if((document.activeElement===null||document.activeElement===document.body)&&target.isConnected)target.focus();
  },[busy]);
  const perform=async(action:()=>Promise<void>)=>{busyFocus.current=document.activeElement instanceof HTMLElement&&document.activeElement!==document.body?document.activeElement:null;setBusy(true);setError(null);setNotice(null);try{await action();}catch(e){setError(errorText(e));}finally{setBusy(false);}};
  // Keep the manual form aligned with adapter_supports_route, including saved legacy routes.
  const minimax = binding.runtime==="claude" && binding.provider_id===MINIMAX_PROVIDER_ID;
  const authRoutes = binding.runtime==="gemini" || binding.runtime==="kimi" || minimax ? ["subscription"] : ["subscription","api_key"];
  const providers = binding.runtime==="claude" ? ["anthropic","zai-coding-plan",MINIMAX_PROVIDER_ID]
    : binding.runtime==="codex" ? ["openai"] : binding.runtime==="gemini" ? ["google"] : binding.runtime==="kimi" ? ["kimi"] : null;
  const needsRefs = binding.runtime==="opencode" || binding.auth_route==="api_key";
  const acceptsRefs = needsRefs || (binding.runtime==="claude" && !minimax);
  const saveBinding=()=>perform(async()=>{
    if (!binding.label.trim() || !binding.program.trim() || !binding.model_id.trim()) throw new Error(t("missions.settings.bindingRequired"));
    if (providers && !providers.includes(binding.provider_id))
      throw new Error(t("missions.settings.providerRequired",{providers:providers.join(", ")}));
    if (!binding.provider_id.trim()) throw new Error(t("missions.settings.providerEmpty"));
    if (!authRoutes.includes(binding.auth_route)) throw new Error(t("missions.settings.authUnsupported"));
    if (!acceptsRefs && (binding.credential_ref || binding.endpoint_ref))
      throw new Error(t("missions.settings.noConnectionRefs"));
    if (!validConnectionRefs(binding)) throw new Error(t("missions.settings.connectionInvalid"));
    if ((binding.credential_ref===null)!==(binding.endpoint_ref===null) || (needsRefs && !binding.credential_ref))
      throw new Error(t(!binding.credential_ref && canRegisterKey(binding) ? "missions.connectionKey.required" : "missions.settings.connectionRequired"));
    let estimate: string | null;
    try { estimate=dollarsToMicros(estimatedCost); } catch { throw new Error(t("missions.create.costInvalid")); }
    const draft=bindingForSave({...binding,estimated_run_cost_usd_micros:estimate});
    try {
      const {binding:saved}=await client.bindingSave({request_id:newRequestId(),expected_revision:binding.revision,binding:draft});
      bindingRevisions.current.set(saved.id,BigInt(saved.revision));
      if (savedBinding) notifyBindingEdited(client, saved.id);
      else notifyBindingAvailability(client, saved.id);
      setBinding(saved);setBindings(list=>[...list.filter(b=>b.id!==saved.id),saved]);setNotice(t("missions.settings.saved"));
    } catch (cause) {
      if ((cause as {code?:unknown})?.code!=="REVISION_CONFLICT") throw cause;
      const latest=(await client.bindingList()).bindings.find(item=>item.id===draft.id);
      if (!latest) throw cause;
      notifyBindingEdited(client, latest.id);
      setBindings(list=>list.map(item=>item.id===latest.id?latest:item));
      setBinding(current=>current.id===draft.id&&current.revision===draft.revision
        ? {...current,revision:latest.revision,enabled:latest.enabled,resource_policy:latest.resource_policy,
          estimated_run_cost_usd_micros:estimate===savedBinding?.estimated_run_cost_usd_micros
            ? latest.estimated_run_cost_usd_micros : estimate}
        : current);
      throw cause;
    }
  });
  const bindingsById=useMemo(()=>new Map(bindings.map(b=>[b.id,b])),[bindings]);
  const connectionLabel = useMemo(() => {
    const repeated = repeatedMissionTitles(bindings.map(b => ({ title: shortConnectionLabel(b) })), "");
    const fullName = distinctBindingNames(bindings);
    return (item: Binding) => {
      const label = shortConnectionLabel(item);
      return retryMode || !label || repeated.has(label) ? fullName(item) : label;
    };
  }, [bindings,retryMode]);
  const savedBinding=bindingsById.get(binding.id);
  const savedModelLabel=(item:Binding)=>{
    const label=connectionLabel(item);
    if (!item.enabled) return t("missions.settings.disabledModel",{model:label});
    if (!retryMode) return label;
    return [label,!item.effort && "Effort "+t("missions.settings.effortDefault"),
      needsAlternative(item) && t(item.id===failedRun?.binding_snapshot?.id
        ? "missions.detail.lastFailedBinding" : "missions.detail.sameFailedSettings"),
      failedAuth && sameAuthSettings(failedAuth,item)===false && t("missions.settings.differentAuth")]
      .filter(Boolean).join(" · ");
  };
  useEffect(()=>{
    // 목록 조회 실패는 연결 삭제가 아니다. 재조회가 끝날 때까지 복구 대상과 복귀 경로를 유지한다.
    if (!requestedBinding || bindingStatus!=="ready" || useWorkbenchStore.getState().settingsBindingId!==requestedBinding) return;
    const origin=useWorkbenchStore.getState().settingsBindingOrigin;
    const clearRequest=()=>useWorkbenchStore.setState({settingsBindingId:null,settingsBindingOrigin:null});
    // A late list must not replace a draft started while settings were loading.
    if (binding!==initialBinding.current || estimatedCost || modelManual || busy || error) {
      clearRequest();
      // 조회 중 시작한 초안은 원래 실패의 재시도 후보로 추천하지 않는다.
      if (origin && origin.retryAttempt===undefined) {
        setRecovery({missionId:origin.missionId,taskId:origin.taskId,bindingId:requestedBinding,client});
      }
      return;
    }
    const target=bindingsById.get(requestedBinding);
    consumedRetry.current=origin?.retryAttempt!==undefined ? origin : null;
    clearRequest();
    // 요청한 연결이 사라져도 다른 연결을 직접 고른 뒤 원래 할 일로 돌아갈 수 있다.
    setRecovery(origin ? {...origin,bindingId:origin.retryAttempt!==undefined ? requestedBinding : target?.id ?? null,
      client,reviewOnReturn:target?.enabled===false || !!origin.retryGuard,
      retryGuard:origin===requestedOrigin ? initialFailure.current : undefined} : null);
    if (target) setBinding(target);
    setBindingGone(!target);
    if (advancedForm.current) advancedForm.current.open=true;
    if (!target || origin?.retryAttempt===undefined) {
      savedModels.current?.focus();
      savedModels.current?.scrollIntoView?.({block:"center"});
    }
  },[requestedBinding,requestedOrigin,bindingStatus,bindingsById,binding,estimatedCost,modelManual,busy,error,t,client]);
  const bindingDirty=savedBinding!=null && (retryMode
    ? savedBinding.model_id!==binding.model_id || savedBinding.effort!==binding.effort
    : JSON.stringify(savedBinding)!==JSON.stringify(binding)
      || estimatedCost!==(savedBinding.estimated_run_cost_usd_micros ? microsToDollars(BigInt(savedBinding.estimated_run_cost_usd_micros)) : ""));
  const captureRequest=()=>{
    const requestId=useWorkbenchStore.getState().settingsRequestId;
    const version=getMissionClientVersion();
    return ()=>mounted.current && requestId===useWorkbenchStore.getState().settingsRequestId &&
      version===getMissionClientVersion();
  };
  const checkRetryConnection=async(target:Binding)=>{
    const sameRequest=captureRequest();
    if (!retryCurrent(useMissionStore.getState())) throw new Error(t("missions.settings.retryStale"));
    setUnconfirmed(current=>new Set(current).add(target.id));
    catalogRequested.current.set(target.id,target);
    let result:BindingProbeResult;
    try {
      result=await client.bindingProbe({binding_id:target.id});
    } catch (cause) {
      if (!sameRequest() || !retryCurrent(useMissionStore.getState())) return;
      // Use the localized diagnosis only. Raw CLI output can contain paths or account data.
      const issue=withSessionEffort(t,missionError(t,cause),target.effort);
      if (issue.action) throw new Error(issue.message);
      throw new Error(t("missions.settings.retryCheckFailed",{action:t("missions.settings.probeNow")}));
    }
    if (!sameRequest() || !retryCurrent(useMissionStore.getState())) return;
    const checked=result.binding;
    if (checked.id!==target.id || !matchesRetryTarget(checked,target) ||
      BigInt(checked.revision)<BigInt(target.revision) || BigInt(checked.revision)<(bindingRevisions.current.get(target.id)??0n)) {
      notifyBindingEdited(client,target.id);
      setBindingRequest(value=>value+1);
      setBinding(newBinding());
      setModelManual(false);
      throw new Error(t("missions.detail.bindingChanged"));
    }
    bindingRevisions.current.set(checked.id,BigInt(checked.revision));
    bindingSaved(checked,result);
    setBinding(checked);
    // A successful installation check needs stored evidence before it can replace a failed check.
    if (result.installation==="verified" && (!checked.checked_at || installationCheckFailed(checked))) {
      throw new Error(t("missions.settings.retryCheckIncomplete"));
    }
    if (result.installation==="verified") markConfirmed(checked.id);
    if (retryCurrent(useMissionStore.getState())) setNotice({installation:result.installation});
    return result.installation==="verified" ? checked : undefined;
  };
  // A delayed check must not close another draft, leave a new settings page or
  // carry a candidate into a different attempt.
  const reviewCheckedRetry=(checked:Binding | undefined)=>{
    if (!checked?.checked_at || !recovery?.retryGuard) return;
    const workbench=useWorkbenchStore.getState();
    const state=useMissionStore.getState();
    if (workbench.page!=="settings" || workbench.settingsGroup!=="missions" || workbench.profileDirty ||
        workbench.missionCreate || workbench.modal || !retryCurrent(state)) return;
    const mission=state.missions[recovery.missionId], task=state.tasks[recovery.taskId];
    if (!acceptsRetryChoice(selectPrimaryRun(state,task),task,recovery.retryGuard,checked) ||
        !canAssignTask(checked,task.kind) || !canOfferRetry(mission,task,checked,true)) return;
    openTaskFromSettings(mission,task.id,checked,recovery.retryGuard,true);
  };
  // A retry may reuse an identical connection, but must never rewrite the team's original.
  const prepareRetry=(review:boolean)=>perform(async()=>{
    if (!savedBinding || !recovery || !retryTask || !retryCurrent(useMissionStore.getState())) throw new Error(t("missions.error.stale"));
    const sameRequest=captureRequest();
    let latest:Binding[];
    try {
      latest=(await client.bindingList()).bindings;
    } catch {
      if (!sameRequest() || !retryCurrent(useMissionStore.getState())) return;
      throw new Error(t("missions.detail.reassignLoadFailed"));
    }
    if (!sameRequest() || !retryCurrent(useMissionStore.getState())) return;
    const source=latest.find(item=>item.id===binding.id);
    if (!source || !source.enabled || !sameCatalogSource(binding,source) || !sameBindingSelection(savedBinding,source)) {
      notifyBindingEdited(client,binding.id);
      setBindings(latest);
      if (source) setBinding(source);
      else { setBindingGone(true); setBinding(newBinding()); }
      throw new Error(t("missions.detail.bindingChanged"));
    }
    // An explicit saved selection must keep its ID even if another connection has identical settings.
    if (!bindingDirty) {
      const state=useMissionStore.getState();
      const mission=state.missions[recovery.missionId], task=state.tasks[recovery.taskId];
      if (!canOfferRetry(mission,task,source,true) ||
          !acceptsRetryChoice(selectPrimaryRun(state,task),task,recovery.retryGuard,source)) return;
      const checked=await checkRetryConnection(source);
      if (review && sameRequest()) reviewCheckedRetry(checked);
      return;
    }
    const model=binding.model_id.trim();
    if (!model) throw new Error(t("missions.settings.selectModel"));
    const fresh=newBinding(source.runtime);
    // 저장할 정책으로 기존 후보도 비교해야 잘못된 원본 정책을 다시 사용하지 않는다.
    const draft=bindingForSave({
      ...source, id:fresh.id, revision:"0", model_id:model, effort:binding.effort,
      label:model===source.model_id ? source.label : runtimeNames[source.runtime]+" · "+model,
      runtime_version:null, checked_at:null, capabilities:fresh.capabilities, local_evidence:null, experimental_version:null,
    });
    const snapshot=useMissionStore.getState();
    const allowed=snapshot.missions[recovery.missionId].policy.allowed_binding_ids;
    const run=selectPrimaryRun(snapshot,retryTask);
    const {options,needsChange}=matchingRetryChoices(run,retryTask,recovery.retryGuard,latest,draft);
    if (needsChange) {
      setBindings(latest);
      return;
    }
    const assignable=options.filter(item=>canAssignTask(item,retryTask.kind));
    const permitted=assignable.filter(item=>allowed.includes(item.id));
    // 허용 범위가 같다면 목록 순서와 무관하게 재확인이 필요 없는 연결을 우선한다.
    const candidates=permitted.length ? permitted : assignable;
    const ready=candidates.find(item=>item.checked_at && !unconfirmed.has(item.id) && !failedInstallation(item));
    const existing=ready ?? candidates[0] ?? options[0];
    const target=existing ?? (await client.bindingSave({
      request_id:newRequestId(),expected_revision:"0",binding:draft,
    })).binding;
    if (!sameRequest()) return;
    if (!matchesRetryTarget(target,draft)) throw new Error(t("missions.detail.bindingChanged"));
    bindingSaved(target);
    setBinding(target);
    setModelManual(false);
    if (!retryCurrent(useMissionStore.getState())) throw new Error(t("missions.settings.retryStale"));
    if (ready) setNotice(t("missions.settings.retryReuse"));
    // Keep the saved connection selectable even if checking its installation fails.
    const checked=ready ?? await checkRetryConnection(target);
    if (review && sameRequest()) reviewCheckedRetry(checked);
  });
  // Record the one consent this connection needs; its value is the version observed at the time
  // (display only — an updated CLI does not ask again, 11 §3.4).
  const recordExperimentalConsent=()=>perform(async()=>{
    if (!savedBinding?.runtime_version) return;
    const {binding:saved}=await client.bindingSave({request_id:newRequestId(),expected_revision:savedBinding.revision,
      binding:bindingForSave({...savedBinding,experimental_version:savedBinding.runtime_version})});
    bindingRevisions.current.set(saved.id,BigInt(saved.revision));
    notifyBindingAvailability(client, saved.id);
    setBinding(saved);setBindings(list=>list.map(b=>b.id===saved.id?saved:b));setNotice(t("missions.settings.saved"));
  });
  const probe=()=>perform(async()=>{
    if (retryMode) {
      await checkRetryConnection(binding);
      return;
    }
    if (retryOrigin) setUnconfirmed(current=>new Set(current).add(binding.id));
    const result=await client.bindingProbe({binding_id:binding.id});
    if (!acceptProbe(binding.id,result.binding)) return;
    if (retryOrigin && result.installation==="verified") markConfirmed(binding.id);
    notifyBindingAvailability(client, binding.id);
    setBinding(result.binding);setBindings(list=>list.map(b=>b.id===result.binding.id?result.binding:b));
    rememberCatalog(result);
    setNotice({installation:result.installation});
  });
  const enabledBindings=bindings.filter(b=>b.enabled);
  // Connections that may lend their stored credentials to a new pick. OpenCode always launches on
  // stored credentials, and so does Claude Code on every route but its own Anthropic login — the
  // mission equivalent of the terminal's `ccg` profile (claude-exec --provider zai).
  const refSources=enabledBindings.filter(b=>b.credential_ref!==null && b.endpoint_ref!==null);
  const providerName=(provider: string): string=>{
    const key=`missions.provider.${provider}`;
    const translated=t(key);
    return translated===key ? provider : translated;
  };
  /** A route that launches only on stored credentials: OpenCode. Claude Code's Z.ai and MiniMax routes
   * launch on the daemon's own key store — the ccg and ccm keys — with no stored connection. */
  const needsSource=(choice: NewConnectionChoice): boolean=>choice.runtime==="opencode";
  const draftFor=(choice: NewConnectionChoice): Binding | null=>{
    const detectedRuntime=detectedRuntimes[choice.runtime];
    const source=choice.from ? refSources.find(b=>b.id===choice.from && b.runtime===choice.runtime && b.provider_id===choice.provider) : undefined;
    const usable=needsSource(choice) ? !!source : !!detectedRuntime && detectedRuntime.installation==="verified" && !!detectedRuntime.program;
    if (!usable) return null;
    const base=newBinding(choice.runtime);
    const offLogin=choice.provider!==detectedRuntime?.suggested_provider_id;
    return {...base,
      label:offLogin ? `${runtimeNames[choice.runtime]} · ${providerName(choice.provider)} · ${choice.model}` : `${runtimeNames[choice.runtime]} · ${choice.model}`,
      program:source?.program ?? detectedRuntime?.program ?? "",provider_id:choice.provider,model_id:choice.model,
      auth_route:source?.auth_route ?? "subscription",credential_ref:source?.credential_ref ?? null,endpoint_ref:source?.endpoint_ref ?? null,enabled:true,experimental_version:null};
  };
  // Consent is needed wherever the registry claims nothing: the stored-credential OpenCode route and
  // Claude Code's Z.ai and MiniMax key-store routes (no evidence of their own), or an unverified CLI version. A
  // model other than the evidence-pinned one is not a reason to ask (11 §8).
  const choiceNeedsConsent=(choice: NewConnectionChoice): boolean=>{
    const detectedRuntime=detectedRuntimes[choice.runtime];
    if (!detectedRuntime) return true;
    return needsSource(choice) || (choice.runtime==="claude" && ["zai-coding-plan",MINIMAX_PROVIDER_ID].includes(choice.provider))
      || isUnverifiedGrade(detectedGrade(detectedRuntime));
  };
  const choiceVersion=(choice: NewConnectionChoice): string | null=>
    detectedRuntimes[choice.runtime]?.version ?? (choice.from ? refSources.find(b=>b.id===choice.from)?.runtime_version ?? null : null);
  // Effort rungs a pick's model advertises: a runtime pick reads detect's catalog, a connection
  // pick reads its probe. Known Codex models can also be selected without a live catalog.
  const pickEffortOptions=(choice: NewConnectionChoice): string[]=>{
    const detected = detectedRuntimes[choice.runtime];
    const fromDetect=providerModels(detected, choice.provider).find(model=>model.id===choice.model)?.efforts ?? [];
    const fromProbe=choice.from ? (probedModels[choice.from] ?? []).find(model=>model.id===choice.model)?.efforts ?? [] : [];
    return modelEfforts(choice.runtime, choice.provider, choice.model, [...fromProbe, ...fromDetect]);
  };
  // The pickers group candidates by the route that would run them: a runtime's own provider first,
  // then a second provider the same CLI serves (Claude Code → Z.ai Coding Plan), then OpenCode's
  // per-connection catalogs. A model that already has a connection stays listed — picking it reuses
  // that connection at save time instead of making a second one.
  const dedupeValid=(choices: NewConnectionChoice[]): NewConnectionChoice[]=>{
    const seen=new Set<string>();const out: NewConnectionChoice[]=[];
    for (const choice of choices) {
      if (seen.has(choiceValue(choice))) continue;
      if (!draftFor(choice)) continue;
      seen.add(choiceValue(choice));out.push(choice);
    }
    return out;
  };
  const groupLabel=(runtime: RuntimeKind, provider: string): string=>{
    const suggested=detectedRuntimes[runtime]?.suggested_provider_id;
    return provider===suggested ? runtimeNames[runtime] : `${runtimeNames[runtime]} · ${providerName(provider)}`;
  };
  const groups: ProviderGroup[]=[];
  for (const runtime of ["codex","claude","gemini","kimi"] as RuntimeKind[]) {
    const detectedRuntime=detectedRuntimes[runtime];
    const provider=detectedRuntime?.suggested_provider_id ?? (runtime==="claude" ? "anthropic" : runtime==="gemini" ? "google" : runtime==="kimi" ? "kimi" : "openai");
    if (!(detectedRuntime && detectedRuntime.installation==="verified" && detectedRuntime.program)) continue;
    const listed=modelChoices(detectedRuntime);
    if (runtime==="claude") {
      // Split the ids the CLI was seen using by route shape: `claude-*`/alias ids belong to the
      // Anthropic login, anything else to the Z.ai key-store route — which also carries the Coding
      // Plan's own ids, so the group is pickable before a run has put one in a transcript. The
      // daemon narrows the observed ids per provider once it reports alt_models; the shape split
      // keeps older daemons working too. Quick setup offers exactly this list on its Z.ai card.
      const zaiIds=new Set<string>(zaiModelChoices(detectedRuntime));
      // A saved Z.ai connection's probe may name ids detect missed; its credentials are not needed
      // to launch, so the pick does not borrow them.
      for (const source of refSources.filter(b=>b.runtime==="claude" && b.provider_id==="zai-coding-plan")) {
        for (const entry of probedModels[source.id] ?? []) zaiIds.add(entry.id);
      }
      const own=dedupeValid(listed.filter(anthropicModelId).map(model=>({runtime,provider,model})));
      if (own.length>0) groups.push({key:`${runtime}:${provider}`,label:groupLabel(runtime,provider),choices:own,blocked:false,hintKey:null});
      const zaiChoices=dedupeValid([...zaiIds].map(model=>({runtime,provider:"zai-coding-plan",model})));
      if (zaiChoices.length>0) groups.push({key:"claude:zai-coding-plan",label:groupLabel(runtime,"zai-coding-plan"),choices:zaiChoices,blocked:false,hintKey:"missions.settings.claudeZaiTeamHint"});
      const minimaxChoices=dedupeValid(minimaxModelChoices(detectedRuntime).map(model=>({runtime,provider:MINIMAX_PROVIDER_ID,model})));
      if (minimaxChoices.length>0) groups.push({key:`claude:${MINIMAX_PROVIDER_ID}`,label:groupLabel(runtime,MINIMAX_PROVIDER_ID),choices:minimaxChoices,blocked:false,hintKey:"missions.settings.claudeMinimaxTeamHint"});
    } else {
      const own=dedupeValid(listed.map(model=>({runtime,provider,model})));
      if (own.length>0) groups.push({key:`${runtime}:${provider}`,label:groupLabel(runtime,provider),choices:own,blocked:false,hintKey:null});
    }
  }
  // Saving parses the select value into a fresh object. Keep the same account label across that boundary.
  const sourceLabels=new Map<string,string>();
  const choiceLabel=(choice: NewConnectionChoice)=>{
    const source=sourceLabels.get(choiceValue(choice));
    return source ? `${choice.model} · ${source}` : choice.model;
  };
  {
    // OpenCode has no CLI listing in detect at all: its catalogs belong to saved connections, and
    // each connection's models come from its probe (or from detect when the provider matches).
    const detectedRuntime=detectedRuntimes.opencode;
    const sources=refSources.filter(b=>b.runtime==="opencode");
    const byModel=new Map<string, {source: Binding; choice: NewConnectionChoice}[]>();
    const raw: NewConnectionChoice[]=[];
    for (const source of sources) {
      const fromDetect=detectedRuntime?.suggested_provider_id===source.provider_id ? ((detectedRuntime as Partial<DetectedRuntime>|undefined)?.models ?? []).map(entry=>entry.id) : [];
      for (const model of new Set([...(probedModels[source.id] ?? []).map(entry=>entry.id),...fromDetect])) {
        const routes=byModel.get(model) ?? [];
        if (routes.some(other=>sameCatalogSource(other.source,source))) continue;
        const choice: NewConnectionChoice={runtime:"opencode",provider:source.provider_id,model,from:source.id};
        routes.push({source,choice});
        byModel.set(model,routes);
        raw.push(choice);
      }
    }
    const blocked=sources.length===0 && detectedRuntime?.installation==="verified";
    const choices=dedupeValid(raw);
    for (const routes of byModel.values()) {
      if (routes.length<2) continue;
      const labels=routes.map(({source})=>source.label.trim() || source.provider_id);
      routes.forEach(({choice},index)=>{
        const label=labels[index];
        const suffix=labels.indexOf(label)===labels.lastIndexOf(label) ? "" : ` #${index+1}`;
        sourceLabels.set(choiceValue(choice),`${label}${suffix}`);
      });
    }
    if (choices.length>0 || blocked) groups.push({key:"opencode",label:runtimeNames.opencode,choices,blocked,hintKey:blocked?"missions.settings.opencodeTeamHint":null});
  }
  const routeMatch=(known: Binding[], draft: Binding, effort: string)=>
    preferredBinding(known.filter(b=>b.enabled && sameTarget(b,draft) && (b.effort ?? "")===effort),draft.label);
  const teamModelName=useMemo(()=>distinctBindingNames(bindings.filter(item=>item.enabled)
    .map(item=>({...item,effort:null}))),[bindings]);
  const assignments=roles.map(role=>{
    const value=rolePick(team,role);
    const choice=parseChoice(value);
    const source=choice ? undefined : bindingsById.get(value);
    const stored=source?.effort ?? "";
    const effort=pickEfforts[role] ?? stored;
    const detected=source && detectedRuntimes[source.runtime];
    const catalog=source && detected?.installation==="verified" && detected.program===source.program
      ? providerModels(detected,source.provider_id) : [];
    const advertised=source && probedModels[source.id]?.find(item=>item.id===source.model_id)?.efforts;
    const levels=choice ? pickEffortOptions(choice) : source
      ? savedEffortLevels(source,catalog.find(item=>item.id===source.model_id)?.efforts,advertised) : [];
    const label=choice ? runtimeNames[choice.runtime]+" · "+choiceLabel(choice)
      : source ? teamModelName(source,bindingLabel({...source,effort:null})) : "";
    const invalid=!!effort && !levels.includes(effort);
    const experimental=choice ? choiceNeedsConsent(choice) : !!source?.experimental_version && effort!==stored;
    const draft=choice ? draftFor(choice) : null;
    if (draft) draft.label=sourceLabels.get(value) ?? draft.label;
    const resolveMatch=(known: Binding[])=>draft ? routeMatch(known,draft,effort)
      : source ? effortVariant(source,effort || null,known) : undefined;
    const match=choice || effort!==stored ? resolveMatch(bindings) : source;
    const priorConsent=experimental && match?.experimental_version ? match : undefined;
    const consent=experimental && !priorConsent;
    return {role,value,choice,source,stored,effort,levels,label,invalid,consent,priorConsent,match,resolveMatch,draft,key:JSON.stringify([value,effort])};
  });
  const assigned=assignments.map(item=>item.value);
  const sameModelForAll=assigned[0]&&assigned.every(id=>id===assigned[0])?assigned[0]:"";
  const mixedRoles = assigned.some(Boolean) && !sameModelForAll;
  const mixedEfforts=!!sameModelForAll && assignments.some(item=>item.effort!==assignments[0].effort);
  const [initiallyMixed] = useState(mixedRoles || mixedEfforts);
  const effortErrorId=useId();
  const rolesSummary=useRef<HTMLElement>(null);
  const reviewTeamRole=(role:Role)=>{
    const details=rolesSummary.current?.closest("details");
    if (!details) return;
    details.open=true;
    details.querySelector<HTMLSelectElement>(`[data-team-model="${role}"]`)?.focus();
  };
  const invalidEfforts=assignments.filter(item=>item.invalid);
  const invalidEffort=invalidEfforts[0];
  const resetInvalidEfforts=()=>{
    const next={...pickEfforts};
    for (const {role,stored} of invalidEfforts) {
      if (stored) next[role]="";
      else delete next[role];
    }
    editTeam({pickEfforts:next});
    rolesSummary.current?.focus();
  };
  const consentChoices=[...new Map(assignments.filter(item=>item.consent).map(item=>[item.key,item])).values()];
  const teamConsentNeeded=consentChoices.length>0;
  const consentKey=JSON.stringify(consentChoices.map(item=>[item.key,
    item.choice ? choiceVersion(item.choice) : item.source?.experimental_version]));
  const teamConsent=consentedTeam===consentKey;
  const suggestedName = assigned.every(Boolean) ? suggestedTeamName(assignments.map(item => {
    const runtime = item.choice?.runtime ?? item.source?.runtime;
    if (!runtime) return "";
    return mixedRoles || mixedEfforts ? runtimeNames[runtime] : item.label + (item.effort ? " · " + item.effort : "");
  }), templates) : "";
  const saveTeam=()=>perform(async()=>{
    const label = teamName.trim() || suggestedName;
    if (!label || assigned.some(value=>!value)) throw new Error(t("missions.settings.teamRequired"));
    if (invalidEffort) return;
    if (teamConsentNeeded && !teamConsent) throw new Error(t("missions.settings.teamConsentRequired"));
    // Match effort as well as model so another team's saved connection is never retuned.
    const {bindings:known}=await client.bindingList();
    const checks=new TeamBindingChecks(known);
    // Check every selected source before the first write, including the
    // account lending its credentials to another OpenCode model.
    const stale=assignments.filter(({source,choice,match,priorConsent,resolveMatch})=>{
      const original=source ?? (choice?.from ? bindingsById.get(choice.from) : undefined);
      const latest=original && known.find(item=>item.id===original.id);
      const target=match && resolveMatch(known);
      return (original && (!latest || !sameBindingSelection(original,latest))) ||
        (match && (!target || !sameLaunchTarget(match,target))) ||
        (priorConsent && (!target || !sameBindingSelection(priorConsent,target)));
    });
    if (stale.length) {
      setBindings(known);
      setConsentedTeam(null);
      setError({field:"team",roles:stale.map(item=>item.role),message:t("missions.detail.bindingChanged")});
      return;
    }
    const resolved=new Map<string, Binding>();
    const ids: Record<string, string>={};
    for (const {role,value,choice,key,effort,draft,resolveMatch} of assignments) {
      const wantEffort=effort || null;
      let connection=resolved.get(key);
      if (!choice) {
        const existing=checks.bindings.find(b=>b.id===value && b.enabled);
        if (!existing) throw new Error(t("missions.settings.teamRequired"));
        if (!validResourcePolicy(existing.resource_policy)) throw new Error(t("missions.team.repairConnection", { model: bindingLabel(existing) }));
        if (!connection) {
          const prepared=await withEffort(client,existing,wantEffort,checks,{
            onSaved:(saved,result)=>{
              if (saved.runtime==="opencode") catalogRequested.current.set(saved.id,saved);
              bindingSaved(saved,result);
            },
            onFailure:reason=>{
              if (reason==="missions.teamPicker.probeChanged") setBindingRequest(count=>count+1);
              throw new Error(t(reason));
            },
          });
          if (!prepared) throw new Error(t("missions.teamPicker.failed",{role:roleLabel(t,role),model:bindingLabel(existing)}));
          connection=prepared;
        }
      } else if (!connection) {
        if (!draft) throw new Error(t("missions.settings.teamRequired"));
        const version=choiceVersion(choice);
        const wantConsent=choiceNeedsConsent(choice) ? version : null;
        const existing=resolveMatch(checks.bindings);
        const current=await prepareRouteBinding(client,existing,{
          ...draft,effort:wantEffort,experimental_version:wantConsent,
        });
        if (!current) {
          setBindingRequest(count=>count+1);
          throw new Error(t("missions.teamPicker.probeChanged"));
        }
        // Publish the saved id before probing so a failed probe can retry on the same connection.
        // This probe also serves as OpenCode's catalog request when the new connection appears.
        if (!validResourcePolicy(current.resource_policy)) throw new Error(t("missions.team.repairConnection", { model: bindingLabel(current) }));
        if (checks.get(current)) {
          connection=current;
        } else {
          if (current.runtime==="opencode") catalogRequested.current.set(current.id,current);
          if (current!==existing) bindingSaved(current);
          const probe=await client.bindingProbe({binding_id:current.id});
          if (!sameLaunchTarget(current,probe.binding)) {
            setBindingRequest(count=>count+1);
            throw new Error(t("missions.teamPicker.probeChanged"));
          }
          bindingSaved(probe.binding,probe);
          if (probe.installation!=="verified") {
            throw new Error(t(`missions.settings.probeStatus.${probe.installation}`));
          }
          checks.record(probe);
          connection=probe.binding;
        }
      }
      resolved.set(key,connection);
      ids[role]=connection.id;
    }
    // A slower installation check can overlap an edit to an earlier role.
    // Only reread after async preparation. A team of unchanged saved IDs
    // already has a fresh snapshot from the preflight above.
    const finalBindings=checks.hasResults ? (await client.bindingList()).bindings : known;
    const unsupported: Role[]=[];
    const changed=assignments.filter(({role,key})=>{
      const selected=resolved.get(key);
      const expected=checks.bindings.find(item=>item.id===ids[role]);
      const latest=finalBindings.find(item=>item.id===ids[role]);
      if (!selected || !expected || !latest || !sameLaunchTarget(selected,expected) ||
          !sameBindingSelection(expected,latest)) return true;
      if (!bindingSupportsRole(latest,role)) unsupported.push(role);
      return false;
    });
    if (changed.length) {
      setBindings(finalBindings);
      setConsentedTeam(null);
      setError({field:"team",roles:changed.map(item=>item.role),
        message:t("missions.teamPicker.changed",{roles:changed.map(({role})=>roleLabel(t,role)).join(", ")})});
      return;
    }
    const role_bindings=roles.map(role=>({role,primary_binding_id:ids[role],fallback_binding_ids:[]}));
    const draft = { label, repository_id: null, role_bindings, policy: missionPolicy([...new Set(Object.values(ids))]) };
    // A lost reply can leave the team saved. Replay only for the same resolved roles and policy.
    const key = JSON.stringify(draft);
    if (session.pending?.key !== key) {
      session.pending = {
        key,
        params: { request_id: newRequestId(), expected_revision: "0", template: { ...draft, id: newRequestId(), revision: "0" } },
      };
    }
    const request = session.pending;
    const { template } = await client.templateSave(request.params);
    if (session.pending === request) session.pending = null;
    setTemplates(list => list.some(item => item.id === template.id) ? list : [...list, template]);
    setPreparedTeam({id:template.id,source:"manual"});
    // The picks now name the connections they resolved to, so the selects keep showing them.
    setSavedFields({teamName:"",team:assignments.some(item=>item.value!==ids[item.role]) ? ids : team,pickEfforts:{}});
    setConsentedTeam(null);
    // 저장을 기다리며 화면을 나갔다가 새로 편집한 내용은 지우지 않는다.
    if (draftStore.getState()===teamDraft) draftStore.setState(null,true);
    setNotice(unsupported.length>0
      ? t("missions.settings.teamSavedUnsupported",{roles:unsupported.map(role=>roleLabel(t,role)).join(", ")})
      : t("missions.settings.saved"));
  });
  // The role pickers list an OpenCode connection's other models, which only a probe can name (detect does
  // not list OpenCode): ask once per connection, only while OpenCode is installed here, and only when
  // detect did not already list that provider.
  const opencodeInstalled=detectedRuntimes.opencode?.installation==="verified";
  useEffect(()=>{
    if (!opencodeInstalled) return;
    const listedByDetect=((detectedRuntimes.opencode as Partial<DetectedRuntime>|undefined)?.models ?? []).length>0;
    for (const source of bindings) {
      if (focusedRetry && source.id!==binding.id) continue;
      if (!source.enabled || source.runtime!=="opencode" || source.credential_ref===null || source.endpoint_ref===null) continue;
      const requested=catalogRequested.current.get(source.id);
      if (probedModels[source.id] || (requested && sameCatalogSource(requested,source))) continue;
      if (listedByDetect && detectedRuntimes.opencode?.suggested_provider_id===source.provider_id) continue;
      catalogRequested.current.set(source.id,source);
      void client.bindingProbe({binding_id:source.id}).then(result=>{
        if (!acceptProbe(source.id,result.binding)) return;
        notifyBindingAvailability(client, source.id);
        rememberCatalog(result);
        setBindings(list=>list.map(b=>b.id===result.binding.id?result.binding:b));
        // The form edits a copy: keep its revision current unless the user already changed something on it.
        setBinding(current=>current.id===result.binding.id && JSON.stringify(current)===JSON.stringify(source) ? result.binding : current);
      },()=>{/* a catalog is a convenience: the connection stays listed without one */});
    }
  },[bindings,probedModels,detectedRuntimes,opencodeInstalled,client,acceptProbe,rememberCatalog,focusedRetry,binding.id]);
  const renderTeamOptions=(selected?:typeof assignments[number],mixed=false)=><>
    <option value="">{t(mixed ? "missions.teamPicker.mixed" : "missions.settings.selectModel")}</option>
    {enabledBindings.length>0?<optgroup label={t("missions.settings.savedConnections")}>
      {enabledBindings.map(b=><option key={b.id} value={b.id}>
        {selected && selected.source===b && (selected.effort!==selected.stored || mixedEfforts)
          ? selected.label : connectionLabel(b)}
      </option>)}
    </optgroup>:null}
    {groups.filter(group=>group.choices.length>0 || group.blocked).map(group=><optgroup key={group.key} label={group.label}>
      {group.blocked
        ? <option value={BLOCKED_CHOICE} disabled>{t("missions.settings.opencodeNeedsConnection")}</option>
        : group.choices.map(choice=><option key={choiceValue(choice)} value={choiceValue(choice)}>{choiceLabel(choice)}</option>)}
    </optgroup>)}
  </>;
  const inspect=()=>perform(async()=>{
    // 빈 목록은 조회 성공 후에만 표시하고, 같은 저장소의 기존 행은 재조회 중에도 유지한다.
    if (!commands?.length) setCommands(null);
    const repo=await client.repositoryInspect({path:repositoryPath.trim()});
    if (repo.repository_id!==repository?.repository_id) setCommands(null);
    setRepository(repo);
    const result=await client.verificationList({repository_id:repo.repository_id});
    setCommands(result.commands);
  });
  const saveCommand=()=>perform(async()=>{
    if (!repository) throw new Error(t("missions.settings.commandRequired"));
    if (!commandTitle.trim() || !program.trim()) {
      return setError({ field: !commandTitle.trim() ? "commandTitle" : "program", message: t("missions.settings.commandRequired") });
    }
    let argv:string[];
    try { argv=parseCommandArgs(args); }
    catch { return setError({ field: "args", message: t("missions.settings.argsInvalid") }); }
    const draft = {
      title: commandTitle, repository_id: repository.repository_id, program: program.trim(), argv,
      cwd_relative: cwd.trim(), timeout_ms: 300000, env_profile_ref: null, allowed_network: false,
    };
    // The daemon may have committed before the reply was lost. Replay the same
    // request for this draft until a save is acknowledged.
    const key = JSON.stringify(draft);
    if (session.pendingCommand?.key !== key) {
      session.pendingCommand = {
        key,
        params: { request_id: newRequestId(), expected_revision: "0", command: { ...draft, id: newRequestId(), revision: "0" } },
      };
    }
    const request = session.pendingCommand;
    const { command } = await client.verificationSave(request.params);
    if (session.pendingCommand === request) session.pendingCommand = null;
    setCommands(list => list?.some(item => item.id === command.id) ? list : [...(list ?? []), command]);
    if (session.command.getState() === commandDraft) {
      setSavedCommand({...commandFields, commandTitle: ""});
      session.command.setState(null, true);
    }
    setNotice(t("missions.settings.saved"));
  });
  const detected=detectedRuntimes[binding.runtime];
  // 알림은 입력할 때 지워지지만 같은 연결의 실패한 설치 확인은 여전히 유효하다.
  const failedInstallation=useCallback((saved:Binding)=>{
    if (installationCheckFailed(saved)) return true;
    const lastProbe=catalogs[saved.id];
    return lastProbe && sameCatalogSource(lastProbe.binding,saved)
      && lastProbe.binding.checked_at===saved.checked_at && lastProbe.installation!=="verified";
  },[catalogs]);
  const detectedPath=detected?.installation==="verified" ? detected.program : "";
  const programPaths=[...new Set([detectedPath,...bindings
    .filter(b=>b.runtime===binding.runtime && b.enabled && b.id!==binding.id && !failedInstallation(b))
    .map(b=>b.program)].filter(Boolean))];
  const manualProgram=!programPaths.length || manualProgramId===binding.id;
  // Both sources merge: probe first (exact for this connection), then what detect saw for its runtime.
  // A daemon that predates the field advertises nothing instead of breaking the list.
  const probed = savedBinding && sameCatalogSource(savedBinding,binding) ? probedModels[binding.id] ?? [] : [];
  const detectedModels=providerModels(detected, binding.provider_id);
  const modelOptions=[...probed, ...detectedModels]
    .filter((model,index,list)=>list.findIndex(other=>other.id===model.id)===index);
  const storedModelId=binding.model_id.trim();
  const changeModel = (model: string) => setBinding({
    ...binding, model_id: model, effort: model.trim() === storedModelId ? binding.effort : null,
  });
  const changeProvider = (provider: string) => {
    if (provider === binding.provider_id) return;
    setModelManual(false);
    setBinding({
      ...binding, provider_id: provider, model_id: "", effort: null,
      auth_route: provider === MINIMAX_PROVIDER_ID && binding.runtime === "claude" ? "subscription" : binding.auth_route,
      credential_ref: null, endpoint_ref: null,
    });
  };
  // Every id the select can name: the merged catalog plus the CLI's configured and evidence-pinned
  // models, which the advertised list may omit (Claude's `opus[1m]`, for one).
  const hints = detected?.suggested_provider_id === binding.provider_id ? [detected.configured_model_id, detected.proven_model_id] : [];
  const catalogIds=[...new Set([...modelOptions.map(model=>model.id),...hints].filter((id): id is string=>!!id))];
  // A stored id the catalog does not name stays selectable — the select must not drop it silently.
  const modelFieldChoices=!modelManual && storedModelId && !catalogIds.includes(storedModelId) ? [storedModelId,...catalogIds] : catalogIds;
  const manualModel=catalogIds.length===0 || modelManual;
  const modelSelectValue=modelManual ? CUSTOM_MODEL_OPTION : modelFieldChoices.includes(storedModelId) ? storedModelId : "";
  // A stored effort the runtime no longer advertises stays selectable — the select must not drop it silently.
  const advertisedEfforts=probed.find(model=>model.id===storedModelId)?.efforts;
  const effortOptions=[...new Set([
    ...modelEfforts(binding.runtime, binding.provider_id, storedModelId,
      advertisedEfforts?.length ? advertisedEfforts : detectedModels.find(model=>model.id===storedModelId)?.efforts),
    ...(binding.effort?[binding.effort]:[]),
    ...(savedBinding?.effort && sameTarget(savedBinding,binding) ? [savedBinding.effort] : []),
  ])];
  // Consent is a user statement per connection, asked once (11 §3.4). Ask for it after a probe has
  // recorded the version and neither the release evidence nor this machine's own self-check opened
  // a single role. An updated CLI never re-asks — the start gate sends the user back to 지금 확인.
  const consentMissing=savedBinding!=null && savedBinding.enabled && !!savedBinding.runtime_version
    && !savedBinding.experimental_version && !roles.some(role=>bindingSupportsRole(savedBinding,role));
  const readyTeam = useMemo(() => findReadyTeam(templates, bindings.filter(item=>!failedInstallation(item)), preparedTeamId),
    [templates, bindings, failedInstallation, preparedTeamId]);
  const entry = useMissionEntryState();
  const profileDirty = useWorkbenchStore(s => s.profileDirty);
  const composerOpen = useWorkbenchStore(s => s.missionCreate !== null);
  const openCodeSetup = (program: string) => {
    if (retryMode) {
      if (advancedForm.current) advancedForm.current.open=true;
      savedModels.current?.focus();
      return;
    }
    // 처음 열린 빈 양식에만 탐지 결과를 채운다. 편집 중인 연결은 그대로 보여 준다.
    if (binding === initialBinding.current && !estimatedCost && !modelManual) {
      setBinding({ ...newBinding("opencode"), program });
    }
    if (advancedForm.current) advancedForm.current.open = true;
    runtimeSelect.current?.focus();
  };
  const setupOrigin=recovery?.bindingId===null && recovery.client===client && binding===initialBinding.current &&
    !estimatedCost && !modelManual ? recovery : null;
  const justSaved = !invalidEffort && !setupOrigin && !entry.hidden && !teamDraft && preparedTeam?.source === "manual" &&
    readyTeam?.id === preparedTeam.id ? readyTeam : undefined;
  const recoveryTeam=setupOrigin && preparedTeam?.source==="manual" && !teamDraft
    ? templates.find(template=>template.id===preparedTeam.id) : undefined;
  const setup=<>
    {/* 설정 검색(schema.ts missionQuickSetup·missionGuide)이 스크롤할 자리 — 각 블록이 직접 표식을 단다. */}
    <QuickSetup client={client} headingRef={setupHeading} settingId="missionQuickSetup" onTeamCreated={reloadSaved} onBindingSaved={bindingSaved} onDetected={runtimesDetected}
      savedConnections={bindingStatus==="ready" ? {bindings,refresh:()=>setBindingRequest(value=>value+1)} : undefined}
      onSetupStart={setupOrigin ? ()=>setPreparedTeam(null) : undefined}
      renderTaskRecovery={setupOrigin && preparedTeam?.source!=="manual" ? id=>{
        const candidate=bindingsById.get(id);
        return candidate && !failedInstallation(candidate) && <ReturnToTask missionId={setupOrigin.missionId} taskId={setupOrigin.taskId}
          retryGuard={setupOrigin.retryGuard} openPicker={!!setupOrigin.reviewOnReturn} busy={busy} candidates={[candidate]}/>;
      } : undefined}
      onOpenCodeSetup={busy ? undefined : openCodeSetup}
      onOpenSettings={busy ? undefined : () => {
        if (advancedForm.current) advancedForm.current.open = true;
        (retryMode ? savedModels.current : programInput.current ?? programSelect.current)?.focus();
      }} />
    <MissionStartSteps location="settings" cliMissing={cliMissing} team={readyTeam} checkingTeam={checkingTeam}
      teamLoadFailed={templateStatus==="failed" || bindingStatus==="failed"}
      preparedTeamId={preparedTeamId} onOpenSetup={() => {
        setupHeading.current?.focus({ preventScroll: true });
        setupHeading.current?.scrollIntoView?.({ block: "start" });
      }} />
    <MissionGuide settingId="missionGuide" />
  </>;
  const repairsResources=(!retryMode || !!savedBinding?.enabled) && !validResourcePolicy(binding.resource_policy);
  const needsChange=currentAttempt && !!retryTask && !!savedBinding?.enabled && !!recovery?.retryGuard?.requireFailureAlternative &&
    (bindingDirty ? matchingRetryChoices(failedRun,retryTask,recovery.retryGuard,bindings,
      bindingForSave({...binding,model_id:storedModelId})).needsChange : needsAlternative(savedBinding));
  const waitingForPause=useMissionStore(state=>{
    if (!currentAttempt || !retryTask || !savedBinding?.enabled || bindingDirty) return false;
    const mission=state.missions[retryTask.mission_id];
    return mission?.state==="pausing" && !mission.policy.allowed_binding_ids.includes(savedBinding.id);
  });
  const retryBlocked=needsChange || waitingForPause;
  const changeHint=retryBlocked ? retryHintId : undefined;
  const effortChange=retryMode && bindingDirty && savedBinding && sameTarget(savedBinding,binding)
    ? t("missions.settings.retryEffortChange",{
      before:savedBinding.effort || t("missions.settings.effortDefault"),
      after:binding.effort || t("missions.settings.effortDefault"),
    }) : null;
  const canReturnWithModel=savedBinding?.enabled && !bindingDirty && !probeFailed && !unconfirmed.has(savedBinding.id) &&
    !!savedBinding.checked_at && !failedInstallation(savedBinding);
  const offerBack=(retryMode && !currentAttempt) || retryBlocked || !canReturnWithModel ||
    !retryTask || !savedBinding || !canAssignTask(savedBinding,retryTask.kind);
  const discardDraft=bindingDirty || (!savedBinding && !retryMode &&
    (binding!==initialBinding.current || !!estimatedCost || modelManual));
  const needsRecheck=retryMode && savedBinding && unconfirmed.has(savedBinding.id) && !bindingDirty;
  const canPrepareAndReview=currentAttempt && !profileDirty && !composerOpen &&
    retryTask && retryTask.kind!=="verify" && !isDeterministicIntegration(retryTask);
  const checkAndReview=canPrepareAndReview && !bindingDirty && !!savedBinding?.enabled && !canReturnWithModel &&
    !retryBlocked && !repairsResources && binding.revision!=="0";
  const prepareDisabled=busy || needsChange || !savedBinding?.enabled || !storedModelId || !currentAttempt;
  const retryHint=!currentAttempt ? "missions.settings.retryStale"
    : needsChange ? "missions.detail.reviewChangeRequired"
    : waitingForPause ? "missions.detail.reviewAllowPaused"
    : !savedBinding && bindingGone ? "missions.settings.bindingGone"
    : !savedBinding ? "missions.settings.retryPickConnection"
    : !savedBinding.enabled ? "missions.settings.retryDisabled"
    : bindingDirty ? "missions.settings.retryDraft"
    : checkAndReview ? "missions.settings.retryCheckReview"
    : needsRecheck ? "missions.settings.retryCheckAgain"
    : "missions.settings.retryChoose";
  const modelSettings=<>
    {/* 카드 아래쪽 저장 버튼을 눌러도 결과가 보이도록 스크롤 위쪽에 붙여 둔다. */}
    {error||notice?<div className="mission-settings-status">
      {error?<p id={errorId} role="alert" className="mission-area-error" data-testid="mission-settings-error">{typeof error === "string" ? error : error.message}</p>:null}
      {teamIssue && <button type="button" className="link" disabled={busy} data-testid="review-team-role"
        aria-describedby={errorId} onClick={()=>reviewTeamRole(teamIssue.roles[0])}>
        {t("missions.teamPicker.reviewSetup")} · {roleLabel(t,teamIssue.roles[0])} →
      </button>}
      {notice?<p id={noticeId} role={probeFailed ? "alert" : "status"}
        className={probeFailed ? "mission-area-error" : "mission-settings-ok"} data-testid="mission-settings-notice">
        {typeof notice==="string" ? notice : t(`missions.settings.probeStatus.${notice.installation}`)}
      </p>:null}
    </div>:null}

    <section className="mission-settings-card" data-setting-id="missionModels"
      onChange={()=>{
        if (bindingGone) setBindingGone(false);
        if (notice && (retryMode || typeof notice!=="string" || notice===t("missions.settings.saved"))) setNotice(null);
        if (retryMode && typeof error==="string") setError(null);
      }}>
      <header className="mission-settings-card-head">
        {retryOrigin && !recovery?.editShared ? <>
          <h3>{t("missions.settings.retryTitle")}</h3>
          <p>{t("missions.settings.retryScope")}</p>
        </> : <>
          <h3>{t("missions.settings.models")}</h3>
          <p>{t("settings.item.missionModels.description")}</p>
        </>}
        {backOrigin && offerBack && <div>
          <BackToTask missionId={backOrigin.missionId} taskId={backOrigin.taskId} busy={busy} discard={discardDraft}/>
        </div>}
      </header>
      {bindingStatus==="failed" && <div role="alert" className="mission-area-error" data-testid="settings-binding-load-error">
        {t("missions.detail.reassignLoadFailed")}{" "}
        <button type="button" disabled={busy} onClick={()=>setBindingRequest(value=>value+1)}>{t("missions.error.action.retry")}</button>
      </div>}
      {bindingStatus==="loading" && <p role="status">{t("missions.detail.reassignLoading")}</p>}
      <details ref={advancedForm} className="mission-settings-advanced" data-testid="mission-model-advanced"
        hidden={!!retryOrigin && !retryMode && !recovery?.editShared}>
        <summary>{retryMode ? retryTask?.title || t("missions.settings.retryTitle") : t("missions.settings.advanced")}
          {bindings.length > enabledBindings.length && <> · {t("missions.settings.disabledCount",{count:bindings.length-enabledBindings.length})}</>}
        </summary>
        <div className="mission-settings-advanced-body">
          {retryMode && (!currentAttempt || retryBlocked || (!repairsResources && !error && !busy && !notice)) && <div className="mission-settings-meta">
            <p ref={retryHeading} id={changeHint ?? (bindingGone ? bindingGoneId : undefined)} tabIndex={-1}
              className={currentAttempt ? "mission-settings-actions-note" : "mission-area-error"}
              role={!currentAttempt ? "alert" : retryBlocked ? "status" : undefined}>
              {!retryBlocked && effortChange && <strong>{effortChange} · </strong>}{t(retryHint)}
            </p>
          </div>}
          {(!retryMode || currentAttempt) && <>
          <div className="mission-field-grid">
            <Field label={t("missions.settings.savedModels")} span>
              <select ref={savedModels} aria-label={t("missions.settings.savedModels")}
                aria-describedby={bindingGone ? bindingGoneId : repairsResources ? resourceRepairId : changeHint}
                value={binding.revision==="0"?"":binding.id} disabled={busy} onChange={e=>{
                setManualProgramId(undefined);
                setModelManual(false);
                setBinding(bindings.find(b=>b.id===e.target.value)??newBinding());
              }}>
                {!retryMode && <option value="">{t("missions.settings.newModel")}</option>}
                {retryMode && !savedBinding && <option value="" disabled>{t("missions.settings.selectModel")}</option>}
                {bindings.map(b=><option key={b.id} value={b.id} disabled={retryMode && !b.enabled}>
                  {savedModelLabel(b)}
                </option>)}
              </select>
            </Field>
            {failedAuth && savedBinding?.enabled && sameAuthSettings(failedAuth,binding) &&
              <p className="mission-field-note" role="status" data-testid="retry-settings-shared-auth">
                {t("missions.error.sharedAuthSettings",{runtime:runtimeNames[failedAuth.runtime]})}
              </p>}
            {bindingGone && !retryMode && <p id={bindingGoneId} role="alert" className="mission-area-error">
              {t("missions.settings.bindingGone")}
            </p>}
            {repairsResources && <p id={resourceRepairId} role="status" className="mission-field-note"
              ref={retryMode && !retryBlocked ? retryHeading : undefined} tabIndex={retryMode ? -1 : undefined}>
              {retryMode ? t("missions.settings.retryResourceHint")
                : t("missions.settings.resourceRepairHint",{action:t("missions.settings.saveModel")})}
            </p>}
            {!retryMode && <>
            {savedBinding && !savedBinding.enabled && <div className="mission-field is-wide">
              <label className="mission-settings-consent-toggle">
                <input type="checkbox" checked={binding.enabled} disabled={busy} data-testid="mission-enable-binding"
                  onChange={e=>setBinding({...binding,enabled:e.target.checked})}/>
                {t("missions.settings.enableBinding")}
              </label>
              <p className="mission-field-hint">{t("missions.settings.enableBindingHint")}</p>
            </div>}
            <Field label={t("missions.settings.label")}>
              <input value={binding.label} disabled={busy} onChange={e=>setBinding({...binding,label:e.target.value})}/>
            </Field>
            <Field label={t("missions.settings.runtime")}>
              <select ref={runtimeSelect} aria-label={t("missions.settings.runtime")} value={binding.runtime} disabled={busy} onChange={e=>{
                const next=newBinding(e.target.value as Binding["runtime"]);
                setManualProgramId(undefined);
                const cli=detectedRuntimes[next.runtime];
                // OpenCode는 자기 카드에서 열 때만 채운다(openCodeSetup).
                if (next.runtime!=="opencode" && cli?.installation==="verified") next.program=cli.program;
                if (next.runtime==="gemini") next.model_id=cli?.configured_model_id || "auto";
                setModelManual(false);
                setBinding({...next,label:binding.label});
              }}>
                <option value="codex">Codex</option><option value="claude">Claude Code</option><option value="opencode">OpenCode</option><option value="gemini">Gemini CLI</option><option value="kimi">Kimi</option>
              </select>
            </Field>
            {programPaths.length>0 && <Field label={t("missions.settings.program")} span>
              <select ref={programSelect} disabled={busy} value={manualProgram ? "manual" : binding.program}
                aria-invalid={!manualProgram && installation==="not_found" || undefined}
                aria-describedby={!manualProgram && installation==="not_found" ? noticeId : undefined}
                onChange={e=>{
                  if (e.target.value==="manual") return setManualProgramId(binding.id);
                  setManualProgramId(undefined);
                  setBinding({...binding,program:e.target.value});
                }}>
                {!binding.program && <option value="" disabled>{t("missions.settings.chooseProgram")}</option>}
                {binding.program && !programPaths.includes(binding.program) &&
                  <option value={binding.program}>{binding.program}</option>}
                {programPaths.map(path=><option key={path} value={path}>
                  {t(path===detectedPath ? "missions.settings.detectedProgram" : "missions.settings.savedProgram",{path})}
                </option>)}
                <option value="manual">{t("missions.settings.modelCustom")}</option>
              </select>
            </Field>}
            {manualProgram && <Field label={t(programPaths.length ? "missions.settings.customProgram" : "missions.settings.program")} span>
              <input ref={programInput} value={binding.program} disabled={busy} spellCheck={false} onChange={e=>{
                setManualProgramId(binding.id);
                setBinding({...binding,program:e.target.value});
              }} aria-invalid={installation==="not_found" || undefined}
                aria-describedby={installation==="not_found" ? noticeId : undefined}/>
            </Field>}
            <Field label={t("missions.settings.provider")}>
              {providers ? <select aria-label={t("missions.settings.provider")} value={binding.provider_id}
                disabled={busy || (providers.length === 1 && providers.includes(binding.provider_id))}
                onChange={event => changeProvider(event.target.value)}>
                {!providers.includes(binding.provider_id) && <option disabled value={binding.provider_id}>{binding.provider_id}</option>}
                {providers.map(provider => <option key={provider} value={provider}>{providerName(provider)}</option>)}
              </select> : <input value={binding.provider_id} disabled={busy} onChange={event => changeProvider(event.target.value)}/>}
            </Field>
            </>}
            {(!retryMode || savedBinding?.enabled) && <>
            <Field label={t("missions.settings.model")}>
              {catalogIds.length>0 ? <select aria-label={t("missions.settings.model")} value={modelSelectValue} disabled={busy}
                onChange={event => {
                  const manual = event.target.value === CUSTOM_MODEL_OPTION;
                  setModelManual(manual);
                  changeModel(manual ? "" : event.target.value);
                }}>
                <option value="">{t("missions.settings.selectModel")}</option>
                {modelFieldChoices.map(id=><option key={id} value={id}>{id}</option>)}
                <option value={CUSTOM_MODEL_OPTION}>{t("missions.settings.modelCustom")}</option>
              </select> : null}
              {manualModel ? <input aria-label={t("missions.settings.modelCustomInput")} value={binding.model_id} disabled={busy} autoComplete="off" spellCheck={false} onChange={e=>changeModel(e.target.value)}/> : null}
            </Field>
            {effortOptions.length>0 || retryMode ? <Field label={t("missions.settings.effort")}>
              <select ref={retryEffort} aria-label={t("missions.settings.effort")} aria-describedby={changeHint}
                value={binding.effort??""} disabled={busy || !effortOptions.length} onChange={e=>setBinding({...binding,effort:e.target.value||null})}>
                <option value="">{t(effortOptions.length ? "missions.settings.effortDefault" : "missions.teamPicker.defaultOnly")}</option>
                {effortOptions.map(effort=><option key={effort} value={effort}>{effort}</option>)}
              </select>
            </Field>:null}
            </>}
            {!retryMode && <>
            <Field label={t("missions.settings.auth")}>
              <select aria-label={t("missions.settings.auth")} value={binding.auth_route} disabled={busy || (authRoutes.length===1 && authRoutes.includes(binding.auth_route))} onChange={e=>setBinding({...binding,auth_route:e.target.value as Binding["auth_route"],...((binding.runtime==="codex"&&e.target.value!=="api_key")||binding.runtime==="claude"?{credential_ref:null,endpoint_ref:null}:{})})}>
                {!authRoutes.includes(binding.auth_route) && <option disabled value={binding.auth_route}>{t(`missions.settings.auth.${binding.auth_route}`)}</option>}
                {authRoutes.map(route=><option key={route} value={route}>{t(`missions.settings.auth.${route}`)}</option>)}
              </select>
            </Field>
            <Field label={t("missions.settings.estimatedCost")} hint={t("missions.settings.estimatedCostNote")} span short>
              <input inputMode="decimal" value={estimatedCost} disabled={busy} onChange={e=>setEstimatedCost(e.target.value)}/>
            </Field>
            {acceptsRefs || binding.credential_ref || binding.endpoint_ref ? <>
              {canRegisterKey(binding) && <ConnectionKey key={binding.id} binding={binding} busy={busy} change={setBinding} run={perform}/>}
              <Field label={t("missions.settings.credentialRef")} span>
                <input autoComplete="off" spellCheck={false} value={binding.credential_ref??""} disabled={busy} onChange={e=>setBinding({...binding,credential_ref:e.target.value.trim()||null})}/>
              </Field>
              <Field label={t("missions.settings.endpointRef")} span>
                <input autoComplete="off" spellCheck={false} value={binding.endpoint_ref??""} disabled={busy} onChange={e=>setBinding({...binding,endpoint_ref:e.target.value.trim()||null})}/>
              </Field>
              <p className="mission-field-note">{t(!acceptsRefs?"missions.settings.noConnectionRefs":canRegisterKey(binding)?"missions.connectionKey.refs":binding.runtime==="codex"?"missions.settings.codexApiHint":binding.runtime==="claude"?"missions.settings.claudeAuthHint":"missions.settings.connectionHint")}</p>
            </>:<p className="mission-field-note">{minimax ? t("missions.settings.claudeMinimaxTeamHint") : binding.runtime==="gemini"
              ? t("missions.quickSetup.login.gemini",{command:"gemini"})
              : t(binding.runtime==="codex"?"missions.settings.codexLoginHint":"missions.settings.authHint")}</p>}
            </>}
          </div>
          <div className="mission-settings-actions">
            {retryMode ? <>
              {focusEffort && binding.effort && savedBinding?.enabled && <button type="button" className="link"
                data-testid="retry-default-effort" disabled={busy} onClick={()=>{
                  if (!retryCurrent(useMissionStore.getState())) return;
                  setBinding({...binding,effort:null});
                  setNotice(null);
                  setError(null);
                  retryEffort.current?.focus();
                }}>{t("missions.settings.retryDefaultEffort")}</button>}
              {((bindingDirty && canPrepareAndReview) || checkAndReview) && <button type="button" className="primary" data-testid="prepare-and-review-retry"
                aria-describedby={changeHint ?? (repairsResources ? resourceRepairId : undefined)}
                disabled={checkAndReview ? busy : prepareDisabled} onClick={()=>void prepareRetry(true)}>
                {t("missions.settings.prepareAndReview")}
              </button>}
              {bindingDirty && <button type="button" className={canPrepareAndReview ? "link" : "primary"} data-testid="prepare-retry-model"
                aria-describedby={changeHint ?? (repairsResources ? resourceRepairId : undefined)}
                disabled={prepareDisabled} onClick={()=>void prepareRetry(false)}>
                {t("missions.settings.retryPrepare")}
              </button>}
              {bindingDirty && savedBinding && <button type="button" disabled={busy} onClick={()=>{
                setBinding(savedBinding);
                setModelManual(false);
                setNotice(null);
                setError(null);
              }}>{t("missions.common.cancel")}</button>}
            </> : <button type="button" className="primary" disabled={busy} aria-describedby={repairsResources ? resourceRepairId : undefined}
              onClick={()=>void saveBinding()}>{t("missions.settings.saveModel")}</button>}
            {/* 처음 열었던 연결 대신 다른 저장 모델을 골라도 원래 할 일로 돌아갈 수 있다. */}
            {recovery && recovery.client===client && savedBinding?.enabled && !bindingDirty && !retryBlocked && !checkAndReview && !probeFailed && !repairsResources && !needsRecheck &&
              <ReturnToTask missionId={recovery.missionId} taskId={recovery.taskId} busy={busy} candidates={[savedBinding]}
                retryGuard={recovery.retryGuard} needsCheck={!canReturnWithModel}
                openPicker={retryMode ? currentAttempt : !!recovery.reviewOnReturn &&
                  (recovery.bindingId===null || savedBinding.id===recovery.bindingId)}/>}
            {(!retryMode || (!bindingDirty && savedBinding?.enabled)) &&
              <button type="button" className={checkAndReview ? "link" : undefined}
                disabled={busy||binding.revision==="0"||bindingDirty} onClick={()=>void probe()}>{t("missions.settings.probeNow")}</button>}
            {retryMode && !bindingDirty && <button type="button" className="link" disabled={busy} onClick={()=>{
              setBinding(savedBinding ?? newBinding());
              setModelManual(false);
              setRecovery(current=>current && {...current,editShared:true});
              setNotice(null);
              setError(null);
            }}>{t(savedBinding ? "missions.settings.retryAdvanced" : "missions.settings.newModel")}</button>}
            {!retryMode && savedBinding && bindingDirty && (!sameTarget(savedBinding,binding) || savedBinding.effort!==binding.effort) &&
              <span className="mission-settings-actions-note" role="status">{t("missions.settings.sharedChange")}</span>}
            {bindingDirty && !retryMode?<span className="mission-settings-actions-note">{t("missions.settings.probeSaveFirst")}</span>:null}
          </div>
          {!bindingDirty && !needsRecheck && (binding.runtime_version||savedBinding)?<div className="mission-settings-meta">
            {binding.runtime_version?<p>{t("missions.settings.version",{version:binding.runtime_version})}</p>:null}
            {savedBinding?<TrustChip binding={savedBinding}/>:null}
            {savedBinding && consentMissing?<div className="mission-settings-reconsent" role="status" data-testid="mission-binding-consent">
              <p>{t("missions.settings.experimentalConsent",{model:savedBinding.model_id,version:savedBinding.runtime_version ?? ""})}</p>
              <p className="mission-quick-setup-experimental-risk">{t("missions.quickSetup.experimental.risk",{version:savedBinding.runtime_version ?? ""})}</p>
              <button type="button" disabled={busy||bindingDirty} onClick={()=>void recordExperimentalConsent()} data-testid="mission-binding-consent-agree">{t("missions.settings.experimentalAgree")}</button>
            </div>:null}
          </div>:null}
          </>}
        </div>
      </details>
    </section>
  </>;
  const teamEffort=(item:typeof assignments[number], shared=false)=>{
    const mixed=shared && mixedEfforts;
    if (!item.levels.length && !item.invalid && !mixed) return null;
    const name=shared ? item.label : roleLabel(t,item.role);
    const label=t(mixed ? "missions.teamPicker.applyEffort" : "missions.teamPicker.effort");
    const invalid=shared ? !!invalidEffort : item.invalid;
    return <Field label={label}>
      <select aria-label={name+" · "+label} disabled={busy} data-team-effort={shared ? "all" : item.role}
        value={mixed ? "__mixed__" : item.effort} aria-invalid={invalid || undefined}
        aria-describedby={invalid ? effortErrorId : undefined}
        onChange={event=>{
          const value=event.target.value;
          const next={...pickEfforts};
          for (const target of shared ? assignments : [item]) {
            if (value===target.stored) delete next[target.role];
            else next[target.role]=value;
          }
          editTeam({pickEfforts:next});
        }}>
        {mixed && <option value="__mixed__" disabled>{t("missions.teamPicker.mixedEffort")}</option>}
        <option value="">{t("missions.settings.effortDefault")}</option>
        {item.levels.map(level=><option key={level} value={level}>{level}</option>)}
        {item.invalid && !mixed && <option value={item.effort} disabled>{item.effort}</option>}
      </select>
    </Field>;
  };
  const connectionHelp = groups.flatMap(group => {
    if (!group.hintKey) return [];
    const selected = assignments.some(({ choice, source }) => {
      const provider = choice?.provider ?? source?.provider_id;
      const runtime = choice?.runtime ?? source?.runtime;
      return runtime && group.key === runtime + ":" + provider;
    });
    return [{ selected, note: <p key={group.key} className="mission-field-note"
      data-testid={`team-hint-${group.key}`}>{group.blocked && canRegisterKey({runtime:"opencode"}) ? <>
        {t("missions.connectionKey.teamHint")}{" "}
        <button type="button" className="link" disabled={busy} onClick={()=>openCodeSetup(detectedRuntimes.opencode!.program)}>{t("missions.connectionKey.open")}</button>
      </> : t(group.hintKey)}</p> }];
  });
  const teamSettings=<>
    <section className="mission-settings-card" data-setting-id="missionTeams">
      <header className="mission-settings-card-head">
        <h3>{t("missions.settings.teams")}</h3>
        <p>{t("settings.item.missionTeams.description")}</p>
      </header>
      <div className="mission-settings-model-row">
        <Field label={t("missions.settings.allRoles")} hint={t("missions.settings.allRolesHint")}>
          <select aria-label={t("missions.settings.allRoles")} value={sameModelForAll} disabled={busy}
            onChange={e=>editTeam({team:e.target.value?Object.fromEntries(roles.map(role=>[role,e.target.value])):{},pickEfforts:{}})}>
            {renderTeamOptions(sameModelForAll ? assignments[0] : undefined,mixedRoles)}
          </select>
        </Field>
        {sameModelForAll && teamEffort(assignments[0],true)}
      </div>
      <Field label={t("missions.settings.teamName")} span short
        hint={justSaved ? t("missions.start.team", { team: justSaved.label })
          : suggestedName && !teamName.trim() ? t("missions.teamPicker.autoName", { name: suggestedName }) : undefined}>
        <input value={teamName} disabled={busy} placeholder={justSaved?.label ?? suggestedName}
          onChange={e=>editTeam({teamName:e.target.value})}/>
      </Field>
      <details className="mission-settings-advanced mission-team-roles" open={initiallyMixed}>
        <summary ref={rolesSummary}>{t("missions.settings.rolesTitle")}
          {(mixedRoles || mixedEfforts) && <span className="mission-team-role-summary">
            {assignments.map(item=><span key={item.role}>
              {roleLabel(t,item.role)} · {mixedRoles && (item.label || t("missions.settings.selectModel"))}
              {item.value && (!mixedRoles || item.effort) && <b>{item.effort || t("missions.settings.effortDefault")}</b>}
            </span>)}
          </span>}
        </summary>
        <div className="mission-settings-advanced-body">
          {assignments.map(item=><div className="mission-settings-model-row" key={item.role}>
            <Field label={roleLabel(t,item.role)}>
              <select aria-label={roleLabel(t,item.role)} value={item.value} disabled={busy}
                data-team-model={item.role} aria-describedby={teamIssue?.roles.includes(item.role) ? errorId : undefined}
                onChange={e=>editTeam({team:{...team,[item.role]:e.target.value}})}>
                {renderTeamOptions(item)}
              </select>
            </Field>
            {teamEffort(item)}
          </div>)}
          <p className="mission-field-note">{t("missions.settings.rolesNote")}</p>
        </div>
      </details>
      {connectionHelp.filter(item => item.selected).map(item => item.note)}
      {connectionHelp.some(item => !item.selected) && <details className="mission-settings-advanced">
        <summary>{t("missions.settings.otherConnections")}</summary>
        {connectionHelp.filter(item => !item.selected).map(item => item.note)}
      </details>}
      {invalidEffort && <div className="mission-settings-actions">
        <p id={effortErrorId} role="alert" className="mission-area-error">
          {invalidEfforts.length===1 ? t("missions.teamPicker.effortUnavailable", {
            model:roleLabel(t,invalidEffort.role)+" · "+invalidEffort.label, effort:invalidEffort.effort,
          }) : t("missions.teamPicker.effortsUnavailable",{
            roles:invalidEfforts.map(item=>roleLabel(t,item.role)+" ("+item.effort+")").join(", "),
          })}
        </p>
        <button type="button" className="mission-effort-repair" disabled={busy} aria-describedby={effortErrorId}
          onClick={resetInvalidEfforts}>{t("missions.teamPicker.resetUnavailable",{count:invalidEfforts.length})}</button>
      </div>}
      {teamConsentNeeded?<div className="mission-settings-consent" data-testid="team-experimental">
        <label className="mission-settings-consent-toggle">
          <input type="checkbox" checked={teamConsent} disabled={busy} data-testid="team-experimental-consent"
            onChange={e=>setConsentedTeam(e.target.checked ? consentKey : null)}/>
          {t("missions.quickSetup.experimental.use")}
        </label>
        <p className="mission-quick-setup-experimental-risk">{t("missions.settings.teamExperimentalRisk",{
          models:consentChoices.map(item=>item.label+(item.effort ? " · Effort "+item.effort : "")).join(", "),
        })}</p>
      </div>:null}
      {!teamConsentNeeded && assignments.some(item=>item.priorConsent) &&
        <small className="muted">{t("missions.teamPicker.reusingExperimental")}</small>}
      <div className="mission-settings-actions">
        {justSaved
          ? <button type="button" key="open" className="primary" data-testid="start-with-saved-team"
              disabled={busy || checkingTeam || !entry.enabled || profileDirty}
              title={entry.reasonKey ? t(entry.reasonKey) : profileDirty ? t("profile.closeUnsaved") : justSaved.label}
              onClick={()=>requestNewMission(undefined, justSaved.id, "select")}>
              {t(composerOpen ? "missions.teamPicker.applyToDraft" : "missions.teamPicker.startWithTeam")} →
            </button>
          : <button type="button" key="save" className="primary" disabled={busy || !!invalidEffort || (teamConsentNeeded && !teamConsent)} onClick={()=>void saveTeam()}>{t("missions.settings.saveTeam")}</button>}
        {setupOrigin && recoveryTeam &&
          <ReturnToTask missionId={setupOrigin.missionId} taskId={setupOrigin.taskId} retryGuard={setupOrigin.retryGuard} busy={busy}
            candidates={bindings.filter(item=>recoveryTeam.policy.allowed_binding_ids.includes(item.id) && !failedInstallation(item))}/>}
        {teamDraft && <>
          <span role="status" className="mission-settings-actions-note">{t("automation.ver.stage.editing")}</span>
          <button type="button" disabled={busy} onClick={()=>{
            draftStore.setState(null,true);
            if (teamIssue) setError(null);
            setConsentedTeam(null);
            session.pending=null;
          }}>{t("automation.ver.reset")}</button>
        </>}
        {teamConsentNeeded && !teamConsent?<span className="mission-settings-actions-note">{t("missions.settings.teamConsentRequired")}</span>:null}
      </div>
      <div className="mission-settings-block">
        <h4>{t("missions.settings.savedTeams")}</h4>
        {templateStatus==="failed" && <div role="alert" data-testid="settings-team-load-error">
          {t("missions.create.teamLoadError")}{" "}
          <button type="button" disabled={busy} onClick={()=>setTemplateRequest(value=>value+1)}>{t("missions.error.action.retry")}</button>
        </div>}
        {templates.length===0 ? (templateStatus==="failed" ? null :
          <p className="muted">{t(templateStatus==="loading"?"missions.create.teamLoading":"missions.settings.teamsEmpty")}</p>)
          :<ul className="mission-settings-list">{templates.map(template=><li key={template.id}>
            <strong>{template.label}</strong>
            <ul className="mission-settings-roles">{template.role_bindings.map(role=><li key={role.role}>
              <span className="mission-settings-role">{roleLabel(t,role.role)}</span>{" · "}{bindingsById.has(role.primary_binding_id)
                ? connectionLabel(bindingsById.get(role.primary_binding_id)!) : role.primary_binding_id}
            </li>)}</ul>
          </li>)}</ul>}
      </div>
    </section>

    <section className="mission-settings-card" data-setting-id="missionVerification">
      <header className="mission-settings-card-head">
        <h3>{t("missions.settings.verification")}</h3>
        <p>{t("settings.item.missionVerification.description")}</p>
      </header>
      <div className="mission-settings-block">
        <h4>{t("missions.settings.repoSection")}</h4>
        <div className="mission-field-row">
          <Field label={t("missions.create.repo")}>
            {/* 경로를 넣고 Enter만 눌러도 확인한다 — 예전에는 아무 일도 없어 옆 단추를 따로 눌러야 했다. 조합 중 Enter(WebKit은 확정 뒤에도 229)는 한글 확정이다. */}
            <input value={repositoryPath} disabled={busy} onChange={e=>{editCommand({repositoryPath:e.target.value});setRepository(null);setCommands(null);}}
              onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229&&repositoryPath.trim())void inspect();}}/>
          </Field>
          <button type="button" disabled={busy||!repositoryPath.trim()} onClick={()=>void inspect()}>{t("missions.create.inspect")}</button>
        </div>
        {repository
          ?<p className="mission-settings-repo"><code>{repository.canonical_path}</code> · {repository.head_oid.slice(0,12)}</p>
          :<p className="mission-field-note">{t("missions.settings.repoFirst")}</p>}
      </div>
      <div className="mission-settings-block">
        <h4>{t("missions.settings.commandSection")}</h4>
        <div className="mission-field-grid">
          <Field label={t("missions.settings.commandTitle")}>
            <input required {...commandError("commandTitle")} value={commandTitle} disabled={busy} onChange={e=>editCommand({commandTitle:e.target.value})}/>
          </Field>
          <Field label={t("missions.settings.commandProgram")}>
            <input required {...commandError("program")} placeholder="npm" value={program} disabled={busy} onChange={e=>editCommand({program:e.target.value})}/>
          </Field>
          <Field label={t("missions.settings.commandArgs")} span>
            <input {...commandError("args")} placeholder="test -- --run" spellCheck={false} value={args} disabled={busy} onChange={e=>editCommand({args:e.target.value})}/>
          </Field>
          <Field label={t("missions.settings.commandCwd")} span short>
            <input value={cwd} disabled={busy} onChange={e=>editCommand({cwd:e.target.value})}/>
          </Field>
        </div>
      </div>
      <div className="mission-settings-actions">
        <button type="button" className="primary" disabled={busy||!repository} onClick={()=>void saveCommand()}>{t("missions.settings.saveCommand")}</button>
      </div>
      {repository && commands?<div className="mission-settings-block">
        <h4>{t("missions.settings.savedCommands")}</h4>
        {commands.length===0?<p className="muted">{t("missions.settings.commandsEmpty")}</p>
          :<ul className="mission-settings-list">{commandRows}</ul>}
      </div>:null}
    </section>
  </>;
  return <div className="mission-settings">
    <h2>{t("settings.missions")}</h2>
    {!retryOrigin && setup}
    {modelSettings}
    {retryOrigin ? <details className="mission-settings-more" data-testid="retry-other-settings"
      onToggle={event=>{if (event.currentTarget.open) setMoreSettings(true);}}>
      <summary>{t("missions.settings.retryMore")}</summary>
      <div className="mission-settings">{setup}{teamSettings}</div>
    </details> : teamSettings}
  </div>;
}
