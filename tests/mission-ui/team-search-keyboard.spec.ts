import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "./helpers";

// WebKit에서는 버튼까지 순회하는 Option+Tab을 사용한다.
const tabToButton = (browserName: string) => browserName === "webkit" ? "Alt+Tab" : "Tab";

test("좁은 화면에서 팀 검색 결과를 탐색하고 상세를 닫으면 검색어와 초점이 유지된다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 700, height: 800 });
  await prepare(page);
  await seedAndOpen(page, { agents: 4 });
  await page.getByTestId("toggle-detail").press("Enter");
  await page.getByTestId("filter-done").press("Tab");
  const search = page.getByTestId("team-search");
  const rows = page.getByTestId("team-row");
  await expect(search).toBeFocused();
  await page.keyboard.type("missing");
  await expect(rows).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await page.keyboard.insertText("작업");
  await page.keyboard.press(tabToButton(browserName));
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press("End");
  await expect(rows.last()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  const chosen = rows.nth(2);
  await expect(chosen).toBeFocused();
  const title = await chosen.locator(".mission-task-title").innerText();
  await page.keyboard.press("Enter");
  const detail = page.getByTestId("right-bottom");
  await expect(detail).toBeFocused();
  await expect(detail).toHaveAccessibleName(title);
  await page.keyboard.press("Escape");
  await expect(chosen).toBeFocused();
  await expect(search).toHaveValue("작업");
});

test("시도 이력 버튼은 작업별 이름과 펼침 상태를 알리고 키보드 초점을 유지한다", async ({ page, browserName }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 2 });
  await page.evaluate(async missionId => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    client.seedMissionEntities(missionId, entities.flatMap(e => e.kind === "task"
      ? [{ kind: "task" as const, value: { ...e.value, attempt_count: 2 } }] : []));
  }, id);
  const toggles = page.getByTestId("attempt-toggle");
  await expect(toggles).toHaveCount(2);
  for (const index of [0, 1]) {
    const toggle = toggles.nth(index);
    await page.getByTestId("team-row").nth(index).press(tabToButton(browserName));
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAccessibleName(`시도 이력 · 작업 ${index + 1}`);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("attempt-list")).toBeVisible();
    await expect(toggle).toBeFocused();
    await page.keyboard.press("Space");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("attempt-list")).toHaveCount(0);
    await expect(toggle).toBeFocused();
  }
});
