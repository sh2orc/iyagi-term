/**
 * ResultReview(05-ui §9): 결과 확인·확정 화면.
 *
 * 상단 요약(고정): 상태 → "확정하려면" 체크리스트 → 확정 버튼(+첫 미충족 이유)
 * → 수정 요청/버리기 → 가져오기 요약.
 * 상세(스크롤): 직접 확인할 항목 → 요구사항 충족표 → 변경 → 검증 → 리뷰 지적
 * → 남은 한계 → 결과 가져오기 → 실행 이력/사용량. 확정 후에는 가져오기를 맨 위로.
 *
 * - 체크리스트는 데몬 `acceptance_ready`의 사본(acceptanceChecklist.ts)이다.
 *   확정 버튼은 phase가 awaiting_acceptance이고 모든 조건을 채웠을 때만 열린다.
 * - 확정은 화면을 열 때 본 candidate에 binding된다. 후보가 바뀌면 disable +
 *   갱신 요구, 확인 체크는 모두 초기화한다.
 * - 원래 브랜치에는 자동 반영이 없다 — 가져오기 명령만 제공한다.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { cyclePanelTab } from "../../app/dialogFocus";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Candidate } from "../../generated/Candidate";
import type { Finding } from "../../generated/Finding";
import type { Mission } from "../../generated/Mission";
import type { FlowResultTarget } from "./flowEvidence";
import type { MissionState } from "../../generated/MissionState";
import type { Task } from "../../generated/Task";
import type { Verification } from "../../generated/Verification";
import { useI18n } from "./resultI18n";
import { useMissionStore, type MissionStoreState } from "./store";
import { useMissionUiStore, type ResultAcks } from "./uiStore";
import {
  selectCandidateFindings,
  selectCandidateVerifications,
  selectCandidateVerificationsInSnapshotOrder,
  selectMissionDecisions,
  selectMissionRuns,
  selectTaskList,
} from "./selectors";
import { getMissionClient } from "./clientAccess";
import {
  inputIntegrityNoteKey,
  missionStateLabelKey,
  phaseLabelKey,
  runStateLabel,
  severityLabel,
  taskStatusDisplay,
  verificationStatusLabelKey,
} from "./labels";
import { isInternalIntegration, newRequestId, useArtifactText } from "./viewUtils";
import { discardArtifactText } from "./bodyCache";
import { ReviewReport, useReviewEvidence } from "./ReviewEvidence";
import { UsageSummary } from "./UsageSummary";
import { FindingReview } from "./FindingReview";
import { ManifestFileList } from "./ManifestFileList";
import {
  formatManifestBytes,
  manifestChangeLabelKey,
  parseCandidateManifest,
  type ManifestEntry,
} from "./manifest";
import {
  acceptanceChecklist,
  acceptancePayload,
  acknowledgementsFor,
  type ReviewEvidence,
  runKey,
  type AcceptanceIssue,
  type AcceptanceSnapshot,
  type CommandStatus,
} from "./acceptanceChecklist";
import { MissionErrorNotice, StaleActionError, missionError, type MissionErrorAction, type MissionUiError } from "./errors";
import { mutateWithResync } from "./mutation";
import { copyText } from "../copyText";
import { ResultImport, ResultImportSummary, useRepositoryHead } from "./ResultImport";
import { useArtifactExcerpt } from "./artifactExcerpt";
import { RunAttestedLabel } from "./RunExitAttestation";
import { WorkspaceCleanup, useWorkspaceUsage } from "./WorkspaceCleanup";
import { workspaceUsageEntry } from "./workspaceUsage";
import "./resultReview.css";

export interface ResultReviewProps {
  mission: Mission;
  initialSection?: FlowResultTarget;
  onBackToBoard?: () => void;
  onRefresh: () => void;
  /** 체크리스트·확인 항목의 할 일 링크(할 일 상세 열기). 없으면 링크를 그리지 않는다. */
  onOpenTask?: (taskId: string) => void;
  /** 체크리스트의 차단 결정 링크(결정 패널 열기). */
  onOpenDecision?: (decisionId: string) => void;
  /** "수정 요청": Lead 대화 입력창으로 이동·포커스. 없으면 버튼을 그리지 않는다. */
  onRequestChanges?: () => void;
  /** "이 결과 버리기"가 보관까지 끝났을 때(되돌리기 토스트·탭 닫기 등). */
  onArchived?: () => void;
}

type AckState = Omit<ResultAcks, "candidateId">;

const NO_ACKS: AckState = { verificationIds: [], humanRequirementIds: [], runKeys: [] };
const EMPTY_VERIFICATIONS: Verification[] = [];
const EMPTY_FINDINGS: Finding[] = [];
const TERMINAL_STATES: ReadonlySet<MissionState> = new Set(["completed", "failed", "cancelled"]);
const CANCELLABLE_STATES: ReadonlySet<MissionState> = new Set(["draft", "running", "pausing", "paused"]);
const ISSUES_PER_ITEM = 5;

function ChecklistIssues({ issues, issueText, issueLink }: {
  issues: readonly AcceptanceIssue[];
  issueText: (issue: AcceptanceIssue) => string;
  issueLink: (issue: AcceptanceIssue) => { label: string; run: () => void } | null;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const more = issues.length - ISSUES_PER_ITEM;
  const renderIssue = (issue: AcceptanceIssue, index: number) => {
    const link = issueLink(issue);
    return <li key={`${issue.code}-${index}`} data-testid="checklist-issue" data-code={issue.code}>
      {issueText(issue)}
      {link && <>{" "}<button type="button" className="link" onClick={link.run} data-testid="checklist-link">
        {link.label}
      </button></>}
    </li>;
  };
  return <ul className="result-review-issues">
    {issues.slice(0, ISSUES_PER_ITEM).map(renderIssue)}
    {more > 0 && <li>
      <button type="button" className="link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? t("missions.result.issuesLess") : t("missions.result.issuesMore", { count: more })}
      </button>
    </li>}
    {expanded && issues.slice(ISSUES_PER_ITEM).map((issue, i) => renderIssue(issue, i + ISSUES_PER_ITEM))}
  </ul>;
}

type DiscardPhase = "idle" | "confirm" | "cancelling" | "waiting" | "archiving" | "done" | "failed";

/** 검증 할 일 제목(`verify: <명령 제목>`)에서 명령 이름만. */
export function verifyCommandTitle(title: string): string {
  return title.startsWith("verify: ") ? title.slice("verify: ".length) : title;
}

function parseCommandSnapshot(text: string): { title: string | null } | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const title = "title" in parsed ? parsed.title : null;
    return { title: typeof title === "string" && title.length > 0 ? title : null };
  } catch {
    return null;
  }
}

function snapshotFor(
  state: MissionStoreState,
  mission: Mission,
  reviewEvidence: ReviewEvidence | null,
): AcceptanceSnapshot {
  const candidateId = mission.candidate_id;
  return {
    mission,
    candidate: candidateId ? state.candidates[candidateId] ?? null : null,
    tasks: selectTaskList(state, mission.id),
    runs: selectMissionRuns(state, mission.id),
    // 무결성 검사는 데몬처럼 snapshot 순서의 첫 통과 검증을 본다(acceptanceChecklist 참고).
    verifications: candidateId ? selectCandidateVerificationsInSnapshotOrder(state, candidateId) : [],
    findings: candidateId ? selectCandidateFindings(state, candidateId) : [],
    decisions: selectMissionDecisions(state, mission.id),
    reviewEvidence,
  };
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sorted = [...b].sort();
  return [...a].sort().every((id, index) => id === sorted[index]);
}

function handleConfirmKey(event: KeyboardEvent<HTMLDivElement>, cancel: () => void) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
  if (event.key === "Tab") return cyclePanelTab(event);
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) cancel();
}

export function ResultReview(props: ResultReviewProps): JSX.Element {
  const { t } = useI18n();
  const { mission } = props;
  const candidateId = mission.candidate_id;
  const candidate = useMissionStore((s) => (candidateId ? s.candidates[candidateId] ?? null : null));
  const tasks = useMissionStore(useShallow((s) => selectTaskList(s, mission.id)));
  const runs = useMissionStore(useShallow((s) => selectMissionRuns(s, mission.id)));
  const decisions = useMissionStore(useShallow((s) => selectMissionDecisions(s, mission.id)));
  const verifications = useMissionStore(
    useShallow((s) => (candidateId ? selectCandidateVerifications(s, candidateId) : EMPTY_VERIFICATIONS)),
  );
  // 확정 체크리스트 입력 — 데몬 snapshot 순서(무결성의 "명령별 첫 통과 검증"이 이 순서를 따른다).
  const checklistVerifications = useMissionStore(
    useShallow((s) => (candidateId ? selectCandidateVerificationsInSnapshotOrder(s, candidateId) : EMPTY_VERIFICATIONS)),
  );
  const findings = useMissionStore(useShallow((s) => (candidateId ? selectCandidateFindings(s, candidateId) : EMPTY_FINDINGS)));
  const review = useReviewEvidence(mission, candidate, tasks, runs);
  const reviewed = review.match;
  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  // 통합 할 일의 실행이 결과의 출처에 들어가는 것은 Integrator가 충돌을 해결했을 때뿐이다. 충돌 없는 통합은 구현 실행만 남긴다.
  const conflictTask = useMemo(() => candidate && tasks.find(task => isInternalIntegration(task) &&
    runs.some(run => run.task_id === task.id && candidate.source_run_ids.includes(run.id))), [candidate, tasks, runs]);

  // accept binding: 이 화면이 확인하기 시작한 candidate(05 §9).
  const boundCandidateIdRef = useRef<string | null>(candidateId);
  const [, setBindingTick] = useState(0);
  useEffect(() => {
    if (boundCandidateIdRef.current === null && candidateId !== null) {
      boundCandidateIdRef.current = candidateId;
      setBindingTick((tick) => tick + 1);
    }
  }, [candidateId]);
  const boundCandidateId = boundCandidateIdRef.current;
  const candidateChanged = boundCandidateId !== null && candidateId !== null && boundCandidateId !== candidateId;

  // 사용자 확인 체크 — 후보가 바뀌면 전부 풀린다. 화면 밖(ui store)에 두어 팀 작업 ↔ 결과·앱 탭을 오가도
  // 남는다 — 예전에는 결과 화면이 다시 그려질 때마다 모두 풀려 확인을 처음부터 다시 눌러야 했다.
  const storedAcks = useMissionUiStore((s) => s.perMission[mission.id]?.resultAcks ?? null);
  const acks: AckState = storedAcks !== null && storedAcks.candidateId === candidateId ? storedAcks : NO_ACKS;
  const acknowledgements = useMemo(() => acknowledgementsFor(acks, runs), [acks, runs]);
  const checklist = useMemo(
    () =>
      acceptanceChecklist(
        { mission, candidate, tasks, runs, verifications: checklistVerifications, findings, decisions, reviewEvidence: reviewed },
        acknowledgements,
      ),
    [mission, candidate, tasks, runs, checklistVerifications, findings, decisions, reviewed, acknowledgements],
  );
  const payload = acceptancePayload(checklist, acknowledgements);
  const accepted = mission.state === "completed" && mission.accepted_at !== null;
  const head = useRepositoryHead(candidate ? mission.repository_path : "", accepted ? 1 : 0);
  // 확정 뒤에만 작업 공간 정리를 제안한다(계약 D — 자동 삭제 없음, 조회 실패는 숨김).
  const workspace = useWorkspaceUsage(mission.id, accepted);

  const [busy, setBusy] = useState(false);
  const accepting = useRef(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [acceptError, setAcceptError] = useState<MissionUiError | null>(null);
  const acceptErrorRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const acceptButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelAccept = () => {
    setConfirmOpen(false);
    acceptButtonRef.current?.focus();
  };
  const confirmOkRef = useRef<HTMLButtonElement | null>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  // 확정 중 초점이 사라지면 실패 시 확인 단추로, 성공 시 결과 제목으로 돌려준다.
  const refocusOk = useRef(false);
  useEffect(() => {
    if (busy || !refocusOk.current) return;
    refocusOk.current = false;
    if (document.activeElement === null || document.activeElement === document.body) {
      (confirmOkRef.current ?? resultHeading.current)?.focus();
    }
  }, [busy]);
  const detailsRef = useRef<HTMLDivElement | null>(null);
  const checklistRef = useRef<HTMLDivElement | null>(null);
  const importHeading = useRef<HTMLHeadingElement>(null);
  const initialTarget = useRef(props.initialSection);
  useEffect(() => {
    const target = initialTarget.current;
    if (!target) return;
    initialTarget.current = undefined;
    const section = typeof target === "string" ? target : target.section;
    const root = section === "checklist" ? checklistRef.current : detailsRef.current;
    const heading = section === "summary" ? resultHeading.current
      : section === "checklist" ? root?.querySelector<HTMLElement>("h4")
      : root?.querySelector<HTMLElement>(`[data-anchor="${section}"] > h4`);
    // A finding may disappear while the result view loads. Never focus a different row or its dismiss form.
    const item = root && typeof target !== "string" && target.candidateId === candidateId
      ? [...root.querySelectorAll<HTMLElement>("li[data-anchor]")].find(node => node.dataset.anchor === target.anchor)
      : null;
    const destination = item ?? heading ?? resultHeading.current;
    destination?.focus({ preventScroll: true });
    destination?.scrollIntoView?.({ block: "start" });
  }, [candidateId]);

  const acceptBlocked = accepted || candidateChanged || candidate === null || !checklist.ready;
  useEffect(() => {
    if (confirmOpen) confirmRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [confirmOpen]);
  useEffect(() => {
    const focus = document.activeElement;
    if (!acceptError || !focus || !confirmRef.current?.contains(focus)) return;
    // 좁은 요약 영역에서도 오류를 보여 주되, 긴 안내가 현재 단추를 밀어내지 않게 한다.
    acceptErrorRef.current?.scrollIntoView?.({ block: "nearest" });
    focus.scrollIntoView?.({ block: "nearest" });
  }, [acceptError]);

  // ------------------------------------------------------------ 문구 도우미

  const taskTitle = (taskId: string) => tasksById.get(taskId)?.title ?? t("missions.result.unknownTask");
  const commandName = (commandId: string): string => {
    const owner = tasks.find((task) => task.kind === "verify" && task.contract.verification_ids.includes(commandId));
    return owner ? verifyCommandTitle(owner.title) : commandId;
  };
  const runAttempt = (runId: string) => runs.find((run) => run.id === runId)?.attempt ?? 0;

  const issueText = (issue: AcceptanceIssue): string => {
    switch (issue.code) {
      case "mission_not_running":
        return t("missions.result.issue.missionNotRunning", { state: t(missionStateLabelKey(issue.state)) });
      case "not_awaiting_acceptance":
        return t("missions.result.issue.notAwaitingAcceptance", { phase: t(phaseLabelKey(issue.phase)) });
      case "candidate_missing":
        return t("missions.result.issue.candidateMissing");
      case "required_task_not_succeeded":
        return t("missions.result.issue.requiredTask", {
          task: taskTitle(issue.taskId),
          state: t(taskStatusDisplay(issue.state, null).labelKey),
        });
      case "verification_missing":
        return t("missions.result.issue.verificationMissing", { command: commandName(issue.commandId) });
      case "verification_not_passed_on_candidate":
        return t("missions.result.issue.verificationNotPassed", {
          command: commandName(issue.commandId),
          status: t(verificationStatusLabelKey(issue.status)),
        });
      case "integrity_policy_unmet":
        return t("missions.result.issue.integrityUnmet", { command: commandName(issue.commandId) });
      case "observed_not_acknowledged":
        return t("missions.result.issue.observedUnacknowledged", { command: commandName(issue.commandId) });
      case "review_incomplete":
        if (review.expired) return t("missions.error.code.contentExpired");
        if (review.status === "failed" || review.status === "loading" || review.status === "other") {
          return t(`missions.flow.reviewEvidence.${review.status}`);
        }
        return t("missions.result.issue.reviewIncomplete");
      case "open_finding": {
        const found = findings.find((item) => item.id === issue.findingId);
        return t("missions.result.issue.openFinding", {
          severity: severityLabel(t, issue.severity),
          location: found?.path ? ` (${found.path}${found.line !== null ? `:${found.line}` : ""})` : "",
        });
      }
      case "human_check_missing": {
        const requirement = mission.requirements.find((item) => item.id === issue.requirementId);
        return t("missions.result.issue.humanCheckMissing", { requirement: requirement?.text ?? issue.requirementId });
      }
      case "live_run":
        return t("missions.result.issue.liveRun", {
          task: taskTitle(issue.taskId),
          attempt: runAttempt(issue.runId),
          state: runStateLabel(t, issue.state),
        });
      case "unknown_run":
        return t(issue.hasEvidence ? "missions.result.issue.unknownRunReview" : "missions.result.issue.unknownRunNoEvidence", {
          task: taskTitle(issue.taskId),
          attempt: runAttempt(issue.runId),
          state: runStateLabel(t, issue.state),
        });
      case "open_blocking_decision":
        return t("missions.result.issue.openDecision");
    }
  };

  /** 상세 영역의 data-anchor 대상으로 스크롤하고 포커스한다. */
  const reveal = (anchor: string) => {
    const root = detailsRef.current;
    if (!root) return;
    const target = [...root.querySelectorAll<HTMLElement>("[data-anchor]")].find((element) => element.dataset.anchor === anchor);
    if (!target) return;
    target.scrollIntoView?.({ block: "nearest" });
    const focusable = target.querySelector<HTMLElement>("input:not(:disabled), textarea, button") ?? target;
    focusable.focus?.();
  };

  const openTaskLink = (taskId: string | null) =>
    taskId && props.onOpenTask ? { label: t("missions.result.openTask"), run: () => props.onOpenTask?.(taskId) } : null;

  const issueLink = (issue: AcceptanceIssue): { label: string; run: () => void } | null => {
    switch (issue.code) {
      case "required_task_not_succeeded":
      case "live_run":
        return openTaskLink(issue.taskId);
      case "verification_missing":
        return openTaskLink(issue.taskId) ?? { label: t("missions.result.showRequirements"), run: () => reveal("requirements") };
      case "verification_not_passed_on_candidate":
      case "integrity_policy_unmet":
        return { label: t("missions.result.showVerification"), run: () => reveal(`verification:${issue.verificationId}`) };
      case "observed_not_acknowledged":
        return { label: t("missions.result.showConfirmations"), run: () => reveal(`ack-verification:${issue.verificationId}`) };
      case "review_incomplete":
        if (review.status === "loading") return null;
        if (review.status === "failed" && !review.expired) return { label: t("missions.common.retry"), run: () => {
          checklistRef.current?.querySelector<HTMLElement>('[data-anchor="checklist:review"]')?.focus();
          review.retry();
        }};
        return openTaskLink(issue.taskId);
      case "open_finding":
        return { label: t("missions.result.showFinding"), run: () => reveal(`finding:${issue.findingId}`) };
      case "human_check_missing":
        return { label: t("missions.result.showConfirmations"), run: () => reveal(`ack-requirement:${issue.requirementId}`) };
      case "unknown_run":
        return issue.hasEvidence
          ? { label: t("missions.result.showConfirmations"), run: () => reveal(`ack-run:${issue.runId}`) }
          : openTaskLink(issue.taskId);
      case "open_blocking_decision":
        return props.onOpenDecision
          ? { label: t("missions.result.openDecision"), run: () => props.onOpenDecision?.(issue.decisionId) }
          : null;
      default:
        return null;
    }
  };

  const onErrorAction = (action: MissionErrorAction) => {
    if (action === "resync") props.onRefresh();
  };

  // ------------------------------------------------------------ 확정

  const accept = async () => {
    if (accepting.current) return;
    const client = getMissionClient();
    if (!client) {
      setAcceptError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    const bound = boundCandidateIdRef.current;
    if (bound === null || candidateChanged || acceptBlocked) return;
    // 실패 후 확인창을 닫았다면 오류 안내의 재시도도 다시 확인을 거친다.
    if (!confirmOpen) {
      setAcceptError(null);
      setConfirmOpen(true);
      return;
    }
    const expected = payload;
    const ackState = acks;
    const reviewedNow = reviewed;
    refocusOk.current = true;
    accepting.current = true;
    let submitted = false;
    setBusy(true);
    setAcceptError(null);
    try {
      await mutateWithResync(mission.id, (latest) => {
        // 같은 후보이고, 최신 snapshot에서도 체크한 대상이 그대로 유효할 때만 보낸다.
        if (latest.candidate_id === null || latest.candidate_id !== bound) return null;
        const snapshot = snapshotFor(useMissionStore.getState(), latest, reviewedNow);
        const latestAcks = acknowledgementsFor(ackState, snapshot.runs);
        const current = acceptanceChecklist(snapshot, latestAcks);
        if (!current.ready) return null;
        const next = acceptancePayload(current, latestAcks);
        if (
          !sameIds(next.verificationIds, expected.verificationIds) ||
          !sameIds(next.humanRequirementIds, expected.humanRequirementIds) ||
          !sameIds(next.reconciledRunIds, expected.reconciledRunIds)
        ) {
          return null;
        }
        submitted = true;
        return client.missionAccept({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          candidate_id: latest.candidate_id,
          acknowledged_verification_ids: next.verificationIds,
          human_requirement_ids: next.humanRequirementIds,
          ...(next.reconciledRunIds.length > 0 ? { acknowledged_reconciled_run_ids: next.reconciledRunIds } : {}),
        });
      });
      setConfirmOpen(false);
      props.onRefresh();
    } catch (cause) {
      // 확정은 끝나고 응답만 유실됐을 수 있다. 재시도를 안내하기 전에 완료 여부를 확인한다.
      if (submitted && client === getMissionClient()) {
        const { missions, syncMission } = useMissionStore.getState();
        if (missions[mission.id]?.state === "running") await syncMission(mission.id);
        const current = useMissionStore.getState().missions[mission.id];
        if (client === getMissionClient() && current?.state === "completed" && current.accepted_at !== null) {
          setConfirmOpen(false);
          return;
        }
      }
      setAcceptError(missionError(t, cause));
    } finally {
      accepting.current = false;
      setBusy(false);
    }
  };

  // ------------------------------------------------------------ 버리기

  const [discardPhase, setDiscardPhase] = useState<DiscardPhase>("idle");
  const discardButtonRef = useRef<HTMLButtonElement>(null);
  const cancelDiscard = () => {
    setDiscardPhase("idle");
    discardButtonRef.current?.focus();
  };
  const [discardError, setDiscardError] = useState<MissionUiError | null>(null);
  const discardErrorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (discardError && document.activeElement === document.body) discardErrorRef.current?.focus();
  }, [discardError]);
  const discardBusy = discardPhase === "cancelling" || discardPhase === "archiving";

  const archive = async () => {
    const client = getMissionClient();
    if (!client) {
      setDiscardError(missionError(t, new Error(t("missions.sync.noClient"))));
      setDiscardPhase("failed");
      return;
    }
    setDiscardPhase("archiving");
    try {
      await mutateWithResync(mission.id, (latest) =>
        TERMINAL_STATES.has(latest.state) && latest.accepted_at === null && latest.archived_at === null
          ? client.missionControl({
              request_id: newRequestId(),
              mission_id: latest.id,
              expected_revision: latest.revision,
              action: "archive",
            })
          : null,
      );
      setDiscardPhase("done");
      props.onRefresh();
      props.onArchived?.();
    } catch (cause) {
      if (useMissionStore.getState().missions[mission.id]?.archived_at) {
        setDiscardPhase("done");
        props.onArchived?.();
        return;
      }
      setDiscardError(missionError(t, cause));
      setDiscardPhase("failed");
    }
  };

  const discard = async () => {
    const client = getMissionClient();
    setDiscardError(null);
    if (!client) {
      setDiscardError(missionError(t, new Error(t("missions.sync.noClient"))));
      setDiscardPhase("failed");
      return;
    }
    const current = useMissionStore.getState().missions[mission.id] ?? mission;
    // 화면 갱신 직전의 확인 클릭을 이 창에서 보관한 것으로 처리하지 않는다.
    if (current.archived_at !== null) {
      setDiscardPhase("idle");
      return;
    }
    if (CANCELLABLE_STATES.has(current.state)) {
      setDiscardPhase("cancelling");
      try {
        await mutateWithResync(mission.id, (latest) =>
          CANCELLABLE_STATES.has(latest.state)
            ? client.missionControl({
                request_id: newRequestId(),
                mission_id: latest.id,
                expected_revision: latest.revision,
                action: "cancel",
              })
            : null,
        );
      } catch (cause) {
        const now = useMissionStore.getState().missions[mission.id];
        // 이미 누가 중단했으면 이어서 종료를 기다린다.
        if (!(cause instanceof StaleActionError && now && !CANCELLABLE_STATES.has(now.state))) {
          setDiscardError(missionError(t, cause));
          setDiscardPhase("failed");
          return;
        }
      }
      props.onRefresh();
    }
    setDiscardPhase("waiting");
  };

  // 중단 요청 후 종료(cancelled 등)가 확인되면 보관한다.
  useEffect(() => {
    // 다른 창에서 먼저 확정한 결과는 버리기 확인과 중단 대기를 모두 끝낸다.
    if (accepted || (discardPhase === "confirm" && mission.archived_at !== null)) {
      setDiscardPhase("idle");
      setDiscardError(null);
      return;
    }
    if (discardPhase !== "waiting") return;
    if (!TERMINAL_STATES.has(mission.state)) return;
    if (mission.archived_at !== null) {
      setDiscardPhase("done");
      props.onArchived?.();
      return;
    }
    void archive();
    // archive/props는 매 렌더 새로 만들어진다 — 상태 전이만 감시한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [discardPhase, mission.state, mission.archived_at, accepted]);

  // ------------------------------------------------------------ 렌더

  const backToBoard = props.onBackToBoard && <button type="button" className="result-back-to-board" onClick={props.onBackToBoard}>
    ← {t("missions.flow.back")}
  </button>;
  if (candidateId === null) {
    return (
      <section className="mission-result result-review" data-testid="result-review">
        <div className="result-review-summary">
          <header className="mission-result-header">
            <h3 ref={resultHeading} tabIndex={-1}>{t("missions.result.title")}</h3>
            {backToBoard}
          </header>
          <p className="muted">{t("missions.result.noCandidate")}</p>
        </div>
      </section>
    );
  }

  const status = (() => {
    if (accepted) return { text: t("missions.result.statusAccepted"), tone: "ok" };
    if (mission.state !== "running") return { text: t(missionStateLabelKey(mission.state)), tone: "muted" };
    if (mission.phase !== "awaiting_acceptance") {
      return { text: t("missions.result.statusPhase", { phase: t(phaseLabelKey(mission.phase)) }), tone: "muted" };
    }
    return checklist.ready && !candidateChanged
      ? { text: t("missions.result.statusReady"), tone: "ok" }
      : { text: t("missions.result.statusBlocked"), tone: "review" };
  })();

  const firstIssue = checklist.issues[0] ?? null;
  const blockReason = accepted || candidateChanged
    ? null
    : candidate === null
      ? t("missions.result.candidateLoading")
      : firstIssue
        ? issueText(firstIssue)
        : null;

  const humanChecks = mission.requirements.filter((requirement) => requirement.human_check);
  const observed = verifications.filter((verification) => checklist.observedVerificationIds.includes(verification.id));
  const uncertain = checklist.uncertainRuns;
  const hasConfirmations = humanChecks.length > 0 || observed.length > 0 || uncertain.length > 0;
  const openFindings = findings.filter((finding) => finding.resolution === "open");
  const confirmDisabled = accepted || busy;
  const toggle = (field: "verificationIds" | "humanRequirementIds" | "runKeys", id: string, checked: boolean) => {
    if (candidateId === null) return;
    const ui = useMissionUiStore.getState();
    const stored = ui.getUi(mission.id).resultAcks;
    const current = stored !== null && stored.candidateId === candidateId ? stored : { ...NO_ACKS, candidateId };
    ui.patchUi(mission.id, {
      resultAcks: {
        ...current,
        [field]: checked ? [...current[field].filter((item) => item !== id), id] : current[field].filter((item) => item !== id),
      },
    });
  };
  const showImport = () => {
    importHeading.current?.focus({ preventScroll: true });
    importHeading.current?.scrollIntoView?.({ block: "start" });
  };
  const canDiscard = !accepted && mission.archived_at === null;

  const importSection = candidate ? (
    <section
      className={`mission-result-section result-review-import-section${accepted ? " emphasized" : ""}`}
      data-anchor="import"
    >
      <h4 ref={importHeading} tabIndex={-1}>{t("missions.result.importTitle")}</h4>
      <ResultImport mission={mission} candidate={candidate} head={head} accepted={accepted} />
    </section>
  ) : null;

  return (
    <section className="mission-result result-review" data-testid="result-review">
      <div className="result-review-summary" data-testid="result-summary">
        <header className="mission-result-header">
          <h3 ref={resultHeading} tabIndex={-1}>{t("missions.result.title")}</h3>
          <span className={`mission-result-status result-review-status tone-${status.tone}`} data-testid="result-status">
            {status.text}
          </span>
          {backToBoard}
        </header>

        {candidateChanged ? (
          <p className="mission-area-error" role="alert" data-testid="candidate-changed">
            {t("missions.result.candidateChanged")}{" "}
            <button
              type="button"
              className="link"
              onClick={() => {
                boundCandidateIdRef.current = candidateId;
                setBindingTick((tick) => tick + 1);
                props.onRefresh();
              }}
            >
              {t("missions.result.refresh")}
            </button>
          </p>
        ) : null}

        {checklist.experimentalTaskIds.length > 0 ? (
          <p className="mission-experimental-warning" data-testid="result-experimental-warning">
            <span aria-hidden="true">⚠ </span>
            {t("missions.experimentalRun.resultWarning")}
          </p>
        ) : null}

        {conflictTask ? (
          <p className="result-review-conflict" data-testid="result-conflict-resolved">
            <span className="result-review-glyph" aria-hidden="true">✓</span>{" "}
            {t("missions.integration.resolved")}
            {props.onOpenTask ? <>{" "}<button type="button" className="link" onClick={() => props.onOpenTask?.(conflictTask.id)}>
              {t("missions.result.openTask")}
            </button></> : null}
          </p>
        ) : null}

        {accepted ? (
          <>
            <p className="result-review-accepted" role="status" data-testid="accepted-notice">
              {t("missions.result.acceptedNotice")}
            </p>
            <WorkspaceCleanup
              missionId={mission.id}
              entry={workspaceUsageEntry(workspace.usage, mission.id)}
              variant="suggest"
              onRefresh={workspace.refresh}
            />
          </>
        ) : (
          <div ref={checklistRef} className="result-review-checklist" data-testid="acceptance-checklist">
            <h4 tabIndex={-1}>{t("missions.result.checklistTitle")}</h4>
            <ul>
              {checklist.items.map((item) => (
                <li
                  key={item.category}
                  className={item.ok ? "ok" : "unmet"}
                  data-anchor={`checklist:${item.category}`}
                  tabIndex={-1}
                  data-testid={`checklist-${item.category}`}
                  data-ok={item.ok ? "true" : "false"}
                >
                  <span className="result-review-glyph" aria-hidden="true">{item.ok ? "✓" : "✗"}</span>
                  <span className="result-review-sr-only">
                    {item.ok ? t("missions.result.checkMet") : t("missions.result.checkUnmet")}
                  </span>{" "}
                  <span>{t(`missions.result.check.${item.category}`)}</span>
                  {item.issues.length > 0 && <ChecklistIssues key={candidateId} issues={item.issues}
                    issueText={issueText} issueLink={issueLink} />}
                </li>
              ))}
              {checklist.experimentalTaskIds.length > 0 ? (
                // 정보 행: 확정을 막지 않는다(ok 판정·issues와 무관).
                <li className="info" data-testid="checklist-experimental" data-ok="true">
                  <span className="result-review-glyph" aria-hidden="true">ⓘ</span>{" "}
                  <span>{t("missions.experimentalRun.checklistInfo", { count: checklist.experimentalTaskIds.length })}</span>
                </li>
              ) : null}
            </ul>
          </div>
        )}

        {accepted ? null : (
          <div className="result-review-accept-row">
            <button
              ref={acceptButtonRef}
              type="button"
              className="primary mission-result-accept"
              disabled={busy || acceptBlocked}
              onClick={() => {
                setAcceptError(null);
                setConfirmOpen(true);
              }}
              data-testid="accept-button"
            >
              {t("missions.result.acceptAction")}
            </button>
            {blockReason ? (
              <span className="result-review-block-reason" data-testid="accept-blocked-reason">
                {blockReason}
              </span>
            ) : null}
          </div>
        )}

        {confirmOpen && !accepted ? (
          <div
            className="mission-inline-confirm result-review-confirm"
            role="alertdialog"
            aria-labelledby={`accept-title-${mission.id}`}
            data-testid="accept-confirm"
            ref={confirmRef}
            onKeyDown={event => handleConfirmKey(event, cancelAccept)}
          >
            <h4 id={`accept-title-${mission.id}`}>{t("missions.result.acceptConfirmTitle")}</h4>
            <p>
              {t("missions.result.acceptConfirmBody", {
                n: payload.verificationIds.length,
                m: payload.humanRequirementIds.length + payload.reconciledRunIds.length,
              })}
            </p>
            <div className="result-review-confirm-actions">
              <button
                ref={confirmOkRef}
                type="button"
                className="primary"
                disabled={busy || acceptBlocked}
                onClick={() => void accept()}
                data-testid="accept-confirm-ok"
              >
                {busy ? t("missions.result.accepting") : t("missions.result.acceptAction")}
              </button>
              {/* 되돌릴 수 없는 확정이라 열리면 취소에 초점을 두고, 취소하면 확정 단추로 돌아간다(정리·작업 취소 확인창과 같다). */}
              <button
                type="button"
                autoFocus
                aria-keyshortcuts="Escape"
                onClick={cancelAccept}
                data-testid="accept-confirm-cancel"
              >
                {t("missions.common.cancel")}
              </button>
            </div>
          </div>
        ) : null}
        {acceptError && !accepted ? (
          <div ref={acceptErrorRef}>
            <MissionErrorNotice error={acceptError} onAction={onErrorAction} onRetry={() => void accept()} />
          </div>
        ) : null}

        {accepted ? null : (
          <div className="result-review-actions">
            {props.onRequestChanges && CANCELLABLE_STATES.has(mission.state) ? (
              <button type="button" onClick={props.onRequestChanges} data-testid="request-changes">
                {t("missions.result.requestChanges")}
              </button>
            ) : null}
            {canDiscard ? (
              <button
                type="button"
                disabled={discardBusy || discardPhase === "waiting" || discardPhase === "done"}
                onClick={() => {
                  setDiscardError(null);
                  setDiscardPhase("confirm");
                }}
                ref={discardButtonRef}
                data-testid="discard-button"
              >
                {t("missions.result.discard")}
              </button>
            ) : null}
          </div>
        )}
        {discardPhase === "confirm" ? (
          <div
            className="mission-inline-confirm result-review-confirm"
            role="alertdialog"
            aria-labelledby={`discard-title-${mission.id}`}
            aria-describedby={`discard-body-${mission.id}`}
            data-testid="discard-confirm"
            onKeyDown={event => handleConfirmKey(event, cancelDiscard)}
          >
            <h4 id={`discard-title-${mission.id}`}>{t("missions.result.discardTitle")}</h4>
            <p id={`discard-body-${mission.id}`}>{t("missions.result.discardBody")}</p>
            <div className="result-review-confirm-actions">
              <button type="button" className="danger" onClick={() => void discard()} data-testid="discard-confirm-ok">
                {t("missions.result.discardAction")}
              </button>
              <button type="button" autoFocus aria-keyshortcuts="Escape" onClick={cancelDiscard} data-testid="discard-confirm-cancel">
                {t("missions.common.cancel")}
              </button>
            </div>
          </div>
        ) : null}
        {discardPhase === "cancelling" || discardPhase === "waiting" || discardPhase === "archiving" ? (
          <p className="muted" role="status" data-testid="discard-status">
            {t("missions.result.discardStopping")}
          </p>
        ) : null}
        {discardPhase === "done" ? (
          <p role="status" data-testid="discard-status">
            {t("missions.result.discardDone")}
          </p>
        ) : null}
        {discardError ? (
          <div ref={discardErrorRef} tabIndex={-1}>
            <MissionErrorNotice error={discardError} onAction={onErrorAction} onRetry={() => void discard()} />
          </div>
        ) : null}

        {candidate ? (
          <ResultImportSummary mission={mission} candidate={candidate} head={head} accepted={accepted} onShowDetails={showImport} />
        ) : null}
      </div>

      <div className="result-review-details" ref={detailsRef} data-testid="result-details">
        {accepted ? importSection : null}

        {hasConfirmations && !accepted ? (
          <section className="mission-result-section result-review-confirmations" data-anchor="confirmations" data-testid="human-confirmations">
            <h4>{t("missions.result.confirmTitle")}</h4>
            <p className="muted">{t("missions.result.confirmHelp")}</p>
            {humanChecks.length > 0 ? (
              <ul className="result-review-checks">
                {humanChecks.map((requirement) => (
                  <li key={requirement.id} data-anchor={`ack-requirement:${requirement.id}`}>
                    <label>
                      <input
                        type="checkbox"
                        checked={acks.humanRequirementIds.includes(requirement.id)}
                        disabled={confirmDisabled}
                        onChange={(event) => toggle("humanRequirementIds", requirement.id, event.target.checked)}
                        data-testid="human-check"
                      />{" "}
                      {t("missions.result.confirmHuman", { requirement: requirement.text })}
                    </label>
                  </li>
                ))}
              </ul>
            ) : null}
            {observed.length > 0 ? (
              <ul className="result-review-checks" data-testid="observed-acknowledgements">
                {observed.map((verification) => (
                  <li key={verification.id} data-anchor={`ack-verification:${verification.id}`}>
                    <label>
                      <input
                        type="checkbox"
                        checked={acks.verificationIds.includes(verification.id)}
                        disabled={confirmDisabled}
                        onChange={(event) => toggle("verificationIds", verification.id, event.target.checked)}
                        data-testid="observed-check"
                      />{" "}
                      {t("missions.result.confirmObserved", {
                        command: tasksById.has(verification.task_id)
                          ? verifyCommandTitle(taskTitle(verification.task_id))
                          : t("missions.result.verificationUnnamed"),
                      })}
                    </label>
                  </li>
                ))}
              </ul>
            ) : null}
            {uncertain.length > 0 ? (
              <div className="mission-reconciled-accept" data-testid="reconciled-accept-review">
                <p>{t("missions.result.uncertainReview")}</p>
                <ul className="result-review-checks">
                  {uncertain.map((item) => {
                    const run = runs.find((candidateRun) => candidateRun.id === item.runId);
                    const key = run ? runKey(run) : item.runId;
                    const params = { task: taskTitle(item.taskId), attempt: item.attempt, state: runStateLabel(t, item.state) };
                    return (
                      <li key={item.runId} data-anchor={`ack-run:${item.runId}`} data-testid="reconciled-run">
                        <label>
                          <input
                            type="checkbox"
                            disabled={!item.hasEvidence || confirmDisabled}
                            checked={item.hasEvidence && acks.runKeys.includes(key)}
                            onChange={(event) => toggle("runKeys", key, event.target.checked)}
                            data-testid="reconciled-check"
                          />{" "}
                          {t("missions.result.confirmRun", params)}
                        </label>
                        {run ? <RunAttestedLabel run={run} /> : null}
                        {item.hasEvidence ? null : (
                          <p className="muted result-review-disabled-reason" data-testid="reconciled-unended">
                            {t("missions.result.confirmRunUnended", params)}
                          </p>
                        )}
                        {props.onOpenTask ? (
                          <button type="button" className="link" onClick={() => props.onOpenTask?.(item.taskId)} data-testid="reconciled-open-task">
                            {t("missions.result.openDetail")}
                          </button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
          </section>
        ) : null}

        {/* 요구사항 충족표 — 명령별로 현재 후보에서 통과 1건 이상이면 ✓ */}
        <section className="mission-result-section" data-anchor="requirements" tabIndex={-1}>
          <h4>{t("missions.result.requirements")}</h4>
          <table className="mission-req-table" data-testid="req-table">
            <caption className="result-review-sr-only">{t("missions.result.requirements")}</caption>
            <thead className="result-review-sr-only">
              <tr>
                <th scope="col">{t("missions.result.requirementsStatusColumn")}</th>
                <th scope="col">{t("missions.result.requirementsTextColumn")}</th>
                <th scope="col">{t("missions.result.requirementsVerificationColumn")}</th>
              </tr>
            </thead>
            <tbody>
              {mission.requirements.map((requirement) => {
                const evidence = checklist.requirements.find((item) => item.requirementId === requirement.id);
                const rowStatus = evidence?.status ?? "missing";
                return (
                  <tr key={requirement.id} data-testid="req-row" data-status={rowStatus}>
                    <td className="result-review-req-glyph" data-testid="req-status">
                      {rowStatus === "no_command" ? null : (
                        <span role="img" aria-label={t(`missions.result.commandStatus.${rowStatus}`)}>{glyphFor(rowStatus)}</span>
                      )}
                    </td>
                    <td className="mission-req-text">{requirement.text}</td>
                    <td>
                      {requirement.verification_ids.length === 0 ? (
                        <span className="muted">{t("missions.result.requirementNoVerification")}</span>
                      ) : (
                        <ul className="result-review-req-commands">
                          {requirement.verification_ids.map((command) => {
                            const commandStatus = checklist.commands[command]?.status ?? "missing";
                            return (
                              <li key={command} className={`req-command-${commandStatus}`}>
                                <span aria-hidden="true">{glyphFor(commandStatus)}</span> {commandName(command)} ·{" "}
                                {t(`missions.result.commandStatus.${commandStatus}`)}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                      {requirement.human_check ? (
                        <span className="mission-req-human">{t("missions.result.requirementHuman")}</span>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>

        <CandidateChanges key={candidate?.manifest_ref.id} candidate={candidate} />

        <section className="mission-result-section" data-anchor="verification">
          <h4 tabIndex={-1}>{t("missions.result.verification")}</h4>
          {verifications.length === 0 ? (
            <p className="muted">{t("missions.detail.verificationEmpty")}</p>
          ) : (
            <ul className="mission-verification-list result-review-verifications">
              {verifications.map((verification) => (
                <VerificationItem key={verification.id} verification={verification} task={tasksById.get(verification.task_id) ?? null} />
              ))}
            </ul>
          )}
        </section>

        <section className="mission-result-section" data-anchor="findings">
          <h4 tabIndex={-1}>{t("missions.result.findingsTitle")}</h4>
          <ReviewReport key={candidateId} review={review} />
          {findings.length === 0 ? (
            <p className="muted">{t("missions.result.noFindingsText")}</p>
          ) : (
            <ul className="mission-findings-list">
              {findings.map((finding) => (
                <FindingReview key={finding.id} mission={mission} finding={finding} disabled={candidateChanged} onRefresh={props.onRefresh} />
              ))}
            </ul>
          )}
        </section>

        <section className="mission-result-section">
          <h4>{t("missions.result.limitations")}</h4>
          {openFindings.length === 0 ? (
            <p className="muted">{t("missions.result.noLimitations")}</p>
          ) : (
            <ul className="mission-limitations" data-testid="result-limitations">
              {openFindings.map((finding) => (
                <li key={finding.id}>
                  {severityLabel(t, finding.severity)}
                  {finding.path ? ` · ${finding.path}` : ""}
                </li>
              ))}
            </ul>
          )}
        </section>

        {accepted ? null : importSection}

        <section className="mission-result-section">
          <h4>{t("missions.result.history")}</h4>
          <UsageSummary runs={runs} />
        </section>
      </div>
    </section>
  );
}

function glyphFor(status: CommandStatus | "no_command"): string {
  switch (status) {
    case "passed":
      return "✓";
    case "failed":
      return "✗";
    case "missing":
      return "–";
    case "no_command":
      return "";
  }
}

/** 후보 변경 목록 — 데몬 manifest(entries[])를 읽는다. */
const CandidateChanges = memo(function CandidateChanges(props: { candidate: Candidate | null }): JSX.Element {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const retry = () => {
    heading.current?.focus({ preventScroll: true });
    setAttempt(current => current + 1);
  };
  return (
    <section className="mission-result-section">
      <h4 ref={heading} tabIndex={-1}>{t("missions.result.changes")}</h4>
      {props.candidate ? (
        <CandidateFileList key={attempt} candidate={props.candidate} onRetry={retry} />
      ) : <p className="muted" role="status" data-testid="result-diff-summary">{t("missions.result.candidateLoading")}</p>}
    </section>
  );
});

function CopyFilePaths({ entries }: { entries: readonly ManifestEntry[] }): JSX.Element {
  const { t } = useI18n();
  const [status, setStatus] = useState<"idle" | "pending" | "copied" | "failed">("idle");
  useEffect(() => {
    if (status !== "copied") return;
    const timer = setTimeout(() => setStatus("idle"), 2500);
    return () => clearTimeout(timer);
  }, [status]);
  const paths = () => entries.map(entry => entry.path).join("\n");
  const label = `${t("terminal.contextMenu.copyCwd")} (${entries.length})`;
  return (
    <div>
      <button type="button" className="result-import-copy" data-testid="copy-result-paths"
        disabled={status === "pending"} onClick={async () => {
          setStatus("pending");
          setStatus(await copyText(paths()) ? "copied" : "failed");
        }}>{label}</button>
      {status === "copied" && <span className="result-import-copied" role="status">{t("missions.result.copied")}</span>}
      {status === "failed" && <>
        <span className="result-import-copy-failed" role="status">{t("missions.result.copyFailed")}</span>
        <textarea readOnly aria-label={label} rows={4} value={paths()} onFocus={event => event.currentTarget.select()} />
      </>}
    </div>
  );
}

function CandidateFileList(props: { candidate: Candidate; onRetry: () => void }): JSX.Element {
  const { t } = useI18n();
  const manifest = useArtifactText(props.candidate.manifest_ref);
  const [changeType, setChangeType] = useState("");
  const { entries, byChange, unreadable } = useMemo(() => {
    const { entries, unreadable } = parseCandidateManifest(manifest.text);
    const byChange = new Map<string, ManifestEntry[]>();
    for (const entry of entries) {
      const group = byChange.get(entry.change);
      if (group) group.push(entry);
      else byChange.set(entry.change, [entry]);
    }
    return { entries, byChange, unreadable };
  }, [manifest.text]);
  const changeLabel = useCallback((change: string) => {
    const key = manifestChangeLabelKey(change);
    return key ? t(key) : change;
  }, [t]);
  // 후보 정보만 바뀌면 ManifestFileList가 이미 펼친 파일 묶음을 재사용할 수 있게 한다.
  const renderFile = useCallback((entry: ManifestEntry) => (
    <li key={entry.path} className={`change-${entry.change}`} data-testid="result-file">
      <span className="result-review-change">{changeLabel(entry.change)}</span>{" "}
      <span className="result-review-path">{entry.path}</span>
      {entry.bytes !== null ? <span className="muted"> · {formatManifestBytes(entry.bytes)}</span> : null}
    </li>
  ), [changeLabel]);
  const commit = props.candidate.commit_oid.slice(0, 10);
  if (manifest.expired) {
    return <p className="muted" role="status" data-testid="result-diff-summary">{t("missions.error.code.contentExpired")}</p>;
  }
  if (manifest.error || (manifest.text !== null && unreadable)) {
    return (
      <>
        <p className="mission-area-error" role="alert" data-testid="result-diff-summary">
          {t("missions.result.changesUnreadable", { commit })}
        </p>
        <button type="button" onClick={() => {
          if (manifest.text !== null) discardArtifactText(getMissionClient(), props.candidate.manifest_ref.id, manifest.text);
          props.onRetry();
        }}>{t("missions.common.retry")}</button>
      </>
    );
  }
  const selectedEntries = byChange.get(changeType) ?? entries;
  return (
    <div>
      <p role="status" data-testid="result-diff-summary">
        {manifest.text === null
          ? t("missions.result.changesLoading", { commit })
          : t("missions.result.changesSummary", { count: entries.length, commit })}
        {changeType && byChange.has(changeType) && ` · ${changeLabel(changeType)} (${selectedEntries.length})`}
      </p>
      {byChange.size > 1 ? (
        <div className="result-review-change-filter" role="group" aria-label={t("missions.result.changeType")}>
          {["", ...byChange.keys()].map(change => (
            <button key={change} type="button" aria-pressed={change === changeType}
              className={`mission-filter-chip${change === changeType ? " active" : ""}`}
              onClick={() => setChangeType(change)}>
              {change ? changeLabel(change) : t("missions.result.allChanges")} ({(byChange.get(change) ?? entries).length})
            </button>
          ))}
        </div>
      ) : null}
      {selectedEntries.length > 0 && (
        <CopyFilePaths key={JSON.stringify([props.candidate.manifest_ref.id, changeType])} entries={selectedEntries} />
      )}
      <ManifestFileList filterKey={changeType} entries={selectedEntries}
        className="mission-changes-list result-review-files">
        {renderFile}
      </ManifestFileList>
    </div>
  );
}

function VerificationItem(props: { verification: Verification; task: Task | null }): JSX.Element {
  const { t } = useI18n();
  const { verification, task } = props;
  const [attempt, setAttempt] = useState(0);
  const snapshot = useArtifactText(task ? null : verification.command_snapshot_ref, attempt);
  const command = !task && snapshot.text !== null ? parseCommandSnapshot(snapshot.text) : null;
  const nameError = !task && !snapshot.expired && (snapshot.error || (snapshot.text !== null && !command));
  const name = task
    ? verifyCommandTitle(task.title)
    : snapshot.expired ? <span role="status">{t("missions.error.code.contentExpired")}</span>
    : nameError ? <span role="alert">{t("missions.result.verificationNameError")}</span>
    : snapshot.text === null ? <span role="status">{t("missions.result.verificationNameLoading")}</span>
    : command?.title ?? t("missions.result.verificationUnnamed");
  return (
    <li
      className={`verification-${verification.status}`}
      data-anchor={`verification:${verification.id}`}
      data-testid="result-verification"
      tabIndex={-1}
    >
      <span aria-hidden="true">{verification.status === "passed" ? "✓" : "✗"}</span>{" "}
      <strong className="result-review-command">{name}</strong> · {t(verificationStatusLabelKey(verification.status))}
      {verification.exit_code !== null ? ` · ${t("missions.result.verificationExit", { code: verification.exit_code })}` : ""}
      {verification.status === "passed" ? (
        <span className="muted"> · {t(inputIntegrityNoteKey(verification.input_integrity))}</span>
      ) : null}
      {nameError ? <button type="button" onClick={event => {
        event.currentTarget.closest("li")?.focus({ preventScroll: true });
        if (snapshot.text !== null) discardArtifactText(getMissionClient(), verification.command_snapshot_ref.id, snapshot.text);
        setAttempt(value => value + 1);
      }}>{t("missions.common.retry")}</button> : null}
      <VerificationLog logRef={verification.log_ref} />
    </li>
  );
}

function VerificationLog(props: { logRef: ArtifactRef }): JSX.Element {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const summary = useRef<HTMLElement>(null);
  const retry = () => {
    summary.current?.focus({ preventScroll: true });
    setAttempt(current => current + 1);
  };
  const bytes = Number(props.logRef.bytes);
  return (
    <details
      className="result-review-log"
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
      data-testid="verification-log"
    >
      <summary ref={summary}>{t("missions.result.logOpen", { size: formatManifestBytes(Number.isFinite(bytes) ? bytes : 0) })}</summary>
      {open ? <VerificationLogBody key={attempt} logRef={props.logRef} onRetry={retry} /> : null}
    </details>
  );
}

function VerificationLogBody(props: { logRef: ArtifactRef; onRetry: () => void }): JSX.Element {
  const { t } = useI18n();
  const { excerpt, error, expired } = useArtifactExcerpt(props.logRef);
  if (expired) return <p className="muted" role="status">{t("missions.error.code.contentExpired")}</p>;
  if (error) return (
    <>
      <p className="mission-area-error" role="alert">{t("missions.result.logError")}</p>
      <button type="button" onClick={props.onRetry}>{t("missions.common.retry")}</button>
    </>
  );
  if (!excerpt) return <p className="muted" role="status">{t("missions.result.logLoading")}</p>;
  return (
    <>
      {excerpt.tail !== null ? (
        <p className="muted" data-testid="verification-log-truncated">
          {t("missions.result.logTruncated", {
            size: formatManifestBytes(excerpt.totalBytes),
            head: formatManifestBytes(excerpt.shownHeadBytes),
            tail: formatManifestBytes(excerpt.shownTailBytes),
          })}
        </p>
      ) : null}
      <pre className="mission-finding-body result-review-log-body" data-testid="verification-log-body">
        {excerpt.head}
        {excerpt.tail !== null ? `\n${t("missions.result.logOmitted")}\n${excerpt.tail}` : ""}
      </pre>
    </>
  );
}

