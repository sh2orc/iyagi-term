import { expect, it, vi } from "vitest";
import { RunDetail } from "./RunDetail";
import { compatibleBinding, fakeMission, fakeRun, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";

it("keeps every available execution detail tab linked to its own panel", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running", { binding_snapshot: compatibleBinding() });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const detail = (tab: "exec" | "changes") => (
    <RunDetail mission={mission} task={task} detailTab={tab} onDetailTabChange={() => {}} />
  );
  const ui = renderUi(detail("exec"));
  try {
    const checkPanels = (selected: string) => {
      const tabs = [...ui.container.querySelectorAll<HTMLElement>('[role="tab"]')];
      expect(tabs).toHaveLength(4);
      for (const tab of tabs) {
        const panelId = tab.getAttribute("aria-controls")!;
        const panels = ui.container.querySelectorAll<HTMLElement>(`[id="${panelId}"]`);
        expect(panels).toHaveLength(1);
        expect(panels[0].getAttribute("aria-labelledby")).toBe(tab.id);
        expect(panels[0].hidden).toBe(tab.dataset.testid !== `detail-tab-${selected}`);
      }
    };
    checkPanels("exec");
    expect(ui.container.querySelector("[data-testid=open-activity]")).not.toBeNull();
    ui.rerender(detail("changes"));
    checkPanels("changes");
    expect(ui.container.querySelector("[data-testid=open-activity]")).toBeNull();
  } finally {
    ui.unmount();
    resetAllMissionState();
    vi.unstubAllGlobals();
  }
});
