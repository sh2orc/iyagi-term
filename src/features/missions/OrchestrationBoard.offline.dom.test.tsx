import { beforeEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import { t } from "../../i18n";
import { newBinding } from "./configuration";
import { OrchestrationBoard } from "./OrchestrationBoard";
import { click, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

const board = (mission: Mission, disconnected: boolean) => <OrchestrationBoard mission={mission} decisions={[]}
  disconnected={disconnected} openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;

it("연결이 끊겨도 시작 전 작업의 AI 줄을 남기고, 다시 연결되면 역할 기본 모델을 표시한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const base = { ...newBinding("codex"), model_id: "team-model" };
  client.bindingList = vi.fn(async () => ({ bindings: [base] }));
  const mission = fakeMission({ role_bindings: [{ role: "builder", primary_binding_id: base.id, fallback_binding_ids: [] }] });
  const task = fakeTask(mission.id, "ready");
  seedStore({ missions: [mission], tasks: [task] });
  const unknown = `${t("missions.crew.default")} · ${t("missions.office.modelUnknown")}`;
  const ui = renderUi(board(mission, true));
  // 열려 있던 실행 관리 화면도 같은 줄을 쓴다.
  const lines = () => [...ui.container.querySelectorAll(".board-assignment")].map(line => line.textContent);
  try {
    await flushAsync();
    expect(lines()).toEqual([unknown]);
    ui.rerender(board(mission, false));
    await flushAsync();
    expect(lines()).toEqual([expect.stringContaining("team-model")]);
    click(ui.container.querySelector(`[data-board-task="${task.id}"] .orchestration-controls button`));
    expect(lines()).toHaveLength(2);
    ui.rerender(board(mission, true));
    await flushAsync();
    expect(lines()).toEqual([unknown, unknown]);
  } finally { ui.unmount(); client.dispose(); }
});

it("연결이 끊겨도 역할 기본 모델이 없거나 이미 시작한 작업에는 기본 모델 줄을 만들지 않는다", () => {
  const mission = fakeMission({ role_bindings: [{ role: "builder", primary_binding_id: "base", fallback_binding_ids: [] }] });
  const noDefault = fakeTask(mission.id, "ready", { role: "reviewer" });
  const running = fakeTask(mission.id, "running", { binding_id: "base" });
  seedStore({ missions: [mission], tasks: [noDefault, running], runs: [fakeRun(mission.id, running, "running")] });
  const ui = renderUi(board(mission, true));
  try {
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(2);
    expect(ui.container.querySelector(".board-assignment")).toBeNull();
  } finally { ui.unmount(); }
});
