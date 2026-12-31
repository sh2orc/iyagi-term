import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 터치 화면의 데스크톱 창. 두 번 두드리기의 둘째 두드림은 누름 횟수가 1로 오기도 해서 누름 횟수만으로는 가릴 수 없다 —
// WebKit은 늘 그렇고, Chromium은 둘째 두드림이 30px쯤 떨어지면 그렇다.
test.use({ hasTouch: true });

for (const [where, offset] of [["같은 자리를", 0], ["조금 옆을", 40]] as const) {
  test(`터치로 종료 단추의 ${where} 빠르게 두 번 두드려도 실행 중인 터미널을 종료하지 않고, 잠시 뒤 다시 두드리면 종료한다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.locator(".strip-managed").click();
    const row = page.locator(".queue-drawer .workload-row");
    const terminate = row.locator(".workload-actions button").last();
    await expect(terminate).toHaveText("작업 종료 후 닫기");
    await terminate.evaluate(button => {
      const seen = window as unknown as { cancels: number; taps: number[] };
      seen.cancels = 0;
      seen.taps = [];
      const client = window.__mockDaemon!.client as unknown as { workloadCancel(...args: unknown[]): unknown };
      const send = client.workloadCancel.bind(client);
      client.workloadCancel = (...args) => {
        seen.cancels += 1;
        return send(...args);
      };
      button.addEventListener("click", event => seen.taps.push(event.timeStamp), true);
    });
    const seen = () => page.evaluate(() => {
      const { cancels, taps } = window as unknown as { cancels: number; taps: number[] };
      return { cancels, taps };
    });

    const box = (await terminate.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.touchscreen.tap(box.x + 12, y);
    await page.touchscreen.tap(box.x + 12 + offset, y);

    // 두 두드림이 모두 단추에 닿았고 두 번 두드리기라 할 만큼 붙어 있었는지 먼저 본다.
    await expect.poll(async () => (await seen()).taps.length).toBe(2);
    const { cancels, taps } = await seen();
    expect(taps[1] - taps[0]).toBeLessThan(500);
    expect(cancels).toBe(0);
    await expect(terminate).toHaveText("다시 눌러 종료");

    // 확인을 띄운 두드림에서 0.5초가 지난 새 두드림은 의도한 확인이다(확인은 4초 동안 열려 있다).
    await page.waitForTimeout(600);
    await expect(terminate).toHaveText("다시 눌러 종료");
    await page.touchscreen.tap(box.x + 12, y);
    await expect.poll(async () => (await seen()).cancels).toBe(1);
    await expect(row).toHaveCount(0);
  });
}
