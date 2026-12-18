import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const deadline of [false, true]) {
  const outcome = deadline ? "BUSY/rpc_deadline 응답 유실" : "BUSY 시작 거절";
  test(`${outcome} 시 화면과 재시도 버튼 설명이 시작 결과를 구분한다`, async ({ page }) => {
    await prepare(page);
    const live = page.locator('.pane-body[data-phase="live"]');
    await expect(live).toHaveCount(1);
    const requests = await page.evaluateHandle(async lostReply => {
      const { RpcClientError } = await import("/src/features/daemon/client.ts");
      const client = window.__mockDaemon!.client;
      const launch = client.workloadLaunch.bind(client);
      const ids: string[] = [];
      client.workloadLaunch = async request => {
        ids.push(request.request_id);
        if (ids.length > 1) return launch(request);
        if (!lostReply) throw new RpcClientError("BUSY", "no slot", true);
        // 실제로 시작한 셸의 응답만 유실된다.
        await launch(request);
        throw new RpcClientError("BUSY", "rpc timed out", true, { reason_code: "rpc_deadline" });
      };
      return ids;
    }, deadline);

    await page.locator(".shell-picker > button.primary").first().click();
    const alert = page.locator('.pane-body[data-phase="failed"]').getByRole("alert");
    const message = alert.locator("p");
    const retry = alert.getByRole("button", { name: "재시도", exact: true });
    await expect(message).toBeVisible();
    await expect(retry).toHaveAccessibleDescription(await message.innerText());
    const expected = deadline
      ? /^터미널이 시작됐는지 확인할 수 없습니다\. .*호스트의 터미널 목록을 확인하세요\./
      : /^세션 시작에 실패했습니다 .*BUSY.*no slot/;
    await expect.soft(message).toHaveText(expected, { timeout: 1000 });
    await expect.soft(retry).toHaveAccessibleDescription(expected, { timeout: 1000 });

    await retry.click();
    await expect(live).toHaveCount(2);
    const ids = await requests.jsonValue();
    expect(ids).toHaveLength(2);
    expect(ids[1] === ids[0]).toBe(deadline);
  });
}
