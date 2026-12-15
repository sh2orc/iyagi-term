import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

test("좁은 AI 작업 설정에서 긴 오류를 끝까지 읽고 저장소 경로를 고쳐 재시도한다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const inspect = client.repositoryInspect.bind(client);
    client.repositoryInspect = async params => {
      client.repositoryInspect = inspect;
      throw new Error("저장소를 찾을 수 없습니다: " + params.path);
    };
  });
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav button").filter({ hasText: /^AI 작업/ }).click();
  const card = page.locator('[data-setting-id="missionVerification"]');
  const path = card.getByLabel("저장소", { exact: true });
  const inspect = card.getByRole("button", { name: "저장소 확인" });
  await path.fill("/workspace".repeat(90) + "/missing");
  await inspect.click();
  await expect(page.getByTestId("mission-settings-error")).toContainText("/missing");
  await path.evaluate(el => el.scrollIntoView({ block: "center" }));
  expect(await path.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === el;
  })).toBe(true);
  const status = page.locator(".mission-settings-status");
  await status.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(status).toBeInViewport({ ratio: 1, timeout: 1500 });
  expect(await status.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(1);
  await path.click({ timeout: 2500 });
  await path.fill("/repo");
  await inspect.click({ timeout: 2500 });
  await expect(card.locator(".mission-settings-repo")).toContainText("/repo");
});

test("검증 명령 저장 응답이 끊겨도 다시 저장한 명령은 하나만 남는다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const save = client.verificationSave.bind(client);
    client.verificationSave = async params => {
      const result = await save(params);
      client.verificationSave = save;
      throw new Error(`응답 손실 · ${result.command.title}`);
    };
  });
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav button").filter({ hasText: /^AI 작업/ }).click();
  const card = page.locator('[data-setting-id="missionVerification"]');
  await card.getByLabel("저장소", { exact: true }).fill("/repo");
  const inspect = card.getByRole("button", { name: "저장소 확인" });
  await inspect.click();
  await card.getByLabel("검증 이름").fill("Unit tests");
  await card.getByLabel("실행 프로그램").fill("npm");
  await card.getByLabel("인자 목록", { exact: false }).fill("test");
  const save = card.getByRole("button", { name: "검증 명령 저장" });
  await save.click();
  await expect(page.getByTestId("mission-settings-error")).toContainText("응답 손실");
  await save.click();
  await expect(page.getByTestId("mission-settings-notice")).toBeVisible();
  await inspect.click();
  await expect(inspect).toBeEnabled();
  await expect(card.getByRole("listitem")).toHaveCount(1);
  await expect(card.getByRole("listitem")).toContainText("Unit tests");
});
