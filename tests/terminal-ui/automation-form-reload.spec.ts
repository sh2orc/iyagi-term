import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const goal of ["빌드 결과 확인\n테스트 검토", ""]) {
  test(`새 AI 규칙의 ${goal ? "목표와 이름을" : "이름만"} 입력하고 새로고침해도 초안을 복구한다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
      base_url: "http://localhost:11434/v1", model: "local",
    }));
    await page.locator(".automation-button").click();
    await page.locator(".automation-ai-intro button").click();
    const target = page.locator("#automation-goal");
    const name = page.locator("#automation-name");
    await target.fill(goal);
    await page.locator(".automation-advanced summary").click();
    await name.fill("배포 전 점검");
    await expect(name).toHaveValue("배포 전 점검");
    await page.reload();
    await expect(page.locator(".automation-page")).toBeVisible();
    await expect(name).toHaveValue("배포 전 점검");
    await expect(target).toHaveValue(goal);
    expect(await page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules)).toEqual([]);
  });
}

for (const error of ["SecurityError", "QuotaExceededError"]) {
  test(`AI 초안 저장 실패 시 새로고침을 취소하고 저장소 복구 후 다시 불러온다 (${error})`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
      base_url: "http://localhost:11434/v1", model: "local",
    }));
    await page.locator(".automation-button").click();
    await page.locator(".automation-ai-intro button").click();
    const goal = page.locator("#automation-goal");
    await goal.fill("저장 전 검토");
    await goal.press("End");
    const restore = await page.evaluateHandle(code => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (this === sessionStorage && key === "iyagi.automation.review-reload.v1") {
          throw new DOMException("blocked", code);
        }
        write.call(this, key, value);
      };
      return () => { Storage.prototype.setItem = write; };
    }, error);
    const prompts: string[] = [];
    page.on("dialog", async prompt => {
      prompts.push(prompt.type());
      await prompt.dismiss();
    });
    await page.evaluate(() => location.reload());
    await expect.poll(() => prompts, { timeout: 2000 }).toEqual(["beforeunload"]);
    await expect(goal).toHaveValue("저장 전 검토");
    const notice = page.locator(".toast");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("자동 입력 초안을 저장하지 못했습니다");
    await expect(notice).toContainText("브라우저 저장 권한과 여유 공간을 확인한 뒤 다시 시도하세요");
    await expect(goal).toBeEditable();
    await goal.fill("최신 목표");
    await expect(goal).toHaveValue("최신 목표");
    await restore.evaluate(reset => reset());
    await page.reload();
    expect(prompts).toEqual(["beforeunload"]);
    await expect(goal).toHaveValue("최신 목표");
  });
}

test("AI 초안 읽기가 거부돼도 폼을 사용할 수 있고 권한 복구 후 새 입력을 복원한다", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
    base_url: "http://localhost:11434/v1", model: "local",
  }));
  await page.locator(".automation-button").click();
  const start = page.locator(".automation-ai-intro button");
  await start.click();
  const goal = page.locator("#automation-goal");
  await goal.fill("기존 목표");

  // 실제 저장본을 읽는 첫 시도만 거부한다. 다른 키와 다음 새로고침은 정상 동작한다.
  await page.addInitScript(() => {
    const read = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (this === sessionStorage && key === "iyagi.automation.review-reload.v1" &&
          !read.call(this, "test.draftReadDenied") && read.call(this, key)?.includes("기존 목표")) {
        sessionStorage.setItem("test.draftReadDenied", "1");
        throw new DOMException("blocked", "SecurityError");
      }
      return read.call(this, key);
    };
  });
  await page.reload();
  await expect(start).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("test.draftReadDenied"))).toBe("1");
  const warning = page.locator(".automation-form").getByRole("alert").filter({ hasText: "자동 입력 초안을 읽지 못했습니다" });
  await expect(warning).toBeVisible();
  await expect(warning).toContainText("브라우저 저장 권한");
  await start.click();
  await expect(goal).toHaveValue("");
  await expect(goal).toBeEditable();
  await goal.fill("복구 후 새 목표");
  await expect(goal).toHaveValue("복구 후 새 목표");
  await page.reload();
  await expect(goal).toHaveValue("복구 후 새 목표");
  await expect(warning).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("전송 전 검토 초안은 다른 프로젝트에 표시하지 않고 원래 프로젝트에서만 복원한다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  const projects = page.locator(".projects");
  const openProjects = async () => {
    await page.evaluate(async () => {
      const path = "/src/store/workbenchStore.ts";
      const { useWorkbenchStore } = await import(path);
      useWorkbenchStore.getState().openModal({ kind: "projects" });
    });
    await expect(projects).toHaveAttribute("aria-busy", "false");
  };
  const open = page.locator(".automation-button");
  const review = page.getByRole("radio", { name: "전송 전 검토" });
  const goal = page.locator("#automation-goal");
  await open.click();
  await review.press("Space");
  await goal.fill("원래 프로젝트에서만 검토");
  await page.locator(".automation-return").click();
  await openProjects();
  await projects.getByLabel("프로젝트 이름").fill("다른 프로젝트");
  await projects.getByText("새 프로젝트 열기").click();
  await expect(projects).toHaveCount(0);
  await expect(live).toBeVisible();
  await open.click();
  await expect(review).toBeVisible();
  await review.press("Space");
  await expect(goal).toHaveValue("");
  await goal.fill("다른 프로젝트의 검토");
  await page.locator(".automation-return").click();
  await openProjects();
  await projects.locator("li:not([aria-current])").getByText("복원").click();
  await projects.getByRole("group").getByText("복원").click();
  await expect(projects).toHaveCount(0);
  await expect(page.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  await open.click();
  await expect(review).toBeChecked();
  await expect(goal).toHaveValue("원래 프로젝트에서만 검토");
  expect(await page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules)).toEqual([]);
});
