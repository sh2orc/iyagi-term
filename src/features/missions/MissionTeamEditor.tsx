/**
 * 팀 편집기(05-ui §5): 만든 뒤에도 역할별 모델 연결을 바꾼다.
 *
 * - 대상은 작업 정책이 허용한 역할(`policy.allowed_roles`)이다. lead·builder와,
 *   독립 리뷰가 켜져 있으면 reviewer는 뺄 수 없다(데몬 policy.update와 같은 규칙).
 *   integrator처럼 선택 역할은 `맡기지 않음`으로 뺀다.
 * - 목록은 활성 연결 전부다. 역할이 맡는 할 일 종류를 지원하지 않는 연결은 비활성 +
 *   이유를 보인다 — 임의 모델 대체는 하지 않는다(05 §3).
 * - 저장은 mission.policy.update다. 고른 연결을 `allowed_binding_ids`에 합집합으로
 *   더하기만 하고 빼지 않는다(실행 중인 Run이 쓰는 연결을 지우면 데몬이 거절한다).
 *   사용할 수 없는 대체 연결은 사용자가 제외한 뒤 저장한다.
 * - 기본값은 다음 배정부터 적용한다. 사용자가 고른 시작 전 할 일만 같은 요청에 넣는다.
 * - 저장은 mutateWithResync, 오류는 MissionErrorNotice.
 */

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { Binding } from "../../generated/Binding";
import type { Mission } from "../../generated/Mission";
import type { Role } from "../../generated/Role";
import type { RoleBinding } from "../../generated/RoleBinding";
import type { UnstartedAssignment } from "../../generated/UnstartedAssignment";
import { useI18n } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { missionSwarmCatalog } from "../../i18n/missionSwarmCatalog";
import { roleMembers } from "./configuration";
import { bindingSupportsRole, canAssignRole, canAssignTask, canBackUp, sameBindingSelection, validResourcePolicy } from "./bindingSupport";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { missionReadGuard, useMissionConnectionStore } from "./missionConnection";
import { MissionErrorNotice, missionError, StaleActionError, type MissionUiError } from "./errors";
import { compactBlockedReason, distinctBindingNames, modelText, roleLabel, taskStatusDisplay } from "./labels";
import { blockedByBinding, isDeterministicIntegration, unstartedForTeamChange } from "./executionKind";
import { mutateWithResync } from "./mutation";
import { selectMissionRuns, selectOpenDecisionTaskKey, selectTaskList, taskKeySet } from "./selectors";
import { useMissionStore } from "./store";
import { useRepairLinks } from "./useRepairLinks";
import { bindingBlockKey } from "./usePendingBinding";
import { useMissionUiStore, type TeamEdits } from "./uiStore";
import { newRequestId } from "./viewUtils";
import "./decisions.css";

/**
 * 화면에 두는 역할 순서. 팀 템플릿이 쓰는 네 역할을 앞에 두고 나머지 역할을 뒤에
 * 둔다 — 정책이 허용했거나 이미 배정된 역할만 남기므로, 목록에서 빠진 역할이
 * 저장할 때 조용히 사라지는 일은 없다.
 */
const ROLE_ORDER: readonly Role[] = [
  "lead", "builder", "reviewer", "integrator",
  "researcher", "architect", "test_author", "specialist", "diagnostician", "documenter",
];
/** 데몬 policy.update가 받는 상태. */
registerCatalog("missionSwarm", missionSwarmCatalog);

const EDITABLE_STATES = ["draft", "running", "paused"];
/** 역할을 비울 수 없을 때 select가 쓰는 값. */
const NONE = "";

export interface MissionTeamEditorProps {
  mission: Mission;
  onClose?: () => void;
  onSaved?: () => void;
  onOpenTask?: (taskId: string) => void;
  onOpenSettings?: (bindingId?: string) => void;
}

/** 역할 → 현재 primary 연결 ID(없으면 null). */
function primaryFor(bindings: RoleBinding[], role: Role): string | null {
  return bindings.find((binding) => binding.role === role)?.primary_binding_id ?? null;
}

/** `single`: one model was chosen for the whole team, so the CLIs that share this role leave. */
type TeamEdit = NonNullable<TeamEdits[Role]> & { single?: true };
const EMPTY_EDITS: TeamEdits = {};
const NO_MOVES: UnstartedAssignment[] = [];
const backups = (mission: Pick<Mission, "role_bindings">, role: Role) =>
  mission.role_bindings.find(row => row.role === role)?.fallback_binding_ids ?? [];
const pool = (mission: Pick<Mission, "role_bindings">, role: Role) =>
  mission.role_bindings.find(row => row.role === role)?.pool_binding_ids ?? [];
const sameOrder = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => b[i] === id);
const sameTeam = (a: Pick<Mission, "role_bindings">, b: Pick<Mission, "role_bindings">) =>
  ROLE_ORDER.every(role => primaryFor(a.role_bindings, role) === primaryFor(b.role_bindings, role)
    && sameOrder(backups(a, role), backups(b, role)) && sameOrder(pool(a, role), pool(b, role)));

function withoutRoles(edits: TeamEdits, roles: Role[]): TeamEdits {
  if (!roles.length) return edits;
  const remaining = { ...edits };
  for (const role of roles) delete remaining[role];
  return remaining;
}

/** lead·builder는 언제나, reviewer는 독립 리뷰가 켜져 있을 때 필수다(데몬 start 검사와 같다). */
export function requiredTeamRole(mission: Mission, role: Role): boolean {
  if (role === "lead" || role === "builder") return true;
  return role === "reviewer" && mission.policy.require_independent_review;
}

export function MissionTeamEditor(props: MissionTeamEditorProps): JSX.Element {
  // 저장 응답이 스토어보다 먼저 오면 다음 편집과 저장은 방금 확정된 배정을 기준으로 한다.
  const teamSave = useMissionUiStore(s => s.perMission[props.mission.id]?.teamSave);
  const confirmed = teamSave?.confirmed;
  const withConfirmedTeam = (snapshot: Mission) =>
    confirmed?.id === snapshot.id && BigInt(confirmed.revision) > BigInt(snapshot.revision)
      ? { ...snapshot, ...confirmed }
      : snapshot;
  const mission = withConfirmedTeam(props.mission);
  const { t } = useI18n();
  const titleId = useId();
  const rolesId = useId();
  const hintId = useId();
  const [expanded, setExpanded] = useState<boolean>();
  const missingRequiredId = useId();
  const removedBackupsId = useId();
  const [bindings, setBindings] = useState<Binding[] | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState<MissionUiError | null>(null);
  const edits = useMissionUiStore(s => s.perMission[mission.id]?.teamEdits ?? EMPTY_EDITS);
  const moves = useMissionUiStore(s => s.perMission[mission.id]?.teamMoves ?? NO_MOVES);
  const editing = { status: "editing" as const, confirmed, changedBackupIds: teamSave?.changedBackupIds };
  const selectMoves = (items: UnstartedAssignment[]) => useMissionUiStore.getState().patchUi(mission.id, {
    teamMoves: items, teamSave: editing,
  });
  const setEdits = useCallback((change: (current: TeamEdits) => TeamEdits) => {
    const store = useMissionUiStore.getState();
    const current = store.getUi(mission.id).teamEdits ?? EMPTY_EDITS;
    const next = change(current);
    if (next !== current) store.patchUi(mission.id, { teamEdits: next });
  }, [mission.id]);
  const busy = teamSave?.status === "pending";
  const saved = teamSave?.status === "saved";
  const error = teamSave?.error;
  const sectionRef = useRef<HTMLElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const saveError = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const emptyNotice = useRef<HTMLParagraphElement>(null);
  const editable = EDITABLE_STATES.includes(mission.state);
  const tasks = useMissionStore(s => editable && !mission.archived_at && mission.state !== "draft"
    ? selectTaskList(s, mission.id) : null);
  const blocks = bindingBlockKey(tasks);
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion, getMissionClientVersion);
  const reconnects = useMissionConnectionStore(s => s.reconnects);
  const disconnected = useMissionConnectionStore(s => s.status === "disconnected");
  const checkingMoves = moves.length > 0 && teamSave?.status === "unconfirmed";
  const moveSync = useMissionStore(s => checkingMoves ? s.sync[mission.id] : undefined);
  const awaitingMoves = checkingMoves && (!moveSync?.hasSnapshot || moveSync.loading || moveSync.dirty ||
    moveSync.snapshotConnection?.clientVersion !== clientVersion || moveSync.snapshotConnection.reconnects !== reconnects ||
    moveSync.error !== null || moveSync.revision !== props.mission.revision);
  const movesMatched = useMissionStore(s => {
    if (!moves.length) return true;
    if (!checkingMoves || awaitingMoves) return false;
    return moves.every(move => {
      const task = s.tasks[move.task_id];
      // A same-ID confirmation changes a launch fingerprint absent from the public task.
      return move.previous_binding_id !== move.binding_id && task?.mission_id === mission.id &&
        task.binding_id === move.binding_id && !blockedByBinding(task);
    });
  });
  // A newer snapshot can confirm the assignments, but cannot identify which request wrote them.
  useEffect(() => {
    const expected = teamSave?.expectedTeam;
    const latest = props.mission;
    if (disconnected || teamSave?.status !== "unconfirmed" || !expected || !movesMatched ||
      BigInt(latest.revision) <= BigInt(expected.revision) || !sameTeam(expected, latest)) return;
    if (expected.role_bindings.some(row => [...roleMembers(row), ...row.fallback_binding_ids]
      .some(id => !latest.policy.allowed_binding_ids.includes(id)))) return;
    const store = useMissionUiStore.getState();
    if (store.getUi(latest.id).teamSave !== teamSave) return;
    const { id, revision, policy, role_bindings } = latest;
    store.patchUi(id, { teamMoves: undefined, teamSave: { status: "matched", confirmed: { id, revision, policy, role_bindings } } });
  }, [disconnected, props.mission, teamSave, movesMatched]);
  // 허용 역할 + 이미 배정된 역할(정책과 어긋난 기록도 저장에서 잃지 않는다).
  const roles = ROLE_ORDER.filter(
    (role) => mission.policy.allowed_roles.includes(role) || mission.role_bindings.some((binding) => binding.role === role),
  );

  useEffect(() => {
    let alive = true;
    setBindings(null);
    setLoadError(null);
    if (disconnected) return;
    const client = getMissionClient();
    if (!client) {
      setBindings([]);
      setLoadError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    const connected = missionReadGuard(client);
    client.bindingList().then(
      (result) => {
        if (alive && connected()) setBindings(result.bindings.filter((binding) => binding.enabled));
      },
      (cause) => {
        if (alive && connected()) {
          setBindings([]);
          setLoadError(missionError(t, cause));
        }
      },
    );
    return () => {
      alive = false;
    };
    // 다른 창에서 같은 ID의 모델을 바꿔 실행이 멈추면 현재 설정을 다시 읽는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mission.id, loadAttempt, blocks, clientVersion, reconnects, disconnected]);

  // 메뉴가 사라져도 조회 중 Esc와 Tab을 받는다. 사용자가 옮긴 초점은 응답 후에도 유지한다.
  useEffect(() => {
    const active = document.activeElement;
    if (active && active !== document.body && active !== sectionRef.current) return;
    if (bindings === null) {
      sectionRef.current?.focus();
      return;
    }
    (emptyNotice.current
      ?? sectionRef.current?.querySelector<HTMLSelectElement>('select[aria-invalid="true"]:enabled')
      ?? sectionRef.current?.querySelector<HTMLElement>("select:not(:disabled), button:not(:disabled)"))?.focus();
  }, [bindings]);

  // 변경 안내가 사라져도 편집 중인 체크박스가 접혀 초점을 잃지 않도록 한 번만 펼친다.
  useEffect(() => {
    if (!bindings || !teamSave?.changedBackupIds?.length) return;
    sectionRef.current?.querySelectorAll<HTMLDetailsElement>("details[data-changed-backup]").forEach(details => {
      details.open = true;
    });
  }, [bindings, teamSave?.changedBackupIds]);

  // 저장 결과가 스토어에 반영된 역할은 이후의 원격 변경도 그대로 따라간다.
  useEffect(() => {
    setEdits((current) => {
      const applied = ROLE_ORDER.filter(role => {
        const edit: TeamEdit | undefined = current[role];
        return edit && edit.value === primaryFor(mission.role_bindings, role) && !(edit.single && pool(mission, role).length) &&
          (!edit.fallback || sameOrder(edit.fallback.value, backups(mission, role)));
      });
      return withoutRoles(current, applied);
    });
  }, [mission.role_bindings, setEdits]);

  const pickFor = (role: Role) => edits[role] ? edits[role].value : primaryFor(mission.role_bindings, role);
  const backupsFor = (role: Role) => edits[role]?.fallback?.value ?? backups(mission, role);
  const dropsPool = (role: Role) => !!(edits[role] as TeamEdit | undefined)?.single;
  const poolFor = (role: Role) => dropsPool(role) || pickFor(role) !== primaryFor(mission.role_bindings, role) ? [] : pool(mission, role);
  const assigned = roles.filter(role => requiredTeamRole(mission, role) || pickFor(role));
  const common = (bindings ?? []).filter(b => assigned.every(role => canAssignRole(b, role)));
  const hasBackups = assigned.some(role => backupsFor(role).length > 0);
  const single = !hasBackups && !assigned.some(role => poolFor(role).length) && common.find(b => assigned.every(role => pickFor(role) === b.id));
  // Unassigning an optional role also removes its backups from the saved team.
  const removedBackups = roles.flatMap(role => {
    const remaining = backupsFor(role);
    const removed = backups(mission, role).filter(id => !remaining.includes(id));
    return removed.length ? [{ role, removed }] : [];
  });
  const showCommon = assigned.length > 1 && common.length > 0;
  const teamChanged = roles.some((role) => pickFor(role) !== primaryFor(mission.role_bindings, role) || !!edits[role]?.fallback || dropsPool(role));
  const dirty = moves.length > 0 || teamChanged;
  const matchesConfirmed = confirmed?.id === mission.id && sameTeam(confirmed, mission);
  const showSaved = saved && matchesConfirmed;
  const missingRequired = roles.filter((role) => requiredTeamRole(mission, role) && !pickFor(role));
  // 저장 시 선택 역할까지 모든 배정을 보내므로 기존 연결도 사용 가능해야 한다.
  const missingBindings = roles.filter((role) => {
    const picked = pickFor(role);
    return picked && !bindings?.some(binding => binding.id === picked && canAssignRole(binding, role));
  });
  const invalidConnections = bindings?.filter(binding =>
    missingBindings.some(role => pickFor(role) === binding.id) && !validResourcePolicy(binding.resource_policy)) ?? [];
  const blockedBackups = bindings?.length && !loadError ? assigned.filter(role => {
    const primary = bindings.find(b => b.id === pickFor(role));
    return backupsFor(role).some(id => id === primary?.id || !bindings.some(b => b.id === id &&
      (edits[role]?.fallback ? canBackUp(primary, b, role) : bindingSupportsRole(b, role))));
  }) : [];
  const mustShowRoles = !showCommon || !!missingRequired.length || !!missingBindings.length || !!blockedBackups.length;
  const showRoles = mustShowRoles || (expanded ?? !single);
  const disabled = busy || awaitingMoves || disconnected || !editable || bindings === null || loadError !== null;
  const { waitingForPlan } = useRepairLinks(tasks?.length ? mission.id : null);
  const runs = useMissionStore(s => tasks?.length ? selectMissionRuns(s, mission.id) : null);
  const runsById = new Map(runs?.map(run => [run.id, run]));
  const started = new Set(runs?.map(run => run.task_id));
  const awaitingDecision = taskKeySet(useMissionStore(s => tasks?.length ? selectOpenDecisionTaskKey(s, mission.id) : ""));
  const byId = new Map(bindings?.map(b => [b.id, b]));
  const connectionName = distinctBindingNames(bindings ?? []);
  const updating = confirmed && BigInt(confirmed.revision) > BigInt(props.mission.revision)
    ? new Set(teamSave?.reassigned) : undefined;
  const exceptions = tasks?.flatMap(task => {
    if (!task.role || updating?.has(task.id) || task.kind === "verify" || isDeterministicIntegration(task) || waitingForPlan.has(task.id) ||
      ["succeeded", "superseded", "cancelled"].includes(task.state)) return [];
    const run = task.active_run_id ? runsById.get(task.active_run_id) : undefined;
    const snapshot = run?.task_id === task.id ? run.binding_snapshot : null;
    const id = snapshot?.id ?? task.binding_id;
    if (!id) return [];
    const saved = byId.get(id);
    const held = blockedByBinding(task);
    const same = pickFor(task.role) === id;
    if (!held && same && (!snapshot || !saved || (snapshot.runtime === saved.runtime &&
        snapshot.model_id === saved.model_id && snapshot.effort === saved.effort))) return [];
    const model = snapshot ? connectionName(snapshot,
      modelText(snapshot, run?.observed_model?.trim() || run?.requested_model?.trim() || snapshot.model_id))
      : saved ? connectionName(saved) : t("missions.office.modelUnknown");
    const target = byId.get(pickFor(task.role) ?? "");
    const move = target && (!same || held) && unstartedForTeamChange(task) && !started.has(task.id) &&
      !awaitingDecision.has(task.id) && canAssignTask(target, task.kind) && canAssignRole(target, task.role)
      ? { task_id: task.id, previous_binding_id: id, binding_id: target.id, expected_binding_revision: target.revision }
      : null;
    const status = held ? compactBlockedReason(t, task.blocked_code) : t(taskStatusDisplay(task, run?.state ?? null).labelKey);
    return [{ task, model, role: task.role, status, move, confirm: held && same,
      destination: move && target ? connectionName(target) : "" }];
  }) ?? [];

  // Capture exact assignments. New arrivals stay unchecked and a task which
  // started while the menu was open cannot silently shrink the submitted set.
  const candidates = new Map(exceptions.flatMap(({ move }) => move ? [[move.task_id, move] as const] : []));
  // Re-accepting a changed connection requires a separate choice for each task.
  const transfers = [...candidates.values()].filter(move => move.previous_binding_id !== move.binding_id);
  const confirmations = moves.filter(move => move.previous_binding_id === move.binding_id);
  const transferCount = moves.length - confirmations.length;
  const needsConfirmation = exceptions.some(row => row.confirm);
  const chosenIds = new Set(moves.map(move => move.task_id));
  const staleMoves = moves.some(move => {
    const candidate = candidates.get(move.task_id);
    return !candidate || candidate.previous_binding_id !== move.previous_binding_id ||
      candidate.binding_id !== move.binding_id || candidate.expected_binding_revision !== move.expected_binding_revision;
  });
  const canSave = !disabled && dirty && !staleMoves && !missingRequired.length && !missingBindings.length && !blockedBackups.length;

  const choose = (targets: Role[], value: string | null, singleModel = false) => {
    const primary = bindings?.find(b => b.id === value);
    if (disabled || (value && (!primary || !targets.every(role => canAssignRole(primary, role))))) return;
    // A role edit must not silently drop a previous task selection.
    selectMoves(moves);
    setEdits(current => {
      const next = { ...current };
      for (const role of targets) {
        const previous = primaryFor(mission.role_bindings, role);
        const original = current[role]?.fallback?.previous ?? backups(mission, role);
        // Individual changes keep compatible backups. A single-model team
        // explicitly waits at a rate limit instead of silently switching CLI.
        const ordered = singleModel || !value ? [] : (current[role]?.fallback?.value ?? original)
          .filter(id => bindings?.some(b => b.id === id && canBackUp(primary, b, role)));
        const fallback = sameOrder(original, ordered) ? undefined : { previous: original, value: ordered };
        const single = singleModel && pool(mission, role).length > 0;
        const edit: TeamEdit = { previous, value, fallback, ...(single && { single }) };
        if (value === previous && !fallback && !single) delete next[role];
        else next[role] = edit;
      }
      return next;
    });
    setExpanded(!singleModel);
  };

  // 재시도 버튼이 사라지거나 저장 버튼이 비활성화되어 초점을 잃은 경우만 복귀한다.
  useEffect(() => {
    if (busy || (document.activeElement !== document.body && document.activeElement !== saveButton.current)) return;
    if (saved) closeButton.current?.focus();
    else if (error && canSave) {
      saveButton.current?.focus();
      // 오류는 저장 버튼 아래에 생기므로 낮은 화면에서는 스크롤하지 않으면 보이지 않는다.
      saveError.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [busy, saved, error, canSave]);

  const save = async () => {
    const store = useMissionUiStore.getState();
    if (!canSave || store.getUi(mission.id).teamSave?.status === "pending") return;
    const changedRoles: Role[] = [];
    let conflictMessage: string | undefined;
    const changedBackupIds = new Set<string>();
    const fail = (cause: unknown) => {
      const failure = missionError(t, cause);
      if (conflictMessage) {
        failure.message = conflictMessage;
        failure.action = null;
      }
      if (changedRoles.length) {
        failure.message = t("missions.teamPicker.changed", { roles: changedRoles.map(role => roleLabel(t, role)).join(", ") });
        failure.action = null;
      }
      if (moves.length && failure.reasonCode === "binding_revision_changed") {
        setLoadAttempt(attempt => attempt + 1);
        failure.message = t("missions.detail.bindingRevisionChanged");
      }
      store.patchUi(mission.id, { teamSave: {
        status: "failed", confirmed, error: failure,
        changedBackupIds: changedBackupIds.size
          ? [...new Set([...(teamSave?.changedBackupIds ?? []), ...changedBackupIds])]
          : teamSave?.changedBackupIds,
      } });
    };
    const client = getMissionClient();
    const connected = missionReadGuard(client);
    if (!client) {
      fail(new Error(t("missions.sync.noClient")));
      return;
    }
    // 저장 중 닫고 다시 편집한 역할은 이전 요청의 응답으로 지우지 않는다.
    const clearSubmitted = (roles: readonly Role[]) => setEdits(current =>
      withoutRoles(current, roles.filter(role => edits[role] && current[role] === edits[role])),
    );
    const pending = { status: "pending" as const, confirmed, changedBackupIds: teamSave?.changedBackupIds };
    store.patchUi(mission.id, { teamSave: pending });
    const current = () => store.getUi(mission.id).teamSave === pending;
    let submitted = false;
    let expectedTeam: Pick<Mission, "revision" | "role_bindings"> | undefined;
    try {
      const team = await mutateWithResync(mission.id, async (snapshot) => {
        const latest = withConfirmedTeam(snapshot);
        let backupConflict = false;
        const conflicts = ROLE_ORDER.filter((role) => {
          const edit = edits[role];
          if (!edit) return false;
          const primary = primaryFor(latest.role_bindings, role);
          if (edit.fallback && !sameOrder(backups(latest, role), edit.fallback.previous)
            && !sameOrder(backups(latest, role), edit.fallback.value)) {
            backupConflict = true;
            return true;
          }
          if (edit.value !== null && !latest.policy.allowed_roles.includes(role)) return true;
          return primary !== edit.previous && primary !== edit.value;
        });
        if (conflicts.length) {
          clearSubmitted(conflicts);
          conflictMessage = t(backupConflict ? "missions.team.backupConflict" : "missions.team.assignmentConflict", {
            roles: conflicts.map(role => roleLabel(t, role)).join(", "),
          });
          setExpanded(true);
          // A concurrent edit may have added a connection absent from the original catalog.
          setLoadAttempt(attempt => attempt + 1);
          throw new StaleActionError();
        }
        // Settings can replace the model or Effort without changing the ID.
        // Execution statistics alone do not invalidate the user's selection.
        const catalog = (await client.bindingList()).bindings;
        if (!current() || !connected()) throw new StaleActionError();
        const changed = ROLE_ORDER.filter(role => {
          const edit = edits[role];
          if (!edit?.value) return false;
          return [edit.value, ...(edit.fallback?.value ?? [])].some(id => {
            const shown = bindings?.find(b => b.id === id);
            const fresh = catalog.find(b => b.id === id);
            return !shown || !fresh || !sameBindingSelection(shown, fresh) || !canAssignRole(fresh, role);
          });
        });
        if (changed.length) {
          clearSubmitted(changed);
          setLoadAttempt(attempt => attempt + 1);
          throw new StaleActionError();
        }
        const chosen: RoleBinding[] = [];
        for (const role of ROLE_ORDER) {
          const previous = latest.role_bindings.find((binding) => binding.role === role);
          const primary = edits[role] ? edits[role].value : previous?.primary_binding_id;
          if (!primary) continue;
          const requested = edits[role]?.fallback?.value;
          const selected = catalog.find(b => b.id === primary);
          const retained = requested ?? previous?.fallback_binding_ids ?? [];
          // The daemon validates the whole team, including roles the user did not edit.
          if (!selected || !canAssignRole(selected, role) ||
            retained.some(id => id === primary || !catalog.some(b => b.id === id &&
              (requested ? canBackUp(selected, b, role) : bindingSupportsRole(b, role))))) {
            setLoadAttempt(attempt => attempt + 1);
            throw new StaleActionError();
          }
          // Retained connections can also change in place while another role is edited.
          if (teamChanged) {
            const changedIds = [primary, ...retained].filter(id => {
              const shown = byId.get(id);
              const fresh = catalog.find(b => b.id === id);
              return shown && fresh && !sameBindingSelection(shown, fresh);
            });
            if (changedIds.length) changedRoles.push(role);
            for (const id of changedIds) if (id !== primary) changedBackupIds.add(id);
          }
          // A CLI that can no longer take the role would only make the daemon reject the whole team.
          const members = dropsPool(role) || primary !== previous?.primary_binding_id ? []
            : (previous.pool_binding_ids ?? []).filter(id => catalog.some(b => b.id === id && canAssignRole(b, role)));
          chosen.push({
            role,
            primary_binding_id: primary,
            fallback_binding_ids: retained,
            ...(members.length && { pool_binding_ids: members }),
          });
        }
        if (changedRoles.length) {
          setExpanded(true);
          setLoadAttempt(attempt => attempt + 1);
          throw new StaleActionError();
        }
        // Do not silently merge a new backup or another primary into a
        // single-model team on a revision-conflict retry.
        if (showCommon && single && (chosen.length !== assigned.length || chosen.some(row =>
          !assigned.includes(row.role) || row.primary_binding_id !== single.id || row.fallback_binding_ids.length || row.pool_binding_ids))) {
          throw new StaleActionError();
        }
        // 허용 목록은 더하기만 한다: 실행 중인 Run이 쓰는 연결을 빼면 데몬이 거절한다.
        const allowed = new Set(latest.policy.allowed_binding_ids);
        for (const binding of chosen) {
          for (const id of [...roleMembers(binding), ...binding.fallback_binding_ids]) allowed.add(id);
        }
        // A task-only change preserves role order and all unrelated policy fields.
        const policy = teamChanged ? { ...latest.policy, allowed_binding_ids: [...allowed] } : latest.policy;
        const roleBindings = teamChanged ? chosen : latest.role_bindings;
        const assignments = moves.map(move => {
          const task = useMissionStore.getState().tasks[move.task_id];
          const shown = byId.get(move.binding_id);
          const fresh = catalog.find(b => b.id === move.binding_id);
          if (!task?.role || task.mission_id !== latest.id || task.binding_id !== move.previous_binding_id ||
              (move.previous_binding_id === move.binding_id && !blockedByBinding(task)) ||
              !unstartedForTeamChange(task) || !roleBindings.some(r => r.role === task.role && r.primary_binding_id === move.binding_id) ||
              !shown || !fresh || !sameBindingSelection(shown, fresh) ||
              !canAssignTask(fresh, task.kind) || !canAssignRole(fresh, task.role)) {
            setLoadAttempt(attempt => attempt + 1);
            throw new StaleActionError();
          }
          return { ...move, expected_binding_revision: fresh.revision };
        });
        submitted = true;
        expectedTeam = { revision: latest.revision, role_bindings: roleBindings };
        const result = await client.missionPolicyUpdate({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          policy,
          role_bindings: roleBindings,
          ...(assignments.length > 0 && { unstarted_assignments: assignments }),
        });
        return { id: latest.id, revision: result.revision, policy, role_bindings: roleBindings };
      }, () => current() && connected());
      if (!current()) return;
      if (!connected()) throw new StaleActionError();
      store.patchUi(mission.id, {
        teamMoves: undefined,
        teamSave: { status: "saved", confirmed: team, reassigned: moves.map(move => move.task_id) },
      });
      // 저장 중에는 입력이 잠긴다. 외부 변경으로 저장한 버전을 건너뛰어도
      // 확정된 초안이 더 최신 배정을 가리지 않도록 여기서 비운다.
      clearSubmitted(ROLE_ORDER);
      props.onSaved?.();
    } catch (cause) {
      if (!current()) return;
      if (submitted && !connected()) {
        // The old daemon may have committed the update. Keep the draft until a fresh snapshot confirms it.
        store.patchUi(mission.id, { teamSave: {
          ...pending, status: "unconfirmed", expectedTeam,
          error: { code: null, reasonCode: null, message: t("missions.team.saveUnconfirmed"), detail: null, action: null },
        } });
        return;
      }
      fail(cause);
    }
  };

  const roleRow = (role: Role) => {
    const picked = pickFor(role);
    const missing = missingBindings.includes(role);
    const unassigned = missingRequired.includes(role);
    const selected = bindings?.find(b => b.id === picked);
    const alternatives = bindings?.filter(b => canBackUp(selected, b, role)) ?? [];
    const ordered = backupsFor(role);
    // Keep checkboxes stable while showing the saved priority of eligible backups.
    const eligible = new Map(alternatives.map(binding => [binding.id, binding]));
    const priority = ordered.filter(id => eligible.has(id));
    const changedBackups = priority.filter(id => teamSave?.changedBackupIds?.includes(id));
    const unavailableCount = ordered.length - priority.length;
    const editBackups = (value: string[]) => {
      if (!picked || disabled) return;
      setExpanded(true);
      const previous = primaryFor(mission.role_bindings, role);
      const original = edits[role]?.fallback?.previous ?? backups(mission, role);
      useMissionUiStore.getState().patchUi(mission.id, { teamSave: editing });
      setEdits(current => {
        if (picked === previous && sameOrder(original, value) && !dropsPool(role)) return withoutRoles(current, [role]);
        return { ...current, [role]: { ...current[role], previous: current[role] ? current[role].previous : previous, value: picked,
          fallback: { previous: original, value } } };
      });
    };
    return (
      // 팀 목록의 할 일 행(단추)과 class를 나누어 쓴다 — 같은 이름이면 손가락 커서·강조 테두리가 붙고 격자가 덮였다.
      <div className="mission-team-editor-row" key={role} data-testid={`team-row-${role}`}>
        <label>
          {roleLabel(t, role)}
          <select
            value={picked ?? NONE}
            disabled={disabled}
            aria-invalid={missing || unassigned || undefined}
            aria-describedby={unassigned ? missingRequiredId : undefined}
            data-testid={`team-pick-${role}`}
            onChange={event => choose([role], event.target.value || null)}
          >
            {requiredTeamRole(mission, role) ? (
              // 필수 역할은 비울 수 없다. 아직 비어 있으면 첫 연결이 고른 것처럼
              // 보이지 않도록 고를 수 없는 자리를 둔다.
              picked ? null : <option value={NONE} disabled>{t("missions.team.choose")}</option>
            ) : (
              <option value={NONE}>{t("missions.team.unassigned")}</option>
            )}
            {picked && !selected ? (
              <option value={picked}>{t("missions.team.missingBinding")}</option>
            ) : null}
            {(bindings ?? []).map((binding) => {
              const supported = canAssignRole(binding, role);
              const name = binding.label || binding.model_id;
              return (
                <option key={binding.id} value={binding.id} disabled={!supported}>
                  {supported
                    ? connectionName(binding)
                    : !validResourcePolicy(binding.resource_policy) ? name + " · " + t("missions.blocked.resourcePolicy")
                    : t("missions.team.unsupportedOption", { model: name })}
                </option>
              );
            })}
          </select>
        </label>
        {requiredTeamRole(mission, role) ? (
          <span className="muted">{t("missions.team.required")}</span>
        ) : (
          <span className="muted">{t("missions.team.optional")}</span>
        )}
        {poolFor(role).length > 0 && <small data-testid={`team-pool-${role}`}>{t("missions.swarm.pool", {
          names: poolFor(role).map(id => bindings?.find(b => b.id === id)).map(b => b ? connectionName(b) : t("missions.team.missingBinding")).join(" · "),
        })}</small>}
        {picked && !missing && unavailableCount > 0 && <div className="mission-fallbacks">
          <button type="button" disabled={disabled} data-testid={`team-remove-unavailable-${role}`}
            onClick={event => {
              event.currentTarget.closest(".mission-team-editor-row")?.querySelector("select")?.focus();
              choose([role], picked);
            }}>
            {t("missions.team.removeUnavailableBackups", { role: roleLabel(t, role), count: unavailableCount })}
          </button>
        </div>}
        {picked && alternatives.length > 0 && <details className="mission-fallbacks"
          data-changed-backup={changedBackups.length > 0 || undefined}>
          <summary>
            {t("missions.team.fallback", { count: priority.length })}
            {priority.length > 0 && <small>{priority.map(id => connectionName(eligible.get(id)!)).join(" → ")}</small>}
          </summary>
          <small>{t("missions.team.fallbackHint")}</small>
          {alternatives.map(b => {
            const index = priority.indexOf(b.id);
            const canOrder = index >= 0 && priority.length > 1 && unavailableCount === 0;
            return <div key={b.id} className="mission-fallback-option">
              <label>
                <input type="checkbox" checked={index >= 0} disabled={disabled} data-fallback-id={b.id}
                  onChange={() => editBackups(index >= 0 ? ordered.filter(id => id !== b.id) : [...ordered, b.id])} />
                {index >= 0 && !canOrder && <b>{index + 1}</b>}
                {connectionName(b)}
                {changedBackups.includes(b.id) && <strong>{t("missions.team.backupChanged")}</strong>}
              </label>
              {canOrder && <select disabled={disabled} value={index + 1} data-fallback-priority={b.id}
                aria-label={t("missions.team.backupPriority", { role: roleLabel(t, role), model: connectionName(b) })}
                onChange={event => {
                  const next = priority.filter(id => id !== b.id);
                  next.splice(Number(event.target.value) - 1, 0, b.id);
                  editBackups(next);
                }}>
                {priority.map((_, i) => <option key={i} value={i + 1}>{t("missions.team.priority", { rank: i + 1 })}</option>)}
              </select>}
            </div>;
          })}
        </details>}
      </div>
    );
  };

  return (
    <section ref={sectionRef} tabIndex={-1} className="mission-team-editor" aria-labelledby={titleId} data-testid="mission-team-editor">
      <h4 id={titleId}>{t("missions.team.title")}</h4>
      <p id={`team-applies-${mission.id}`} className="muted">{t("missions.team.applies")}</p>
      {disconnected ? (
        <p role="status">{t("missions.control.offline")}</p>
      ) : bindings === null ? (
        <p className="muted" role="status">{t("missions.detail.reassignLoading")}</p>
      ) : loadError === null && bindings.length > 0 ? <>
        {showCommon && <>
          <label className="mission-team-common">
            {t("missions.team.single", { count: assigned.length })}
            <select disabled={disabled} data-testid="team-common" value={single ? single.id : NONE}
              aria-describedby={hintId} onChange={event => choose(assigned, event.target.value, true)}>
              {!single && <option value={NONE} disabled>{t(missingBindings.length || missingRequired.length
                ? "missions.team.choose" : "missions.team.custom")}</option>}
              {common.map(b => <option key={b.id} value={b.id}>{connectionName(b)}</option>)}
            </select>
          </label>
          <small className="muted" id={hintId}>
            {t(hasBackups ? "missions.team.singleHint" : "missions.team.appliesTo", {
              roles: assigned.map(role => roleLabel(t, role).split(" · ")[0]).join(", "),
            })}
          </small>
        </>}
        {!mustShowRoles && <div className="mission-team-options">
          <button type="button" className="link mission-team-expand" aria-expanded={showRoles}
            aria-controls={rolesId} onClick={() => setExpanded(!showRoles)}>
            {t("missions.team.byRole")} {showRoles ? "▴" : "▾"}
          </button>
          {single && props.onOpenSettings && editable &&
            <button type="button" className="link" disabled={busy} title={t("missions.team.modelSettings")}
              aria-label={t("missions.team.modelSettings") + " · " + connectionName(single)}
              onClick={() => props.onOpenSettings?.(single.id)}>
              Effort · {single.effort || t("missions.settings.effortDefault")} →
            </button>}
        </div>}
        <div id={rolesId} hidden={!showRoles}>{roles.map(roleRow)}</div>
        {invalidConnections.map(binding => <p className="mission-area-error" key={binding.id}>
          {t("missions.team.repairConnection", { model: connectionName(binding) })}{" "}
          {props.onOpenSettings && editable &&
            <button type="button" className="link" disabled={busy} onClick={() => props.onOpenSettings?.(binding.id)}>
              {t("missions.error.action.openSettings")} →
            </button>}
        </p>)}
        {awaitingMoves ? <div role="status">
          {moveSync?.loading ? t("missions.sync.loading") : <>
            {t("missions.team.syncBeforeRetry")}{" "}
            <button type="button" onClick={() => void useMissionStore.getState().syncMission(mission.id)}>
              {t("missions.sync.retry")}
            </button>
          </>}
        </div> : staleMoves && !busy ? <div role="alert" className="mission-area-error">
          {t("missions.team.selectionChanged")}{" "}
          <button type="button" onClick={() => selectMoves(NO_MOVES)}>{t("missions.team.clearMoves")}</button>
        </div> : transfers.length > 0 && <label className="mission-team-batch">
          <input type="checkbox" data-testid="team-include-waiting" disabled={disabled}
            ref={node => { if (node) node.indeterminate = transferCount > 0 && transferCount < transfers.length; }}
            checked={transferCount === transfers.length}
            onChange={event => selectMoves(event.target.checked ? [...confirmations, ...transfers] : confirmations)} />
          {t("missions.team.includeWaiting", { count: transfers.length })}
        </label>}
        {exceptions.length > 0 && <details className="mission-team-exceptions" open={needsConfirmation || undefined}>
          <summary>{t(needsConfirmation ? "missions.team.reviewAssignments" : "missions.team.exceptions", { count: exceptions.length })}</summary>
          {exceptions.map(({ task, role, status, model, move, confirm, destination }) => {
            const checkbox = move && <input type="checkbox" checked={chosenIds.has(task.id)} disabled={disabled || staleMoves}
              aria-label={t(confirm ? "missions.team.confirmTask" : "missions.team.includeTask", { task: task.title, model: destination })}
              onChange={event => selectMoves(event.target.checked ? [...moves, move] : moves.filter(m => m.task_id !== task.id))} />;
            return <div key={task.id} className={"mission-team-assignment" + (confirm ? " mission-team-confirm" : "")}>
              {!confirm && checkbox}
              <button type="button" disabled={busy || !props.onOpenTask} onClick={() => props.onOpenTask?.(task.id)}>
                <strong>{task.title} →</strong>
                <small>{roleLabel(t, role)} · {status} · {model}</small>
                {!confirm && move && chosenIds.has(task.id) && <small>→ {destination}</small>}
              </button>
              {confirm && checkbox && <label>{checkbox} {t("missions.team.confirmCurrent")}</label>}
            </div>;
          })}
        </details>}
      </> : null}
      {bindings !== null && loadError === null && bindings.length === 0 ? (
        <p ref={emptyNotice} className="muted" role="status" tabIndex={-1} data-testid="team-no-bindings">
          {t("missions.error.reason.bindingsMissing")}
        </p>
      ) : null}
      {props.onOpenSettings && editable && bindings && !loadError && !invalidConnections.length && (mustShowRoles || !single) &&
        <button type="button" className="link mission-team-expand" disabled={busy}
          onClick={() => props.onOpenSettings?.()}>
          {t("missions.detail.manageBindings")} →
        </button>}
      {blockedBackups.length > 0 && <p className="mission-area-error" role="alert" data-testid="team-blocked-backups">
        {t("missions.team.blockedBackups", { roles: blockedBackups.map(role => roleLabel(t, role)).join(", ") })}
      </p>}
      {removedBackups.length > 0 && dirty && <div role="status" id={removedBackupsId} className="mission-removed-backups">
        {t("missions.team.clearingBackups")}
        {removedBackups.map(({ role, removed }) => <div key={role}>
          <strong>{roleLabel(t, role)}</strong>{" · "}{removed.map(id => {
            const binding = byId.get(id);
            return binding ? connectionName(binding) : t("missions.team.unavailable");
          }).join(", ")}
        </div>)}
      </div>}
      {loadError ? <MissionErrorNotice error={{ ...loadError, action: "retry" }}
        heading={t("missions.detail.reassignLoadFailed")} actionContext={t("missions.detail.refreshBindings")}
        onRetry={() => setLoadAttempt((attempt) => attempt + 1)} /> : null}
      {!editable ? <p className="muted" data-testid="team-not-editable">{t("missions.team.notEditable")}</p> : null}
      {missingRequired.length > 0 ? (
        <p id={missingRequiredId} className="mission-area-error" role="alert" data-testid="team-missing-required">
          {t("missions.team.missingRequired", { roles: missingRequired.map((role) => roleLabel(t, role)).join(", ") })}
        </p>
      ) : null}
      <div className="mission-limits-actions">
        <button
          type="button"
          className="primary"
          disabled={!canSave}
          aria-describedby={removedBackups.length && dirty ? removedBackupsId : undefined}
          onClick={() => void save()}
          ref={saveButton}
          data-testid="team-save"
        >
          {moves.length ? t("missions.team.saveMoves", { count: moves.length }) : t("missions.team.save")}
        </button>
        {dirty && !busy && <button type="button" onClick={() => {
          setEdits(() => EMPTY_EDITS);
          setExpanded(undefined);
          selectMoves(NO_MOVES);
          sectionRef.current?.querySelector<HTMLSelectElement>("select:enabled")?.focus();
        }}>{t("missions.team.reset")}</button>}
        {props.onClose ? (
          <button ref={closeButton} type="button" onClick={props.onClose} data-testid="team-close">
            {t("missions.common.close")}
          </button>
        ) : null}
        <span role="status" data-testid={showSaved ? "team-saved" : undefined}>
          {busy ? t("missions.common.saving") : showSaved && teamSave?.reassigned?.length
            ? t("missions.team.savedMoves", { count: teamSave.reassigned.length }) : showSaved ? t("missions.team.saved")
            : teamSave?.status === "matched" && matchesConfirmed ? t("missions.team.matched")
            : dirty && teamSave?.status !== "unconfirmed" ? t("missions.team.unsaved") : null}
        </span>
      </div>
      {error ? <div ref={saveError}>
        <MissionErrorNotice error={error} onRetry={canSave ? () => void save() : undefined} />
      </div> : null}
    </section>
  );
}
