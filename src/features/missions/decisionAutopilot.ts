/**
 * 결정 자동 진행.
 *
 * 켜 둔 AI 작업(또는 모든 작업)에서 ‘결정 필요’가 열리면 이 앱이 사용자를 대신해 기존
 * mission.decision.answer로 답한다. 데몬은 그대로라서 앱이 열려 있는 동안만 동작하고,
 * 닫혀 있던 동안 쌓인 결정은 다시 열 때 답한다.
 *
 * - 작업을 계속하게 하는 선택만 고른다. 중단·거절·제외·모델 변경과 비용 한도는 사람의 몫이다.
 * - 사람이 고르는 재시도에는 데몬의 시도 한도가 없다. 그래서 같은 할 일의 같은 선택은 세 번까지만
 *   고르고, 실패한 할 일은 정책의 시도 한도까지만 다시 시도한다.
 * - 데몬이 거절한 선택은 다시 보내지 않고 다음 선택을 고른다. 남은 선택이 없으면 알리고 남겨 둔다.
 */

import { create } from "zustand";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import defaults from "../../../docs/orchestration/defaults.json";
import { t } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { notifyMission } from "../notifications/missionNotifications";
import { uploadTextArtifact } from "./artifactUpload";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { answerBusy, hasReplyDraft } from "./decisionAnswers";
import { StaleActionError, isRevisionConflict } from "./errors";
import { isFinishedMissionState } from "./missionStatus";
import { mutateWithResync } from "./mutation";
import { newRequestId } from "./requestId";
import { selectOpenDecisions, selectTaskList } from "./selectors";
import { syncMissionFromHint, useMissionStore } from "./store";

const KEY = "iyagi.missionAutopilot.v1";
/** 저장 목록에서 ‘모든 작업’을 뜻하는 값. 새 작업에도 적용된다. 작업 ID와 겹치지 않는다. */
export const ALL_MISSIONS = "*";

function read(): ReadonlySet<string> {
  try {
    const ids: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

// 데몬이 아니라 이 기기에 둔다. 한 작업에 답하는 앱이 하나면 같은 결정을 두 곳에서 다투지 않는다.
const useAutopilot = create<{ ids: ReadonlySet<string> }>(() => ({ ids: read() }));

export function autopilotOn(missionId: string): boolean {
  const { ids } = useAutopilot.getState();
  return ids.has(ALL_MISSIONS) || ids.has(missionId);
}

export function useAutopilotOn(missionId: string): boolean {
  return useAutopilot(state => state.ids.has(ALL_MISSIONS) || state.ids.has(missionId));
}

export function setAutopilot(missionId: string, on: boolean): void {
  // 다른 창이 그사이 바꾼 값 위에 이 작업만 고친다.
  const ids = new Set(read());
  if (on) ids.add(missionId);
  else ids.delete(missionId);
  // shortcut: 끝난 작업의 ID를 따로 지우지 않고 최근 200개만 둔다. 그보다 많은 작업을 켜 둬야 하면 정리 규칙을 넣는다.
  const all = ids.delete(ALL_MISSIONS);
  const kept = [...(all ? [ALL_MISSIONS] : []), ...[...ids].slice(-200)];
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(kept));
  } catch {
    // 저장하지 못해도 이번 실행에서는 켜진 대로 동작한다.
  }
  useAutopilot.setState({ ids: new Set(kept) });
}

// 데몬이 만든 선택지 가운데 작업을 계속하게 하는 것. 여러 개면 앞의 것을 고른다.
const CONTINUE: Partial<Record<Decision["kind"], readonly string[]>> = {
  plan: ["apply"],
  approval: ["accept"],
  conflict: ["resolve_and_reintegrate"],
  // 막힘 보고는 같은 요청을 다시 보내기보다 Lead의 대안 계획을 먼저 구한다.
  recovery: ["retry_failed_task", "retry_reconciled_task", "resume_unsent", "replan", "retry_with_instruction"],
  // 리뷰 수정 한도에 닿은 결정에서만 고른다. 답 대신 정책의 수정 사이클을 하나 늘린다.
  budget: ["adjust_limits"],
};
// 할 일의 새 실행을 시작하는 선택. 시도 횟수가 정책 한도에 닿으면 고르지 않는다.
const STARTS_RUN: ReadonlySet<string> = new Set(["retry_failed_task", "retry_with_instruction"]);
const REPEAT_LIMIT = 3;
const REREAD_MS = 30_000;

export type AutoAnswer = { optionId: string | null; text?: string };

/** 자동 진행이 이 결정에 보낼 답. 사람에게 남길 결정이면 null. allowed가 막은 선택은 건너뛴다. */
export function autoAnswer(
  decision: Pick<Decision, "kind" | "options">,
  allowed: (optionId: string | null) => boolean = () => true,
): AutoAnswer | null {
  const has = (id: string) => decision.options.some(option => option.id === id);
  // 제품 질문의 선택지는 에이전트가 지은 것이라 어느 쪽이 맞는지 알 수 없다. 판단을 맡긴다는 글로 답한다.
  if (decision.kind === "product") return allowed(null) ? { optionId: null, text: t("missions.autopilot.answer") } : null;
  // 비용 한도에 걸린 결정은 한도를 올려야 풀린다. 그 한도는 사람이 정한 것이라 올리지 않는다.
  if (decision.kind === "budget" && !has("stop_review_repair")) return null;
  const optionId = CONTINUE[decision.kind]?.find(id => has(id) && allowed(id));
  return optionId ? { optionId } : null;
}

/** 리뷰 수정을 한 번 더 할 수 있는 수정 사이클 값. 제품 상한을 넘지 않는다. */
function nextRepairLimit(mission: Mission): number {
  const used = Math.max(0, ...selectTaskList(useMissionStore.getState(), mission.id).map(task => task.repair_cycle));
  return Math.min(defaults.policy_ceiling.max_repair_cycles, Math.max(mission.policy.max_repair_cycles, used) + 1);
}

/** store.ts의 동기화와 함께 시작한다. 반환값은 해제 함수. */
export function startDecisionAutopilot(): () => void {
  const startedAt = Date.now();
  const tried = new Set<string>(); // 답을 보내는 중이거나 보낸 결정
  const told = new Set<string>(); // 사람에게 남긴다고 알린 결정
  const asked = new Map<string, { revision: string; at: number }>(); // 상세를 읽어 달라고 한 작업
  const busy = new Set<string>(); // 답을 보내는 중인 작업
  // shortcut: 같은 실패나 질문을 되풀이하는 할 일이 비용을 쓰지 않게 할 일과 선택마다 세 번까지만 답한다. 앱을 다시 켜면 다시 센다.
  const counts = new Map<string, number>();
  const countKey = (decision: Decision, optionId: string | null) =>
    `${decision.affected_task_ids[0] ?? decision.mission_id}:${optionId}`;
  const refused = new Map<string, Set<string | null>>(); // 결정 → 데몬이 거절한 선택
  const unreachable = new Map<string, number>(); // 결정 → 데몬에 닿지 못한 횟수
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 답하지 못한 채 작업이 더 바뀌지 않으면 다시 볼 계기가 없다. 그때만 한 번 다시 본다.
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(() => pass(), REREAD_MS);
  };

  const leave = (missionId: string, decision: Decision) => {
    if (told.has(decision.id)) return;
    told.add(decision.id);
    const mission = useMissionStore.getState().missions[missionId];
    // 앱을 켜기 전부터 열려 있던 결정은 다른 작업의 알림처럼 조용히 둔다.
    if (mission && Date.parse(decision.created_at) >= startedAt) notifyMission(mission, "decision", decision.id);
  };

  const send = async (client: DaemonClient, missionId: string, decision: Decision, answer: AutoAnswer) => {
    let again: "now" | "later" = "now";
    try {
      const answerRef = answer.text ? await uploadTextArtifact(client, answer.text, { missionId }) : null;
      const result = await mutateWithResync(missionId, latest => {
        const open = useMissionStore.getState().decisions[decision.id]?.state === "open";
        if (stopped || !open || latest.state !== "running" || !autopilotOn(missionId)) return null;
        const request = { request_id: newRequestId(), mission_id: latest.id, expected_revision: latest.revision };
        if (answer.optionId !== "adjust_limits") {
          return client.missionDecisionAnswer({ ...request, decision_id: decision.id, option_id: answer.optionId, answer_ref: answerRef });
        }
        // 데몬은 이 선택을 답으로 받지 않는다. 수정 사이클을 늘리면 결정을 닫고 수정을 이어 간다.
        return client.missionPolicyUpdate({
          ...request, policy: { ...latest.policy, max_repair_cycles: nextRepairLimit(latest) }, role_bindings: latest.role_bindings,
        });
      });
      const key = countKey(decision, answer.optionId);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      // 탭이 없는 작업도 다음 결정을 보기 전에 방금 답한 결정을 닫아 둔다.
      await syncMissionFromHint(missionId, result.event_seq);
    } catch (error) {
      tried.delete(decision.id);
      const { code, retryable } = error as { code?: unknown; retryable?: unknown };
      const lost = (code === "DAEMON_UNAVAILABLE" || retryable === true)
        && unreachable.set(decision.id, (unreachable.get(decision.id) ?? 0) + 1).get(decision.id)! < REPEAT_LIMIT;
      // 보내기 전에 조건이 바뀌었거나, revision이 어긋났거나, 데몬에 닿지 못한 답은 거절이 아니다. 잠시 뒤 다시 본다.
      if (error instanceof StaleActionError || isRevisionConflict(error) || lost) again = "later";
      // 거절된 선택은 다시 보내지 않는다. 다음 확인에서 다른 선택을 고르거나 사람에게 남긴다.
      else refused.set(decision.id, (refused.get(decision.id) ?? new Set()).add(answer.optionId));
    } finally {
      busy.delete(missionId);
      // 보내지 않은 답을 곧바로 다시 보면 같은 판단을 쉬지 않고 되풀이할 수 있다.
      if (again === "now") pass();
      else if (!stopped) later();
    }
  };

  const pass = () => {
    const client = getMissionClient();
    if (stopped || !client) return;
    const state = useMissionStore.getState();
    const { ids } = useAutopilot.getState();
    for (const id of ids.has(ALL_MISSIONS) ? Object.keys(state.missions) : ids) {
      const mission: Mission | undefined = state.missions[id];
      if (!mission || mission.archived_at || isFinishedMissionState(mission.state) || busy.has(id)) continue;
      const sync = state.sync[id];
      if (!sync || sync.atSeq === "0") {
        // 탭을 열지 않은 작업은 요약만 있다. 결정이 생긴 revision마다 상세를 한 번 읽는다.
        // 읽기가 실패한 채 작업이 더 바뀌지 않으면 답할 기회가 없으므로 잠시 뒤 다시 읽는다.
        const last = asked.get(id);
        if (mission.open_decision_count > 0 && !sync?.loading
          && (last?.revision !== mission.revision || Date.now() - last.at >= REREAD_MS)) {
          asked.set(id, { revision: mission.revision, at: Date.now() });
          void state.syncMission(id);
          later();
        }
        continue;
      }
      for (const decision of selectOpenDecisions(state, id)) {
        if (tried.has(decision.id)) continue;
        const allowed = (optionId: string | null) => {
          if (refused.get(decision.id)?.has(optionId)) return false;
          // 계획 적용과 명령 승인은 요청마다 다른 일이라 세지 않는다. 수정 사이클은 제품 상한까지 늘린다.
          if (decision.kind === "plan" || decision.kind === "approval") return true;
          if (optionId === "adjust_limits") return nextRepairLimit(mission) > mission.policy.max_repair_cycles;
          if ((counts.get(countKey(decision, optionId)) ?? 0) >= REPEAT_LIMIT) return false;
          const task = decision.affected_task_ids.length === 1 ? state.tasks[decision.affected_task_ids[0]] : undefined;
          return !(optionId && STARTS_RUN.has(optionId) && task && task.attempt_count >= mission.policy.max_attempts_per_task);
        };
        // 일시정지한 작업은 사용자가 세운 것이라 대신 진행하지 않는다.
        const answer = mission.state === "running" ? autoAnswer(decision, allowed) : null;
        if (!answer) {
          leave(id, decision);
          continue;
        }
        // 사람이 이 결정에 답을 쓰거나 보내는 중이면 끼어들지 않는다.
        if (answerBusy(decision) || hasReplyDraft(id, decision.id)) continue;
        tried.add(decision.id);
        busy.add(id);
        void send(client, id, decision, answer);
        break; // 답할 때마다 작업의 revision이 바뀌므로 한 작업에서는 하나씩 보낸다.
      }
    }
  };

  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY) useAutopilot.setState({ ids: read() });
  };
  globalThis.addEventListener?.("storage", onStorage);
  const stops = [useMissionStore.subscribe(pass), useAutopilot.subscribe(pass), subscribeMissionClient(pass)];
  pass();
  return () => {
    stopped = true;
    clearTimeout(timer);
    globalThis.removeEventListener?.("storage", onStorage);
    for (const stop of stops) stop();
  };
}

export function resetAutopilotForTests(): void {
  try {
    globalThis.localStorage?.removeItem(KEY);
  } catch {
    // 저장소가 없는 환경
  }
  useAutopilot.setState({ ids: new Set() });
}
