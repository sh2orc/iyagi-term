import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { DetailTab } from "../../src/features/missions/uiStore";
import { prepare, seedAndOpen } from "./helpers";

test("좁은 화면에서 키보드로 상세를 열면 선택한 할 일 이름을 알리고 Escape로 같은 행에 돌아온다", async ({ page }) => {
  await prepare(page);
  await page.setViewportSize({ width: 700, height: 800 });
  await seedAndOpen(page, { agents: 2 });
  const row = page.getByTestId("team-row").last();
  const title = await row.locator(".mission-task-title").innerText();
  await row.focus();
  await page.keyboard.press("Enter");
  const main = page.getByTestId("mission-page").getByRole("main");
  await expect(main).toBeFocused();
  await expect(main.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(main.getByRole("tablist")).toHaveAccessibleName(title);
  await expect(main).toHaveAccessibleName(title);
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
});

test("실행 패널에서 활동을 열어도 선택한 탭에 초점이 남아 방향키로 계속 이동할 수 있다", async ({ page }) => {
  await prepare(page);
  const missionId = await seedAndOpen(page, { agents: 1 });
  await page.evaluate(async missionId => {
    const { newBinding } = await import("/src/features/missions/configuration.ts");
    const binding = newBinding();
    binding.capabilities.native_terminal_attach = { supported: true, reason_code: null };
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const run = snapshot.entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
    client.seedMissionEntities(missionId, [{ kind: "run", value: { ...run, binding_snapshot: binding } }]);
  }, missionId);
  await page.getByTestId("toggle-detail").click();
  await page.getByTestId("team-row").first().click();
  const detail = page.getByTestId("run-detail");
  await expect(detail.getByTestId("detail-tab-exec")).toBeVisible();

  const expectTab = async (name: DetailTab) => {
    const tab = detail.getByTestId(`detail-tab-${name}`);
    await expect(tab).toBeFocused();
    await expect(detail.getByRole("tab", { selected: true })).toHaveId(`mission-detail-tab-${name}`);
    await expect(detail.locator('[role="tab"][tabindex="0"]')).toHaveId(`mission-detail-tab-${name}`);
    const panel = detail.getByRole("tabpanel");
    await expect(panel).toBeVisible();
    await expect(panel).toHaveId((await tab.getAttribute("aria-controls"))!);
    await expect(panel).toHaveAttribute("aria-labelledby", `mission-detail-tab-${name}`);
  };

  await detail.getByTestId("instruct-toggle").focus();
  await page.keyboard.press("Tab");
  await expectTab("activity");
  await page.keyboard.press("ArrowRight");
  await expectTab("exec");
  await page.keyboard.press("Tab");
  await expect(detail.getByTestId("open-activity")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expectTab("exec");
  await page.keyboard.press("Tab");
  await expect(detail.getByTestId("open-activity")).toBeFocused();
  await page.keyboard.press("Enter");
  await expectTab("activity");
  for (const name of ["verification", "changes", "exec", "activity"] as const) {
    await page.keyboard.press("ArrowLeft");
    await expectTab(name);
  }
  for (const name of ["exec", "changes", "verification", "activity"] as const) {
    await page.keyboard.press("ArrowRight");
    await expectTab(name);
  }
});
