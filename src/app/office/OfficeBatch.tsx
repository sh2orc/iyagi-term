import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useOfficeTool } from "./OfficeTools";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import type { Binding } from "../../generated/Binding";
import { useI18n } from "../../i18n";
import { getMissionClient, getMissionClientVersion } from "../../features/missions/clientAccess";
import { missionReadGuard, useMissionConnectionStore } from "../../features/missions/missionConnection";
import { canAssignTask, sameBindingSelection } from "../../features/missions/bindingSupport";
import { blockedByBinding, canAssignBeforeDispatch } from "../../features/missions/executionKind";
import { checkCodexSession, usesCodexLogin } from "../../features/missions/codexSession";
import { distinctBindingNames } from "../../features/missions/labels";
import { missionError, StaleActionError } from "../../features/missions/errors";
import { newRequestId } from "../../features/missions/requestId";
import { selectOpenDecisions, selectPrimaryRun, runHoldsTask } from "../../features/missions/selectors";
import { useMissionStore, syncMissionFromHint, type MissionStoreState } from "../../features/missions/store";
import { teamBindingId } from "../../features/missions/officeAssignment";
import { claimTaskControls } from "../../features/missions/usePendingTaskControl";
import { subscribeBindingCatalog } from "../../features/missions/usePendingBinding";

type Action = "reassign" | "cancel";
type Plan = { tasks: Task[]; action: Action; model?: Binding; mission: Mission };

function needsAssignment(task: Task, binding: Binding) {
  return task.binding_id !== binding.id || blockedByBinding(task);
}

export function batchEligible(task: Task, action: Action) {
  if (task.kind === "verify" || task.kind === "integrate") return false;
  if (action === "cancel" && task.state === "running") return !!task.active_run_id;
  return !task.active_run_id && (canAssignBeforeDispatch(task) || blockedByBinding(task));
}

function sameTask(before: Task, current: Task) {
  return current.id === before.id && current.mission_id === before.mission_id && current.kind === before.kind &&
    current.attempt_count === before.attempt_count && current.binding_id === before.binding_id &&
    current.active_run_id === before.active_run_id && current.state === before.state && current.title === before.title &&
    current.blocked_code === before.blocked_code && current.dispatch_after_unix_ms === before.dispatch_after_unix_ms &&
    current.required === before.required && current.role === before.role;
}

function currentMission(state: MissionStoreState, plan: Plan, task: Task) {
  const { mission, action, model } = plan;
  const latest = state.missions[mission.id];
  const sync = state.sync[mission.id];
  const current = state.tasks[task.id];
  if (!latest || latest.archived_at || latest.state !== mission.state || latest.plan_revision !== mission.plan_revision ||
      !sync?.hasSnapshot || sync.dirty || sync.loading || sync.error || sync.revision !== latest.revision ||
      (sync.snapshotConnection && (sync.snapshotConnection.clientVersion !== getMissionClientVersion() ||
        sync.snapshotConnection.reconnects !== useMissionConnectionStore.getState().reconnects)) ||
      !current || !sameTask(task, current) || !batchEligible(current, action) ||
      JSON.stringify(latest.policy) !== JSON.stringify(mission.policy) ||
      teamBindingId(current, latest.role_bindings) !== teamBindingId(task, mission.role_bindings) ||
      selectOpenDecisions(state, mission.id).some(d => d.affected_task_ids.includes(task.id)) ||
      (model && (!latest.policy.allowed_binding_ids.includes(model.id) || runHoldsTask(selectPrimaryRun(state, current))))) {
    throw new StaleActionError();
  }
  return latest;
}

export function OfficeBatch({ mission, tasks, pending }: {
  mission: Mission; tasks: readonly Task[]; pending: ReadonlyMap<string, unknown>;
}) {
  const { t } = useI18n();
  const tool = useOfficeTool();
  const { open } = tool;
  const [action, setAction] = useState<Action>("reassign");
  const [picked, setPicked] = useState<Task[]>([]);
  const [catalog, setCatalog] = useState<Binding[]>();
  const [refresh, setRefresh] = useState(0);
  const [target, setTarget] = useState("");
  const [review, setReview] = useState<Plan>();
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const alive = useRef(true);
  const stop = useRef(false);
  // Switching tools and pressing Escape also close the batch panel.
  useLayoutEffect(() => {
    if (!open && sending.current) stop.current = true;
  }, [open]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; stop.current = true; };
  }, []);
  useEffect(() => {
    if (!open || sending.current) return;
    const client = getMissionClient();
    const connected = missionReadGuard(client);
    let active = true;
    setCatalog(undefined);
    setTarget("");
    setReview(undefined);
    const unsubscribe = subscribeBindingCatalog(() => {
      if (!sending.current) setRefresh(n => n + 1);
    });
    if (client) void client.bindingList().then(({ bindings }) => {
      if (active && connected()) setCatalog(bindings);
    }, () => { if (active) setError(t("missions.office.catalogError")); });
    return () => { active = false; unsubscribe(); };
  }, [open, refresh, t]);

  if (mission.archived_at || !["running", "paused", "pausing"].includes(mission.state)) return null;
  const eligible = open || busy ? tasks.filter(task => batchEligible(task, action) && !pending.has(task.id)) : [];
  const available = new Map(eligible.map(task => [task.id, task]));
  const stale = picked.some(item => {
    const current = available.get(item.id);
    return !current || !sameTask(item, current);
  });
  const choices = (catalog ?? []).filter(b => b.enabled && mission.policy.allowed_binding_ids.includes(b.id) &&
    picked.every(task => canAssignTask(b, task.kind)) &&
    picked.some(task => needsAssignment(task, b)));
  const label = distinctBindingNames(catalog ?? []);
  const chosen = choices.find(b => b.id === target);
  const changes = action === "reassign" && chosen ? picked.filter(task => needsAssignment(task, chosen)) : picked;
  const change = (selection: Task[]) => {
    setPicked(selection);
    setReview(undefined);
    setProgress(undefined);
    setError("");
    if (!chosen || !selection.every(task => canAssignTask(chosen, task.kind)) ||
        !selection.some(task => needsAssignment(task, chosen))) setTarget("");
  };
  async function apply(plan: Plan) {
    const client = getMissionClient();
    if (sending.current || !client || stale || plan.mission.state !== mission.state ||
        (plan.action === "reassign" && !plan.model)) return;
    const release = claimTaskControls(plan.tasks.map(task => task.id), plan.model ? "model" : "cancel");
    if (!release) return setError(t("missions.office.batchBusy"));
    const connected = missionReadGuard(client);
    // 실행 중인 할 일부터 취소하면 그 자리가 비는 대로 데몬이 같이 취소하려던 대기 할 일을 시작한다. 시작 전인 것부터 보낸다.
    // shortcut: 요청은 여전히 한 건씩이라 도중에 다른 실행이 스스로 끝나면 고른 대기 할 일이 시작될 수 있다(변경 안내로 멈춘다),
    // 데몬에 여러 할 일을 한 트랜잭션으로 취소하는 요청이 생기면 그것으로 바꾼다. 지금 새 시작을 보류하는 길은 작업 일시정지뿐이다.
    const order = plan.action === "cancel"
      ? [...plan.tasks].sort((a, b) => Number(!!a.active_run_id) - Number(!!b.active_run_id)) : plan.tasks;
    const total = order.length;
    let done = 0;
    sending.current = true;
    stop.current = false;
    setBusy(true);
    setProgress({ done, total });
    setError("");
    try {
      const model = plan.model;
      const state = useMissionStore.getState();
      for (const task of plan.tasks) currentMission(state, plan, task);
      if (model) {
        const fresh = (await client.bindingList()).bindings.find(b => b.id === model.id);
        if (!alive.current || stop.current) return;
        if (!connected()) throw new StaleActionError();
        if (!fresh || fresh.revision !== model.revision || !sameBindingSelection(model, fresh) ||
            !plan.tasks.every(task => canAssignTask(fresh, task.kind))) throw new StaleActionError();
        if (usesCodexLogin(fresh)) await checkCodexSession(client, fresh, plan.tasks.map(task => task.kind), plan.mission.policy);
      }
      // One acknowledged change at a time. Stop on any uncertainty, never replay a partial batch.
      for (const task of order) {
        if (stop.current || !alive.current) break;
        if (!connected()) throw new StaleActionError();
        const latest = currentMission(useMissionStore.getState(), plan, task);
        const result = await client.missionTaskControl({
          request_id: newRequestId(), mission_id: latest.id, expected_revision: latest.revision,
          task_id: task.id, action: plan.action, binding_id: model?.id ?? null,
          ...(model && { expected_binding_revision: model.revision }),
        });
        done++;
        if (alive.current) setProgress({ done, total });
        if (!connected()) throw new StaleActionError();
        await syncMissionFromHint(latest.id, result.event_seq);
      }
    } catch (cause) {
      if (alive.current) setError(missionError(t, cause, mission.id).message);
      if (connected()) await useMissionStore.getState().syncMission(mission.id);
    } finally {
      release();
      sending.current = false;
      if (alive.current) {
        setBusy(false);
        setReview(undefined);
        setPicked(order.slice(done));
        setRefresh(n => n + 1);
      }
    }
  }
  return <>
    <button {...tool.trigger}>{t("missions.office.batch")}{progress && " · " + t("missions.office.applied", progress)}</button>
    <div {...tool.panel}>
      {(open || busy) && <>
        <div className="office-controls">
          <select aria-label={t("missions.office.batch")} disabled={busy} value={action}
            onChange={e => { setAction(e.target.value as Action); change([]); setTarget(""); }}>
            <option value="reassign">{t("missions.cost.changeModel")}</option>
            <option value="cancel">{t("missions.detail.actionCancelTask")}</option>
          </select>
          <button type="button" disabled={busy} onClick={() => change(eligible)}>{t("missions.office.allEligible", { count: eligible.length })}</button>
          <button type="button" disabled={busy} onClick={() => change([])}>{t("missions.list.resetFilters")}</button>
          <button type="button" disabled={busy} onClick={() => { setError(""); setRefresh(n => n + 1); }}>{t("missions.result.refresh")}</button>
        </div>
        <p>{t(action === "cancel" ? "missions.office.cancelHint" : "missions.office.assignHint")}</p>
        <div className="office-batch-list">
          {(review?.tasks ?? eligible).map(task => {
            const id = teamBindingId(task, mission.role_bindings);
            const binding = catalog?.find(b => b.id === id);
            const selected = picked.some(item => item.id === task.id);
            return <label key={task.id}>
              <input type="checkbox" checked={selected} disabled={busy || !!review}
                onChange={() => change(selected ? picked.filter(item => item.id !== task.id) : [...picked, task])} />
              <span>#{task.ordinal + 1} · {task.title} {task.required && t("missions.office.required")}
                <small>{binding ? label(binding) : t("missions.office.modelUnknown")}{review?.model && " → " + label(review.model)}</small>
              </span>
            </label>;
          })}
        </div>
        <div className="office-controls">
          {action === "reassign" && !review && <select value={chosen?.id ?? ""} disabled={busy || !picked.length}
            aria-label={t("missions.detail.reassignPick")} onChange={e => setTarget(e.target.value)}>
            <option value="">{t(picked.length && catalog && !choices.length ? "missions.office.noShared" : "missions.detail.reassignPick")}</option>
            {choices.map(binding => <option key={binding.id} value={binding.id}>{label(binding)}</option>)}
          </select>}
          {busy ? <button type="button" onClick={() => { stop.current = true; }}>{t("missions.office.stopBatch")}</button>
            : review ? <>
              <button type="button" onClick={() => setReview(undefined)}>{t("missions.office.editBatch")}</button>
              <button type="button" disabled={stale || mission.state !== review.mission.state} className={action === "cancel" ? "danger" : "primary"}
                onClick={() => void apply(review)}>{t(action === "cancel" ? "missions.office.confirmCancel" : "missions.office.confirmAssign", { count: review.tasks.length })}</button>
            </> : <button type="button" disabled={!picked.length || stale || (action === "reassign" && !chosen)}
              onClick={() => setReview({ tasks: changes, mission, action, model: action === "reassign" ? chosen : undefined })}>
              {t("missions.office.reviewBatch", { count: changes.length })}
            </button>}
        </div>
        {!busy && stale && <p role="alert">{t("missions.office.changedBatch")}</p>}
        {error && <p role="alert">{error}</p>}
      </>}
    </div>
  </>;
}
