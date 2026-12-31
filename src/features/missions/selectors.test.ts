/**
 * missionStore selectors(05-ui §5 label 규칙): 실행 N = live Run
 * (prepared/starting/running/awaiting_input/stopping), 완료 N = succeeded
 * Task, 결정 N = open Decision. 모두 원시값을 반환해 개수가 바뀔 때만
 * 탭 배지가 다시 그려진다.
 */

import { beforeEach, describe, expect, it } from "vitest";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { resetMissionStoreForTests, useMissionStore } from "./store";
import {
  LIVE_RUN_STATES,
  isUserFacingTask,
  selectAutoSelectTaskId,
  selectDecisionByAnswerMessage,
  selectFirstLiveRunId,
  selectOpenDecisionTaskKey,
  selectUserFacingTaskCount,
  taskKeySet,
  taskDecisions,
  taskInputs,
  selectFirstMission,
  selectLiveRunCount,
  selectMissionRuns,
  selectMissionTitle,
  selectOpenDecisionCount,
  selectOpenDecisions,
  selectPrimaryRun,
  selectPriorAuthFailure,
  selectSucceededTaskCount,
  selectTaskList,
  selectTaskRuns,
} from "./selectors";

const mission = (id: string, title: string, createdAt: string): Mission =>
  ({ id, revision: "1", state: "running", title, created_at: createdAt }) as unknown as Mission;
const task = (id: string, missionId: string, ordinal: number, state: Task["state"]): Task =>
  ({ id, mission_id: missionId, ordinal, state, title: `task-${id}` }) as unknown as Task;
const run = (id: string, missionId: string, state: Run["state"]): Run =>
  ({ id, mission_id: missionId, task_id: "t-1", state }) as unknown as Run;
const decision = (id: string, missionId: string, state: Decision["state"]): Decision =>
  ({ id, mission_id: missionId, state }) as unknown as Decision;

beforeEach(() => {
  resetMissionStoreForTests();
  useMissionStore.setState({
    missions: {
      "m-1": mission("m-1", "로그인 기능", "2026-01-02T00:00:00Z"),
      "m-2": mission("m-2", "성능 개선", "2026-01-01T00:00:00Z"),
    },
    tasks: {
      "t-3": task("t-3", "m-1", 3, "running"),
      "t-1": task("t-1", "m-1", 1, "succeeded"),
      "t-2": task("t-2", "m-1", 2, "planned"),
      "t-x": task("t-x", "m-2", 1, "succeeded"),
    },
    runs: {
      r1: run("r1", "m-1", "prepared"),
      r2: run("r2", "m-1", "starting"),
      r3: run("r3", "m-1", "running"),
      r4: run("r4", "m-1", "awaiting_input"),
      r5: run("r5", "m-1", "stopping"),
      r6: run("r6", "m-1", "succeeded"),
      r7: run("r7", "m-1", "failed"),
      r8: run("r8", "m-1", "cancelled"),
      r9: run("r9", "m-1", "interrupted"),
      r10: run("r10", "m-1", "unknown"),
      rOther: run("rOther", "m-2", "running"),
    },
    decisions: {
      d1: decision("d1", "m-1", "open"),
      d2: decision("d2", "m-1", "answered"),
      d3: decision("d3", "m-1", "obsolete"),
      dOther: decision("dOther", "m-2", "open"),
    },
  });
});

describe("mission selectors — 05 §5 label 규칙", () => {
  it("작업 카드와 대화는 페이지 순서와 관계없이 같은 차단 요청을 먼저 연다", () => {
    const worker = { ...task("worker", "m-1", 1, "running"), active_run_id: "current" };
    const tasks = new Map([[worker.id, worker]]);
    const requests = [3, 2, 1, 0].map(n => ({
      ...decision("request-" + n, "m-1", "open"), kind: "approval" as const, affected_task_ids: [worker.id],
      requesting_run_id: n === 0 ? "old" : "current", blocking: n >= 2 || n === 0,
      created_at: `2026-09-13T01:00:0${n}Z`,
    }));
    for (const items of [requests, [...requests].reverse()]) {
      expect(taskDecisions(tasks, items).get(worker.id)?.id).toBe("request-2");
      expect(taskInputs(worker, items).map(d => d.id)).toEqual(["request-2", "request-3", "request-1"]);
    }
  });

  it("종료된 시도의 질문은 현재 실행 기록이 도착한 뒤에만 표시하며 모델만 바뀌면 유지한다", () => {
    const team = { ...mission("m", "팀", ""), plan_revision: 3, candidate_id: "candidate" };
    const worker = { ...task("t-1", "m", 1, "awaiting_input"), attempt_count: 2, active_run_id: null };
    const current = { ...run("new", "m", "succeeded"), attempt: 2 };
    const question: Decision = {
      ...decision("question", "m", "open"), kind: "product", affected_task_ids: [worker.id],
      plan_revision: 3, candidate_id: team.candidate_id, requesting_run_id: current.id,
    };
    const general = { ...question, id: "general", requesting_run_id: null, affected_task_ids: [] };
    const state = {
      missions: { m: team }, tasks: { [worker.id]: worker },
      decisions: {
        question, general,
        old: { ...question, id: "old", requesting_run_id: "old", blocking: true },
        plan: { ...question, id: "plan", plan_revision: 2 },
        other: { ...question, id: "other", candidate_id: "another" },
        approval: { ...question, id: "approval", kind: "approval" as const },
      },
      runs: { old: { ...run("old", "m", "succeeded"), attempt: 1 } },
    };
    expect(selectOpenDecisions(state, "m")).toEqual([general]);
    const updated = { ...state, runs: { ...state.runs, new: current } };
    const reassigned = { ...updated, tasks: { [worker.id]: { ...worker, binding_id: "codex" } } };
    expect(selectOpenDecisions(reassigned, "m").map(d => d.id)).toEqual(["general", "question"]);
    expect(selectOpenDecisionCount(reassigned, "m")).toBe(2);
    expect(selectOpenDecisions({ ...updated, tasks: { [worker.id]: { ...worker, attempt_count: 3 } } }, "m"))
      .toEqual([general]);
    const live = { ...updated, tasks: { [worker.id]: { ...worker, active_run_id: current.id } } };
    expect(selectOpenDecisions(live, "m")).toEqual([general]);
    const active = { ...current, state: "awaiting_input" as const };
    expect(selectOpenDecisionCount({ ...live, runs: { new: active } }, "m")).toBe(3);
    expect(selectOpenDecisions({ ...live, runs: { new: { ...active, attempt: 1 } } }, "m")).toEqual([general]);
  });

  it("실패한 실행이 늦게 도착해도 이전 시도나 다른 후보의 복구 요청을 연결하지 않는다", () => {
    const base = { ...mission("m", "팀", ""), plan_revision: 2, candidate_id: "candidate" };
    const worker = { ...task("t-1", "m", 1, "failed"), attempt_count: 2, active_run_id: null };
    const latest = { ...run("new", "m", "failed"), attempt: 2 };
    const recovery: Decision = {
      ...decision("current", "m", "open"), kind: "recovery", affected_task_ids: [worker.id],
      plan_revision: 2, candidate_id: base.candidate_id, requesting_run_id: latest.id,
      options: [{ id: "stop_failed_mission", label: "Stop" }], blocking: true,
    };
    const state = {
      missions: { m: base }, tasks: { [worker.id]: worker },
      decisions: {
        old: { ...recovery, id: "old", requesting_run_id: "old" },
        generic: { ...recovery, id: "generic", requesting_run_id: null },
        another: { ...recovery, id: "another", candidate_id: "other" },
        duplicate: { ...recovery, id: "duplicate", blocking: false },
        current: recovery,
      },
      runs: { old: { ...run("old", "m", "failed"), attempt: 1 } },
    };
    expect(selectOpenDecisions(state, "m")).toEqual([]);
    const updated = { ...state, runs: { ...state.runs, new: latest } };
    expect(selectOpenDecisions(updated, "m")).toEqual([recovery]);
    expect(selectOpenDecisions({ ...updated, tasks: {
      [worker.id]: { ...worker, active_run_id: "reassigned" },
    } }, "m")).toEqual([]);
    const cancelled: Task = { ...worker, state: "cancelled", kind: "integrate", role: null, binding_id: null };
    const ended = { ...updated, runs: { new: { ...latest, state: "cancelled" as const } } };
    expect(selectOpenDecisions(ended, "m")).toEqual([]);
    expect(selectOpenDecisions({ ...ended, tasks: { [worker.id]: cancelled } }, "m")).toEqual([recovery]);
  });

  it("실행 이력 1000건은 결정만 갱신될 때 다시 필터링하거나 정렬하지 않는다", () => {
    let filters = 0;
    let sortReads = 0;
    const runs: Record<string, Run> = {};
    for (let i = 1000; i > 0; i--) {
      const id = "r" + i;
      runs[id] = {
        ...run(id, "m-1", "succeeded"),
        get mission_id() { filters++; return i === 1000 ? "m-2" : "m-1"; },
        get started_at() { sortReads++; return String(i).padStart(4, "0"); },
      };
    }
    const state = { ...useMissionStore.getState(), runs };
    const history = selectMissionRuns(state, "m-1");
    expect(history).toHaveLength(999);
    expect(history[0].id).toBe("r1");
    filters = sortReads = 0;
    for (let i = 0; i < 5; i++) {
      selectMissionRuns({ ...state, decisions: { ...state.decisions } }, "m-1");
    }
    expect({ filters, sortReads }).toEqual({ filters: 0, sortReads: 0 });
    expect(selectMissionRuns(state, "m-2")).toEqual([runs.r1000]);
    const updated = { ...runs, r1: run("r1", "m-2", "succeeded") };
    expect(selectMissionRuns({ ...state, runs: updated }, "m-1")[0].id).toBe("r2");
  });

  it("여러 할 일의 이력과 대표 실행을 찾을 때 같은 실행 목록을 한 번만 순회한다", () => {
    const tasks = Array.from({ length: 24 }, (_, index) => task(`t-${index}`, "m-1", index, "succeeded"));
    const records = tasks.map((item, index) => ({
      ...run(`r-${index}`, "m-1", "succeeded"), task_id: item.id, attempt: 1,
    }));
    let scans = 0;
    const runs = new Proxy(Object.fromEntries(records.map(record => [record.id, record])), {
      ownKeys(target) {
        scans++;
        return Reflect.ownKeys(target);
      },
    });
    const state = { ...useMissionStore.getState(), runs };
    for (const [index, item] of tasks.entries()) {
      expect(selectTaskRuns(state, item.id)).toEqual([records[index]]);
      expect(selectPrimaryRun(state, item)).toBe(records[index]);
    }
    expect(scans).toBe(1);
  });

  it("인증 이력은 같은 역할과 종류의 대체 작업만 따라가고 순환이나 다른 팀에서 멈춘다", () => {
    const current: Task = { ...task("t-1", "m", 2, "awaiting_input"), kind: "implement", role: "builder",
      replacement_of: "middle" };
    const middle: Task = { ...current, id: "middle", state: "superseded", replacement_of: "old" };
    const old: Task = { ...middle, id: "old", replacement_of: null };
    const asking = { ...run("asking", "m", "succeeded"), attempt: 2 };
    const failed: Run = { ...run("failed", "m", "failed"), task_id: old.id, attempt: 1, failure_code: "AUTH_REQUIRED" };
    const find = (previous: Task, runs: Record<string, Run> = { failed }) => selectPriorAuthFailure({
      ...useMissionStore.getState(), tasks: { "t-1": current, middle: previous, old }, runs,
    }, current, asking);
    expect(find(middle)).toBe(failed);
    expect(find({ ...middle, mission_id: "another" })).toBeNull();
    expect(find({ ...middle, role: "reviewer" })).toBeNull();
    expect(find({ ...middle, kind: "document" })).toBeNull();
    expect(find({ ...middle, state: "running" })).toBeNull();
    expect(find({ ...middle, replacement_of: "middle" })).toBeNull();
    const nearer = { ...failed, id: "nearer", task_id: middle.id };
    expect(find(middle, { failed, nearer })).toBe(nearer);
    expect(find(middle, { failed: { ...failed, task_id: current.id, attempt: 3 } })).toBeNull();
  });

  it("활성 실행을 우선하고 없으면 시도 번호·ID 순서의 마지막 기록을 쓴다", () => {
    const item = task("t-1", "m-1", 1, "running");
    const first = { ...run("r-old", "m-1", "failed"), attempt: 1 };
    const earlierId = { ...run("r-a", "m-1", "failed"), attempt: 2 };
    const laterId = { ...run("r-z", "m-1", "running"), attempt: 2 };
    const state = { ...useMissionStore.getState(), runs: {
      [laterId.id]: laterId, [first.id]: first, [earlierId.id]: earlierId,
    } };
    const history = selectTaskRuns(state, item.id);
    expect(history).toEqual([first, earlierId, laterId]);
    history.reverse();
    expect(selectPrimaryRun(state, { ...item, active_run_id: first.id })).toBe(first);
    expect(selectPrimaryRun(state, { ...item, active_run_id: "removed" })).toBe(laterId);
    expect(selectTaskRuns(state, item.id)).toEqual([first, earlierId, laterId]);
  });

  it("selectTaskList는 plan ordinal 순서로 반환한다(재정렬 금지)", () => {
    const state = useMissionStore.getState();
    expect(selectTaskList(state, "m-1").map(task => task.id)).toEqual(["t-1", "t-2", "t-3"]);
    expect(selectTaskList(state, "m-2").map(task => task.id)).toEqual(["t-x"]);
    expect(selectTaskList(state, "nope")).toEqual([]);
  });

  it("selectLiveRunCount: 실행 N = live Run(prepared/starting/running/awaiting_input/stopping)", () => {
    const state = useMissionStore.getState();
    expect(LIVE_RUN_STATES).toEqual(["prepared", "starting", "running", "awaiting_input", "stopping"]);
    expect(selectLiveRunCount(state, "m-1")).toBe(5); // r1..r5
    expect(selectLiveRunCount(state, "m-2")).toBe(1); // 다른 mission의 live run은 세지 않는다
    expect(selectLiveRunCount(state, "nope")).toBe(0);
  });

  it("selectOpenDecisionCount: 결정 N = open Decision 수", () => {
    const state = useMissionStore.getState();
    expect(selectOpenDecisionCount(state, "m-1")).toBe(1); // answered/obsolete 제외
    expect(selectOpenDecisionCount(state, "m-2")).toBe(1);
    expect(selectOpenDecisionCount(state, "nope")).toBe(0);
  });

  it("selectSucceededTaskCount: 완료 N = succeeded Task 수(mission 최종 검증과 구분)", () => {
    const state = useMissionStore.getState();
    expect(selectSucceededTaskCount(state, "m-1")).toBe(1);
    expect(selectSucceededTaskCount(state, "m-2")).toBe(1);
    expect(selectSucceededTaskCount(state, "nope")).toBe(0);
  });

  it("동기화 알림에는 완료 수를 다시 세지 않고 작업 목록이 바뀌면 갱신한다", () => {
    const state = useMissionStore.getState();
    let scans = 0;
    const tasks = new Proxy(state.tasks, {
      ownKeys(target) { scans++; return Reflect.ownKeys(target); },
    });
    for (let i = 0; i < 10; i++) {
      expect(selectSucceededTaskCount({ ...state, tasks, sync: { ...state.sync } }, "m-1")).toBe(1);
    }
    expect(selectSucceededTaskCount({ ...state, tasks }, "m-2")).toBe(1);
    expect(scans).toBe(1);
    const updated = { ...tasks, "t-3": task("t-3", "m-1", 3, "succeeded") };
    expect(selectSucceededTaskCount({ ...state, tasks: updated }, "m-1")).toBe(2);
  });

  it("selectMissionTitle: snapshot을 뽑지 않았거나 사라진 mission이면 null", () => {
    const state = useMissionStore.getState();
    expect(selectMissionTitle(state, "m-1")).toBe("로그인 기능");
    expect(selectMissionTitle(state, "nope")).toBeNull();
  });

  it("selectFirstMission: 저장된 mission 중 최신 생성 하나", () => {
    expect(selectFirstMission(useMissionStore.getState())?.id).toBe("m-1");
    resetMissionStoreForTests();
    expect(selectFirstMission(useMissionStore.getState())).toBeNull();
  });
});

describe("mission selectors — 실행 중 작업 화면 보강", () => {
  it("selectOpenDecisionTaskKey: 열린 결정의 영향 할 일만 원시 문자열로 모은다", () => {
    useMissionStore.setState((state) => ({
      decisions: {
        ...state.decisions,
        d1: { ...state.decisions.d1, affected_task_ids: ["t-3", "t-1"] },
        d2: { ...state.decisions.d2, affected_task_ids: ["t-2"] },
        d4: { ...decision("d4", "m-1", "open"), affected_task_ids: ["t-1"] },
      },
    }));
    const state = useMissionStore.getState();
    const key = selectOpenDecisionTaskKey(state, "m-1");
    expect(key).toBe(selectOpenDecisionTaskKey(state, "m-1"));
    expect([...taskKeySet(key)]).toEqual(["t-1", "t-3"]);
    expect(taskKeySet(selectOpenDecisionTaskKey(state, "nope")).size).toBe(0);
  });

  it("selectFirstLiveRunId: 가장 먼저 시작한 live Run, 시작 전 실행은 뒤로", () => {
    useMissionStore.setState({
      runs: {
        late: { ...run("late", "m-1", "running"), started_at: "2026-01-01T00:05:00Z" },
        early: { ...run("early", "m-1", "stopping"), started_at: "2026-01-01T00:01:00Z" },
        pending: { ...run("pending", "m-1", "prepared"), started_at: null },
        done: { ...run("done", "m-1", "succeeded"), started_at: "2025-12-31T00:00:00Z" },
      },
    });
    expect(selectFirstLiveRunId(useMissionStore.getState(), "m-1")).toBe("early");
    expect(selectFirstLiveRunId(useMissionStore.getState(), "m-2")).toBeNull();
  });

  it("selectAutoSelectTaskId: 실행 중인 Lead 우선, 없으면 plan 순서상 첫 실행 중 할 일", () => {
    const state = useMissionStore.getState();
    expect(selectAutoSelectTaskId(state, "m-1")).toBe("t-3");
    useMissionStore.setState((current) => ({
      tasks: {
        ...current.tasks,
        lead: { ...task("lead", "m-1", 9, "running"), kind: "plan", role: "lead" } as Task,
      },
    }));
    expect(selectAutoSelectTaskId(useMissionStore.getState(), "m-1")).toBe("lead");
    expect(selectAutoSelectTaskId(useMissionStore.getState(), "m-2")).toBeNull();
  });

  it("selectAutoSelectTaskId: 실행 중인 할 일이 없으면 배너가 먼저 여는 결정의 할 일을 고른다", () => {
    const stuck = (id: string, taskId: string, blocking: boolean) =>
      ({ ...decision(id, "m-1", "open"), kind: "product", blocking, affected_task_ids: [taskId], created_at: `2026-01-0${id.slice(-1)}T00:00:00Z` }) as Decision;
    const state = useMissionStore.getState();
    const decisions = { d1: stuck("d1", "t-1", false), d2: stuck("d2", "t-2", true) };
    expect(selectAutoSelectTaskId({ ...state, decisions }, "m-1")).toBe("t-3");
    const stopped = { ...state, tasks: { ...state.tasks, "t-3": task("t-3", "m-1", 3, "failed") } };
    expect(selectAutoSelectTaskId({ ...stopped, decisions }, "m-1")).toBe("t-2");
    expect(selectAutoSelectTaskId({ ...stopped, decisions: { d1: decisions.d1 } }, "m-1")).toBe("t-1");
    expect(selectAutoSelectTaskId({ ...stopped, decisions: {} }, "m-1")).toBeNull();
  });

  it("selectDecisionByAnswerMessage: 답변 기록 메시지로 결정을 찾는다", () => {
    useMissionStore.setState((state) => ({
      decisions: { ...state.decisions, d2: { ...state.decisions.d2, answer_message_id: "msg-9" } },
    }));
    expect(selectDecisionByAnswerMessage(useMissionStore.getState(), "m-1", "msg-9")?.id).toBe("d2");
    expect(selectDecisionByAnswerMessage(useMissionStore.getState(), "m-2", "msg-9")).toBeNull();
  });

  it("isUserFacingTask: 대체됨·검증·통합은 계획 개수에서 뺀다", () => {
    const base = task("u", "m-1", 1, "planned");
    expect(isUserFacingTask({ ...base, kind: "implement" } as Task)).toBe(true);
    expect(isUserFacingTask({ ...base, kind: "verify" } as Task)).toBe(false);
    expect(isUserFacingTask({ ...base, kind: "integrate" } as Task)).toBe(false);
    expect(isUserFacingTask({ ...base, kind: "implement", state: "superseded" } as Task)).toBe(false);
    useMissionStore.setState({
      tasks: {
        a: { ...task("a", "m-1", 1, "running"), kind: "implement" } as Task,
        b: { ...task("b", "m-1", 2, "planned"), kind: "verify" } as Task,
        c: { ...task("c", "m-1", 3, "superseded"), kind: "design" } as Task,
      },
    });
    expect(selectUserFacingTaskCount(useMissionStore.getState(), "m-1")).toBe(1);
  });
});

