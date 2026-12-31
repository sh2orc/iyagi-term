import { beforeEach, expect, it, vi } from "vitest";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { RunState } from "../../generated/RunState";
import type { Task } from "../../generated/Task";
import type { TaskState } from "../../generated/TaskState";
import { t } from "../../i18n";
import { newBinding } from "./configuration";
import { OrchestrationBoard } from "./OrchestrationBoard";
import { click, fakeDecision, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";
import { showMissionBoard } from "./uiStore";

beforeEach(resetAllMissionState);

function openOverview(mission: Mission, tasks: Task[], runs: Run[], options: { decisions?: Decision[]; disconnected?: boolean } = {}) {
  const decisions = options.decisions ?? [];
  seedStore({ missions: [mission], tasks, runs, decisions });
  showMissionBoard(mission, { overview: true, focusTaskId: tasks[0].id });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={decisions} disconnected={options.disconnected ?? false}
    open={vi.fn()} openDecision={vi.fn()} openLead={vi.fn()} openTab={vi.fn()} />);
  return {
    ui,
    seat: (task: Task) => ui.container.querySelector(`[data-overview-seat="${task.id}"]`)!,
    manage: () => [...ui.container.querySelectorAll<HTMLButtonElement>(".board-overview-selection button")]
      .find(button => button.textContent === t("missions.board.manage")),
  };
}

it.each<[TaskState, RunState | null, boolean, Parameters<typeof t>[0]]>([
  ["running", "running", false, "missions.taskStatus.running"],
  ["running", "starting", false, "missions.taskStatus.starting"],
  ["running", "stopping", false, "missions.runState.stopping"],
  ["cancelled", "stopping", false, "missions.runState.stopping"],
  ["running", "awaiting_input", false, "missions.taskStatus.awaitingInput"],
  ["running", "awaiting_input", true, "missions.taskStatus.awaitingInput"],
  ["blocked", "failed", false, "missions.taskStatus.blocked"],
  ["failed", "failed", false, "missions.taskStatus.failed"],
  ["ready", null, false, "missions.board.waiting"],
  // 결정 때문에 확인이 필요한 좌석을 "실행 중"이나 "실행 대기"로 쓰면 할 일이 없어 보인다.
  ["running", "running", true, "missions.board.attention"],
  ["ready", null, true, "missions.board.attention"],
])("좌석은 열어 보지 않아도 실제 상태를 말한다 · %s/%s (결정 %s)", (state, runState, decided, label) => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, state);
  const run = runState && fakeRun(mission.id, task, runState);
  if (state === "blocked" || state === "failed") task.active_run_id = null;
  const decisions = decided ? [fakeDecision(mission.id, { kind: "product", affected_task_ids: [task.id] })] : [];
  const { ui, seat } = openOverview(mission, [task], run ? [run] : [], { decisions });
  try {
    expect(seat(task).querySelector("span")?.textContent?.replace(/^\S+ /, "")).toBe(t(label));
  } finally { ui.unmount(); }
});

it("좌석마다 역할과 맡은 AI를 쓰고, 배정 전에는 역할 기본 모델임을 밝힌다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const codex = { ...newBinding("codex"), model_id: "team-model" };
  const claude = { ...newBinding("claude"), model_id: "review-model" };
  client.bindingList = vi.fn(async () => ({ bindings: [codex, claude] }));
  const mission = fakeMission({ role_bindings: [
    { role: "builder", primary_binding_id: codex.id, fallback_binding_ids: [] },
    { role: "reviewer", primary_binding_id: claude.id, fallback_binding_ids: [] },
  ] });
  const running = fakeTask(mission.id, "running", { ordinal: 0 });
  const waiting = fakeTask(mission.id, "ready", { ordinal: 1, role: "reviewer" });
  const run = fakeRun(mission.id, running, "running", { binding_snapshot: codex, requested_model: null, observed_model: "seen-model" });
  const view = openOverview(mission, [running, waiting], [run]);
  try {
    await flushAsync();
    const agent = (task: Task) => view.seat(task).querySelector("small")?.textContent;
    expect(agent(running)).toContain(t("missions.role.builder"));
    expect(agent(running)).toContain("Codex · seen-model");
    expect(agent(running)).not.toContain(t("missions.crew.default"));
    expect(agent(waiting)).toContain(t("missions.role.reviewer"));
    expect(agent(waiting)).toContain(t("missions.crew.default"));
    expect(agent(waiting)).toContain("Claude Code · review-model");
  } finally { view.ui.unmount(); client.dispose(); }
});

it("연결이 끊겨 배정을 모르면 배정 전 좌석에 모델 미확인이라고 쓴다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "ready");
  const { ui, seat, manage } = openOverview(mission, [task], [], { disconnected: true });
  try {
    expect(seat(task).querySelector("small")?.textContent).toContain(t("missions.office.modelUnknown"));
    expect(manage()?.disabled).toBe(true);
  } finally { ui.unmount(); }
});

it("선택한 좌석에서 상세 관제로 가지 않고 실행 관리를 열고, 닫으면 누른 버튼으로 돌아온다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { title: "결제 양식" });
  const { ui, manage } = openOverview(mission, [task], [fakeRun(mission.id, task, "running")]);
  try {
    click(manage()!);
    const panel = ui.container.querySelector(".orchestration-board > .orchestration-card")!;
    expect(panel.querySelector("h3")?.textContent).toContain("결제 양식");
    expect(document.activeElement).toBe(panel.querySelector("h3"));
    expect(ui.container.querySelector(".board-overview")).not.toBeNull();
    click([...panel.querySelectorAll("button")].find(button => button.textContent === t("missions.common.close"))!);
    expect(document.activeElement).toBe(manage());
  } finally { ui.unmount(); }
});

it.each<[string, TaskState, Partial<Mission>, Partial<Task>?]>([
  ["완료한 작업", "succeeded", {}],
  ["보관한 AI 작업", "running", { archived_at: "2026-12-29T00:00:00Z" }],
  // 실패한 좌석의 큰 버튼이 이미 실행 관리를 연다.
  ["실패한 작업", "failed", {}],
  ["모델을 골라야 하는 작업", "blocked", {}, { blocked_code: "binding_changed" }],
])("%s에는 실행 관리를 따로 두지 않는다", (_name, state, extra, taskExtra) => {
  const mission = fakeMission(extra);
  const task = fakeTask(mission.id, state, taskExtra);
  const run = fakeRun(mission.id, task, state === "blocked" ? "failed" : state as RunState);
  if (state !== "running") task.active_run_id = null;
  const { ui, manage } = openOverview(mission, [task], [run]);
  try { expect(manage()).toBeUndefined(); } finally { ui.unmount(); }
});
