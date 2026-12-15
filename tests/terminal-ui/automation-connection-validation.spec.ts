import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function openConnection(page: Page) {
  await prepare(page);
  await page.getByRole("button", { name: "자동 입력", exact: true }).press("Enter");
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).press("Enter");
  return page.getByRole("group", { name: "AI 연결 (OpenAI 호환 API)" });
}

test("연결 저장 오류에서 잘못된 주소와 모델 입력으로 돌아와 키보드로 고친다", async ({ page }) => {
  const panel = await openConnection(page);
  const url = panel.getByRole("textbox", { name: "API 주소", exact: true });
  const model = panel.getByRole("textbox", { name: "모델", exact: true });
  const save = panel.getByRole("button", { name: "저장하고 확인" });
  await save.press("Enter");
  await expect(panel.getByRole("alert")).toContainText("API 주소");
  await expect(url).toBeFocused();
  await expect(url).toHaveAttribute("aria-invalid", "true");
  await expect(url).toHaveAttribute("aria-errormessage", (await panel.getByRole("alert").getAttribute("id"))!);
  await expect(url).toHaveAccessibleDescription(/API 주소는 http/);

  await url.fill("no-scheme");
  await expect(url).toHaveAccessibleDescription(/API 주소는 http/);
  await url.fill("https://example.test/v1");
  await expect(url).not.toHaveAttribute("aria-invalid", "true");
  await expect(url).not.toHaveAttribute("aria-errormessage");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await url.press("Enter");
  await expect(model).toBeFocused();
  await expect(model).toHaveAttribute("aria-invalid", "true");
  await expect(model).toHaveAccessibleDescription(/모델 이름을 적어/);
  expect((await page.evaluate(() => window.__mockDaemon!.client.automationAiGet())).config).toBeNull();
  await model.fill("local-model");
  await expect(model).not.toHaveAttribute("aria-invalid", "true");
  await model.press("Enter");
  await expect(panel.getByRole("status")).toContainText("연결됨");
});

test("다른 서버의 키를 전송하기 전에는 입력 칸과 모델 불러오기에 같은 경고를 연결한다", async ({ page }) => {
  const panel = await openConnection(page);
  const url = panel.getByRole("textbox", { name: "API 주소", exact: true });
  const key = panel.getByLabel("API 키", { exact: true });
  const load = panel.getByRole("button", { name: "모델 불러오기" });
  const save = panel.getByRole("button", { name: "저장하고 확인" });
  const privacy = panel.getByText(/최근 터미널 출력.*키·토큰·비밀번호/);
  await expect(privacy).toBeVisible();
  const disclosure = await privacy.innerText();
  await expect(save).toHaveAccessibleDescription(disclosure);
  await url.fill("https://first.example.test/v1");
  await key.fill("example-only-key");
  await url.fill("https://second.example.test/v1");
  await expect(save).toBeDisabled();
  for (const control of [url, key, load, save]) {
    await expect(control).toHaveAccessibleDescription(/다른 API 주소에서 입력한 키/);
    await expect(control).not.toHaveAccessibleDescription(/example-only-key/);
  }
  await url.fill("https://first.example.test/v2");
  await expect(save).toBeDisabled();
  await expect(load).toHaveAccessibleDescription(/다른 API 주소에서 입력한 키/);
  await url.fill("https://first.example.test/v1/chat/completions/");
  await expect(save).toBeEnabled();
  await expect(load).not.toHaveAttribute("aria-describedby");
  await expect(save).toHaveAccessibleDescription(disclosure);
  await expect(save).not.toHaveAccessibleDescription(/다른 API 주소에서 입력한 키/);
  expect((await page.evaluate(() => window.__mockDaemon!.client.automationAiGet())).config).toBeNull();
});

test("목록에서 고르는 모델과 비밀번호 입력에도 해당 오류 설명이 연결된다", async ({ page }) => {
  const panel = await openConnection(page);
  await panel.getByRole("button", { name: "Ollama", exact: true }).press("Enter");
  const model = panel.getByRole("combobox", { name: "모델", exact: true });
  await expect(model).toBeVisible();
  const save = panel.getByRole("button", { name: "저장하고 확인" });
  await save.press("Enter");
  await expect(model).toBeFocused();
  await expect(model).toHaveAccessibleDescription(/모델 이름을 적어/);
  await model.selectOption("gpt-4o-mini");
  await expect(panel.getByRole("alert")).toHaveCount(0);

  const key = panel.getByLabel("API 키", { exact: true });
  await key.fill("가".repeat(1366));
  await save.press("Enter");
  await expect(key).toBeFocused();
  await expect(key).toHaveAttribute("aria-invalid", "true");
  await expect(key).toHaveAccessibleDescription(/API 키가 너무 길거나/);
  await key.fill("");
  await expect(key).not.toHaveAttribute("aria-invalid", "true");
  await expect(panel.getByRole("alert")).toHaveCount(0);
});
