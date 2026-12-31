import { beforeEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import { t } from "../../i18n";
import { ResultReview } from "./ResultReview";
import { click, fakeCandidate, fakeMission, fakeRef, fakeRun, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

/** 충돌한 통합 → Integrator의 해결 → 이어 간 통합까지 남은 기록과, `sources`를 출처로 하는 결과. */
function review(sources: (runs: { writer: string; failed: string; resolver: string; merged: string }) => string[], state: Partial<Mission> = {}) {
  const mission = fakeMission({ phase: "awaiting_acceptance", ...state });
  const builder = fakeTask(mission.id, "succeeded");
  const merge = fakeTask(mission.id, "succeeded", { kind: "integrate", role: "integrator", integration: { plan_ref: fakeRef(), step: "automatic" } });
  // 계획이 직접 만든 통합 할 일은 충돌 해결이 아니라 보통의 구현 결과다.
  const planned = fakeTask(mission.id, "succeeded", { kind: "integrate", role: "integrator", binding_id: "b" });
  const [writer, ordinary, failed, resolver, merged] = [fakeRun(mission.id, builder, "succeeded"), fakeRun(mission.id, planned, "succeeded"),
    fakeRun(mission.id, merge, "failed", { attempt: 1 }), fakeRun(mission.id, merge, "succeeded", { attempt: 2 }), fakeRun(mission.id, merge, "succeeded", { attempt: 3 })];
  const candidate = fakeCandidate(mission.id, {
    source_run_ids: [ordinary.id, ...sources({ writer: writer.id, failed: failed.id, resolver: resolver.id, merged: merged.id })],
  });
  mission.candidate_id = candidate.id;
  seedStore({ missions: [mission], tasks: [builder, merge, planned], runs: [writer, ordinary, failed, resolver, merged], candidates: [candidate] });
  const onOpenTask = vi.fn();
  const ui = renderUi(<ResultReview mission={mission} onRefresh={() => undefined} onOpenTask={onOpenTask} />);
  return { ui, onOpenTask, merge, notice: () => ui.container.querySelector('[data-testid="result-conflict-resolved"]') };
}

it.each<[string, Partial<Mission>]>([
  ["확정 전", {}],
  ["확정 뒤", { state: "completed", phase: "done", accepted_at: "2026-12-29T00:00:00Z" }],
])("%s 결과 화면은 Integrator가 해결한 충돌을 해결 완료로 알리고 그 할 일을 연다", (_, state) => {
  const { ui, onOpenTask, merge, notice } = review(runs => [runs.writer, runs.resolver], state);
  try {
    expect(notice()?.textContent).toContain(t("missions.integration.resolved"));
    click(notice()!.querySelector("button"));
    expect(onOpenTask.mock.calls).toEqual([[merge.id]]);
  } finally { ui.unmount(); }
});

it("해결한 실행이 현재 결과에 들어 있지 않으면 충돌을 해결했다고 하지 않는다", () => {
  // 이전 통합의 기록은 남아 있지만, 이 결과는 구현 실행만으로 만들었다.
  const { ui, notice } = review(runs => [runs.writer]);
  try {
    expect(ui.container.querySelector('[data-testid="result-summary"]')).not.toBeNull();
    expect(notice()).toBeNull();
  } finally { ui.unmount(); }
});
