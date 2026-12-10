/**
 * 채택된 계획 카드에는 Lead 자신의 계획 세우기 할 일(kind "plan")이 끼지 않는다 — 데몬은
 * 작업을 시작하자마자 "Plan the mission"을 만들고, 다시 계획할 때마다 하나씩 더한다.
 */

import { beforeEach, expect, it } from "vitest";
import { LeadConversation } from "./LeadConversation";
import { click, fakeMission, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";
import { t } from "../../i18n";

beforeEach(() => {
  resetAllMissionState();
});

function renderPlanCard(mission: ReturnType<typeof fakeMission>) {
  const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
  click(handle.container.querySelector("[data-testid='plan-toggle']")!);
  const count = handle.container.querySelector("[data-testid='plan-count']")?.textContent;
  const items = [...handle.container.querySelectorAll(".mission-plan-list li")].map((li) => li.textContent);
  const text = handle.container.textContent;
  handle.unmount();
  return { count, items, text };
}

it("계획이 채택된 뒤에는 Lead의 계획 할 일 없이 실제 할 일만 센다", () => {
  const mission = fakeMission({ state: "running", phase: "implementing" });
  seedStore({
    missions: [mission],
    tasks: [
      fakeTask(mission.id, "succeeded", { kind: "plan", role: "lead", title: "Plan the mission" }),
      fakeTask(mission.id, "running", { title: "API" }),
      fakeTask(mission.id, "planned", { title: "UI" }),
    ],
  });
  const card = renderPlanCard(mission);
  expect(card.count).toBe(t("missions.lead.planTasks", { count: 2 }));
  expect(card.items).toEqual(["1. API", "2. UI"]);
});

it("Lead가 계획을 세우는 중이면 아직 계획이 없다고 보인다", () => {
  const mission = fakeMission({ state: "running", phase: "planning" });
  seedStore({
    missions: [mission],
    tasks: [fakeTask(mission.id, "running", { kind: "plan", role: "lead", title: "Plan the mission" })],
  });
  const card = renderPlanCard(mission);
  expect(card.count).toBe(t("missions.lead.planTasks", { count: 0 }));
  expect(card.items).toEqual([]);
  expect(card.text).toContain(t("missions.lead.planEmpty"));
});
