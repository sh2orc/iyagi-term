import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("따옴표가 중복된 민감한 프로젝트 이름을 제출 전에 차단하고 수정 후 생성한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const openProjects = async () => {
    await page.evaluate(async () => {
      const path = "/src/store/workbenchStore.ts";
      const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
      useWorkbenchStore.getState().openModal({ kind: "projects" });
    });
    await expect(page.locator(".projects")).toHaveAttribute("aria-busy", "false");
  };
  await openProjects();
  const dialog = page.locator(".projects");
  const name = dialog.getByLabel("프로젝트 이름");
  const create = dialog.getByText("새 프로젝트 열기");
  await name.fill('""TOKEN"": "example"');
  expect(await create.isDisabled()).toBe(true);
  await expect(dialog.getByText("현재 프로젝트 저장")).toBeDisabled();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByRole("alert")).toContainText("민감한 정보");

  await name.fill('서버 "개발"');
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(name).toHaveAttribute("aria-invalid", "false");
  await create.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  await openProjects();
  await expect(name).toHaveValue('서버 "개발"');
});
