import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Decision } from "../../generated/Decision";
import type { MissionDecisionAnswerParams } from "../../generated/MissionDecisionAnswerParams";
import type { MissionPolicyUpdateParams } from "../../generated/MissionPolicyUpdateParams";
import type { Task } from "../../generated/Task";
import { t } from "../../i18n";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { startMissionNotifications } from "../notifications/missionNotifications";
import { useNotificationStore } from "../notifications/notificationStore";
import { setMissionClient } from "./clientAccess";
import { PolicyLimitsEditor } from "./CostPolicyEditor";
import { ALL_MISSIONS, autoAnswer, autopilotOn, resetAutopilotForTests, setAutopilot, startDecisionAutopilot } from "./decisionAutopilot";
import { updateAnswer } from "./decisionAnswers";
import { installMockDaemonTestHarness } from "./devHarness";
import { startMissionSync, useMissionStore } from "./store";
import { click, fakeDecision, fakeMission, fakeRef, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

// ‘결정 필요’는 사람이 답할 때까지 작업을 세운다. 켜 둔 작업에서는 앱이 대신 답하되, 되돌릴 수 없는 선택과 비용은 남긴다.
const MISSION = "m-auto";
const stops: Array<() => void> = [];
const option = (id: string) => ({ id, label: id });
const decision = (kind: Decision["kind"], ids: string[], overrides: Partial<Decision> = {}) =>
  fakeDecision(MISSION, { kind, options: ids.map(option), created_at: new Date(Date.now() + 60_000).toISOString(), ...overrides });

const uploaded = fakeRef("7");
type Answer = (params: MissionDecisionAnswerParams) => Promise<unknown>;
const accepted = (params: { mission_id: string; expected_revision: string }) => ({
  mission_id: params.mission_id, revision: String(BigInt(params.expected_revision) + 1n), event_seq: "10", entity_ids: [],
});
function connect(answer: Answer = async params => accepted(params)) {
  const client = {
    missionDecisionAnswer: vi.fn(answer),
    missionPolicyUpdate: vi.fn(async (params: MissionPolicyUpdateParams) => accepted(params)),
    artifactBegin: vi.fn(async () => ({ upload_id: "upload", chunk_bytes: 65_536 })),
    artifactWrite: vi.fn(async () => ({})),
    artifactCommit: vi.fn(async () => uploaded),
  };
  setMissionClient(client as unknown as DaemonClient);
  return client;
}

function seed(decisions: Decision[], mission: Parameters<typeof fakeMission>[0] = {}) {
  seedStore({ missions: [fakeMission({ id: MISSION, ...mission })], decisions });
  useMissionStore.setState(s => ({
    sync: { ...s.sync, [MISSION]: { atSeq: "10", revision: "5", loading: false, error: null, dirty: false, hintSeq: null } },
  }));
}

const start = () => { stops.push(startDecisionAutopilot()); };
const sent = (client: ReturnType<typeof connect>) =>
  client.missionDecisionAnswer.mock.calls.map(([params]) => [params.decision_id, params.option_id]);
const notices = () => useNotificationStore.getState().items.filter(item => item.missionEvent === "decision").map(item => item.id);

beforeEach(() => {
  resetAllMissionState();
  resetAutopilotForTests();
  useNotificationStore.getState().clear();
});

afterEach(() => {
  vi.useRealTimers();
  for (const stop of stops.splice(0)) stop();
  resetAutopilotForTests();
  resetAllMissionState();
});

it("작업을 계속하게 하는 선택만 고르고 중단·거절·비용은 사람에게 남긴다", () => {
  const pick = (kind: Decision["kind"], ids: string[]) => autoAnswer({ kind, options: ids.map(option) })?.optionId;
  expect(pick("plan", ["apply", "revise"])).toBe("apply");
  expect(pick("approval", ["accept", "decline"])).toBe("accept");
  expect(pick("conflict", ["resolve_and_reintegrate", "exclude_candidate", "stop_mission"])).toBe("resolve_and_reintegrate");
  expect(pick("recovery", ["retry_failed_task", "stop_failed_mission"])).toBe("retry_failed_task");
  expect(pick("recovery", ["retry_reconciled_task", "stop_reconciled_mission"])).toBe("retry_reconciled_task");
  expect(pick("recovery", ["resume_unsent", "stop_mission"])).toBe("resume_unsent");
  // 막힘 보고: 같은 요청을 다시 보내기 전에 Lead의 대안 계획을 구한다. Lead가 없으면 다시 시도한다.
  expect(pick("recovery", ["retry_with_instruction", "change_model", "replan", "stop_mission"])).toBe("replan");
  expect(pick("recovery", ["retry_with_instruction", "change_model", "stop_mission"])).toBe("retry_with_instruction");
  // 결과를 모르는 실행은 종료가 확인될 때까지 중단만 고를 수 있다.
  expect(pick("recovery", ["stop_mission"])).toBeUndefined();
  // 한도 조정은 리뷰 수정 한도에 닿은 결정에서만 고른다. 비용 한도에 걸린 결정은 남긴다.
  expect(pick("budget", ["stop_review_repair", "adjust_limits"])).toBe("adjust_limits");
  expect(pick("budget", ["stop_cost_mission", "adjust_limits"])).toBeUndefined();
  expect(pick("budget", ["stop_cost_mission"])).toBeUndefined();
  expect(pick("budget", ["stop_mission"])).toBeUndefined();
  // 다른 종류의 결정에 섞여 온 같은 이름은 고르지 않는다.
  expect(pick("budget", ["apply", "accept", "retry_failed_task"])).toBeUndefined();
  expect(pick("conflict", ["exclude_candidate", "stop_mission"])).toBeUndefined();
  // 제품 질문의 선택지는 에이전트가 지은 이름이라 고르지 않고 글로 답한다.
  expect(autoAnswer({ kind: "product", options: ["apply", "accept"].map(option) }))
    .toEqual({ optionId: null, text: t("missions.autopilot.answer") });
  // 막힌 선택은 건너뛰고 다음 선택을 고른다. 계속할 선택이 남지 않으면 사람에게 남긴다.
  const blocked = { kind: "recovery" as const, options: ["retry_with_instruction", "change_model", "replan", "stop_mission"].map(option) };
  expect(autoAnswer(blocked, id => id !== "replan")?.optionId).toBe("retry_with_instruction");
  expect(autoAnswer(blocked, id => id !== "replan" && id !== "retry_with_instruction")).toBeNull();
  expect(autoAnswer({ kind: "product", options: [] }, () => false)).toBeNull();
});

it("켜 둔 작업의 결정에 한 번씩 답하고, 남긴 결정만 알린다", async () => {
  const plan = decision("plan", ["apply", "revise"], { created_at: "2026-09-13T01:00:00.000Z" });
  const blocked = decision("recovery", ["retry_with_instruction", "change_model", "replan", "stop_mission"], { created_at: "2026-09-13T01:00:01.000Z" });
  const cost = decision("budget", ["stop_cost_mission", "adjust_limits"]);
  const unknown = decision("recovery", ["stop_mission"]);
  const client = connect();
  seed([plan, blocked, cost, unknown]);
  stops.push(startMissionNotifications(useMissionStore));
  start();
  await flushAsync();
  expect(sent(client)).toEqual([]);

  setAutopilot(MISSION, true);
  await flushAsync();
  expect(sent(client)).toEqual([[plan.id, "apply"], [blocked.id, "replan"]]);
  expect(client.missionDecisionAnswer.mock.calls[0][0]).toMatchObject({ mission_id: MISSION, expected_revision: "5", answer_ref: null });
  expect(client.artifactBegin).not.toHaveBeenCalled();
  // 비용과 결과를 모르는 실행은 사람이 정한다. 그 두 결정만 알림에 남는다.
  expect(notices()).toHaveLength(2);
  expect(notices().join(" ")).toContain(cost.id);
  expect(notices().join(" ")).toContain(unknown.id);

  // 데몬의 변경이 화면에 닿기 전에 다른 갱신이 와도 같은 결정에 다시 답하지 않는다.
  seedStore({ missions: [fakeMission({ id: MISSION, revision: "6" })] });
  await flushAsync();
  expect(client.missionDecisionAnswer).toHaveBeenCalledTimes(2);
  expect(notices()).toHaveLength(2);
});

it("자동 진행이 답할 결정은 ‘결정 필요’ 알림을 띄우지 않고, 꺼 둔 작업은 그대로 알린다", async () => {
  connect();
  seed([]);
  setAutopilot(MISSION, true);
  stops.push(startMissionNotifications(useMissionStore));
  start();
  seedStore({ decisions: [decision("plan", ["apply", "revise"])] });
  await flushAsync();
  expect(notices()).toEqual([]);

  setAutopilot(MISSION, false);
  seedStore({ decisions: [decision("plan", ["apply", "revise"])] });
  await flushAsync();
  expect(notices()).toHaveLength(1);
});

it("데몬이 거절한 답은 다시 보내지 않고 결정 필요에 남겨 알린다", async () => {
  const failed = decision("recovery", ["retry_reconciled_task", "stop_reconciled_mission"]);
  const client = connect(async () => { throw new RpcClientError("POLICY_DENIED", "attempt limit reached"); });
  seed([failed]);
  setAutopilot(MISSION, true);
  start();
  await flushAsync();
  expect(sent(client)).toEqual([[failed.id, "retry_reconciled_task"]]);
  expect(notices()).toHaveLength(1);

  seedStore({ missions: [fakeMission({ id: MISSION, revision: "6" })] });
  await flushAsync();
  expect(client.missionDecisionAnswer).toHaveBeenCalledTimes(1);
  expect(useMissionStore.getState().decisions[failed.id].state).toBe("open");
});

it("모든 작업에 적용하면 따로 켜지 않은 작업과 새 작업의 결정에도 답한다", async () => {
  const plan = decision("plan", ["apply", "revise"]);
  const client = connect();
  seed([plan]);
  start();
  await flushAsync();
  expect(sent(client)).toEqual([]);

  setAutopilot(ALL_MISSIONS, true);
  await flushAsync();
  expect(sent(client)).toEqual([[plan.id, "apply"]]);

  const approval = fakeDecision("m-new", { kind: "approval", options: ["accept", "decline"].map(option) });
  seedStore({ missions: [fakeMission({ id: "m-new" })], decisions: [approval] });
  useMissionStore.setState(s => ({
    sync: { ...s.sync, "m-new": { atSeq: "3", revision: "5", loading: false, error: null, dirty: false, hintSeq: null } },
  }));
  await flushAsync();
  expect(sent(client)).toEqual([[plan.id, "apply"], [approval.id, "accept"]]);

  // 전체 적용을 꺼도 따로 켠 작업은 남는다. 많은 작업을 켜도 전체 적용은 목록에서 밀려나지 않는다.
  setAutopilot("m-new", true);
  expect(JSON.parse(localStorage.getItem("iyagi.missionAutopilot.v1")!)).toEqual([ALL_MISSIONS, "m-new"]);
  setAutopilot(ALL_MISSIONS, false);
  expect([autopilotOn(MISSION), autopilotOn("m-new")]).toEqual([false, true]);
});

it("실패한 할 일은 시도 한도까지만, 같은 할 일의 같은 선택은 세 번까지만 다시 시도한다", async () => {
  const client = connect();
  // 이 작업의 시도 한도는 2다. 준비 단계에서 실패하면 시도 횟수가 늘지 않아 한도만으로는 반복을 막지 못한다.
  const spent = fakeTask(MISSION, "failed", { attempt_count: 2 });
  const fresh = fakeTask(MISSION, "failed", { attempt_count: 0 });
  const failure = (task: Task) =>
    decision("recovery", ["retry_failed_task", "stop_failed_mission"], { affected_task_ids: [task.id] });
  seedStore({ tasks: [spent, fresh] });
  seed([failure(spent)]);
  setAutopilot(MISSION, true);
  start();
  await flushAsync();
  expect(sent(client)).toEqual([]);
  expect(notices()).toHaveLength(1);

  const repeats: Decision[] = [];
  for (let round = 0; round < 4; round++) {
    const answered = repeats.slice(-1).map(previous => ({ ...previous, state: "answered" as const }));
    repeats.push(failure(fresh));
    seedStore({ decisions: [...answered, repeats[round]] });
    await flushAsync();
  }
  expect(sent(client)).toEqual(repeats.slice(0, 3).map(repeat => [repeat.id, "retry_failed_task"]));
  expect(notices()).toHaveLength(2);
});

it("데몬이 거절한 선택 대신 다음 선택을 보내고, 모델 변경과 중단은 고르지 않는다", async () => {
  const blocked = decision("recovery", ["retry_with_instruction", "change_model", "replan", "stop_mission"]);
  const client = connect(async params => {
    if (params.option_id === "replan") throw new RpcClientError("INVALID_STATE", "no Lead can plan now");
    return accepted(params);
  });
  seed([blocked]);
  setAutopilot(MISSION, true);
  start();
  await flushAsync();
  expect(sent(client)).toEqual([[blocked.id, "replan"], [blocked.id, "retry_with_instruction"]]);
  expect(notices()).toEqual([]);
});

it("데몬에 닿지 못한 답은 30초 간격으로 세 번까지 보내고, 그래도 닿지 않으면 남겨 알린다", async () => {
  vi.useFakeTimers();
  const plan = decision("plan", ["apply", "revise"]);
  const client = connect(async () => { throw new RpcClientError("DAEMON_UNAVAILABLE", "bridge timeout"); });
  seed([plan]);
  setAutopilot(MISSION, true);
  start();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(client.missionDecisionAnswer).toHaveBeenCalledTimes(1);
  expect(notices()).toEqual([]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(client.missionDecisionAnswer).toHaveBeenCalledTimes(2);
  expect(notices()).toEqual([]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(client.missionDecisionAnswer).toHaveBeenCalledTimes(3);
  expect(notices()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(client.missionDecisionAnswer).toHaveBeenCalledTimes(3);
});

it("리뷰 수정이 한도에 닿으면 수정 사이클을 하나 늘려 계속하고, 제품 상한과 비용 한도는 넘지 않는다", async () => {
  const client = connect();
  const exhausted = decision("budget", ["stop_review_repair", "adjust_limits"], { blocking: true });
  const cost = decision("budget", ["stop_cost_mission"]);
  // 정책의 수정 사이클은 1인데 이미 3차 수정까지 갔다. 다음 수정이 가능하려면 4여야 한다.
  seedStore({ tasks: [fakeTask(MISSION, "succeeded", { repair_cycle: 3 })] });
  seed([exhausted, cost]);
  setAutopilot(MISSION, true);
  start();
  await flushAsync();
  const mission = useMissionStore.getState().missions[MISSION];
  expect(client.missionDecisionAnswer).not.toHaveBeenCalled();
  expect(client.missionPolicyUpdate.mock.calls.map(([params]) => params)).toEqual([expect.objectContaining({
    mission_id: MISSION, expected_revision: "5", role_bindings: mission.role_bindings,
    policy: { ...mission.policy, max_repair_cycles: 4 },
  })]);
  expect(notices()).toHaveLength(1);
  expect(notices()[0]).toContain(cost.id);

  // 제품 상한(8)에서는 늘리지 않고 사람에게 남긴다.
  const atCeiling = decision("budget", ["stop_review_repair", "adjust_limits"], { blocking: true });
  seedStore({
    missions: [fakeMission({ id: MISSION, policy: { ...mission.policy, max_repair_cycles: 8 } })],
    decisions: [{ ...exhausted, state: "obsolete" }, atCeiling],
  });
  await flushAsync();
  expect(client.missionPolicyUpdate).toHaveBeenCalledTimes(1);
  expect(notices()).toHaveLength(2);
});

it("revision이 어긋나 적용되지 않은 답은 거절로 세지 않고, 작업이 더 바뀌지 않아도 30초 뒤 다시 보낸다", async () => {
  vi.useFakeTimers();
  const plan = decision("plan", ["apply", "revise"]);
  let conflicts = 1;
  const client = connect(async params => {
    if (conflicts-- > 0) throw new RpcClientError("REVISION_CONFLICT", "revision moved");
    return { mission_id: params.mission_id, revision: "7", event_seq: "10", entity_ids: [] };
  });
  seed([plan]);
  setAutopilot(MISSION, true);
  start();
  await vi.advanceTimersByTimeAsync(29_000);
  expect(client.missionDecisionAnswer).toHaveBeenCalledTimes(1);
  expect(notices()).toEqual([]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(sent(client)).toEqual([[plan.id, "apply"], [plan.id, "apply"]]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(client.missionDecisionAnswer).toHaveBeenCalledTimes(2);
  expect(notices()).toEqual([]);
});

it("적용되지 않은 답은 할 일당 세 번의 한도에서 빼지 않는다", async () => {
  const question = decision("product", ["keep", "breaking"]);
  let conflicts = 1;
  const client = connect(async params => {
    if (conflicts-- > 0) throw new RpcClientError("REVISION_CONFLICT", "revision moved");
    return { mission_id: params.mission_id, revision: "7", event_seq: "10", entity_ids: [] };
  });
  seed([question]);
  setAutopilot(MISSION, true);
  start();
  await flushAsync();
  expect(client.missionDecisionAnswer).toHaveBeenCalledTimes(1);

  // 작업이 바뀌면 기다리지 않고 다시 보낸다.
  seedStore({ missions: [fakeMission({ id: MISSION, revision: "6" })] });
  await flushAsync();
  expect(client.missionDecisionAnswer.mock.calls.map(([params]) => params.expected_revision)).toEqual(["5", "6"]);
  // 이어지는 질문 셋 가운데 둘까지 답해 모두 셋이 된다.
  const more = [1, 2, 3].map(n => decision("product", ["keep", "breaking"], { created_at: `2099-01-01T00:00:0${n}.000Z` }));
  seedStore({ decisions: more });
  await flushAsync(24);
  expect(sent(client).slice(2)).toEqual(more.slice(0, 2).map(next => [next.id, null]));
});

it("답을 준비하는 사이에 끄면 보내지 않는다", async () => {
  const question = decision("product", ["keep", "breaking"]);
  const client = connect();
  client.artifactCommit.mockImplementationOnce(async () => {
    setAutopilot(MISSION, false);
    return uploaded;
  });
  seed([question]);
  setAutopilot(MISSION, true);
  start();
  await flushAsync();
  expect(client.artifactBegin).toHaveBeenCalledTimes(1);
  expect(client.missionDecisionAnswer).not.toHaveBeenCalled();
});

it("일시정지한 작업과 사람이 답을 쓰는 결정에는 끼어들지 않고, 조건이 풀리면 답한다", async () => {
  const plan = decision("plan", ["apply", "revise"]);
  const question = decision("product", ["keep", "breaking"]);
  const client = connect();
  seed([plan, question], { state: "paused" });
  setAutopilot(MISSION, true);
  updateAnswer(question, { text: "기존 API를 유지하세요" });
  start();
  await flushAsync();
  expect(sent(client)).toEqual([]);
  expect(client.artifactBegin).not.toHaveBeenCalled();
  // 세워 둔 동안 열린 결정은 자동 진행을 끈 작업처럼 알린다.
  expect(notices()).toHaveLength(2);

  seedStore({ missions: [fakeMission({ id: MISSION, state: "running" })] });
  await flushAsync();
  expect(sent(client)).toEqual([[plan.id, "apply"]]);

  updateAnswer(question, { text: "" });
  seedStore({ missions: [fakeMission({ id: MISSION, state: "running", revision: "6" })] });
  await flushAsync();
  expect(sent(client)).toEqual([[plan.id, "apply"], [question.id, null]]);
});

it("에이전트의 질문에는 판단을 맡기는 글로 답하되 한 할 일에 세 번까지만 답한다", async () => {
  const questions = [1, 2, 3, 4].map(n => decision("product", ["keep", "breaking"], { created_at: `2099-01-01T00:00:0${n}.000Z` }));
  const client = connect();
  seed(questions);
  setAutopilot(MISSION, true);
  start();
  await flushAsync(24);
  expect(sent(client)).toEqual(questions.slice(0, 3).map(question => [question.id, null]));
  expect(client.missionDecisionAnswer.mock.calls[0][0].answer_ref).toBe(uploaded);
  expect(client.artifactBegin).toHaveBeenCalledTimes(3);
  const [[upload]] = client.artifactWrite.mock.calls as unknown as [[{ data_b64: string }]];
  expect(new TextDecoder().decode(Uint8Array.from(atob(upload.data_b64), c => c.charCodeAt(0)))).toBe(t("missions.autopilot.answer"));
  // 네 번째 질문은 사람이 본다.
  expect(notices()).toHaveLength(1);
  expect(notices()[0]).toContain(questions[3].id);
});

it("탭을 열지 않은 작업은 결정이 생긴 revision마다 상세를 한 번 읽고, 읽지 못한 채 멈춰 있으면 30초 뒤 다시 읽는다", async () => {
  vi.useFakeTimers();
  connect();
  const syncMission = vi.fn(async () => {});
  const readMission = useMissionStore.getState().syncMission;
  useMissionStore.setState({ syncMission });
  stops.push(() => useMissionStore.setState({ syncMission: readMission }));
  seedStore({ missions: [fakeMission({ id: MISSION, open_decision_count: 1 })] });
  setAutopilot(MISSION, true);
  start();
  seedStore({ missions: [fakeMission({ id: MISSION, open_decision_count: 1, title: "같은 revision의 다른 갱신" })] });
  expect(syncMission.mock.calls).toEqual([[MISSION]]);
  seedStore({ missions: [fakeMission({ id: MISSION, open_decision_count: 2, revision: "6" })] });
  expect(syncMission).toHaveBeenCalledTimes(2);
  // 결정이 없거나 꺼 둔 작업의 상세는 읽지 않는다.
  vi.advanceTimersByTime(29_000);
  expect(syncMission).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(2_000);
  expect(syncMission).toHaveBeenCalledTimes(3);
  seedStore({ missions: [fakeMission({ id: MISSION, open_decision_count: 0, revision: "7" }), fakeMission({ id: "m-off", open_decision_count: 3 })] });
  vi.advanceTimersByTime(60_000);
  expect(syncMission).toHaveBeenCalledTimes(3);
});

it("켠 작업은 저장돼 다시 열어도 켜져 있고, 끄면 지워진다", () => {
  setAutopilot(MISSION, true);
  setAutopilot("m-other", true);
  expect(JSON.parse(localStorage.getItem("iyagi.missionAutopilot.v1")!)).toEqual([MISSION, "m-other"]);
  setAutopilot(MISSION, false);
  expect(autopilotOn(MISSION)).toBe(false);
  expect(autopilotOn("m-other")).toBe(true);
  expect(JSON.parse(localStorage.getItem("iyagi.missionAutopilot.v1")!)).toEqual(["m-other"]);
});

it("팀 관제의 한도 조정에서 저장 없이 바로 켜고 끄며, 끝난 작업에서는 바꿀 수 없다", () => {
  const client = connect();
  const mission = fakeMission({ id: MISSION });
  seed([]);
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  try {
    const box = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-autopilot]")!;
    expect(box.closest("label")?.textContent).toBe(t("missions.autopilot.label"));
    expect(document.getElementById(box.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.autopilot.hint", { max: 8 }));
    expect(box.checked).toBe(false);
    click(box);
    expect(box.checked).toBe(true);
    expect(autopilotOn(MISSION)).toBe(true);
    // 이 기기의 설정이라 정책 저장 대상이 아니다.
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=limits-save]")!.disabled).toBe(true);
    click(box);
    expect(autopilotOn(MISSION)).toBe(false);
    // 모든 작업에 적용하면 이 작업의 칸은 켜진 채 잠기고, 끄면 이 작업의 설정으로 돌아간다.
    const all = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-autopilot-all]")!;
    expect(all.closest("label")?.textContent).toBe(t("missions.autopilot.all"));
    click(all);
    expect([autopilotOn(MISSION), autopilotOn("m-any-other"), box.checked, box.disabled]).toEqual([true, true, true, true]);
    click(all);
    expect([autopilotOn(MISSION), autopilotOn("m-any-other"), box.checked, box.disabled]).toEqual([false, false, false, false]);
    expect(client.missionDecisionAnswer).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
  }
  const ended = renderUi(<PolicyLimitsEditor mission={fakeMission({ id: "m-ended", state: "completed" })} />);
  try {
    expect(ended.container.querySelector<HTMLInputElement>("[data-testid=limits-autopilot]")!.disabled).toBe(true);
  } finally {
    ended.unmount();
  }
});

it("모의 데몬에서 탭 없이 열린 질문이 사람 없이 답변된다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  installMockDaemonTestHarness(client);
  const daemon = window.__mockDaemon!;
  stops.push(startMissionSync(client), () => client.dispose());
  const missionId = await daemon.seedMission({ title: "자동 진행", agents: 1 });
  setAutopilot(missionId, true);
  await useMissionStore.getState().refreshSummaries();
  expect(useMissionStore.getState().sync[missionId]).toBeUndefined();

  const decisionId = await daemon.openDecision(missionId);
  // 실제 데몬은 결정을 열 때 작업 요약의 결정 수도 함께 올린다. 모의 데몬의 심기 도구는 올리지 않아 여기서 맞춘다.
  const mission = daemon.missions().find(m => m.id === missionId)!;
  client.seedMissionEntities(missionId, [{ kind: "mission", value: { ...mission, open_decision_count: 1 } }]);
  // 화면이 답변을 받은 뒤 데몬의 기록을 한 번 읽는다.
  await vi.waitFor(() => expect(useMissionStore.getState().decisions[decisionId]?.state).toBe("answered"), { timeout: 10_000 });
  const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
  const answered = entities.find(entity => entity.kind === "decision" && entity.value.id === decisionId)?.value as Decision;
  expect(answered).toMatchObject({ state: "answered", selected_option_id: null });
  expect(answered.answer_ref).not.toBeNull();
});
