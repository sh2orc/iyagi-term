/**
 * 팀 관제의 동시 처리 판. 역할 카드는 역할마다 할 일 하나만 보여 주므로, 여기서는 CLI마다
 * 지금 도는 할 일을 모두 나란히 보인다. 실행 중인 작업에 CLI를 더하면 데몬이 시작 전 구현
 * 할 일을 새 CLI와 나눈다(rate_limits.rs `level_pool`).
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import defaults from "../../../docs/orchestration/defaults.json";
import type { Binding } from "../../generated/Binding";
import type { BindingUsage } from "../../generated/BindingUsage";
import type { Mission } from "../../generated/Mission";
import type { MissionPolicyUpdateParams } from "../../generated/MissionPolicyUpdateParams";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { missionParallelCatalog } from "../../i18n/missionParallelCatalog";
import { endTimeText } from "../automation/automationSpec";
import { canAssignRole, canBackUp } from "./bindingSupport";
import { PER_BINDING_RUNS } from "./bindingWait";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { roleMembers } from "./configuration";
import { MissionErrorNotice, missionError, StaleActionError, type MissionUiError } from "./errors";
import { taskRunsInPhase, waitingForQuota } from "./executionKind";
import { distinctBindingNames } from "./labels";
import { useLivenessNow } from "./lastOutput";
import { missionReadGuard, useMissionConnectionStore } from "./missionConnection";
import type { OpenCrewTask } from "./MissionCrew";
import type { OfficeBinding } from "./officeAssignment";
import { isFinishedMissionState } from "./missionStatus";
import { mutateWithResync } from "./mutation";
import { waitTime } from "./orchestrationLanes";
import { runHoldsExecutionSlot } from "./runReconciliation";
import { selectTaskList } from "./selectors";
import { useMissionStore, type MissionStoreState } from "./store";
import { notifyBindingAvailability, sameAuthSettings, subscribeBindingCatalog } from "./usePendingBinding";
import { newRequestId } from "./viewUtils";
import "./parallelWork.css";

registerCatalog("missionParallel", missionParallelCatalog);

const builders = (mission: Mission) => {
  const entry = mission.role_bindings.find(item => item.role === "builder");
  return entry ? roleMembers(entry) : [];
};
const active = (mission: Mission) => ["running", "paused"].includes(mission.state) && !mission.archived_at;
/** 한도를 알린 실행이 열지 않은 작업에 있어도, 데몬이 이 할 일에 적어 둔 해제 시각은 온다. */
const quotaReset = (task: Task) => waitingForQuota(task) ? waitTime(task) ?? 0 : 0;
/** 이 연결의 가장 늦은 한도 해제 시각. 데몬 `reset_deadline`처럼 모델이나 계정을 바꾼 연결에는 지난 한도를 적용하지 않는다. */
const limitReset = (id: string, current: Binding | OfficeBinding | undefined, runs: Run[], tasks: readonly Task[]) =>
  runs.reduce((last, { binding_snapshot: used, rate_limit: limit }) => limit && used?.id === id &&
    (!current || (used.model_id === current.model_id && sameAuthSettings(used, current) !== false))
    ? Math.max(last, Number(limit.resets_at_unix_ms)) : last,
    Math.max(0, ...tasks.filter(task => task.binding_id === id).map(quotaReset)));

/** 진행 중인 작업들의 마지막 상태 변경. 시간·활동만 바뀐 버전은 같은 값이다. */
const workKey = ({ missions }: MissionStoreState) => Object.values(missions)
  .filter(m => m.state !== "draft" && !isFinishedMissionState(m.state) && !m.archived_at)
  .map(m => `${m.id}:${m.semantic_revision ?? m.revision}`).sort().join();
/** 보드가 연결 목록과 함께 읽은 사용 현황. 그 뒤에는 어느 작업이든 상태가 바뀌었을 때만 다시 읽는다. */
function useBindingUsage(listed: BindingUsage[] | undefined): BindingUsage[] | undefined {
  const work = useMissionStore(workKey);
  const [usage, setUsage] = useState(listed);
  const seen = useRef({ listed, work });
  useEffect(() => {
    const last = seen.current;
    seen.current = { listed, work };
    if (listed !== last.listed) { setUsage(listed); return; }
    const client = getMissionClient();
    if (!client || !listed || work === last.work) return;
    const connected = missionReadGuard(client);
    let alive = true;
    // 읽지 못하면 지난 값을 두고 다음 변경 때 다시 읽는다.
    void client.bindingList().then(result => { if (alive && connected() && result.usage) setUsage(result.usage); }, () => {});
    return () => { alive = false; };
  }, [listed, work]);
  return usage;
}

/** 구현을 함께 맡을 CLI를 더한 팀. 새 CLI가 놀지 않도록 병렬 수도 올리되 내리지는 않는다. */
export function withBuilder(mission: Mission, id: string): Pick<MissionPolicyUpdateParams, "policy" | "role_bindings"> | null {
  const members = builders(mission);
  if (!active(mission) || !members.length || members.includes(id)) return null;
  return {
    policy: {
      ...mission.policy,
      allowed_binding_ids: [...new Set([...mission.policy.allowed_binding_ids, id])],
      max_parallel_runs: Math.max(mission.policy.max_parallel_runs,
        Math.min(defaults.policy_ceiling.max_parallel_runs, PER_BINDING_RUNS * (members.length + 1))),
    },
    role_bindings: mission.role_bindings.map(item =>
      item.role === "builder" ? { ...item, pool_binding_ids: [...members.slice(1), id] } : item),
  };
}

export function ParallelWork({ mission, models, usage: listed, disconnected, open }: {
  mission: Mission;
  /** 보드가 이미 읽은 팀 연결의 이름. */
  models?: ReadonlyMap<string, OfficeBinding & { label: string }>;
  /** 같은 응답의 모든 작업을 합친 사용 현황. 구 데몬은 주지 않으며, 그때는 이 창에서 읽은 실행만 센다. */
  usage?: BindingUsage[];
  disconnected: boolean;
  open: OpenCrewTask;
}): JSX.Element | null {
  const { t, language } = useI18n();
  const titleId = useId();
  const summary = useRef<HTMLElement>(null);
  const tasks = useMissionStore(s => selectTaskList(s, mission.id));
  const runs = useMissionStore(s => s.runs);
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion, getMissionClientVersion);
  const session = useMissionConnectionStore(s => s.status === "disconnected" ? null : s.reconnects);
  const [refresh, setRefresh] = useState(0);
  const [choosing, setChoosing] = useState(false);
  const [bindings, setBindings] = useState<Binding[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const [error, setError] = useState<MissionUiError | null>(null);
  useEffect(() => subscribeBindingCatalog(() => setRefresh(value => value + 1)), []);
  useEffect(() => {
    const client = getMissionClient();
    // 전체 연결 목록은 CLI를 고를 때만 필요하다.
    if (!choosing || !client || session === null) return;
    const connected = missionReadGuard(client);
    let alive = true;
    void client.bindingList().then(result => {
      if (!alive || !connected()) return;
      setBindings(result.bindings);
      setFailed(false);
    }, () => { if (alive && connected()) setFailed(true); });
    return () => { alive = false; };
  }, [choosing, clientVersion, session, refresh]);

  const usage = useBindingUsage(listed);
  const shared = new Map(usage?.map(row => [row.binding_id, row]));
  const sharedReset = (id: string) => Number(shared.get(id)?.rate_limited_until_unix_ms ?? 0);
  const allRuns = Object.values(runs);
  // 해제 시각이 지나면 다시 그린다.
  useLivenessNow(allRuns.some(run => Number(run.rate_limit?.resets_at_unix_ms ?? 0) > Date.now()) ||
    tasks.some(task => quotaReset(task) > Date.now()) || [...shared.keys()].some(id => id && sharedReset(id) > Date.now()));

  const members = builders(mission);
  if (!active(mission) || !members.length) return null;

  const byId = new Map(tasks.map(task => [task.id, task]));
  const held = allRuns.filter(runHoldsExecutionSlot);
  const own = held.filter(run => run.mission_id === mission.id);
  const label = distinctBindingNames([...new Map([...models?.values() ?? [], ...bindings ?? []].map(item => [item.id, item])).values()]);
  // 고르는 동안에만 읽는 `bindings`는 오래됐을 수 있어 보드가 갱신하는 `models`를 먼저 본다.
  const known = (id: string) => models?.get(id) ?? bindings?.find(binding => binding.id === id);
  const name = (id: string) => {
    const shown = known(id) ?? own.find(run => run.binding_snapshot?.id === id)?.binding_snapshot;
    return shown ? label(shown) : t("missions.office.modelUnknown");
  };
  const now = Date.now();
  const lanes = [...new Set<string | null>([...members, ...own.map(run => run.binding_snapshot?.id ?? null)])].map(id => {
    const mine = own.filter(run => (run.binding_snapshot?.id ?? null) === id);
    const taken = usage ? id && shared.get(id)?.held_runs || 0 : held.filter(run => run.binding_snapshot?.id === id).length;
    const elsewhere = id ? Math.max(0, taken - mine.length) : 0;
    const off = !!id && known(id)?.enabled === false;
    const reset = id && !off ? Math.max(limitReset(id, known(id), allRuns, tasks), sharedReset(id)) : 0;
    // 데몬은 꺼진 연결과 한도에 걸린 연결에 새 할 일을 주지 않는다(rate_limits.rs `can_take_over`).
    const free = !id || off || reset > now ? 0 : Math.max(0, PER_BINDING_RUNS - mine.length - elsewhere);
    return { id, mine, elsewhere, off, limit: reset > now ? endTimeText(reset, now, language) : null, free };
  });
  // 이미 도는 실행은 연결이 꺼지거나 한도에 걸려도 끝까지 자리를 쓴다. 다른 작업의 실행도 앱 전체 상한을 함께 쓴다.
  const total = usage ? usage.reduce((sum, row) => sum + row.held_runs, 0) : held.length;
  const max = Math.min(mission.policy.max_parallel_runs,
    Math.max(0, defaults.max_parallel_runs_global - Math.max(0, total - own.length)),
    lanes.reduce((sum, lane) => lane.id && members.includes(lane.id) ? sum + lane.mine.length + lane.free : sum, 0));
  const queued = tasks.filter(task => task.role === "builder" && !task.active_run_id && !task.blocked_code &&
    (task.state === "ready" || task.state === "planned") && taskRunsInPhase(task, mission));
  const ready = queued.filter(task => task.depends_on.every(id => byId.get(id)?.state === "succeeded")).length;
  const primary = bindings?.find(binding => binding.id === members[0]);
  // 데몬은 인증 방식이 같은 연결끼리만 시작 전 할 일을 옮긴다.
  const candidates = bindings?.filter(binding => !members.includes(binding.id) && canBackUp(primary, binding, "builder")) ?? [];

  const add = async (binding: Binding, trigger: HTMLElement) => {
    const client = getMissionClient();
    if (!client || adding) return;
    const connected = missionReadGuard(client);
    setAdding(binding.id);
    setAdded(null);
    setError(null);
    try {
      // 저장된 버전이 설치된 CLI와 다르면 맡긴 할 일이 바로 실패한다. 먼저 다시 확인한다.
      const checked = await client.bindingProbe({ binding_id: binding.id });
      notifyBindingAvailability(client, binding.id);
      if (!connected()) throw new StaleActionError();
      if (checked.installation !== "verified") throw new Error(t(`missions.settings.probeStatus.${checked.installation}`));
      if (!canAssignRole(checked.binding, "builder")) throw new Error(t("missions.compatibility.recheckUnsupported"));
      await mutateWithResync(mission.id, latest => {
        const team = withBuilder(latest, binding.id);
        return team && client.missionPolicyUpdate({
          request_id: newRequestId(), mission_id: latest.id, expected_revision: latest.revision, ...team,
        });
      }, connected);
      setAdded(binding.id);
    } catch (cause) {
      setError(missionError(t, cause));
    } finally {
      setAdding(null);
      // 누른 단추는 잠겼거나 목록에서 사라진다. 그사이 다른 곳으로 옮긴 초점은 건드리지 않는다.
      if ([document.body, trigger].includes(document.activeElement as HTMLElement)) summary.current?.focus();
    }
  };

  const note = mission.open_decision_count > 0 ? t("missions.parallel.decision")
    : mission.phase === "planning" ? t("missions.parallel.planning")
    : mission.phase !== "implementing" ? t("missions.parallel.ordered")
    : [ready > 0 && t("missions.parallel.waiting", { count: ready }),
        queued.length > ready && t("missions.parallel.dependent", { count: queued.length - ready })].filter(Boolean).join(" ");

  return <section className="parallel-work" aria-labelledby={titleId} data-testid="parallel-work">
    <header>
      <h3 id={titleId}>{t("missions.parallel.title")}</h3>
      <span>{t("missions.parallel.now", { live: own.length, max })}</span>
    </header>
    <ul className="parallel-lanes">
      {lanes.map(({ id, mine, elsewhere, off, limit, free }) =>
        <li key={id ?? "builtin"} data-parallel-lane={id ?? "builtin"} data-busy={mine.length > 0 || undefined}>
          <strong>{id ? name(id) : t("missions.parallel.builtin")}</strong>
          {mine.map(run => <RunningTask key={run.id} task={byId.get(run.task_id)} open={open} />)}
          {elsewhere > 0 && <small className="muted">{t("missions.parallel.elsewhere", { count: elsewhere })}</small>}
          {off && <small>{t("missions.parallel.off")}</small>}
          {limit && <small>{t("missions.notice.rateLimit", { reset: limit })}</small>}
          {free > 0 && <small className="muted">{t("missions.parallel.free")}</small>}
        </li>)}
    </ul>
    {note && <p className="muted">{note}</p>}
    <details className="parallel-add" onToggle={event => setChoosing(event.currentTarget.open)}>
      <summary ref={summary}>{t("missions.parallel.add")}</summary>
      <p className="muted">{t("missions.parallel.addHint", { max: PER_BINDING_RUNS })}</p>
      {failed ? <button type="button" disabled={disconnected} onClick={() => setRefresh(value => value + 1)}>
        {t("missions.detail.refreshBindings")}
      </button> : bindings && (candidates.length ? <div>
        {candidates.map(binding => <button type="button" key={binding.id} data-parallel-add={binding.id}
          disabled={disconnected || adding !== null} onClick={event => void add(binding, event.currentTarget)}>+ {name(binding.id)}</button>)}
      </div> : <p>{t("missions.parallel.none")}</p>)}
    </details>
    <p role="status">{adding ? t("missions.parallel.adding", { name: name(adding) })
      : added ? t("missions.parallel.added", { name: name(added), max }) : null}</p>
    {error && <MissionErrorNotice error={error} />}
  </section>;
}

function RunningTask({ task, open }: { task?: Task; open: OpenCrewTask }): JSX.Element | null {
  return task ? <button type="button" onClick={() => open(task.id, false)}>● #{task.ordinal + 1} · <bdi>{task.title}</bdi></button> : null;
}
