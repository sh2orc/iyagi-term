import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { OrchestrationBoard } from "./OrchestrationBoard";
import { click, fakeDecision, fakeMission, fakeRun, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

it("충돌로 멈춘 통합 카드는 모델 오류가 아닌 통합 충돌로 안내하고 그 결정을 연다", () => {
  const mission = fakeMission({ phase: "integrating" });
  const builder = fakeTask(mission.id, "succeeded", { title: "Write api" });
  const merge = fakeTask(mission.id, "failed", { title: "Merge", kind: "integrate", role: "integrator", blocked_code: "integration_conflict" });
  // 같은 코드라도 모델이 낸 실패는 그대로 설명하고, 상관없는 결정을 붙이지 않는다.
  const other = fakeTask(mission.id, "failed", { title: "Write ui" });
  const failed = { failure_code: "RESULT_INVALID" as const };
  const stopped = fakeRun(mission.id, merge, "failed", { ...failed, binding_snapshot: null });
  const decision = fakeDecision(mission.id, { kind: "conflict", affected_task_ids: [builder.id], requesting_run_id: stopped.id });
  seedStore({ missions: [mission], tasks: [builder, merge, other], runs: [stopped, fakeRun(mission.id, other, "failed", failed)], decisions: [decision] });
  const openDecision = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[decision]} disconnected={false}
    openDecision={openDecision} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const card = (title: string) => ui.container.querySelector(`[data-board-task][aria-label="${title}"]`)!;
  const decide = (title: string) => card(title).querySelector(`[aria-label="${t("missions.board.decide")} · ${title}"]`);
  try {
    expect(card("Merge").textContent).toContain(t("missions.blocked.integrationConflict"));
    expect(card("Merge").textContent).not.toContain(t("missions.error.code.resultInvalid"));
    click(decide("Merge"));
    expect(openDecision.mock.calls).toEqual([[decision.id]]);
    expect(decide("Write api")).not.toBeNull();
    expect(card("Write ui").textContent).toContain(t("missions.error.code.resultInvalid"));
    expect(decide("Write ui")).toBeNull();
  } finally { ui.unmount(); }
});
