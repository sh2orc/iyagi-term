import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("탭 종료가 거절되어도 확인에 쓴 Enter의 반복 입력을 터미널로 보내지 않는다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  const log = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const calls = { cancellations: 0, input: "" };
    client.workloadCancel = async () => {
      calls.cancellations++;
      throw new Error("mock rejection");
    };
    client.sessionInput = async params => {
      const data = atob(params.data_b64);
      calls.input += data;
      return { input_id: params.input_id, accepted_bytes: data.length };
    };
    return calls;
  });

  await page.locator(".tab-bar .tab-close").first().press("Enter");
  const dialog = page.getByRole("dialog", { name: "터미널도 종료할까요?" });
  await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "터미널도 종료", exact: true })).toBeFocused();
  await page.keyboard.down("Enter");
  await expect(page.getByText(/종료 요청을 확인할 수 없어/).first()).toBeVisible();
  await expect(live.getByRole("textbox", { name: "터미널 입력", exact: true })).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");

  // 다음 입력까지 받아 반복 키가 앞서 전송되지 않았는지 확인한다.
  await page.keyboard.press("x");
  await page.keyboard.press("Enter");
  await expect.poll(() => log.jsonValue()).toEqual({ cancellations: 1, input: "x\r" });
});
