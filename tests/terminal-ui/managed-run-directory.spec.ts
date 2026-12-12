import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("관리 실행에서 기본 경로를 키보드로 지우고 새 작업 디렉터리를 입력한다", async ({ page }) => {
  await prepare(page);
  const defaultPath = "/projects/original";
  await page.evaluate(async cwd => {
    const modulePath = "/src/features/profiles/profileStore.ts";
    const { useProfilesStore }: typeof import("../../src/features/profiles/profileStore") = await import(modulePath);
    const store = useProfilesStore.getState();
    store.updateProfile(store.profiles[0].id, { cwd });
  }, defaultPath);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  // 설정은 그룹 하나씩 보인다(처음은 일반).
  await page.getByRole("button", { name: /^관리 실행 / }).click();
  const field = page.getByRole("textbox", { name: "작업 디렉터리", exact: true });
  await expect(field).toHaveValue(defaultPath);
  await field.press("ControlOrMeta+a");
  await field.press("Backspace");
  expect(await field.inputValue()).toBe("");
  await expect(field).toHaveAccessibleDescription(/\/projects\/original/);
  await page.keyboard.type("/projects/new folder");
  await expect(field).toHaveValue("/projects/new folder");
  await expect(field).toHaveAccessibleDescription("");
  await page.getByRole("button", { name: "프로필 기본 경로 사용" }).click();
  await expect(field).toHaveValue(defaultPath);
});
