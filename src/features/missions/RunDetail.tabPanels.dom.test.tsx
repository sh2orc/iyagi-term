import { useState } from "react";
import { expect, it, vi } from "vitest";
import { RunDetail } from "./RunDetail";
import { compatibleBinding, dispatch, fakeMission, fakeRun, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";
import type { DetailTab } from "./uiStore";

it.each([
  { key: "Home", altKey: false, expected: "activity" },
  { key: "End", altKey: false, expected: "verification" },
  { key: "ArrowLeft", altKey: true, expected: "changes" },
])("상세 탭에서 $key (Alt: $altKey) 입력 후 초점과 선택 패널이 $expected에 일치한다", ({ key, altKey, expected }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  seedStore({ missions: [mission], tasks: [task] });
  function Detail() {
    const [tab, setTab] = useState<DetailTab>("changes");
    return <RunDetail mission={mission} task={task} detailTab={tab} onDetailTabChange={setTab} />;
  }
  const ui = renderUi(<Detail />);
  try {
    const current = ui.container.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
    current.focus();
    const event = new KeyboardEvent("keydown", { key, altKey, bubbles: true, cancelable: true });
    dispatch(current, event);
    expect(event.defaultPrevented).toBe(!altKey);
    const selected = ui.container.querySelector<HTMLElement>(`#mission-detail-tab-${expected}`)!;
    expect(document.activeElement).toBe(selected);
    expect(selected.getAttribute("aria-selected")).toBe("true");
    expect([...ui.container.querySelectorAll<HTMLElement>('[role="tab"]')].filter(tab => tab.tabIndex === 0)).toEqual([selected]);
    expect(document.getElementById(selected.getAttribute("aria-controls")!)?.hidden).toBe(false);
  } finally {
    ui.unmount();
    resetAllMissionState();
    vi.unstubAllGlobals();
  }
});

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
