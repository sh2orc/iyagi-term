import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "./helpers";

test("같은 저장소와 목표를 가진 미션도 원본별로 새 작업을 편집하고 저장한다", async ({ page }) => {
  await prepare(page);
  const originals = await page.evaluate(async () => {
    const api = window.__mockDaemon!;
    const client = api.client as MockDaemonClient;
    for (const state of ["failed", "cancelled"] as const) {
      const id = await api.seedMission({ title: state, goal: "공통 목표", agents: 0 });
      const mission = api.missions().find(m => m.id === id)!;
      client.seedMissionEntities(id, [{ kind: "mission", value: { ...mission, state } }]);
    }
    return api.missions();
  });
  const goal = page.getByTestId("create-goal");
  const showLead = async () => {
    const lead = page.getByTestId("toggle-lead");
    if (await lead.getAttribute("aria-pressed") !== "true") await lead.click();
  };
  const openFrom = async (state: "failed" | "cancelled") => {
    const source = originals.find(m => m.state === state)!;
    await page.evaluate(id => window.__mockDaemon!.openMissionTab(id), source.id);
    await showLead();
    await expect(page.getByTestId("mission-outcome-card")).toHaveAttribute("data-state", state);
    await expect(page.locator(".mission-goal-card")).toContainText("공통 목표");
    await page.getByTestId("outcome-same-goal").click();
    await expect(goal).toBeVisible();
  };

  await openFrom("failed");
  await expect(goal).toHaveValue("공통 목표");
  await page.getByTestId("create-quick-setup").locator(".mission-team-single > summary").click();
  await page.getByTestId("create-quick-setup").locator("[data-runtime=codex]")
    .getByRole("button", { name: "이 모델로 팀 만들기" }).click();
  await expect(page.getByTestId("create-submit")).toBeEnabled();
  const edited = "실패한 작업에서만 편집\n첫 번째 작업의 세부 내용";
  await goal.fill(edited);
  await goal.press("Escape");
  await expect(goal).toBeHidden();

  await openFrom("cancelled");
  await expect(goal).toHaveValue("공통 목표");
  await goal.fill("중단한 작업에서만 편집");
  await openFrom("failed");
  await expect(goal).toHaveValue(edited);
  const verification = page.locator(".mission-requirement-verification[aria-invalid=true]");
  if (await verification.count()) {
    await page.getByTestId("create-requirements").locator("summary").click();
    await verification.first().selectOption("");
  }
  await page.getByTestId("create-submit").click();
  await expect(goal).toBeHidden();
  await showLead();
  await expect(page.locator(".mission-goal-card")).toContainText(edited);

  const saved = await page.evaluate(() => window.__mockDaemon!.missions());
  expect(saved).toHaveLength(3);
  expect(saved).toEqual(expect.arrayContaining(originals));
  const created = saved.find(item => !originals.some(source => source.id === item.id))!;
  expect(created.follow_up_of).toBeNull();
  expect(created.title).toBe("실패한 작업에서만 편집");
  await openFrom("cancelled");
  await expect(goal).toHaveValue("중단한 작업에서만 편집");
});
