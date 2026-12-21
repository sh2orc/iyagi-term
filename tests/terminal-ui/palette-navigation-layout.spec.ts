import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("명령 팔레트에서 초점이 있는 명령이 비활성화되면 검색칸에서 탐색을 계속한다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const protocol = (missionProtocol: number) => page.evaluate(async value => {
    const path = "/src/store/workbenchStore.ts";
    // 안전망이 데몬 스냅샷을 다시 받아 넣은 값을 덮지 않게 한다(느린 러너에서 실제로 덮었다).
    (await import(path)).useWorkbenchStore.setState({ missionProtocol: value, revision: Number.MAX_SAFE_INTEGER });
  }, missionProtocol);
  await protocol(1);
  const opener = page.getByTestId("command-palette-button");
  await opener.press("Enter");
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  const input = dialog.getByRole("combobox");
  await input.fill("team");
  await page.keyboard.press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
  const command = dialog.getByRole("button", { name: /AI 작업: 새로 만들기/ });
  await expect(command).toBeFocused({ timeout: 1500 });
  await protocol(99);
  await expect(command).toBeDisabled();
  await expect(input).toBeFocused({ timeout: 1500 });
  await expect(input).toHaveValue("team");
  await expect(dialog.getByRole("option", { selected: true })).toContainText("AI 작업: 설정");
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused({ timeout: 1500 });
});

test("640×400에서 긴 고정 항목 다섯 개가 있어도 명령과 탐색 메뉴를 사용할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    for (let i = 0; i < 5; i++) {
      await client.terminalPalette({ action: "save", pinned: true, pattern: "pwd",
        name: i + " 프로젝트 빌드 환경 확인".repeat(3) });
    }
  });
  await page.evaluate(`import("/src/store/workbenchStore.ts").then(m => m.useWorkbenchStore.getState()
    .openModal({ kind: "palette" }))`);
  const dialog = page.locator('.modal[data-kind="palette"]');
  const pins = dialog.locator(".library-pins button");
  await expect(pins).toHaveCount(5);
  const selected = dialog.locator('[role="option"][aria-selected="true"]');
  await expect(selected).toBeInViewport({ ratio: 1, timeout: 2000 });
  const initial = await selected.getAttribute("id");
  await dialog.getByRole("combobox").press("ArrowDown");
  await expect(selected).not.toHaveAttribute("id", initial!);
  await expect(selected).toBeInViewport({ ratio: 1 });
  await pins.last().scrollIntoViewIfNeeded();
  await expect(pins.last()).toBeInViewport({ ratio: 1 });
  await expect(dialog.locator(".library-nav")).toBeInViewport({ ratio: 1 });
  await expect(selected).toBeInViewport({ ratio: 1 });
  await dialog.locator(".library-nav button").nth(1).click();
  await expect(dialog.locator(".library-nav button").nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByRole("option").first()).toBeInViewport({ ratio: 1 });
});
