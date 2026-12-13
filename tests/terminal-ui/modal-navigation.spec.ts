import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

test("Tab and Shift+Tab stay in the bulk resume confirmation until it is dismissed", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "resume-agents", workloadIds: ["finished-task"] });
  });

  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName(/끝난 에이전트 대화/);
  await expect(dialog).toHaveAccessibleDescription(/1/);
  const cancel = dialog.getByRole("button", { name: "취소", exact: true });
  const confirm = dialog.getByRole("button", { name: "재개", exact: true });
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
});


test("Tab and Shift+Tab stay inside a simple notice until Escape dismisses it", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openModal({ kind: "notice", message: "Keyboard focus check" });
  });

  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName("알림");
  await expect(dialog).toHaveAccessibleDescription("Keyboard focus check");
  const confirm = dialog.locator("button").first();
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await expect(dialog).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("물음표 도움말은 숨은 컨트롤을 건너뛰고 닫을 때 호출한 버튼으로 돌아온다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const trigger = page.locator(".automation-button");
  await trigger.focus();
  await trigger.dispatchEvent("keydown", { key: "?", isComposing: true });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("Shift+Slash");
  const dialog = page.getByRole("dialog", { name: "키보드 단축키" });
  const close = dialog.getByRole("button", { name: "닫기" });
  const list = dialog.getByRole("region", { name: "키보드 단축키" });
  await expect(close).toBeFocused();
  await expect(dialog).toHaveAccessibleDescription(/Esc/);
  await expect(list.getByRole("table")).toHaveAccessibleName("키보드 단축키");
  await expect(list.getByRole("row", { name: /입력 칸과 터미널 밖에서/ })).toContainText("?");
  await page.keyboard.press("Tab");
  await expect(list).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(close).toBeFocused();
  await expect(list.getByRole("row", { name: /명령 팔레트/ })).toContainText("K");
  await dialog.evaluate(node => {
    const hidden = document.createElement("button");
    hidden.style.display = "none";
    node.append(hidden);
  });
  await page.keyboard.press("Shift+Tab");
  await expect(list).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await trigger.evaluate(button => button.focus());
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  const tabClose = page.getByRole("tab").first().getByRole("button");
  await tabClose.focus();
  await page.keyboard.press("Shift+Slash");
  await expect(close).toBeFocused();
  await close.press("Enter");
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(tabClose).toBeFocused();

  await trigger.press("Enter");
  const search = page.getByRole("searchbox", { name: /규칙 이름/ });
  await search.press("Shift+Slash");
  await expect(search).toHaveValue("?");
  await expect(dialog).toHaveCount(0);
});

test("첫 대화상자를 읽는 동안 Tab이 터미널로 빠지지 않고 Esc로 닫을 수 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  let release!: () => void;
  const loading = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/src/app/Modals.tsx*", async route => {
    await loading;
    await route.continue();
  });
  const open = (message: string) => page.evaluate(async text => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "notice", message: text });
  }, message);

  try {
    await open("첫 안내");
    const status = page.locator('.modal[role="status"]');
    await expect(status).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(status).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
  } finally {
    release();
  }
  await open("다음 안내");
  await expect(page.getByRole("dialog")).toContainText("다음 안내");
  await expect(page.getByRole("dialog").getByRole("button")).toBeFocused();
});

test("미션 한도 패널과 중단 확인에서 양방향 Tab을 순환하고 Esc로 메뉴 단추에 복귀한다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 1 });
  const trigger = page.getByTestId("mission-control");
  await trigger.press("Enter");
  await page.getByTestId("mission-limits").press("Enter");
  const limits = page.getByTestId("mission-limits-editor");
  const first = limits.locator("input:enabled,select:enabled,button:enabled").first();
  await expect(first).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(limits.getByTestId("limits-close")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(first).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await page.getByTestId("mission-cancel").press("Enter");
  const dialog = page.getByTestId("mission-cancel-confirm");
  await expect(dialog).toHaveAccessibleDescription(/.+/);
  const cancel = dialog.getByRole("button", { name: "취소", exact: true });
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByTestId("mission-cancel-ok")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});
