import { act } from "react";
import { expect, it } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { LeadConversation } from "./LeadConversation";
import { click, fakeMission, fakeRun, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";

it("실행 정보만 갱신될 때 채택된 계획의 작업 순서를 다시 계산하지 않는다", () => {
  resetAllMissionState();
  const mission = fakeMission();
  let reads = 0;
  const tasks = Array.from({ length: 500 }, (_, i) => ({
    ...fakeTask(mission.id, "planned", { title: `Task ${i}` }),
    get ordinal() { reads++; return 500 - i; },
  }));
  seedStore({ missions: [mission], tasks });
  const ui = renderUi(<LeadConversation mission={mission} onOpenRun={() => {}} onStartFollowUp={() => {}} />);
  try {
    click(ui.container.querySelector<HTMLButtonElement>('[data-testid="plan-toggle"]')!);
    const first = () => ui.container.querySelector(".mission-plan-list li")?.textContent;
    expect(first()).toContain("Task 499");
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    for (let i = 0; i < 20; i++) {
      act(() => seedStore({ runs: [fakeRun(mission.id, tasks[i], "running")] }));
    }
    expect(reads).toBe(0);
    act(() => seedStore({ tasks: [{ ...tasks[0], ordinal: 0, title: "Updated" }] }));
    expect(first()).toContain("Updated");
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});

it.each(["ko", "en"] as const)("keeps the visible plan title and task count in the button name (%s)", language => {
  resetAllMissionState();
  const mission = fakeMission();
  useI18nStore.setState({ language });
  const first = fakeTask(mission.id, "planned", { title: "API" });
  const second = fakeTask(mission.id, "planned", { title: "UI" });
  seedStore({ missions: [mission], tasks: [first] });
  const ui = renderUi(<LeadConversation mission={mission} onOpenRun={() => {}} onStartFollowUp={() => {}} />);
  try {
    const toggle = ui.container.querySelector<HTMLButtonElement>('[data-testid="plan-toggle"]')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-label")?.toLowerCase()).toContain(t("missions.lead.planTitle").toLowerCase());
    expect(toggle.getAttribute("aria-label")).toBe(`${t("missions.lead.planExpand")} · ${t("missions.lead.planTasks", { count: 1 })}`);
    act(() => seedStore({ tasks: [second] }));
    expect(toggle.getAttribute("aria-label")).toBe(`${t("missions.lead.planExpand")} · ${t("missions.lead.planTasks", { count: 2 })}`);
    click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-label")?.toLowerCase()).toContain(t("missions.lead.planTitle").toLowerCase());
    expect(toggle.getAttribute("aria-label")).toBe(`${t("missions.lead.planCollapse")} · ${t("missions.lead.planTasks", { count: 2 })}`);
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});
