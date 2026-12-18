import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("설정 저장 실패 후 외부 페이지 이동을 취소하면 입력값과 재저장 기회를 유지한다", async ({ page }) => {
  // WebKit은 사이트 전환으로 프로세스가 바뀌면 자동화에서 beforeunload 대화상자를 전달하지 않는다.
  // 테스트 서버(16000~31999)와 다른 포트로 별도 출처의 문서 이동을 검증한다.
  const external = "http://localhost:46001/next";
  await page.route(external, route => route.fulfill({ contentType: "text/html; charset=utf-8", body: "<meta charset=utf-8><p>외부 페이지</p>" }));
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await page.getByRole("navigation", { name: "설정 그룹" }).getByRole("button", { name: /^터미널/ }).press("Enter");
  const lines = page.getByRole("spinbutton", { name: "스크롤백 줄 수" });
  const retry = page.getByRole("button", { name: "다시 저장", exact: true });
  await lines.fill("4200");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "iyagi.terminal-preferences.v1") {
        Storage.prototype.setItem = write;
        throw new DOMException("full", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
  });
  await lines.press("Enter");
  await expect(retry).toBeVisible();

  const settingsUrl = page.url();
  const warning = page.waitForEvent("dialog", { timeout: 3000 });
  const navigation = page.evaluate(url => location.assign(url), external);
  const dialog = await warning;
  await dialog.dismiss();
  await navigation;
  expect(dialog.type()).toBe("beforeunload");
  await expect(page).toHaveURL(settingsUrl);
  await expect(lines).toHaveValue("4200");
  await expect(retry).toBeVisible();

  await retry.press("Enter");
  await expect(retry).toBeHidden();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("iyagi.terminal-preferences.v1")!).state.scrollbackLines);
  expect(saved).toBe(4200);
  await page.evaluate(url => location.assign(url), external);
  await expect(page).toHaveURL(external);
  await expect(page.getByText("외부 페이지")).toBeVisible();
});
