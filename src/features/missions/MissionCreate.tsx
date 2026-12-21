/**
 * MissionCreate(05-ui §3): `+` 메뉴 `새 AI 작업` 대화상자.
 *
 * 목표 아래에서 계획 적용 방식을 고른다. 저장소는 연 자리(보고 있는 터미널)의
 * 경로로 채워 곧바로 확인하고, 입력을 고친 뒤 벗어나면 다시 확인한다. 팀은 첫
 * 템플릿을 고르고, 팀이 없거나 역할 연결이 모자라면 빠른 설정(QuickSetup)을 붙인다.
 * 리뷰 포함/생략(계약 B)은 실행 설정에 둔다 — 생략이면 독립 리뷰를 끄고 reviewer를
 * 역할 연결·허용 역할에서 빼며, 필수 역할도 lead·builder로 준다(리뷰 포함이면 +reviewer).
 * integrator는 데몬과 같이 선택 역할이다 — 팀에 있으면 기능만 검사하고, 없으면 통합 충돌 때
 * 쓸 수 있는 방법이 줄어든다는 정보 한 줄을 팀 영역에 보인다.
 * 완료 조건(요구사항 + 검증 명령 ID + human check)과 실행 설정(병렬도/시도/
 * 시간(분)/비용/네트워크)은 접어 둔다 — 완료 조건을 비우면 확정 때
 * 사용자가 목표 달성을 확인하는 조건 하나를 만들어 보낸다(데몬은 1개 이상 요구).
 * 이 OS에서 검증 명령을 실행할 수 없으면(verification_supported=false) 검증 선택을 막고
 * 사용자 확인을 기본으로 둔다. 보존 안내와 사용법은 맨 아래.
 *
 * 흐름: goal artifact upload → mission.create → 작업 탭 열기 → 탭에서 start.
 * 패널을 닫았다가 다시 열 때는 입력과 시작 재시도 대상을 앱 세션의 초안에서 복원하고,
 * 작업 탭으로 넘기거나 시작을 마치면 그 초안은 지운다.
 * 탭 상한일 때는 아래의 대화상자 내 start/재시도 흐름을 유지한다.
 * create 성공/start 실패는 오류와 함께 주 버튼을 `다시 시작`(같은 mission, 새 request_id)으로
 * 바꿔 새 작업이 또 생기지 않게 한다. 시작 응답이 불확실하면 원래 request_id를 쓴다.
 * 시작 실패가 base_changed(또는 repository_changed)면
 * `현재 HEAD로 다시 만들기`는 새 초안의 생성 응답을 받은 뒤 기존 초안을
 * 가능하면 취소하고 새 작업을 시작한다. 제출 중 버튼 disabled.
 *
 * 후속 작업(계약 E, followUpOf): 이전 작업이 확정 완료면 그 확정 결과 commit을 base로
 * 보이고(`expected_base_oid`) `follow_up_of`를 보낸다 — 저장소 HEAD·커밋하지 않은 변경
 * 경고는 보이지 않는다. 확정되지 않았으면 현재 HEAD에서 시작한다고 알린다.
 *
 * 커밋하지 않은 변경은 일반 생성에서 기본 포함하고 재시도에서 저장소를 바꾸면 다시 선택한다.
 * 경고 안의 확인란이 켜져 있으면 `include_uncommitted: true`를
 * 보내 그 변경을 비공개 base 스냅샷(데몬이 만드는 `refs/iyagi/missions/<id>/inputs/base`)으로
 * 포함해 시작한다 — 사용자의 작업 디렉터리·index·HEAD·브랜치는 그대로 두고 커밋·스테이지·
 * stash 하지 않는다(추적되지 않는 파일도 포함, .gitignore 대상은 제외). 확인란을 끄면
 * 예전처럼 `missions.create.repoDirty`로 막는다. `include_uncommitted`는 후속 작업일 때는
 * 절대 보내지 않는다(데몬이 `follow_up_snapshot`으로 거절).
 *
 * Lead/Builder(/리뷰 포함이면 Reviewer) binding이 없으면 설정 링크 + 설명 + 빠른 설정만 제공한다 —
 * 임의 모델 대체 금지(05 §3). 오류는 missionError 문장(MissionErrorNotice)으로 보인다.
 */

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Binding } from "../../generated/Binding";
import type { Mission } from "../../generated/Mission";
import type { RepositoryInspectResult } from "../../generated/RepositoryInspectResult";
import type { VerificationCommand } from "../../generated/VerificationCommand";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import { useMissionGroups } from "./groupStorage";
import { MissionGroupPicker } from "./MissionGroups";
import { OutlineEditor } from "./OutlineEditor";
import { goalWithSteps, isEmptyStep, outlineRequirements, type OutlineProposal, type OutlineStep } from "./outline";
import { MissionGuide } from "./MissionGuide";
import { MissionFallbacks, keepsTemplateModels } from "./MissionFallbacks";
import { QuickSetup, type PrepareRoles } from "./QuickSetup";
import { canAssignRole, installationCheckFailed, sameBindingSelection, validResourcePolicy } from "./bindingSupport";
import {
  dollarsToMicros,
  missionRoleBindings,
  missionPolicy,
  policyWithReviewMode,
  checkTeamRoles,
  REVIEWED_TEAM_ROLES,
  teamRequiresReview,
  RUN_TIME_LIMIT_CEILING_MS,
} from "./configuration";
import {
  MissionErrorNotice,
  missionError,
  withSupportedActions,
  type MissionErrorAction,
  type MissionTranslate,
  type MissionUiError,
} from "./errors";
import { useI18n } from "../../i18n";
import { MAX_MISSION_TABS, useWorkbenchStore } from "../../store/workbenchStore";
import { openMissionTabAndSync, useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";
import { getMissionClient } from "./clientAccess";
import { readGoalText } from "./followUp";
import { missionReadGuard, observeMissionConnection } from "./missionConnection";
import { microsToDollars } from "./costs";
import { isTauri } from "../bridge/ipc";
import { MISSION_TEXT_MAX_BYTES, uploadTextArtifact } from "./artifactUpload";
import { distinctBindingNames, primaryCliNames, roleLabel, runtimeNames } from "./labels";
import { newRequestId } from "./viewUtils";
import {
  hasUnsavedDraftInput,
  missionDraftKey,
  nextMissionCreateDraftOwner,
  useMissionCreateDraftStore,
  type CreatedMissionDraft,
  type MissionCreateDraft,
  type OutlineUndo,
  type RequirementDraft,
} from "./createDraft";
import "./createFlow.css";

let requirementKeySeed = 1;

const MINUTE_MS = 60_000;
const DEFAULT_TIME_LIMIT_MS = 60 * MINUTE_MS;
/** 실행 시간 제한(분)의 상한 — 데몬 policy ceiling(defaults.json)을 넘는 값은 생성이 거부된다. */
const MAX_TIME_LIMIT_MINUTES = Math.max(1, Math.floor(RUN_TIME_LIMIT_CEILING_MS / MINUTE_MS));
/** 숫자 입력에서 지수 표기·부호·소수점을 만드는 키. */
const NON_INTEGER_KEYS = new Set(["e", "E", "+", "-", ".", ","]);
/** 목표 바이트 표시를 켜는 비율 — 한도에 가까워졌을 때만 보인다. */
const GOAL_BYTES_WARNING_RATIO = 0.9;
/** mission.create의 MissionLimits.max_requirement_text_bytes (UTF-8). */
const MAX_REQUIREMENT_BYTES = 2048;
const MAX_REQUIREMENTS = 32;
/** 커밋하지 않은 변경 경고에 나열하는 경로 수. */
const DIRTY_PATHS_SHOWN = 20;
/** 시작 실패가 이 사유면 같은 작업을 다시 시작해도 소용없다 — 현재 저장소 상태로 새로 만든다. */
const RECREATE_REASONS: ReadonlySet<string> = new Set(["base_changed", "repository_changed"]);

function invalidRepository(error: MissionUiError | null): boolean {
  return error?.reasonCode === "not_a_repository" || error?.reasonCode === "repository_changed";
}
/** 대화상자가 수행할 수 있는 오류 행동(다시 시도는 주 버튼·확인 버튼이 맡는다). */
const DIALOG_ACTIONS: readonly MissionErrorAction[] = ["open_settings", "change_model"];

/** 분 입력 문자열을 1..상한 정수로 — 숫자만으로 된 값이 아니거나 1 미만이면 null. */
function clampMinutes(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const minutes = Number(trimmed);
  if (!Number.isFinite(minutes) || minutes < 1) return null;
  return Math.min(MAX_TIME_LIMIT_MINUTES, minutes);
}

/** 비운 상한은 null, 금액 형식이 잘못된 경우는 undefined. */
function parseCostCap(text: string): string | null | undefined {
  try { return dollarsToMicros(text); } catch { return undefined; }
}

/** 기본 완료 조건에 싣는 목표 첫 줄의 최대 글자 수. */
const DEFAULT_REQUIREMENT_GOAL_CHARS = 200;

/** 목표의 첫 줄을 글자(code point) 단위로 자른다. */
function goalHeadline(goal: string, limit: number): string {
  const line = (goal.trim().split(/[\r\n\u2028\u2029]/, 1)[0] ?? "").trim();
  return Array.from(line).slice(0, limit).join("");
}

/** 대화상자가 직접 판단한 입력 오류 — 번역된 문장 그대로 보인다(RPC 오류와 구분). */
class CreateInputError extends Error {}

function inputError(message: string): MissionUiError {
  return { code: null, reasonCode: null, message, detail: null, action: null };
}

function describeError(t: MissionTranslate, cause: unknown): MissionUiError {
  return cause instanceof CreateInputError ? inputError(cause.message) : missionError(t, cause);
}

/** 후속 작업의 시작점(계약 E). */
type FollowUpBase =
  | { kind: "none" }
  | { kind: "loading" }
  | { kind: "base"; missionId: string; repositoryId: string; repositoryPath: string; commitOid: string }
  | { kind: "fallback" };

function sameRepository(base: Extract<FollowUpBase, { kind: "base" }>, info: Pick<RepositoryInspectResult, "repository_id" | "canonical_path">): boolean {
  return info.repository_id === base.repositoryId || info.canonical_path === base.repositoryPath;
}

function reviewChecks(allowed: ReadonlySet<string>, info: RepositoryInspectResult, commands: VerificationCommand[], team: TeamTemplate | null) {
  const available = new Set(info.verification_supported === false ? [] : commands.map(command => command.id));
  const missing = [...allowed].filter(id => !available.has(id)).sort();
  return { missing, key: JSON.stringify([info.repository_id, team?.id, team?.revision, missing]) };
}

// 실패한 작업은 새 초안으로만 시작한다. 실행 기록과 요청 ID는 가져오지 않는다.
function retryDraft(mission: Mission, goal: string): MissionCreateDraft {
  const policy = mission.policy;
  const timeLimitMs = Number(policy.run_time_limit_ms);
  return {
    repositoryPath: mission.repository_path,
    locationOpen: false,
    includeUncommitted: !!mission.base_snapshot,
    goal,
    templateId: `retry-${mission.id}`,
    reviewChoice: policy.require_independent_review,
    requirements: mission.requirements.map(item => ({
      key: requirementKeySeed++, text: item.text, human: item.human_check,
      verificationId: item.verification_ids.join(","),
    })),
    maxParallel: policy.max_parallel_runs,
    maxAttempts: policy.max_attempts_per_task,
    timeLimitMs,
    timeLimitText: String(timeLimitMs / MINUTE_MS),
    costCap: policy.max_cost_usd_micros === null ? "" : microsToDollars(BigInt(policy.max_cost_usd_micros)),
    unknownCost: policy.unknown_cost,
    allowNetwork: policy.allow_network,
    autoPlan: policy.allow_automatic_plan_apply,
    fullAccess: policy.full_access === true,
    createdMission: null,
  };
}

export interface MissionCreateProps {
  onClose: () => void;
  /** 대화상자를 연 자리의 저장소 경로 — 있으면 입력을 채우고 마운트 때 곧바로 확인한다. */
  initialRepositoryPath?: string | null;
  /** 목표 입력의 초기값(후속 작업 초안·같은 목표로 새 작업). */
  initialGoal?: string | null;
  /** 같은 초안으로 다시 들어온 요청을 구분한다. */
  openRequest?: object;
  initialGroupId?: string;
  initialTemplateId?: string;
  /** 이 작업의 확정 결과 위에서 시작하는 후속 작업(계약 E). */
  followUpOf?: string | null;
  /** 같은 목표로 새 작업을 열 때 초안을 원본별로 분리한다. */
  sameGoalOf?: string | null;
}

export function MissionCreate(props: MissionCreateProps): JSX.Element {
  const { t, language } = useI18n();
  useEffect(observeMissionConnection, []);
  const connectionError = () => inputError(t(getMissionClient() ? "missions.error.stale" : "missions.sync.noClient"));
  const workbenchPage = useWorkbenchStore((state) => state.page);
  const initialRepositoryPath = props.initialRepositoryPath?.trim() ? props.initialRepositoryPath : "";
  const followUpOf = props.followUpOf?.trim() ? props.followUpOf.trim() : null;
  const draftKey = useMemo(
    () => missionDraftKey(initialRepositoryPath, props.initialGoal, followUpOf, props.sameGoalOf),
    [initialRepositoryPath, props.initialGoal, followUpOf, props.sameGoalOf],
  );
  const [draftOwner] = useState(nextMissionCreateDraftOwner);
  const [retrySource] = useState(() => {
    const source = props.sameGoalOf && useMissionStore.getState().missions[props.sameGoalOf];
    return source && source.state === "failed" && source.repository_path === initialRepositoryPath ? source : null;
  });
  const [restoredDraft] = useState(() => useMissionCreateDraftStore.getState().claim(draftKey, draftOwner)
    ?? (retrySource ? retryDraft(retrySource, props.initialGoal ?? "") : null));
  const groupStore = useMissionGroups();
  const [groupId, setGroupId] = useState(props.initialGroupId ?? restoredDraft?.groupId ?? "");
  useLayoutEffect(() => {
    // 같은 그룹에서 다시 열어도 그 사이에 바꾼 선택보다 이번 요청을 우선한다.
    // 그룹 미지정은 기존 선택 유지, 빈 문자열은 저장소별 자동 분류다.
    if (props.initialGroupId !== undefined) setGroupId(props.initialGroupId);
  }, [props.openRequest, props.initialGroupId]);
  const activeGroup = groupStore.groups.some(group => group.id === groupId) ? groupId : "";
  const [repositoryPath, setRepositoryPath] = useState(restoredDraft?.repositoryPath ?? initialRepositoryPath);
  const [repository, setRepository] = useState<RepositoryInspectResult | null>(null);
  const [humanDefaultsRepositoryId, setHumanDefaultsRepositoryId] = useState(restoredDraft?.humanDefaultsRepositoryId);
  const [locationOpen, setLocationOpen] = useState(restoredDraft?.locationOpen ?? !initialRepositoryPath);
  const repositoryInput = useRef<HTMLInputElement>(null);
  const inspectButton = useRef<HTMLButtonElement>(null);
  const repositoryErrorId = useId();
  const [repositoryError, setRepositoryError] = useState<MissionUiError | null>(null);
  const baseChanged = repositoryError?.reasonCode === "base_changed";
  const [commands, setCommands] = useState<VerificationCommand[]>([]);
  const [checkingRepository, setCheckingRepository] = useState(false);
  /** 저장소가 더러울 때만 쓰는 선택 — 기본은 켜짐(비공개 base 스냅샷으로 포함해 시작). */
  const [includeUncommitted, setIncludeUncommitted] = useState(restoredDraft?.includeUncommitted ?? !props.sameGoalOf);
  const includeUncommittedId = useId();
  /** 마지막 확인 뒤 경로를 고쳤는가 — 입력을 벗어날 때 자동 확인할지 정한다. */
  const pathEdited = useRef(false);
  /** 화면에 반영할 확인 결과 번호 — 더 새 확인이나 경로 수정이 옛 결과를 버린다. */
  const inspectSeq = useRef(0);
  /** 확인(버튼·자동) 번호 — 진행 표시와 오류는 마지막 확인의 것만 남긴다. */
  const checkSeq = useRef(0);
  const [goal, setGoalText] = useState(() =>
    restoredDraft?.awaitingOriginalGoal ? props.initialGoal ?? "" : restoredDraft?.goal ?? props.initialGoal ?? "");
  const [awaitingOriginalGoal, setAwaitingOriginalGoal] = useState(() =>
    !!props.sameGoalOf && !props.initialGoal && !goal && (restoredDraft?.awaitingOriginalGoal ?? true));
  const [goalRead, setGoalRead] = useState<"idle" | "loading" | "failed">(awaitingOriginalGoal ? "failed" : "idle");
  const goalRequest = useRef(0);
  const setGoal = (value: string) => {
    goalRequest.current++;
    setAwaitingOriginalGoal(false);
    setGoalRead("idle");
    setGoalText(value);
  };
  const [steps, setSteps] = useState<OutlineStep[]>(restoredDraft?.steps ?? []);
  const [instruction, setInstruction] = useState(restoredDraft?.instruction ?? "");
  const [outlineTemplateName, setOutlineTemplateName] = useState(restoredDraft?.outlineTemplateName ?? "");
  const [proposal, setProposal] = useState<OutlineProposal | null>(restoredDraft?.proposal ?? null);
  const [undo, setUndo] = useState<OutlineUndo | null>(restoredDraft?.undo ?? null);
  const [drafting, setDrafting] = useState(false);
  const executionGoal = useMemo(() => goalWithSteps(goal, steps, language), [goal, steps, language]);
  const goalInput = useRef<HTMLTextAreaElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const goalErrorId = useId();
  const goalReadId = useId();
  const goalLabelId = useId();
  const goalBytesId = useId();
  const goalBytes = useMemo(() => new TextEncoder().encode(executionGoal).byteLength, [executionGoal]);
  const showGoalBytes = goalBytes >= MISSION_TEXT_MAX_BYTES * GOAL_BYTES_WARNING_RATIO;
  const goalProblem = !/[^\s\p{Default_Ignorable_Code_Point}]/u.test(goal) ? "missions.create.goalEmpty"
    : goalBytes > MISSION_TEXT_MAX_BYTES ? "missions.create.goalTooBig" : null;
  const composing = useRef(false);
  const [templates, setTemplates] = useState<TeamTemplate[] | null>(null);
  const [templateRefresh, setTemplateRefresh] = useState(0);
  /** 팀 템플릿 조회 실패(연결 없음 포함). */
  const [templateError, setTemplateError] = useState<MissionUiError | null>(null);
  const [templateId, setTemplateId] = useState<string | null>(restoredDraft?.templateId ?? props.initialTemplateId ?? null);
  const [policyCheckReview, setPolicyCheckReview] = useState<{
    allowed: ReadonlySet<string>; key: string; count: number; exclude: boolean;
  } | null>(null);
  const [teamDraft, setTeamDraft] = useState(restoredDraft?.teamDraft);
  const [primaryOnly, setPrimaryOnly] = useState(restoredDraft?.primaryOnly ?? false);
  const [editorOpen, setEditorOpen] = useState(false);
  const editingRoles = editorOpen || !!teamDraft;
  /** 빠른 설정이 모델 연결을 새로 저장했거나 사용자가 다시 시도할 때 역할 점검을 다시 돌리는 신호. */
  const [bindingRefresh, setBindingRefresh] = useState(0);
  /** 모델 연결 목록 조회 실패 — 역할 점검을 못 해 제출이 막힌 이유를 보이고 다시 시도하게 한다. */
  const [bindingError, setBindingError] = useState<MissionUiError | null>(null);
  /** 역할 점검에 쓰는 저장된 모델 연결(조회 중이면 null). */
  const [configuredBindings, setConfiguredBindings] = useState<Binding[] | null>(null);
  /** 리뷰 포함(true)/생략(false). null이면 고른 팀을 따른다. */
  const [reviewChoice, setReviewChoice] = useState<boolean | null>(restoredDraft?.reviewChoice ?? null);
  const submitReasonId = useId();
  const groupWarningId = useId();
  const focusEmptyStep = useRef<() => void>(null);
  const focusInstruction = useRef<() => void>(null);
  const bindingWarningId = useId();
  const requirementsSection = useRef<HTMLDetailsElement>(null);
  const pendingRequirementFocus = useRef<number | null>(null);
  const verificationErrorId = useId();
  const requirementErrorId = useId();
  const requirementCountId = useId();
  const planGroupName = useId();
  const planHintId = useId();
  const reviewGroupName = useId();
  /** 검토 방식 라디오를 화살표로 옮겼다(포인터를 누르면 풀린다) — WebKit은 이때 :focus-visible을 주지 않는다. */
  const [reviewArrowed, setReviewArrowed] = useState(false);
  // 라디오 밖(대화상자 밖 포함)을 눌러도 풀어, 나중에 초점이 스크립트로 돌아올 때 테두리가 남지 않게 한다.
  useEffect(() => {
    if (!reviewArrowed) return;
    const release = () => setReviewArrowed(false);
    window.addEventListener("pointerdown", release, true);
    return () => window.removeEventListener("pointerdown", release, true);
  }, [reviewArrowed]);
  const [requirements, setRequirements] = useState<RequirementDraft[]>(() => {
    if (!restoredDraft) return [{ key: requirementKeySeed++, text: "", verificationId: "", human: false }];
    for (const requirement of restoredDraft.requirements) requirementKeySeed = Math.max(requirementKeySeed, requirement.key + 1);
    return restoredDraft.requirements;
  });
  const requirementErrorIds = useMemo(() => {
    const encoder = new TextEncoder();
    return requirements.map(item => {
      const text = item.text.trim();
      const invalid = (!text && !!item.verificationId) || encoder.encode(text).length > MAX_REQUIREMENT_BYTES;
      return invalid ? `${requirementErrorId}-${item.key}` : undefined;
    });
  }, [requirements, requirementErrorId]);
  const [maxParallel, setMaxParallel] = useState(restoredDraft?.maxParallel ?? 4);
  // Keep the legacy field for compatible saved drafts and daemon RPCs.
  const maxAttempts = restoredDraft?.maxAttempts ?? 2;
  // 지우고 다시 입력하는 동안에만 최소값 1을 입력칸에 채우지 않는다.
  const [emptyCount, setEmptyCount] = useState<"parallel" | null>(null);
  const [timeLimitMs, setTimeLimitMs] = useState(restoredDraft?.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS);
  // 편집 중 새로고침해도 요약과 제출에 쓰는 마지막 유효한 값으로 복원한다.
  const [timeLimitText, setTimeLimitText] = useState(() => String(timeLimitMs / MINUTE_MS));
  const [costCap, setCostCap] = useState(restoredDraft?.costCap ?? "");
  const cost = parseCostCap(costCap);
  const costInput = useRef<HTMLInputElement>(null);
  const costErrorId = useId();
  const [unknownCost, setUnknownCost] = useState<"block" | "allow_with_notice" | null>(restoredDraft?.unknownCost ?? null);
  const [allowNetwork, setAllowNetwork] = useState(restoredDraft?.allowNetwork ?? false);
  const [accessReset, setAccessReset] = useState(false);
  const [mode, setMode] = useState<"full" | "auto" | "confirm">(() => {
    // A new repository or missing source leaves a retry without a restorable policy.
    if (!restoredDraft) return props.sameGoalOf ? "confirm" : "full";
    return !restoredDraft.autoPlan ? "confirm" : restoredDraft.fullAccess ? "full" : "auto";
  });
  const autoPlan = mode !== "confirm";
  const fullAccess = mode === "full";
  const [creating, setCreating] = useState(false);
  const [savingTeam, setSavingTeam] = useState(false);
  const submitting = creating || savingTeam;
  const createInFlight = useRef(false);
  // 같은 초안에 재진입하면 사이드바의 닫기 콜백만 바뀐다. 다른 초안은 별도 인스턴스다.
  const closeAfterSubmit = useRef(props.onClose);
  useLayoutEffect(() => { closeAfterSubmit.current = props.onClose; }, [props.onClose]);
  const [pendingCreate, setPendingCreate] = useState(restoredDraft?.pendingCreate ?? null);
  /** 제출 중인 일이 이미 만든 작업의 다시 시작인가(버튼 문구). */
  const [restarting, setRestarting] = useState(false);
  const [validationError, setValidationError] = useState<(MissionUiError & { field?: "costCap" | "repository" })
    | { field: "goal" } | { field: "team"; roles: string[]; backupsOnly: boolean } | null>(null);
  const changedTeam = validationError?.field === "team" ? validationError : null;
  const goalError = validationError?.field === "goal" ? goalProblem : null;
  const emptyRetryGoal = !!props.sameGoalOf && goal === "";
  const originalMission = useMissionStore(state =>
    emptyRetryGoal && !props.initialGoal && props.sameGoalOf ? state.missions[props.sameGoalOf] : undefined);
  const loadingGoal = goalRead === "loading";
  const reloadGoal = async (button: HTMLButtonElement) => {
    if (loadingGoal || submitting || composing.current) return;
    if (props.initialGoal) {
      setUndo(null);
      setGoal(props.initialGoal);
      goalInput.current?.focus();
      return;
    }
    if (!originalMission) return;
    const connected = missionReadGuard(getMissionClient());
    const request = ++goalRequest.current;
    setGoalRead("loading");
    const text = await readGoalText(originalMission);
    // 직접 입력한 목표를 다시 비웠더라도 이전 응답을 적용하지 않는다.
    if (request !== goalRequest.current) return;
    if (!button.isConnected || composing.current || goalInput.current?.value !== goal) {
      setGoalRead("idle");
      return;
    }
    if (!text?.trim() || !connected() ||
      useMissionStore.getState().missions[originalMission.id]?.goal_ref.id !== originalMission.goal_ref.id) {
      setGoalRead("failed");
      return;
    }
    setUndo(null);
    setGoal(text);
    if (document.activeElement === button) goalInput.current?.focus();
  };
  const missingRepository = validationError?.field === "repository" ? validationError : null;
  const pathErrorId = missingRepository ? repositoryErrorId
    : invalidRepository(repositoryError) ? `${repositoryErrorId}-inspect` : undefined;
  const costError = validationError?.field === "costCap" ? validationError : null;
  const [startError, setStartError] = useState<MissionUiError | null>(() => {
    if (restoredDraft?.createdMission?.pendingStartId) return inputError(t("missions.create.startUnconfirmed"));
    const reason = restoredDraft?.createdMission?.recreateReason;
    return reason ? missionError(t, { details: { reason_code: reason } }) : null;
  });
  const submitError = useRef<HTMLDivElement>(null);
  const startNotice = useRef<HTMLDivElement>(null);
  const submitActions = useRef<HTMLDivElement>(null);
  const focusInvalidVerification = useRef(false);
  useEffect(() => {
    if (submitting || !focusInvalidVerification.current) return;
    focusInvalidVerification.current = false;
    if (document.activeElement === submitActions.current || document.activeElement === document.body) {
      requirementsSection.current?.querySelector<HTMLSelectElement>('select[aria-invalid="true"]')?.focus();
    }
  }, [submitting, commands]);
  useEffect(() => {
    // 설정에서 돌아와 초점이 비면 터미널로 이동하기 전에 작성 화면의 안내에서 이어간다.
    const { modal, renamingTabId } = useWorkbenchStore.getState();
    if (workbenchPage !== "terminal" || modal || renamingTabId !== null) return;
    // 요청 중 사용자가 다른 곳으로 이동했다면 초점을 빼앗지 않는다.
    if (baseChanged && !submitting &&
        (document.activeElement === submitActions.current || document.activeElement === document.body)) {
      inspectButton.current?.focus();
    }
    if (!submitting && (!validationError?.field || validationError.field === "team") && (startError || validationError) &&
        (document.activeElement === submitActions.current || document.activeElement === document.body)) {
      (validationError ? submitError : startNotice).current?.focus();
    }
  }, [validationError, startError, baseChanged, submitting, workbenchPage]);
  useEffect(() => {
    if (validationError?.field !== "goal") return;
    if (goalError) goalInput.current?.focus();
    else setValidationError(null);
  }, [validationError, goalError]);
  // toggle 이벤트가 아직 도착하지 않았어도 접힌 항목을 열고 오류 입력란으로 돌아간다.
  useEffect(() => {
    const field = missingRepository ? repositoryInput.current : costError ? costInput.current : null;
    const section = field?.closest("details");
    if (section) section.open = true;
    if (invalidRepository(missingRepository) &&
        document.activeElement !== submitActions.current && document.activeElement !== document.body) return;
    field?.focus();
    // 입력란 아래의 오류까지 고정 제출 버튼 위로 드러낸다.
    if (field) document.getElementById(missingRepository ? repositoryErrorId : costErrorId)?.scrollIntoView?.({ block: "nearest" });
  }, [costError, costErrorId, missingRepository, repositoryErrorId]);
  /** create는 성공했고 start만 남은 상태(재시도 대상) — 이 동안 새 작업을 만들지 않는다. */
  const [createdMission, setCreatedMission] = useState<CreatedMissionDraft | null>(restoredDraft?.createdMission ?? null);
  /** 같은 값을 비동기 흐름이 곧바로 읽는다(렌더 전 재제출 방지). */
  const createdRef = useRef<CreatedMissionDraft | null>(restoredDraft?.createdMission ?? null);
  const syncMission = useMissionStore((s) => s.syncMission);

  const saveDraft = (created: CreatedMissionDraft | null = createdMission, pending = pendingCreate) => {
    const draft: MissionCreateDraft = {
      repositoryPath,
      humanDefaultsRepositoryId,
      locationOpen,
      includeUncommitted,
      goal,
      awaitingOriginalGoal,
      steps,
      instruction,
      outlineTemplateName,
      proposal,
      undo,
      templateId,
      teamDraft,
      primaryOnly,
      reviewChoice,
      requirements,
      maxParallel,
      maxAttempts,
      timeLimitMs,
      timeLimitText,
      costCap,
      unknownCost,
      allowNetwork,
      autoPlan,
      fullAccess,
      // 그룹 목록을 잠시 읽지 못해도 사용자가 고른 그룹은 초안에 남긴다.
      groupId: groupId || undefined,
      createdMission: created,
      // 다시 만들기의 응답을 기다릴 때는 원본 초안과 재전송할 요청이 함께 필요하다.
      pendingCreate: pending,
    };
    useMissionCreateDraftStore.getState().save(draftKey, draftOwner, draft);
  };
  useEffect(() => {
    saveDraft();
  }, [
    repositoryPath,
    humanDefaultsRepositoryId,
    locationOpen,
    includeUncommitted,
    goal,
    awaitingOriginalGoal,
    steps,
    instruction,
    outlineTemplateName,
    proposal,
    undo,
    templateId,
    teamDraft,
    primaryOnly,
    reviewChoice,
    requirements,
    maxParallel,
    maxAttempts,
    timeLimitMs,
    timeLimitText,
    costCap,
    unknownCost,
    allowNetwork,
    autoPlan,
    fullAccess,
    groupId,
    createdMission,
    pendingCreate,
  ]);

  const rememberCreated = (value: CreatedMissionDraft | null) => {
    createdRef.current = value;
    setCreatedMission(value);
    saveDraft(value, null);
  };


  // ---------------------------------------------------------------- 후속 작업 base

  const followMission = useMissionStore((s) => (followUpOf ? s.missions[followUpOf] ?? null : null));
  const followCandidate = useMissionStore((s) => {
    const mission = followUpOf ? s.missions[followUpOf] : undefined;
    return mission?.candidate_id ? s.candidates[mission.candidate_id] ?? null : null;
  });
  /** store에 이전 작업·확정 결과가 없을 때 한 번 읽기를 마쳤는가. */
  const [followUpSynced, setFollowUpSynced] = useState(false);
  useEffect(() => {
    if (!followUpOf) return;
    let alive = true;
    const state = useMissionStore.getState();
    const mission = state.missions[followUpOf];
    const needsSync = !mission || (mission.state === "completed" && mission.candidate_id !== null && !state.candidates[mission.candidate_id]);
    if (!needsSync) {
      setFollowUpSynced(true);
      return;
    }
    // 이전 작업은 보통 탭이 없다 — 전체 동기화(sync 기록)를 남기면 이후 힌트마다 snapshot을 다시
    // 뽑으므로, 기록 없이 한 번만 읽는다.
    void state
      .peekMission(followUpOf)
      .catch(() => false)
      .finally(() => {
        if (alive) setFollowUpSynced(true);
      });
    return () => {
      alive = false;
    };
  }, [followUpOf]);
  const followUp: FollowUpBase = useMemo(() => {
    if (!followUpOf) return { kind: "none" };
    const accepted =
      followMission !== null &&
      followMission.state === "completed" &&
      followMission.accepted_at !== null &&
      followCandidate !== null &&
      followCandidate.mission_id === followMission.id &&
      followMission.candidate_id === followCandidate.id;
    if (accepted && followMission && followCandidate) {
      return {
        kind: "base",
        missionId: followMission.id,
        repositoryId: followMission.repository_id,
        repositoryPath: followMission.repository_path,
        commitOid: followCandidate.commit_oid,
      };
    }
    return followUpSynced ? { kind: "fallback" } : { kind: "loading" };
  }, [followUpOf, followMission, followCandidate, followUpSynced]);
  /** 확인한 저장소가 이전 작업의 저장소일 때만(또는 아직 확인 전) 이전 결과 위에서 시작한다. */
  const followUpApplies = followUp.kind === "base" && (repository === null || sameRepository(followUp, repository));

  // 템플릿 로드. 아직 고른 팀이 없을 때만 첫 템플릿을 고른다 — 새로 읽어도 사용자의 선택은 그대로.
  useEffect(() => {
    if (workbenchPage !== "terminal") return;
    let alive = true;
    setTemplates(null);
    setTemplateError(null);
    const client = getMissionClient();
    if (!client) {
      setTemplateError(inputError(t("missions.sync.noClient")));
      return;
    }
    void client
      .templateList({ repository_id: null })
      .then((result) => {
        if (!alive) return;
        // 원래 팀이 수정·삭제돼도 당시의 역할 연결을 그대로 점검한다.
        const teams = retrySource ? [{
          id: `retry-${retrySource.id}`, revision: retrySource.revision,
          label: t("missions.create.retryTeam"), repository_id: retrySource.repository_id,
          role_bindings: retrySource.role_bindings, policy: retrySource.policy,
        }, ...result.templates] : result.templates;
        setTemplates(teams);
        setTemplateError(null);
        setTemplateId((current) => {
          if (current === null) return teamDraft ? null : teams[0]?.id ?? null;
          return teams.some((team) => team.id === current) ? current : null;
        });
      })
      .catch((cause) => {
        if (alive) setTemplateError(missionError(t, cause));
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workbenchPage, templateRefresh]);

  const selectedTemplate = useMemo(
    () => templates?.find((template) => template.id === templateId) ?? null,
    [templates, templateId],
  );
  const templateReviews = selectedTemplate === null || teamRequiresReview(selectedTemplate);
  const requireReview = reviewChoice ?? templateReviews;

  // 저장된 모델 연결 조회 — 역할 점검은 아래에서 리뷰 방식과 함께 계산한다.
  useEffect(() => {
    setConfiguredBindings(null);
    setBindingError(null);
    if (!selectedTemplate) return;
    let alive = true;
    const client = getMissionClient();
    if (!client) {
      setBindingError(inputError(t("missions.sync.noClient")));
      return;
    }
    void client
      .bindingList()
      .then((result) => {
        if (alive) setConfiguredBindings(result.bindings);
      })
      .catch((cause) => {
        if (alive) setBindingError(missionError(t, cause));
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTemplate, bindingRefresh]);

  // 필수 role binding 점검 — 없으면 설정 링크(대체 모델 구성 금지, 05 §3).
  const roleCheck = useMemo(() => checkTeamRoles(selectedTemplate, configuredBindings, requireReview),
    [selectedTemplate, configuredBindings, requireReview]);
  const connectionName = useMemo(() => distinctBindingNames(configuredBindings ?? []), [configuredBindings]);
  const cliByBinding = useMemo(() => configuredBindings
    ? new Map(configuredBindings.filter(binding => binding.enabled).map(binding => [binding.id, runtimeNames[binding.runtime]]))
    : null, [configuredBindings]);
  const missingRoles = roleCheck.missing;
  const invalidConnection = missingRoles.length ? configuredBindings?.find(binding =>
    binding.enabled && (installationCheckFailed(binding) || !validResourcePolicy(binding.resource_policy))
    && selectedTemplate?.role_bindings.some(entry =>
      entry.primary_binding_id === binding.id && missingRoles.includes(entry.role))) : undefined;
  const connectedAlternatives = useMemo(() => {
    if (!missingRoles.length || !configuredBindings || !templates) return null;
    return new Set(templates.filter(team =>
      checkTeamRoles(team, configuredBindings, reviewChoice ?? teamRequiresReview(team)).missing.length === 0
    ).map(team => team.id));
  }, [missingRoles, configuredBindings, templates, reviewChoice]);
  const alternativeTeam = connectedAlternatives?.size === 1
    ? templates?.find(team => connectedAlternatives.has(team.id)) : undefined;
  /** 선택한 팀에 충돌 해결 담당(Integrator)이 없는가 — 시작은 막지 않고 정보만 보인다. */
  const teamWithoutIntegrator =
    selectedTemplate !== null && !selectedTemplate.role_bindings.some((entry) => entry.role === "integrator");
  const bindingReady = selectedTemplate !== null && configuredBindings !== null && bindingError === null;
  const templateRoles = useMemo(() => missionRoleBindings(selectedTemplate?.role_bindings ?? [], requireReview),
    [selectedTemplate, requireReview]);
  const retainModels = useMemo(() => keepsTemplateModels(templateRoles, teamDraft, configuredBindings, requireReview),
    [templateRoles, teamDraft, configuredBindings, requireReview]);
  const useBackups = bindingReady && retainModels && !primaryOnly;
  const changedRoles = changedTeam && (!changedTeam.backupsOnly || useBackups)
    ? changedTeam.roles.filter(role => requireReview || role !== "reviewer") : [];
  const teamModels = useMemo(() => {
    const groups = new Map<string, string[]>();
    for (const entry of templateRoles) {
      const roles = groups.get(entry.primary_binding_id) ?? [];
      roles.push(roleLabel(t, entry.role));
      groups.set(entry.primary_binding_id, roles);
    }
    return [...groups];
  }, [templateRoles, t]);

  const verificationSupported = repository?.verification_supported !== false;
  const commandTitles = useMemo(() => new Map(commands.map(command => [command.id, command.title])), [commands]);
  // Keep a missing selection visible so it can be cleared even if the new repository has no commands.
  const unavailableVerifications = new Set(
    repository
      ? requirements.map(item => item.verificationId).filter(value =>
          value && (!verificationSupported || value.split(",").some(id => !commandTitles.has(id))))
      : [],
  );
  // Restored requirements can contain multiple checks even though the editor uses a single select.
  const verificationOptions = (value: string) => {
    if (!verificationSupported) return null;
    const retained = value.includes(",") ? value.split(",").filter(id => commandTitles.has(id)) : [];
    const titles = retained.map(id => commandTitles.get(id)).join(" · ");
    return <>
      {retained.length > 0 && <option value={retained.join(",")}>
        {unavailableVerifications.has(value) ? t("missions.create.keepAvailableChecks", { titles }) : titles}
      </option>}
      {commands.map(command => retained.length === 1 && retained[0] === command.id ? null
        : <option key={command.id} value={command.id}>{command.title}</option>)}
    </>;
  };

  const clearRepositoryInfo = () => {
    setRepository(null);
    setHumanDefaultsRepositoryId(undefined);
    setCommands([]);
  };
  const inspectRepository = async () => {
    const seq = ++inspectSeq.current;
    const client = getMissionClient();
    if (!client) throw new CreateInputError(t("missions.sync.noClient"));
    if (!repositoryPath.trim()) throw new CreateInputError(t("missions.create.repoRequired"));
    const connected = missionReadGuard(client);
    const checkCurrent = () => {
      if (!connected() || seq !== inspectSeq.current) throw new CreateInputError(connectionError().message);
    };
    const readFailed = (cause: unknown): never => {
      checkCurrent();
      throw cause;
    };
    checkCurrent();
    const info = await client.repositoryInspect({ path: repositoryPath }).catch(readFailed);
    checkCurrent();
    const list = await client.verificationList({ repository_id: info.repository_id }).catch(readFailed);
    checkCurrent();
    // 같은 저장소를 다시 확인할 때는 사용자가 직접 해제한 선택을 유지한다.
    const defaultsFor = !retrySource && info.verification_supported === false ? info.repository_id : undefined;
    const defaultHuman = defaultsFor !== undefined && defaultsFor !== humanDefaultsRepositoryId;
    setRepository(info);
    setHumanDefaultsRepositoryId(defaultsFor);
    setCommands(list.commands);
    // 선택한 명령은 직접 해제할 때까지 남겨 반복 제출로 검증을 건너뛰지 않게 한다.
    if (defaultHuman) setRequirements(current => current.every(item => item.verificationId || item.human)
      ? current
      : current.map(item => item.verificationId || item.human ? item : { ...item, human: true }));
    if (info.clean) setValidationError(current =>
      current && !current.field && current.reasonCode === "dirty_base_excluded" ? null : current);
    return { info, commands: list.commands, defaultHuman };
  };
  const checkRepository = async () => {
    const seq = ++checkSeq.current;
    pathEdited.current = false;
    setCheckingRepository(true);
    setRepositoryError(null);
    try {
      await inspectRepository();
      if (seq === checkSeq.current && missingRepository) {
        setValidationError(current => current === missingRepository ? null : current);
      }
    } catch (e) {
      if (seq === checkSeq.current) {
        const error = describeError(t, e);
        if (invalidRepository(error)) {
          clearRepositoryInfo();
          // 재확인 결과가 같은 경로의 제출 오류를 대신한다.
          if (missingRepository) setValidationError(current => current === missingRepository ? null : current);
        }
        setRepositoryError(error);
      }
    } finally {
      if (seq === checkSeq.current) setCheckingRepository(false);
    }
  };

  // 연 자리 또는 복원한 초안의 저장소가 채워져 있으면 곧바로 확인한다(마운트 때 한 번).
  useEffect(() => {
    if (repositoryPath.trim()) void checkRepository();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const teamSelect = useRef<HTMLSelectElement>(null);
  const firstMissingBinding = useRef<HTMLButtonElement>(null);
  const bindingRetry = useRef<HTMLButtonElement>(null);
  const quickSetup = useRef<HTMLDivElement>(null);
  const [preparedTeamId, setPreparedTeamId] = useState<string | null>(null);
  const [rolesReady, setRolesReady] = useState(false);
  const prepareRoles = useRef<PrepareRoles | null>(null);
  const [roleHint, setRoleHint] = useState<string | null>(null);
  const focusFirstTeam = useRef(false);
  const focusTeamEditor = useRef(false);
  useLayoutEffect(() => {
    if (!focusTeamEditor.current) return;
    focusTeamEditor.current = false;
    quickSetup.current?.focus();
  }, [teamDraft]);
  useEffect(() => {
    setPolicyCheckReview(null);
    setValidationError(current => current && !current.field && current.reasonCode === "policy_checks_unavailable" ? null : current);
  }, [repositoryPath, templateId, selectedTemplate?.revision]);

  // Re-inspection can restore checks or replace one missing command with another.
  useEffect(() => {
    if (!policyCheckReview) return;
    const review = repository && reviewChecks(policyCheckReview.allowed, repository, commands, selectedTemplate);
    if (review?.key === policyCheckReview.key) return;
    if (review?.missing.length) {
      setPolicyCheckReview(current => current === policyCheckReview
        ? { ...current, key: review.key, count: review.missing.length, exclude: false } : current);
    } else {
      setPolicyCheckReview(null);
      setValidationError(current => current && !current.field && current.reasonCode === "policy_checks_unavailable" ? null : current);
    }
  }, [repository, commands, selectedTemplate, policyCheckReview]);

  const selectSavedTeam = (id: string | null) => {
    if (changedTeam) setValidationError(null);
    setEditorOpen(false);
    setTeamDraft(undefined);
    setPreparedTeamId(null);
    setTemplateId(id);
  };
  useEffect(() => {
    if (!focusFirstTeam.current) return;
    focusFirstTeam.current = false;
    // 첫 팀을 만들면 빠른 설정 버튼이 사라진다. 사용자가 다른 곳으로 옮긴 초점은 유지한다.
    if (document.activeElement === document.body) teamSelect.current?.focus();
  }, [templates]);

  const onTeamCreated = (template: TeamTemplate) => {
    focusFirstTeam.current = true;
    setEditorOpen(false);
    setTeamDraft(undefined);
    setConfiguredBindings(null);
    setTemplates((list) => {
      const current = list ?? [];
      return current.some((candidate) => candidate.id === template.id)
        ? current.map((candidate) => (candidate.id === template.id ? template : candidate))
        : [...current, template];
    });
    setTemplateError(null);
    setTemplateId(template.id);
    setPreparedTeamId(template.id);
    // 빠른 설정이 모델 연결도 저장했다 — 같은 팀이 다시 골라져도 역할 점검을 새로 한다.
    setBindingRefresh((count) => count + 1);
  };

  // A lost template.save reply must not turn a retry into a second team.
  const pendingTeam = useRef<{ key: string; id: string; requestId: string } | null>(null);
  const saveRoleTeam = async (label: string) => {
    const prepare = prepareRoles.current;
    const client = getMissionClient();
    if (!client) throw new CreateInputError(t("missions.sync.noClient"));
    if (!prepare || !label.trim() || createInFlight.current || createdRef.current) return;
    createInFlight.current = true;
    setSavingTeam(true);
    try {
      const assigned = await prepare();
      if (!assigned || client !== getMissionClient()) return;
      // Only the assignments and review mode belong to this reusable team.
      // A retry's repository, verification commands and cost settings stay with the mission.
      const policy = policyWithReviewMode({
        ...missionPolicy([...new Set(assigned.map(entry => entry.primary_binding_id))]),
        allowed_roles: assigned.map(entry => entry.role),
      }, requireReview);
      const draft = { label: label.trim(), repository_id: null, role_bindings: assigned, policy };
      const key = JSON.stringify(draft);
      if (pendingTeam.current?.key !== key) {
        pendingTeam.current = { key, id: newRequestId(), requestId: newRequestId() };
      }
      const { id, requestId } = pendingTeam.current;
      const { template } = await client.templateSave({
        request_id: requestId, expected_revision: "0", template: { ...draft, id, revision: "0" },
      });
      pendingTeam.current = null;
      if (client === getMissionClient()) onTeamCreated(template);
    } finally {
      createInFlight.current = false;
      setSavingTeam(false);
    }
  };

  const showCreatedNotice = (mission: CreatedMissionDraft, notice: string) => {
    useWorkbenchStore.getState().setToast(
      mission.groupNoticeKey ? notice + " · " + t(mission.groupNoticeKey) : notice,
    );
  };

  /** 시작까지 마친 작업의 탭을 열고 대화상자를 닫는다. */
  const finishStarted = (mission: CreatedMissionDraft) => {
    rememberCreated(null);
    useMissionCreateDraftStore.getState().clear(draftKey, draftOwner);
    const openMissionTab = useWorkbenchStore.getState().openMissionTab;
    // 자기 제출은 작성 패널을 여기서 닫지 않는다 — 패널이 성공을 확인하고 스스로 닫는다.
    const tabId = openMissionTab(mission.id, mission.title, { fromCreate: true });
    if (tabId !== null) {
      useMissionUiStore.getState().chooseRightPane(mission.id, "board");
      void syncMission(mission.id);
    }
    // 탭이 열리지 않아도 시작 응답으로 목록을 갱신한다. 변경 이벤트는 누락될 수 있다.
    else void useMissionStore.getState().refreshSummaries();
    // 탭 상한으로 못 열었으면 상한 안내를 "만들었습니다"로 덮지 않는다 — 생성됨과 목록에서 여는 길을 한 토스트로.
    const notice = tabId !== null ? t("missions.create.created")
      : t("missions.create.createdTabLimit", { count: MAX_MISSION_TABS });
    showCreatedNotice(mission, notice);
    closeAfterSubmit.current();
  };

  const startFromForm = async (client: NonNullable<ReturnType<typeof getMissionClient>>, mission: CreatedMissionDraft) => {
    const connected = missionReadGuard(client);
    const requestId = mission.pendingStartId ?? newRequestId();
    const unconfirmed = () => {
      rememberCreated({ ...mission, pendingStartId: requestId });
      setStartError(inputError(t("missions.create.startUnconfirmed")));
    };
    if (!connected()) {
      setStartError(inputError(t("missions.error.code.connection")));
      return;
    }
    try {
      await client.missionControl({
        request_id: requestId, mission_id: mission.id, expected_revision: mission.revision, action: "start",
      });
    } catch (cause) {
      const error = missionError(t, cause);
      if (!connected() || error.code === "DAEMON_UNAVAILABLE") return unconfirmed();
      const recreateReason = error.reasonCode && RECREATE_REASONS.has(error.reasonCode) ? error.reasonCode : undefined;
      if (mission.pendingStartId || recreateReason) rememberCreated({ ...mission, pendingStartId: undefined, recreateReason });
      setStartError(error);
      return;
    }
    if (!connected()) return unconfirmed();
    finishStarted(mission);
  };

  const submit = async (replacing: CreatedMissionDraft | null = null) => {
    // 다시 만들기는 사용자가 보고 있던 초안이 여전히 같은 경우에만 허용한다.
    if (createInFlight.current || createdRef.current !== replacing) return;
    setValidationError(null);
    if (goalProblem) {
      setValidationError({ field: "goal" });
      return;
    }
    if (!repositoryPath.trim()) {
      setValidationError({ ...inputError(t("missions.create.repoRequired")), field: "repository" });
      return;
    }
    if (teamError) {
      teamSelect.current?.focus();
      return;
    }
    if (requirementErrorIds.some(Boolean)) {
      const section = requirementsSection.current;
      if (section) {
        section.open = true;
        section.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      }
      return;
    }
    if (cost === undefined) {
      setValidationError({ ...inputError(t("missions.create.costInvalid")), field: "costCap" });
      return;
    }
    const client = getMissionClient();
    const connected = missionReadGuard(client);
    const prepare = directTeam ? prepareRoles.current : null;
    const teamMissing = showQuickSetup ? !prepare : !selectedTemplate || !bindingReady || missingRoles.length > 0;
    if (!client || teamMissing || followUp.kind === "loading") {
      const message = !client ? t("missions.sync.noClient")
        : teamMissing ? t("missions.create.teamRequired") : t("missions.create.submitReason.followUpChecking");
      if (replacing) setStartError(current => current && { ...current, message });
      else setValidationError(inputError(message));
      return;
    }
    createInFlight.current = true;
    // 제출 버튼이 비활성화되기 전에 같은 줄에 초점을 유지한다.
    if (submitActions.current?.contains(document.activeElement) || document.activeElement === goalInput.current ||
        startNotice.current?.contains(document.activeElement)) {
      submitActions.current?.focus();
    }
    setCreating(true);
    try {
      // 제출이 저장소를 직접 다시 확인한다 — 앞서 떠 있던 확인(입력을 벗어날 때 등)의 진행·오류 표시는 버린다.
      checkSeq.current += 1;
      setCheckingRepository(false);
      setRepositoryError(null);
      const inspected = await inspectRepository();
      if (!connected()) {
        setValidationError(connectionError());
        return;
      }
      const followUpBase = followUp.kind === "base" && sameRepository(followUp, inspected.info) ? followUp : null;
      // 후속 작업은 이전 결과 commit에서 시작한다 — 저장소 checkout의 변경 여부는 데몬이 판단한다.
      const dirtyBase = !followUpBase && !inspected.info.clean;
      if (dirtyBase && !includeUncommitted) {
        setValidationError({ ...inputError(t("missions.create.repoDirty")), reasonCode: "dirty_base_excluded" });
        return;
      }
      const canVerify = inspected.info.verification_supported !== false;
      const unavailable = (id: string) => !canVerify || !inspected.commands.some(command => command.id === id);
      if (requirements.some(item => item.verificationId && item.verificationId.split(",").some(unavailable))) {
        setPolicyCheckReview(null);
        const section = requirementsSection.current;
        if (section) {
          focusInvalidVerification.current = true;
          section.open = true;
          section.scrollIntoView?.({ block: "start" });
        }
        return;
      }
      const preparedBindings = new Map<string, Binding>();
      const assigned = prepare ? await prepare(binding => preparedBindings.set(binding.id, binding)) : null;
      if (!connected()) {
        setValidationError(connectionError());
        return;
      }
      if (prepare && !assigned) {
        quickSetup.current?.focus();
        return;
      }
      // Resolving an explicit choice to the same ID must not change the saved retry policy.
      const unchanged = selectedTemplate && assigned && templateRoles.length === assigned.length &&
        templateRoles.every(entry => assigned.some(next => next.role === entry.role &&
          next.primary_binding_id === entry.primary_binding_id));
      const team = assigned && !unchanged ? {
        id: null,
        role_bindings: assigned,
        policy: {
          ...(selectedTemplate?.policy ?? missionPolicy()),
          allowed_binding_ids: [...new Set(assigned.map(entry => entry.primary_binding_id))],
          allowed_roles: assigned.map(entry => entry.role),
        },
      } : selectedTemplate;
      if (!team) throw new CreateInputError(t("missions.create.teamRequired"));
      const templatePolicy = team.policy;
      const writtenRequirements = requirements
        .filter((requirement) => requirement.text.trim().length > 0)
        .map((requirement) => ({
          text: requirement.text.trim(),
          verification_ids: requirement.verificationId ? requirement.verificationId.split(",") : [],
          // 제출 도중 바뀐 기본값은 이 렌더의 requirements에 아직 반영되지 않았다.
          human_check: requirement.human || (inspected.defaultHuman && !requirement.verificationId),
        }));
      // 완료 조건을 비우면 확정할 때 사용자가 목표 달성을 직접 확인한다.
      const requirementList =
        writtenRequirements.length > 0
          ? writtenRequirements
          : [
              {
                text: t("missions.create.defaultRequirement", {
                  goal: goalHeadline(goal, DEFAULT_REQUIREMENT_GOAL_CHARS),
                }),
                verification_ids: [],
                human_check: true,
              },
            ];
      const requiredChecks = new Set(requirementList.flatMap(item => item.verification_ids));
      const allowedChecks = new Set(templatePolicy.allowed_verification_ids);
      if (retrySource && selectedTemplate?.id === `retry-${retrySource.id}`) {
        // 기존 완료 조건에서 해제한 명령만 제거하고, 정책에서 별도로 허용한 명령은 유지한다.
        for (const item of retrySource.requirements) {
          for (const id of item.verification_ids) {
            if (!requiredChecks.has(id)) allowedChecks.delete(id);
          }
        }
      }
      // Required checks were validated above. Only optional policy entries may be excluded.
      const { missing: missingChecks, key: checksKey } = reviewChecks(allowedChecks, inspected.info, inspected.commands, selectedTemplate);
      if (missingChecks.length) {
        if (!policyCheckReview?.exclude || policyCheckReview.key !== checksKey) {
          setPolicyCheckReview({ allowed: allowedChecks, key: checksKey, count: missingChecks.length, exclude: false });
          setValidationError({ ...inputError(t("missions.create.policyChecksUnavailable")), reasonCode: "policy_checks_unavailable" });
          return;
        }
        for (const id of missingChecks) allowedChecks.delete(id);
      } else {
        setPolicyCheckReview(null);
      }
      for (const id of requiredChecks) allowedChecks.add(id);
      const title = goalHeadline(goal, 48) || t("missions.tabTitle");
      const options = {
        title,
        repository_path: inspected.info.canonical_path,
        expected_base_oid: followUpBase ? followUpBase.commitOid : inspected.info.head_oid,
        policy: policyWithReviewMode(
          {
            max_parallel_runs: maxParallel,
            max_attempts_per_task: maxAttempts,
            max_repair_cycles: templatePolicy?.max_repair_cycles ?? 1,
            max_automatic_starts: templatePolicy?.max_automatic_starts ?? 1,
            active_time_limit_ms: templatePolicy?.active_time_limit_ms ?? "86400000",
            run_time_limit_ms: String(Math.min(MAX_TIME_LIMIT_MINUTES * MINUTE_MS, Math.max(MINUTE_MS, timeLimitMs))),
            max_cost_usd_micros: cost,
            unknown_cost: unknownCost ?? templatePolicy?.unknown_cost ?? "block",
            allow_network: allowNetwork,
            full_access: fullAccess,
            allow_automatic_plan_apply: autoPlan,
            allow_recovery_of_unsent: templatePolicy?.allow_recovery_of_unsent ?? false,
            allowed_binding_ids: templatePolicy?.allowed_binding_ids ?? [],
            allowed_roles: templatePolicy?.allowed_roles ?? [],
            allowed_verification_ids: [...allowedChecks],
            require_independent_review: templatePolicy?.require_independent_review ?? true,
            require_enforced_verification: templatePolicy?.require_enforced_verification ?? false,
          },
          requireReview,
        ),
        role_bindings: missionRoleBindings(team.role_bindings, requireReview).map(entry =>
          !useBackups && entry.fallback_binding_ids.length ? { ...entry, fallback_binding_ids: [] } : entry),
        // 후속 작업일 때만 싣는다 — 구 데몬의 MissionCreateParams는 deny_unknown_fields라
        // `follow_up_of: null`만 보내도 모든 생성을 거절한다.
        ...(followUpBase ? { follow_up_of: followUpBase.missionId } : {}),
        // 더러운 저장소에서 확인란을 켰을 때만 싣는다 — 후속 작업에는 절대 보내지 않는다
        // (데몬이 `follow_up_snapshot`으로 거절).
        ...(dirtyBase && includeUncommitted ? { include_uncommitted: true } : {}),
      };
      // 응답만 유실된 경우 데몬이 기존 결과를 돌려주려면 요청 ID와 본문이 모두 같아야 한다.
      // 언어 전환으로 바뀌는 세부 작업 안내와 기본 완료 조건은 재시도 판단에서 제외한다.
      const key = JSON.stringify([
        steps.length ? goal.trimEnd() : goal,
        steps.map(({ text, after }) => [text.trim(), after]),
        writtenRequirements, options,
      ]);
      const previous = pendingCreate;
      const replay = previous?.client === client && previous.key === key ? previous.params : null;
      const params = replay ?? {
        ...options,
        request_id: newRequestId(),
        goal_ref: await uploadTextArtifact(client, executionGoal),
        requirements: requirementList.map(item => ({ ...item, id: newRequestId() })),
      };
      if (!connected()) {
        setValidationError(connectionError());
        return;
      }
      // A connection may change while uploading the goal. Compare against the
      // resolved launch settings, including new effort variants, before creation.
      // A lost response must still use its original receipt.
      if (!replay && (configuredBindings || preparedBindings.size)) {
        const { bindings } = await client.bindingList();
        if (!connected()) {
          setValidationError(connectionError());
          return;
        }
        const changed: string[] = [];
        let backupsOnly = true;
        for (const entry of options.role_bindings) {
          const differs = (id: string, before = configuredBindings?.find(binding => binding.id === id)) => {
            const after = bindings.find(binding => binding.id === id);
            if (!before || !after) return before !== after;
            return !sameBindingSelection(before, after) ||
              canAssignRole(before, entry.role) !== canAssignRole(after, entry.role);
          };
          const primaryChanged = differs(entry.primary_binding_id, preparedBindings.get(entry.primary_binding_id));
          if (primaryChanged) backupsOnly = false;
          if (primaryChanged || entry.fallback_binding_ids.some(id => differs(id))) changed.push(entry.role);
        }
        if (changed.length) {
          setConfiguredBindings(bindings);
          setValidationError({ field: "team", roles: changed, backupsOnly });
          return;
        }
      }
      setPendingCreate({ client, key, params });
      const created = await client.missionCreate(params).catch(cause => {
        if (!connected()) throw new CreateInputError(t("missions.create.connectionChangedAfterSend"));
        const error = missionError(t, cause);
        if (error.code === "REQUEST_CONFLICT") {
          // 다른 본문에 이미 쓰인 ID만 교체한다. 응답 유실 시에는 원래 요청을 유지한다.
          setPendingCreate({ client, key, params: { ...params, request_id: newRequestId() } });
          setValidationError({ ...error, message: t("missions.create.requestConflict"), action: null });
          return null;
        }
        // mission.create의 NOT_FOUND는 목표 참조 검증에서 발생한다. 이전 미션 누락은 별도 사유로 온다.
        const missingGoal = error.code === "NOT_FOUND" && !error.reasonCode;
        if (!missingGoal && error.code !== "CONTENT_EXPIRED" && error.code !== "INTEGRITY_FAILED") throw cause;
        setPendingCreate(null);
        setValidationError({
          ...error,
          action: null,
          message: t(error.code === "INTEGRITY_FAILED" ? "missions.create.goalIntegrityFailed" : "missions.create.goalExpired"),
        });
        return null;
      });
      if (created === null) return;
      // 이전 연결의 응답으로 원본을 취소하거나 새 작업을 시작하지 않는다.
      if (!connected()) {
        setValidationError(inputError(t("missions.create.connectionChangedAfterSend")));
        return;
      }
      setPendingCreate(null);
      // create 성공 → start. start 실패는 재시도 가능 상태로 남긴다(05 §3).
      const mission: CreatedMissionDraft = { id: created.mission_id, revision: created.revision, title };
      // 시작 재시도에서는 이후의 그룹 편집을 덮어쓰지 않고 생성 시점의 결과만 알린다.
      if (activeGroup) {
        const result = groupStore.attach(activeGroup, mission.id);
        if (result === "assignedElsewhere") mission.groupNoticeKey = "missions.groups.keptAssignment";
        else if (result === "failed") mission.groupNoticeKey = "missions.groups.attachFailed";
      }
      rememberCreated(mission);
      if (replacing) {
        // 생성 실패와 응답 유실 시에는 원본을 유지한다. 여기부터는 새 초안으로 시작을 재시도한다.
        setStartError(null);
        try {
          await client.missionControl({
            request_id: newRequestId(),
            mission_id: replacing.id,
            expected_revision: replacing.revision,
            action: "cancel",
          });
        } catch {
          // 취소하지 못한 원본은 목록에 남긴다.
        }
        if (!connected()) {
          setStartError(connectionError());
          return;
        }
      }
      // 자기 제출은 작성 패널을 여기서 닫지 않는다 — 패널이 성공을 확인하고 스스로 닫는다.
      const tabId = useWorkbenchStore.getState().openMissionTab(mission.id, mission.title, { fromCreate: true });
      if (tabId !== null) {
        useMissionUiStore.getState().patchUi(mission.id, { startRequested: true, rightPane: "board" });
        void syncMission(mission.id);
        rememberCreated(null);
        useMissionCreateDraftStore.getState().clear(draftKey, draftOwner);
        const notice = `${t("missions.create.created")} · ${mission.title}`;
        showCreatedNotice(mission, notice);
        closeAfterSubmit.current();
        return;
      }
      // At the tab limit retain the dialog's existing start/retry flow.
      await startFromForm(client, mission);
    } catch (cause) {
      const error = describeError(t, cause);
      if (error.reasonCode === "base_changed") {
        // 생성 단계에서 거절됐으므로 다시 만들던 원본도 그대로 유지한다.
        setRepository(null);
        setLocationOpen(true);
        setRepositoryError({ ...error, message: t("missions.create.baseChanged", { action: t("missions.create.inspect") }) });
        return;
      }
      if (invalidRepository(error)) clearRepositoryInfo();
      setValidationError(invalidRepository(error) ? { ...error, field: "repository" } : error);
    } finally {
      createInFlight.current = false;
      setCreating(false);
    }
  };

  /** create는 됐고 start만 실패한 경우 — 같은 mission으로 재시도(05 §3). */
  const retryStart = async () => {
    if (createInFlight.current) return;
    const mission = createdRef.current;
    if (!mission) return;
    const client = getMissionClient();
    if (!client) {
      setStartError(inputError(t("missions.sync.noClient")));
      return;
    }
    createInFlight.current = true;
    setCreating(true);
    setRestarting(true);
    setStartError(null);
    try {
      await startFromForm(client, mission);
    } finally {
      createInFlight.current = false;
      setCreating(false);
      setRestarting(false);
    }
  };

  // 버튼이 비활성화되기 전에도 진행 중인 요청의 초안을 닫거나 설정으로 넘기지 않는다.
  const closeIfIdle = () => {
    if (!createInFlight.current) props.onClose();
  };
  const confirmNavigation = () => !createInFlight.current &&
    (isTauri() || !hasUnsavedDraftInput(draftKey) || window.confirm(t("missions.create.leaveWarning")));

  const openSettingsFor = (bindingId?: string) => {
    if (!confirmNavigation()) return;
    const draft = createdRef.current;
    const workbench = useWorkbenchStore.getState();
    const showSettings = () => bindingId ? workbench.openSettings("missions", bindingId) : workbench.openSettings("missions");
    // 다시 만들 때 수정한 입력과 미확인 생성 요청은 원본 탭에 없으므로 작성 화면에 유지한다.
    if (draft && !draft.recreateReason && !draft.pendingStartId) {
      useMissionCreateDraftStore.getState().clear(draftKey, draftOwner);
      props.onClose();
      // 같은 작업을 다시 시작할 수 있는 경우에는 탭에서 이어간다.
      const tabId = workbench.openMissionTab(draft.id, draft.title);
      if (tabId !== null) void syncMission(draft.id);
      showSettings();
      showCreatedNotice(draft, tabId !== null ? t("missions.create.draftKeptTab")
        : t("missions.create.draftKeptList", { count: MAX_MISSION_TABS }));
      return;
    }
    showSettings();
  };
  const openSettings = () => openSettingsFor();
  const onErrorAction = submitting ? undefined : (action: MissionErrorAction) => {
    if (action === "open_settings" || action === "change_model") openSettings();
  };

  const quickSetupClient = getMissionClient();
  // 팀이 하나도 없거나 고른 팀의 역할 연결이 모자라면 이 자리에서 바로 팀을 만들게 한다.
  const showQuickSetup =
    quickSetupClient !== null && templateError === null && templates !== null && (editingRoles || templates.length === 0 || missingRoles.length > 0);
  const directTeam = showQuickSetup && rolesReady;
  const costSummary = cost === undefined
    ? t("missions.create.costCapInvalidSummary")
    : cost === null
      ? t("missions.create.costCapNone")
      : t("missions.create.costCapSummary", { cap: costCap.trim().replace(/^\$\s*/, "") });
  const runSettingsSummary = t("missions.create.runSettingsSummary", {
    parallel: maxParallel,
    minutes: Number((timeLimitMs / MINUTE_MS).toFixed(3)),
    cost: costSummary,
  });
  const startPending = createdMission !== null;
  const groupFallbackId = !startPending && !submitting && groupId && !activeGroup ? groupWarningId : undefined;
  const recreateNeeded = startError !== null && startError.reasonCode !== null && RECREATE_REASONS.has(startError.reasonCode);
  // 스크롤한 상태에서도 제출을 막는 이유를 버튼 옆에서 확인할 수 있다.
  let submitReason: string | null = null;
  let needsTeamSelection = false;
  if (startPending && !recreateNeeded) {
    if (!submitting) submitReason = t("missions.create.submitReason.created");
  } else if (!submitting) {
    if (directTeam) {
      if (followUp.kind === "loading") submitReason = t("missions.create.submitReason.followUpChecking");
    } else if (showQuickSetup && roleHint) {
      submitReason = roleHint;
    } else if (editingRoles) {
      submitReason = t("missions.create.submitReason.noTeam");
    } else if (bindingError) {
      submitReason = t("missions.create.bindingLoadError", { error: bindingError.message });
    } else if (missingRoles.length) {
      submitReason = t("missions.create.teamRequired");
    } else if (templateError) {
      submitReason = t("missions.create.teamLoadError");
    } else if (!selectedTemplate) {
      if (templates !== null) {
        needsTeamSelection = templates.length > 0;
        submitReason = t(needsTeamSelection ? "missions.create.submitReason.team" : "missions.create.submitReason.noTeam");
      } else {
        submitReason = t("missions.create.teamLoading");
      }
    } else if (!bindingReady) {
      submitReason = t("missions.create.submitReason.checking");
    } else if (followUp.kind === "loading") {
      submitReason = t("missions.create.submitReason.followUpChecking");
    }
  }
  const commitTimeLimit = (text: string) => {
    const minutes = clampMinutes(text);
    if (minutes === null) return;
    setTimeLimitMs(minutes * MINUTE_MS);
    // 상한을 넘긴 값은 곧바로 상한으로 보인다(보낸 값과 화면이 어긋나지 않게).
    if (String(minutes) !== text.trim()) setTimeLimitText(String(minutes));
  };
  const dirtyPaths = repository?.dirty_paths ?? [];
  const hiddenDirtyPaths = Math.max(0, dirtyPaths.length - DIRTY_PATHS_SHOWN);
  const conditionCount = requirements.filter(item => item.text.trim()).length;
  const outline = useMemo(() => ({
    goal, steps, requirements: requirements.map(item => item.text.trim()).filter(Boolean),
  }), [goal, steps, requirements]);
  const outlineProblem = drafting ? "missions.create.drafting"
    : proposal ? "missions.create.reviewDraft"
    : instruction.trim() ? "missions.create.pendingInstruction"
    : steps.some(isEmptyStep) ? "missions.create.emptyStep" : null;
  if (!startPending && outlineProblem) submitReason = t(outlineProblem);
  const teamError = needsTeamSelection && !outlineProblem;
  const bindingLoadMessage = bindingError ? t("missions.create.bindingLoadError", { error: bindingError.message }) : "";
  const bindingErrorIds = !directTeam && !editingRoles && missingRoles.length ? bindingWarningId : undefined;
  const teamErrorIds = teamError ? submitReasonId : bindingErrorIds;
  const primaryDisabled = submitting || (!startPending && !!outlineProblem)
    || (startPending ? recreateNeeded : followUp.kind === "loading"
      || (showQuickSetup ? !directTeam : !bindingReady || missingRoles.length > 0));
  const progressLabel = savingTeam ? t("missions.teamPicker.saving") : creating ? t(restarting ? "missions.create.starting" : "missions.create.creating") : null;
  const submitLabelKey = autoPlan ? "missions.create.startTask" : "missions.create.requestPlan";
  const submissionError = validationError && !validationError.field ? validationError : null;
  const followUpRejected = submissionError?.reasonCode === "follow_up_not_accepted"
    || submissionError?.reasonCode === "follow_up_base_mismatch";
  const notice = submissionError?.message === t("missions.error.generic")
    ? { ...submissionError, message: t("missions.create.requestFailed", { action: t(submitLabelKey) }) }
    : submissionError;

  return (
    <div
      className="mission-create"
      data-testid="mission-create"
      onFocus={event => {
        // 좁은 화면에서는 고정 하단 영역을 피하도록 스크롤 여백을 반영한다.
        if (window.innerHeight <= 480 && event.target.closest(".outline-review")) {
          // 가로 화면에서는 체크박스에 연결된 작업 설명까지 보이도록 스크롤한다.
          const item = event.target.closest(".outline-review-item") ?? event.target;
          item.scrollIntoView?.({ block: "nearest" });
        } else if (window.innerWidth <= 620 && event.target instanceof HTMLTextAreaElement) {
          event.target.scrollIntoView?.({ block: "nearest" });
        }
      }}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
      onBlur={() => { composing.current = false; }}
      onKeyDown={(event) => {
        // 편집 키가 뒤의 터미널에 전달되지 않게 한다.
        event.stopPropagation();
        if (event.defaultPrevented) return;
        // 후보 창을 닫는 Esc는 입력기가 처리한다. WebKit은 keyCode 229만 보내기도 한다.
        if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const edge = event.shiftKey ? closeButton.current : cancelButton.current;
          const next = event.shiftKey ? cancelButton.current : closeButton.current;
          if (event.target === edge && next && !next.disabled) {
            event.preventDefault();
            next.focus();
          }
          return;
        }
        if (event.repeat) return;
        if (event.key === "Enter" && event.target === repositoryInput.current
          && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          inspectButton.current?.click();
          return;
        }
        if (event.key === "Enter" && event.target === goalInput.current
          && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          if ((!primaryDisabled || teamError) && !startPending) void submit();
          else if (outlineProblem === "missions.create.emptyStep" || outlineProblem === "missions.create.pendingInstruction") {
            if (goalProblem) setValidationError({ field: "goal" });
            else if (outlineProblem === "missions.create.pendingInstruction") focusInstruction.current?.();
            else focusEmptyStep.current?.();
          } else if (!submitting && !startPending && !outlineProblem) {
            if (goalProblem || !repositoryPath.trim()) void submit();
            else if (editingRoles) quickSetup.current?.focus();
            else if (bindingError) bindingRetry.current?.focus();
            else if (missingRoles.length) firstMissingBinding.current?.focus();
            else if (templates?.length === 0) quickSetup.current?.focus();
          }
          return;
        }
        if (event.key !== "Escape") return;
        event.preventDefault();
        closeIfIdle();
      }}
    >
      <header className="mission-create-heading">
        <h2>{t("missions.create.title")}</h2>
        <button ref={closeButton} type="button" className="icon-button" disabled={submitting} onClick={closeIfIdle} aria-label={t("missions.common.close")}>×</button>
      </header>
      <p className="muted mission-create-subtitle" data-testid="create-subtitle">{t("missions.create.subtitle")}</p>

      <label className="mission-create-field">
        <span id={goalLabelId}>{t("missions.create.taskPrompt")}</span>
        <textarea
          ref={goalInput}
          autoFocus
          required
          rows={5}
          aria-keyshortcuts="Meta+Enter Control+Enter"
          value={goal}
          disabled={submitting}
          placeholder={t("missions.create.goalPlaceholder")}
          data-testid="create-goal"
          aria-invalid={goalError ? true : undefined}
          aria-labelledby={goalLabelId}
          aria-describedby={[
            goalError ? goalErrorId : showGoalBytes ? goalBytesId : undefined,
            goalRead !== "idle" && goalReadId,
          ].filter(Boolean).join(" ") || undefined}
          onChange={(e) => {
            setUndo(null);
            setGoal(e.target.value);
          }}
        />
        {showGoalBytes ? (
          <small id={goalBytesId} className="mission-create-goal-bytes" data-testid="create-goal-bytes">
            {goalBytes.toLocaleString()} / {MISSION_TEXT_MAX_BYTES.toLocaleString()} B
          </small>
        ) : null}
      </label>
      {goalError ? (
        <div className="mission-create-notice" data-testid="create-error" id={goalErrorId}>
          <MissionErrorNotice error={inputError(t(goalError))} />
        </div>
      ) : null}
      {goalRead !== "idle" && (
        <p id={goalReadId} className="mission-create-notice" role="status">
          {t(loadingGoal ? "missions.agentView.goalLoading" : "missions.create.sameGoalUnavailable")}
        </p>
      )}
      {emptyRetryGoal && (props.initialGoal || originalMission) && (
        <button type="button" data-testid="create-reload-goal" disabled={submitting} aria-disabled={loadingGoal}
          aria-describedby={goalRead !== "idle" ? goalReadId : undefined}
          onClick={event => void reloadGoal(event.currentTarget)}>
          {t("missions.create.reloadGoal")}
        </button>
      )}

      <div className="mission-create-field mission-create-team">
        <span>{t("missions.create.team")}</span>
        {templates === null && templateError === null ? (
          <p className="muted">{t("missions.create.teamLoading")}</p>
        ) : templateError !== null ? (
          <div className="mission-create-notice" data-testid="create-team-error">
            <MissionErrorNotice
              error={{ ...withSupportedActions(templateError, []), message: `${t("missions.create.teamLoadError")} ${templateError.message}` }}
            />
            <button type="button" onClick={() => setTemplateRefresh((count) => count + 1)} data-testid="create-team-retry">
              {t("missions.common.retry")}
            </button>
          </div>
        ) : templates !== null && templates.length === 0 ? (
          !showQuickSetup && <p className="muted">{t("missions.create.teamEmpty")}</p>
        ) : (
          <select
            ref={teamSelect}
            required={!showQuickSetup}
            aria-label={t("missions.create.team")}
            aria-description={teamErrorIds || showQuickSetup ? undefined : t("missions.create.teamRequiredHint")}
            aria-invalid={teamErrorIds ? true : undefined}
            aria-describedby={teamErrorIds}
            value={editingRoles ? "" : templateId ?? ""}
            disabled={submitting || (startPending && !recreateNeeded)}
            data-testid="create-team"
            onChange={(e) => selectSavedTeam(e.target.value || null)}
          >
            <option value="" disabled={editingRoles}>{editingRoles ? t("missions.create.customModels") : "—"}</option>
            {templates?.map((template) => {
              const roles = missionRoleBindings(template.role_bindings, reviewChoice ?? teamRequiresReview(template));
              const names = primaryCliNames({ role_bindings: roles }, cliByBinding);
              return <option key={template.id} value={template.id}>
                {names ? `${template.label} · ${names}` : template.label}
                {connectedAlternatives?.has(template.id) && ` · ${t("missions.create.teamConnected")}`}
              </option>;
            })}
          </select>
        )}
        {bindingErrorIds && connectedAlternatives && connectedAlternatives.size > 1 && (
          <p className="muted" role="status">{t("missions.create.teamAlternative", { label: t("missions.create.teamConnected") })}</p>
        )}
        {!editingRoles && selectedTemplate && bindingReady && !missingRoles.length && (
          <p className={selectedTemplate.id === preparedTeamId ? "muted" : "mission-sr-only"} role="status">
            {selectedTemplate.id === preparedTeamId
              ? t("missions.quickSetup.done", { label: selectedTemplate.label })
              : t("missions.start.team", { team: selectedTemplate.label })}
          </p>
        )}
        {bindingErrorIds && (
          <p className="mission-binding-missing">
            <span id={bindingWarningId}>
              {invalidConnection && installationCheckFailed(invalidConnection)
                ? t("missions.create.recheckInstallation", { model: connectionName(invalidConnection), action: t("missions.settings.probeNow") })
                : invalidConnection ? t("missions.team.repairConnection", { model: connectionName(invalidConnection) })
                : t("missions.create.bindingMissing", { role: missingRoles.map(role => roleLabel(t, role)).join(", ") })}
            </span>
            {alternativeTeam && <button type="button" className="mission-connected-team" disabled={submitting} data-testid="use-connected-team"
              aria-describedby={bindingWarningId} onClick={() => {
                selectSavedTeam(alternativeTeam.id);
                teamSelect.current?.focus();
              }}>
              {t("missions.create.useConnectedTeam", { team: alternativeTeam.label })}
            </button>}
            <button
              ref={firstMissingBinding}
              type="button"
              className="link"
              aria-describedby={bindingWarningId}
              disabled={submitting}
              onClick={() => openSettingsFor(invalidConnection?.id)}
            >
              {t("missions.create.openSettings")}
            </button>
          </p>
        )}
        {changedTeam && changedRoles.length > 0 && <div className="mission-create-notice" ref={submitError} tabIndex={-1}
          data-testid="create-team-changed" role="alert">
          {t(changedTeam.backupsOnly ? "missions.create.fallbackChanged" : "missions.teamPicker.changed",
            { roles: changedRoles.map(role => roleLabel(t, role)).join(", ") })}
        </div>}
        {!editingRoles && !directTeam && selectedTemplate && configuredBindings ? (
            <dl className="mission-team-preview" data-testid="create-team-preview">
              {teamModels.map(([id, roles]) => {
                const binding = configuredBindings.find(item => item.id === id);
                const model = binding ? connectionName(binding) +
                  (binding.effort ? "" : " · Effort " + t("missions.settings.effortDefault")) : t("missions.team.unavailable");
                // A shortcut must never drop an assigned role, including an optional integrator.
                const canShare = binding && teamModels.length > 1 && quickSetupClient && !showQuickSetup && !startPending &&
                  templateRoles.every(({ role }) => REVIEWED_TEAM_ROLES.includes(role) && canAssignRole(binding, role));
                return (
                  <div key={id}>
                    <dt>{roles.join(" · ")}</dt>
                    <dd>{model}</dd>
                    {canShare && binding && <dd className="mission-team-apply">
                      <button type="button" className="link" disabled={submitting}
                        aria-label={t("missions.teamPicker.applyToAllNamed", { model })}
                        onClick={() => {
                          const picks = Object.fromEntries(templateRoles.map(({ role }) => [role, id]));
                          if (!requireReview && canAssignRole(binding, "reviewer")) picks.reviewer = id;
                          if (changedTeam) setValidationError(null);
                          focusTeamEditor.current = true;
                          // Inherit the saved effort until the user explicitly overrides it.
                          setTeamDraft({ picks, efforts: {}, compact: true, teamName: "" });
                        }}>{t("missions.teamPicker.applyToAll")}</button>
                    </dd>}
                  </div>
                );
              })}
            </dl>
          ) : null}
        {quickSetupClient && !!templates?.length && (editingRoles || (!missingRoles.length && !bindingError)) && !startPending && (
          <button type="button" className="mission-team-switch" data-testid="toggle-team-picker"
            disabled={submitting} aria-expanded={editingRoles} onClick={() => {
              if (editingRoles) selectSavedTeam(selectedTemplate?.id ?? templates[0].id);
              else {
                if (changedTeam) setValidationError(null);
                setEditorOpen(true);
              }
            }}>
            {t(editingRoles ? "missions.teamPicker.cancel" : "missions.teamPicker.custom")}
          </button>
        )}
        <details className="mission-create-team-help">
          <summary>{t("missions.create.teamOptions")}</summary>
          <button type="button" className="link" disabled={submitting} onClick={openSettings}>{t("missions.settings.manage")}</button>

          {teamWithoutIntegrator ? (
            <p className="muted mission-create-no-integrator" data-testid="create-no-integrator">
              {t("missions.create.noIntegrator")}
            </p>
          ) : null}
        </details>
        {!showQuickSetup && roleCheck.experimental && missingRoles.length === 0 ? (
          <p className="mission-create-experimental" data-testid="create-experimental">
            {t("missions.create.experimentalIncluded")}
          </p>
        ) : null}
        {bindingError ? (
          <div className="mission-create-notice" data-testid="create-binding-error">
            <MissionErrorNotice
              error={{ ...withSupportedActions(bindingError, []), message: bindingLoadMessage }}
            />
            <button
              ref={bindingRetry}
              aria-description={bindingLoadMessage}
              type="button"
              disabled={submitting}
              onClick={(event) => {
                if (document.activeElement === event.currentTarget) teamSelect.current?.focus();
                setBindingRefresh((count) => count + 1);
              }}
              data-testid="create-binding-retry"
            >
              {t("missions.create.bindingRetry")}
            </button>
          </div>
        ) : null}
        {showQuickSetup && quickSetupClient ? (
          <div ref={quickSetup} tabIndex={-1} role="group" aria-label={t("missions.quickSetup.title")}
            className="mission-create-quick-setup" data-testid="create-quick-setup">
            {templates?.length === 0 && <p className="muted">{t("missions.start.setup")}</p>}
            <QuickSetup client={quickSetupClient} compact onTeamCreated={onTeamCreated} onOpenCodeSetup={openSettings}
              missionTeam={{ template: selectedTemplate, requireReview, disabled: submitting || (startPending && !recreateNeeded),
                changedBindings: changedTeam && !changedTeam.backupsOnly ? configuredBindings ?? undefined : undefined,
                draft: teamDraft, onDraft: setTeamDraft,
                startFromTemplate: editingRoles, autoAssign: templates?.length === 0 && !retrySource,
                prepare: prepareRoles, onReady: setRolesReady, onHint: setRoleHint, onSave: startPending ? undefined : saveRoleTeam, saving: savingTeam }}
              onOpenSettings={submitting ? undefined : openSettings} />
          </div>
        ) : null}
        {bindingReady && configuredBindings && <MissionFallbacks roles={templateRoles} bindings={configuredBindings}
          custom={!retainModels} enabled={!primaryOnly} disabled={submitting || (startPending && !recreateNeeded)}
          onChange={enabled => {
            if (changedTeam?.backupsOnly) setValidationError(null);
            setPrimaryOnly(!enabled);
          }} />}
      </div>

      {!startPending && <OutlineEditor
        current={outline}
        path={repositoryPath}
        root={repository?.canonical_path}
        oid={repository && followUp.kind !== "loading"
          ? followUp.kind === "base" && followUpApplies ? followUp.commitOid : repository.head_oid
          : undefined}
        instruction={instruction}
        templateName={[outlineTemplateName, setOutlineTemplateName]}
        setInstruction={(text, expected) => {
          // 응답이 도착하면 전송한 요청만 비우고 그동안 작성한 다음 요청은 남긴다.
          setInstruction(current => expected === undefined || current === expected ? text : current);
        }}
        proposal={proposal}
        setProposal={setProposal}
        busy={drafting}
        setBusy={setDrafting}
        focusGoal={() => goalInput.current?.focus()}
        focusEmptyStep={focusEmptyStep}
        focusInstruction={focusInstruction}
        instructionReasonId={outlineProblem === "missions.create.pendingInstruction" ? submitReasonId : undefined}
        emptyStepErrorId={outlineProblem === "missions.create.emptyStep" ? submitReasonId : undefined}
        disabled={submitting || workbenchPage !== "terminal"}
        requirements={requirements}
        undo={undo && goal === undo.applied.goal && steps === undo.applied.steps
          && requirements === undo.applied.requirements && repositoryPath === undo.proposal.path ? () => {
            setGoal(undo.proposal.before.goal);
            setSteps(undo.proposal.before.steps);
            setRequirements(undo.requirements);
            setProposal(undo.proposal);
            setUndo(null);
            setValidationError(null);
          } : undefined}
        apply={value => {
          if (!proposal) return;
          const rows = proposal.selection?.keepRequirements ? requirements
            : outlineRequirements(requirements, value.requirements, () => requirementKeySeed++);
          const next = rows.length ? rows : [
            { key: requirementKeySeed++, text: "", verificationId: "", human: !verificationSupported },
          ];
          setUndo({ proposal, requirements, applied: { goal: value.goal, steps: value.steps, requirements: next } });
          setGoal(value.goal);
          setSteps(value.steps);
          setRequirements(next);
          setProposal(null);
          setValidationError(null);
          goalInput.current?.focus();
        }}
        setSteps={setSteps}
        configureParallel={count => {
          setMaxParallel(count);
          setEmptyCount(current => current === "parallel" ? null : current);
          setMode("confirm");
          setUndo(null);
          setValidationError(null);
        }}
        setup={() => { if (confirmNavigation()) useWorkbenchStore.getState().openAutomation(); }}
      />}

      {!startPending && <MissionGroupPicker store={groupStore} value={groupId} fallbackId={groupFallbackId}
        change={setGroupId} disabled={submitting} onOpen={mission => {
          if (openMissionTabAndSync(mission.id, mission.title) === null) return;
          useMissionUiStore.getState().patchUi(mission.id, {
            rightPane: "board", sheetOpen: false, observedPhase: mission.phase,
          });
          props.onClose();
        }} />}

      <fieldset className="mission-plan-choice" disabled={submitting || startPending} aria-describedby={planHintId}>
        <legend>{t("missions.create.planMode")}</legend>
        <div>
          {(["full", "auto", "confirm"] as const).map(option => (
            <label key={option}>
              <input
                type="radio"
                name={planGroupName}
                checked={mode === option}
                onChange={() => setMode(option)}
                data-testid={`create-plan-${option}`}
              />
              {t(option === "full" ? "missions.create.fullAccess" : option === "auto" ? "missions.create.autoPlan" : "missions.create.confirmPlan")}
            </label>
          ))}
        </div>
        <p className="muted" id={planHintId}>
          {t(fullAccess ? "missions.create.fullAccessHint" : autoPlan ? "missions.create.autoPlanHint" : "missions.create.confirmPlanHint")}
        </p>
      </fieldset>

      <details className="mission-create-section mission-create-location" open={locationOpen} onToggle={(event) => setLocationOpen(event.currentTarget.open)} data-testid="create-location">
        <summary>{t("missions.create.repo")} · {repositoryPath.trim() ? repositoryPath : t("missions.create.repoRequired")}</summary>
        <label className="mission-create-field">
          <span>{t("missions.create.repo")}</span>
          <input
            ref={repositoryInput}
            type="text"
            required
            value={repositoryPath}
            aria-label={t("missions.create.repo")}
            aria-description={pathErrorId ? undefined : t("missions.create.repoHint")}
            aria-invalid={pathErrorId ? true : undefined}
            aria-describedby={pathErrorId}
            disabled={submitting}
            data-testid="create-repo"
            onChange={(e) => {
              // Each retry path can have its own grants, including after a second edit.
              if (props.sameGoalOf && repositoryPath.trim() && repositoryPath !== e.target.value
                && (autoPlan || allowNetwork || includeUncommitted)) {
                setMode("confirm");
                setAllowNetwork(false);
                setIncludeUncommitted(false);
                setAccessReset(true);
              }
              setRepositoryPath(e.target.value);
              if (followUpRejected || submissionError?.reasonCode === "dirty_base_excluded" || (missingRepository && e.target.value.trim())) {
                setValidationError(null);
              } else if (invalidRepository(missingRepository)) {
                setValidationError({ ...inputError(t("missions.create.repoRequired")), field: "repository" });
              }
              clearRepositoryInfo();
              setRepositoryError(null);
              pathEdited.current = true;
              // 고치기 전 경로의 확인 결과·진행 표시는 버린다.
              inspectSeq.current += 1;
              checkSeq.current += 1;
              setCheckingRepository(false);
            }}
            onBlur={() => {
              if (pathEdited.current && repositoryPath.trim() && !submitting) void checkRepository();
            }}
          />
          <small className="muted">{t("missions.create.repoHint")}</small>
        </label>
        {accessReset && !autoPlan && !allowNetwork && !includeUncommitted && (
          <p className="mission-create-notice" role="status">{t("missions.create.repoAccessReset")}</p>
        )}
        {missingRepository && (
          <div className="mission-create-notice" id={repositoryErrorId} data-testid="create-error">
            <MissionErrorNotice error={missingRepository} />
          </div>
        )}
        <div className="mission-create-repo-actions">
          <button ref={inspectButton} type="button" disabled={submitting || checkingRepository || !repositoryPath.trim()}
            aria-describedby={baseChanged ? `${repositoryErrorId}-inspect` : undefined}
            onClick={() => void checkRepository()}>{t("missions.create.inspect")}</button>
          {checkingRepository ? (
            <span className="muted" role="status" data-testid="create-repo-checking">
              {t("missions.create.inspecting")}
            </span>
          ) : null}
        </div>
        {repository ? (
          <p className="muted mission-create-repo-status" data-testid="create-repo-status">
            {repository.canonical_path}
            {followUpApplies ? null : ` · ${repository.head_oid.slice(0, 12)}`}
            {!followUpApplies && repository.clean ? ` · ${t("missions.create.repoClean")}` : null}
          </p>
        ) : null}
      </details>
      {followUpRejected ? null : followUp.kind === "loading" ? (
        <p className="muted mission-create-follow-up" role="status" data-testid="create-follow-up-loading">
          {t("missions.create.submitReason.followUpChecking")}
        </p>
      ) : followUp.kind === "base" ? (
        followUpApplies ? (
          <p className="mission-create-follow-up" data-testid="create-follow-up-base">
            {t("missions.create.followUpBase", { commit: followUp.commitOid.slice(0, 7) })}
          </p>
        ) : (
          <p className="mission-create-warning" role="status" data-testid="create-follow-up-other-repo">
            {t("missions.create.followUpOtherRepository")}
          </p>
        )
      ) : followUp.kind === "fallback" ? (
        <p className="mission-create-warning" role="status" data-testid="create-follow-up-fallback">
          {t("missions.create.followUpNotAccepted")}
        </p>
      ) : null}
      {repository && !repository.clean && !followUpApplies ? (
        <div className="mission-create-warning mission-create-dirty" role="status" data-testid="create-repo-dirty">
          <p>{t("missions.create.repoDirtyWarning")}</p>
          <details>
            <summary>{t("missions.create.changedFiles", { count: dirtyPaths.length })}</summary>
          {dirtyPaths.length > 0 ? (
            <ul className="mission-create-dirty-paths" data-testid="create-repo-dirty-paths">
              {dirtyPaths.slice(0, DIRTY_PATHS_SHOWN).map((path) => (
                <li key={path}>
                  <code>{path}</code>
                </li>
              ))}
            </ul>
          ) : null}
          {hiddenDirtyPaths > 0 ? <p data-testid="create-repo-dirty-more">{t("missions.create.repoDirtyMore", { count: hiddenDirtyPaths })}</p> : null}
          <p>{t("missions.create.repoDirtyUntracked")}</p>
          </details>
          <label className="mission-create-check" htmlFor={includeUncommittedId}>
            <input
              id={includeUncommittedId}
              type="checkbox"
              checked={includeUncommitted}
              disabled={submitting}
              data-testid="create-include-uncommitted"
              onChange={(e) => {
                setIncludeUncommitted(e.target.checked);
                if (submissionError?.reasonCode === "dirty_base_excluded") setValidationError(null);
              }}
            />
            {t("missions.create.includeUncommitted")}
          </label>
          <p className="muted">{t("missions.create.includeUncommittedHint")}</p>
        </div>
      ) : null}
      {repositoryError ? (
        <div className="mission-create-notice" id={`${repositoryErrorId}-inspect`} data-testid="create-repo-error">
          <MissionErrorNotice
            error={withSupportedActions(repositoryError, ["retry", ...DIALOG_ACTIONS])}
            onRetry={() => void checkRepository()}
            retryDisabled={submitting}
            onAction={onErrorAction}
          />
        </div>
      ) : null}

      <details ref={requirementsSection} className="mission-create-section" data-testid="create-requirements">
        <summary>
          {t("missions.create.requirements")}{" "}
          <span className="muted mission-create-section-values">
            {conditionCount ? t("missions.create.conditionCount", { count: conditionCount }) : t("missions.create.optional")}
          </span>
        </summary>
        <p className="muted" data-testid="create-goal-hint">{t("missions.create.goalRequirementHint")}</p>
        <div className="mission-create-field">
          {requirementErrorIds.map((id, index) => id && (
            <p key={id} id={id} className="mission-create-warning" role="alert">
              {requirements[index].text.trim()
                ? t("missions.create.requirementTooLong", { index: index + 1, limit: MAX_REQUIREMENT_BYTES.toLocaleString() })
                : t("missions.create.requirementForVerification", { index: index + 1 })}
            </p>
          ))}
          {unavailableVerifications.size > 0 ? (
            <p id={verificationErrorId} className="mission-create-warning" role="alert">
              {t("missions.create.verificationInvalid")}
            </p>
          ) : null}
          {!verificationSupported ? (
            <p className="mission-create-warning" role="status" data-testid="create-verification-unsupported">
              {t("missions.create.verificationUnsupportedOs")}
            </p>
          ) : null}
          {requirements.map((requirement, index) => (
            <div key={requirement.key} className="mission-requirement-row">
              <input
                type="text"
                className="mission-requirement-text"
                ref={field => {
                  if (!field || pendingRequirementFocus.current !== requirement.key) return;
                  pendingRequirementFocus.current = null;
                  field.focus();
                }}
                placeholder={t("missions.create.requirementText")}
                value={requirement.text}
                disabled={submitting}
                aria-label={`${t("missions.create.requirementText")} ${index + 1}`}
                aria-invalid={requirementErrorIds[index] ? true : undefined}
                aria-describedby={requirementErrorIds[index]}
                data-testid={`create-req-${index}`}
                onChange={(e) =>
                  setRequirements((list) =>
                    list.map((item) => (item.key === requirement.key ? { ...item, text: e.target.value } : item)),
                  )
                }
              />
              <select
                className="mission-requirement-verification"
                value={requirement.verificationId}
                disabled={submitting || !repository || (!verificationSupported && !requirement.verificationId)}
                aria-label={`${t("missions.create.requirementVerification")} ${index + 1}`}
                aria-invalid={unavailableVerifications.has(requirement.verificationId) || undefined}
                aria-describedby={unavailableVerifications.has(requirement.verificationId) ? verificationErrorId : undefined}
                data-testid={`create-req-verification-${index}`}
                onChange={(e) => {
                  const verificationId = e.currentTarget.value;
                  setRequirements(list => list.map(item => item.key === requirement.key
                    ? { ...item, verificationId, human: item.human || !verificationSupported }
                    : item));
                }}
              >
                {unavailableVerifications.has(requirement.verificationId) ? (
                  <>
                    <option value={requirement.verificationId} disabled>{t("missions.create.verificationUnavailable")}</option>
                    <option value="">{t("missions.create.clearVerification")}</option>
                  </>
                ) : <option value="">{t("missions.create.noVerification")}</option>}
                {verificationOptions(requirement.verificationId)}
              </select>
              <label className="mission-requirement-human">
                <input
                  type="checkbox"
                  checked={requirement.human}
                  disabled={submitting}
                  data-testid={`create-req-human-${index}`}
                  onChange={(e) =>
                    setRequirements((list) =>
                      list.map((item) => (item.key === requirement.key ? { ...item, human: e.target.checked } : item)),
                    )
                  }
                />
                {t("missions.create.requirementHuman")}
              </label>
              {requirements.length > 1 && <button type="button" disabled={submitting}
                aria-label={t("missions.create.deleteCondition", { index: index + 1 })}
                onClick={event => {
                  if (event.detail === 0) {
                    const neighbor = requirements[index + 1] ?? requirements[index - 1];
                    pendingRequirementFocus.current = neighbor.key;
                  }
                  setRequirements(list => list.filter(item => item.key !== requirement.key));
                }}>×</button>}
            </div>
          ))}
          <button
            type="button"
            disabled={submitting || requirements.length >= MAX_REQUIREMENTS}
            aria-describedby={requirementCountId}
            onClick={() => {
              const key = requirementKeySeed++;
              pendingRequirementFocus.current = key;
              setRequirements((list) => [
                ...list,
                { key, text: "", verificationId: "", human: !verificationSupported },
              ]);
            }}
            data-testid="create-add-req"
          >
            {t("missions.create.addRequirement")}
          </button>
          <small id={requirementCountId} role="status"
            className={requirements.length >= MAX_REQUIREMENTS ? "muted" : "mission-sr-only"}>
            {t("missions.create.requirementRows", { count: requirements.length, limit: MAX_REQUIREMENTS })}
          </small>
        </div>
      </details>

      <details className="mission-create-section" data-testid="create-run-settings">
        <summary>
          {t("missions.create.runSettings")}
          <span className="muted mission-create-section-values" data-testid="create-run-settings-summary">
            {" · "}
            {runSettingsSummary}
          </span>
        </summary>
        <fieldset
          className="mission-create-field mission-create-review"
          data-testid="create-review-mode"
          data-arrowed={reviewArrowed || undefined}
          onKeyDown={(e) => { if (e.key.startsWith("Arrow")) setReviewArrowed(true); }}
        >
          <legend>{t("missions.create.reviewMode")}</legend>
          <label className="mission-create-check">
            <input
              type="radio"
              name={reviewGroupName}
              checked={requireReview}
              disabled={submitting}
              data-testid="create-review-include"
              onChange={() => setReviewChoice(true)}
            />
            {t("missions.create.reviewInclude")}
          </label>
          <label className="mission-create-check">
            <input
              type="radio"
              name={reviewGroupName}
              checked={!requireReview}
              disabled={submitting}
              data-testid="create-review-skip"
              onChange={() => setReviewChoice(false)}
            />
            {t("missions.create.reviewSkip")}
          </label>
        </fieldset>

        <div className="mission-create-field">
          <label>
            <span>{t("missions.create.parallel")}</span>
            <input
              type="number"
              min={1}
              max={4}
              value={emptyCount === "parallel" ? "" : maxParallel}
              disabled={submitting}
              data-testid="create-parallel"
              onChange={(e) => {
                setEmptyCount(e.target.value === "" ? "parallel" : null);
                setMaxParallel(Math.min(4, Math.max(1, Math.trunc(Number(e.target.value)) || 1)));
              }}
              onBlur={() => setEmptyCount(null)}
            />
          </label>
          <label>
            <span>{t("missions.create.timeLimitMinutes")}</span>
            <input
              type="number"
              min={1}
              max={MAX_TIME_LIMIT_MINUTES}
              step={timeLimitMs % MINUTE_MS === 0 ? 1 : "any"}
              inputMode="numeric"
              value={timeLimitText}
              disabled={submitting}
              data-testid="create-time-limit"
              onKeyDown={(e) => {
                if (NON_INTEGER_KEYS.has(e.key)) e.preventDefault();
              }}
              onChange={(e) => {
                setTimeLimitText(e.target.value);
                commitTimeLimit(e.target.value);
              }}
              onBlur={() => {
                // 유효한 입력은 onChange에서 반영한다. 재시도의 분 미만 단위는 그대로 유지한다.
                setTimeLimitText(String(timeLimitMs / MINUTE_MS));
              }}
            />
          </label>
          <label>
            <span>{t("missions.create.costCap")}</span>
            <input
              ref={costInput}
              type="text"
              inputMode="decimal"
              value={costCap}
              disabled={submitting}
              placeholder="5.00"
              data-testid="create-cost-cap"
              aria-invalid={costError ? true : undefined}
              aria-describedby={costError ? costErrorId : undefined}
              onChange={(e) => {
                setCostCap(e.target.value);
                if (costError && parseCostCap(e.target.value) !== undefined) setValidationError(null);
              }}
            />
          </label>
          {costError && (
            <div className="mission-create-notice" id={costErrorId} data-testid="create-error">
              <MissionErrorNotice error={costError} />
            </div>
          )}
          <label>
            <span>{t("missions.cost.unknownPolicy")}</span>
            <select value={unknownCost ?? selectedTemplate?.policy.unknown_cost ?? (showQuickSetup ? "allow_with_notice" : "block")} disabled={submitting} onChange={e=>setUnknownCost(e.target.value as "block" | "allow_with_notice")}>
              <option value="block">{t("missions.cost.blockUnknown")}</option>
              <option value="allow_with_notice">{t("missions.cost.allowUnknown")}</option>
            </select>
          </label>
          <p className="muted">{t("missions.cost.admissionNote")}</p>
          <label className="mission-create-check">
            <input type="checkbox" checked={allowNetwork} disabled={submitting} onChange={(e) => setAllowNetwork(e.target.checked)} />
            {t("missions.create.network")}
          </label>
        </div>
      </details>

      <details className="mission-create-section">
        <summary>{t("missions.create.help")}</summary>
      <div className="mission-create-field mission-retention">
        <span>{t("missions.create.retention")}</span>
        <p className="muted">{t("missions.create.retentionBody")}</p>
      </div>

      <MissionGuide />

      </details>

      {notice ? (
        <div className="mission-create-notice" data-testid="create-error" ref={submitError} tabIndex={-1}>
          <MissionErrorNotice error={withSupportedActions(notice, DIALOG_ACTIONS)} onAction={onErrorAction} />
        </div>
      ) : null}
      {policyCheckReview && (
        <label className="mission-create-check">
          <input type="checkbox" data-testid="create-exclude-unavailable-checks" disabled={submitting}
            checked={policyCheckReview.exclude} onChange={event => {
              setPolicyCheckReview({ ...policyCheckReview, exclude: event.currentTarget.checked });
              if (submissionError?.reasonCode === "policy_checks_unavailable") setValidationError(null);
            }} />
          {t("missions.create.excludeUnavailableChecks", { count: policyCheckReview.count })}
        </label>
      )}
      {createdMission?.groupNoticeKey && (
        <p id={groupWarningId} className="mission-create-notice" data-testid="create-group-warning" role="status">
          {t(createdMission.groupNoticeKey)}
        </p>
      )}
      {startError ? (
        <div className="mission-create-notice mission-create-start-error" data-testid="start-error" ref={startNotice} tabIndex={-1}>
          <MissionErrorNotice
            heading={createdMission?.pendingStartId ? undefined : t("missions.create.startFailedLead")}
            error={withSupportedActions(startError, DIALOG_ACTIONS)}
            onAction={onErrorAction}
          />
          {recreateNeeded ? (
            <button type="button" disabled={submitting} data-testid="create-recreate-head"
              onClick={event => {
                if (event.detail > 1) return;
                void submit(createdMission);
              }}
            >
              {t(startError.reasonCode === "repository_changed" ? "missions.create.recreateRepository" : "missions.create.recreateHead")}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="mission-create-actions" ref={submitActions} tabIndex={-1} role="group" aria-label={progressLabel ?? undefined}>
        <span className="mission-sr-only" role="status">{progressLabel}</span>
        {/* 이유는 단추와 같은 고정 줄에 둔다 — 양식 맨 아래(스크롤 너머)에 있어 "작업 시작"이 왜 안 눌리는지 보이지 않았다. */}
        {submitReason ? (
          <p className="muted mission-create-submit-reason" id={submitReasonId} data-testid="create-submit-reason"
            role={teamError ? "alert" : undefined}>
            {submitReason}
          </p>
        ) : null}
        <button
          type="button"
          className="primary"
          disabled={primaryDisabled}
          aria-describedby={[submitReason && submitReasonId, groupFallbackId, createdMission?.groupNoticeKey && groupWarningId,
            !startPending && bindingErrorIds].filter(Boolean).join(" ") || undefined}
          onClick={event => {
            // 빠른 실패로 버튼이 다시 활성화돼도 같은 더블클릭으로 재시도하지 않는다.
            if (event.detail > 1) return;
            void (startPending ? retryStart() : submit());
          }}
          data-testid={startPending ? "create-retry-start" : "create-submit"}
        >
          {progressLabel ?? t(startPending ? "missions.create.retryStart" : submitLabelKey)}
          {!progressLabel && !startPending && submissionError?.action === "retry" && ` · ${t("missions.error.action.retry")}`}
        </button>
        <button ref={cancelButton} type="button" disabled={submitting} onClick={closeIfIdle}>
          {t("missions.common.cancel")}
        </button>
      </div>
    </div>
  );
}
