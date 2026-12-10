import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("모델 목록이 도착한 뒤에도 같은 커서에서 직접 입력을 이어 간다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).click();
  await page.evaluate(() => {
    window.__mockDaemon!.client.automationAiModels = () => new Promise(resolve => {
      window.addEventListener("complete-model-list", () => resolve({ ok: true, models: ["available-model"] }), { once: true });
    });
  });
  await page.getByRole("button", { name: "Ollama", exact: true }).click();
  const field = page.getByRole("textbox", { name: "모델", exact: true });
  await field.fill("my-del");
  await field.evaluate((el: HTMLInputElement) => el.setSelectionRange(3, 3));
  await page.evaluate(() => window.dispatchEvent(new Event("complete-model-list")));
  await expect(page.getByText("모델 1개", { exact: true })).toBeVisible();
  await expect(field).toBeFocused();
  await page.keyboard.type("mo");
  await expect(field).toHaveValue("my-model");

  await page.getByRole("button", { name: "목록에서 고르기" }).press("Enter");
  const list = page.getByRole("combobox", { name: "모델", exact: true });
  await expect(list).toBeFocused();
  await expect(list).toHaveValue("my-model");
  await list.selectOption({ label: "직접 입력…" });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("my-model");
});
