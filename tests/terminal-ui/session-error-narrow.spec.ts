import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("좁은 분할 창에서 긴 시작 오류의 첫 줄과 재시도 버튼까지 스크롤할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  // 분할 창 크기를 고정해 세션 생성이나 셸 선택 없이 오류 오버레이의 배치를 검증한다.
  await page.setContent(`
    <div class="pane-body" data-phase="failed" style="width: 280px; height: 140px">
      <div class="pane-overlay pane-overlay-error" role="alert">
        <p>Cannot start /opt/tools/${"build".repeat(60)}/bin/shell</p>
        <div class="overlay-actions"><button>재시도</button><button>닫기</button></div>
      </div>
    </div>
  `);
  await page.addStyleTag({ path: "src/app/workbench.css" });
  const error = page.getByRole("alert");
  expect(await error.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  expect(await error.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
  expect(await error.evaluate(el => el.querySelector("p")!.getBoundingClientRect().top - el.getBoundingClientRect().top))
    .toBeGreaterThanOrEqual(0);
  await error.evaluate(el => { el.scrollTop = el.scrollHeight; });
  const retry = error.getByRole("button", { name: "재시도" });
  // WebKit의 스크롤 높이는 정수지만 버튼 경계는 소수 픽셀일 수 있다.
  expect(await error.evaluate(el => el.querySelector("button")!.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(0.5);
  await retry.click({ trial: true });
});

test("좁은 창에서 긴 셸 경로가 포함된 시작 오류를 끝까지 읽고 재시도할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 360 });
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toHaveCount(1);
  const path = "/opt/tools/" + "build".repeat(32) + "/bin/shell";
  await page.evaluate(path => {
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    client.workloadLaunch = async () => {
      client.workloadLaunch = launch;
      throw new Error("Cannot start " + path);
    };
  }, path);
  await page.locator(".shell-picker > button.primary").first().click();
  const error = page.locator(".pane-overlay-error");
  await expect(error.locator("p")).toContainText(path);
  expect(await error.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await error.locator("p").scrollIntoViewIfNeeded();
  await expect(error.locator("p")).toBeInViewport({ ratio: 1 });
  const retry = error.getByRole("button", { name: "재시도" });
  await retry.scrollIntoViewIfNeeded();
  await expect(retry).toBeInViewport({ ratio: 1 });
  await retry.click();
  await expect(live).toHaveCount(2);
});
