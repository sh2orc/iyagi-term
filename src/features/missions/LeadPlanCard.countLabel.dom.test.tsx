import { act } from "react";
import { expect, it } from "vitest";
import { t } from "../../i18n";
import { LeadConversation } from "./LeadConversation";
import { click, fakeMission, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";

it("announces the current task count when the adopted plan is expanded or collapsed", () => {
  resetAllMissionState();
  const mission = fakeMission();
  const first = fakeTask(mission.id, "planned", { title: "API" });
  const second = fakeTask(mission.id, "planned", { title: "UI" });
  seedStore({ missions: [mission], tasks: [first] });
  const ui = renderUi(<LeadConversation mission={mission} onOpenRun={() => {}} onStartFollowUp={() => {}} />);
  try {
    const toggle = ui.container.querySelector<HTMLButtonElement>('[data-testid="plan-toggle"]')!;
    expect(toggle.getAttribute("aria-label")).toBe(`${t("missions.lead.planExpand")} · ${t("missions.lead.planTasks", { count: 1 })}`);
    act(() => seedStore({ tasks: [second] }));
    expect(toggle.getAttribute("aria-label")).toBe(`${t("missions.lead.planExpand")} · ${t("missions.lead.planTasks", { count: 2 })}`);
    click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe(`${t("missions.lead.planCollapse")} · ${t("missions.lead.planTasks", { count: 2 })}`);
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});
