import { expect, it } from "vitest";
import { t } from "../../i18n";
import { DecisionPanel } from "./DecisionPanel";
import { fakeDecision, fakeMission, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, uploadMockText } from "./testSupport";

it("shows the task removed by a plan that does not add new tasks", async () => {
  resetAllMissionState();
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "planned", { title: "불필요한 문서 작업", required: false });
  const question = await uploadMockText(client, JSON.stringify({ tasks: [], retire_task_ids: [task.id] }));
  const decision = fakeDecision(mission.id, {
    kind: "plan", question_ref: question, options: [{ id: "apply", label: "Apply" }, { id: "revise", label: "Revise" }],
  });
  seedStore({ missions: [mission], tasks: [task], decisions: [decision] });
  const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => {}} />);
  try {
    await flushAsync();
    const plan = ui.container.querySelector('[data-testid="decision-plan"]');
    expect(plan?.textContent).toContain(t("missions.decision.plan.retire", { titles: task.title }));
    expect(plan?.querySelectorAll('[data-testid="decision-plan-task"]')).toHaveLength(0);
    expect(plan?.textContent).not.toContain(t("missions.decision.plan.tasks"));
    expect(ui.container.querySelector<HTMLButtonElement>('[data-option-id="apply"]')?.disabled).toBe(false);
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});
