/**
 * 결과 화면의 직접 확인 체크: 팀 작업 ↔ 결과, 앱 탭 전환으로 결과 화면이 닫혔다 다시 그려져도 남는다.
 * 예전에는 다시 그릴 때마다 모두 풀려 확인을 처음부터 다시 눌러야 했다. 후보가 바뀌면 여전히 풀린다.
 */

import { beforeEach, expect, it } from "vitest";
import { ResultReview } from "./ResultReview";
import { click, fakeCandidate, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

it("직접 확인 체크는 결과 화면을 다시 그려도 남고, 후보가 바뀌면 풀린다", async () => {
  installMockClient();
  const mission = fakeMission({ phase: "awaiting_acceptance", state: "running" });
  const candidate = fakeCandidate(mission.id);
  mission.candidate_id = candidate.id;
  seedStore({ missions: [mission], candidates: [candidate] });
  const show = async (shown = mission) => {
    const ui = renderUi(<ResultReview mission={shown} onRefresh={() => undefined} />);
    await flushAsync();
    return ui;
  };
  const box = (root: HTMLElement) => root.querySelector<HTMLInputElement>('[data-testid="human-check"]')!;

  let ui = await show();
  expect(box(ui.container).checked).toBe(false);
  click(box(ui.container));
  expect(box(ui.container).checked).toBe(true);
  ui.unmount();

  ui = await show();
  expect(box(ui.container).checked).toBe(true);
  ui.unmount();

  const next = fakeCandidate(mission.id);
  seedStore({ candidates: [next] });
  ui = await show({ ...mission, candidate_id: next.id });
  expect(box(ui.container).checked).toBe(false);
  ui.unmount();
});
