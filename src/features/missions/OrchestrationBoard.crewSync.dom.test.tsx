import { expect, it, vi } from "vitest";
import { OrchestrationBoard } from "./OrchestrationBoard";
import { fakeMission, renderUi, resetAllMissionState } from "./testSupport";

it("팀 관제판은 첫 렌더에 좌석 모델과 그 기호를 함께 그리고 다른 청크를 기다리지 않는다", () => {
  resetAllMissionState();
  const mission = fakeMission({ role_bindings: [
    { role: "builder", primary_binding_id: "builder-one", fallback_binding_ids: [] },
  ] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    // await 없이 확인한다. 예전에는 Desk 청크가 도착할 때까지 좌석 자리가 빈 span이었다.
    const bot = ui.container.querySelector(".crew-station .office-head use")?.getAttribute("href");
    expect(bot).toBeTruthy();
    expect([...ui.container.querySelectorAll(".mission-crew symbol")].some(symbol => "#" + symbol.id === bot)).toBe(true);
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});
