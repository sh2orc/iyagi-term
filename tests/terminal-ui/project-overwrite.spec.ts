import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/** 선택 기록을 따로 두는 다른 앱 창이 같은 프로젝트를 다시 저장한 것처럼, 데몬 저장본의 리비전만 바꾼다. */
async function otherWindowSaves(page: Page) {
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const listed = await client.terminalProject({ action: "list" });
    if (listed.kind !== "list") throw new Error("list");
    const saved = listed.projects.find(project => project.id === "default")!;
    const chunk = await client.terminalProject({ action: "read", id: saved.id, revision: saved.revision, offset: 0 });
    if (chunk.kind !== "chunk") throw new Error("read");
    await client.terminalProject({ action: "write", id: saved.id, name: saved.name, revision: saved.revision,
      upload: crypto.randomUUID(), offset: 0, data_b64: chunk.data_b64, complete: true });
  });
}
/** 데몬 저장본의 탭 수. */
const savedTabs = (page: Page) => page.evaluate(async () => {
  const listed = await (window.__mockDaemon!.client as MockDaemonClient).terminalProject({ action: "list" });
  return listed.kind === "list" ? listed.projects.find(project => project.id === "default")?.tabs : undefined;
});

test("다른 창이 저장본을 바꿔 저장이 거절되면 ‘이 창으로 덮어쓰기’를 한 번 더 눌러 이 창의 배치를 올리고, 안내가 사라진 뒤 자동 저장이 이어진다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await expect.poll(() => savedTabs(page)).toBe(1);
  await otherWindowSaves(page);
  const addTab = async () => {
    await page.getByTestId("new-tab-button").click();
    await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  };
  const warning = page.getByRole("button", { name: "배치 저장 확인" });
  const dialog = page.getByRole("dialog", { name: "프로젝트 워크스페이스", exact: true });
  const name = dialog.locator("#project-name");
  const overwrite = dialog.getByRole("button", { name: "이 창으로 덮어쓰기" });
  const confirm = dialog.getByRole("button", { name: "한 번 더 누르면 저장본을 덮어씀" });

  await addTab();
  await warning.click();
  await expect(dialog.locator(".projects")).toHaveAttribute("aria-busy", "false");
  // 직접 저장은 다른 창의 변경을 덮지 않는다.
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(dialog.getByRole("alert")).toContainText("저장 여부를 확인하지 못했습니다");
  expect(await savedTabs(page)).toBe(1);

  // 첫 누름은 확인만 묻고, 초점이 떠나면 확인이 풀린다.
  await overwrite.focus();
  await page.keyboard.press("Enter");
  await expect(confirm).toBeFocused();
  await name.focus();
  await expect(overwrite).toBeVisible();
  // 더블클릭은 한 번의 누름이다.
  await overwrite.dblclick();
  await expect(confirm).toBeVisible();
  expect(await savedTabs(page)).toBe(1);

  await confirm.focus();
  await page.keyboard.press("Enter");
  await expect(dialog.locator("#project-save-status")).toContainText("갱신");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(overwrite).toHaveCount(0);
  await expect(confirm).toHaveCount(0);
  // 단추가 사라져도 초점은 창 안에 남는다.
  await expect(name).toBeFocused();
  expect(await savedTabs(page)).toBe(2);
  await dialog.locator("header button").click();
  await expect(warning).toHaveCount(0);

  await addTab();
  await expect.poll(() => savedTabs(page)).toBe(3);
  await expect(warning).toHaveCount(0);
});
