import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 터치 화면의 데스크톱 창. 두 번 두드리기의 둘째 두드림은 누름 횟수가 1로 오기도 해서 누름 횟수만으로는 가릴 수 없다 —
// WebKit은 늘 그렇고, Chromium은 둘째 두드림이 떨어진 자리에 닿으면 그렇다.
test.use({ hasTouch: true });

for (const where of ["같은 자리를", "해제 확인이 놓인 자리를"] as const) {
  test(`터치로 기기 해제를 누르고 ${where} 곧바로 다시 두드려도 기기를 해제하지 않고, 잠시 뒤 해제 확인을 두드리면 해제한다`, async ({ page }) => {
    await prepare(page);
    const log = await page.evaluateHandle(async () => {
      const calls: string[] = [];
      const taps: number[] = [];
      let devices = ["Phone", "Tablet"].map(name => ({
        name, device_id: name.toLowerCase(), paired_at_ms: 1, last_seen_ms: 2,
      }));
      Object.assign(window.__mockDaemon!.client, {
        remoteStatus: async () => ({
          host_id: "ab".repeat(32), host_name: "server", enabled: false,
          listener: { state: "stopped" }, connected_devices: [],
        }),
        remoteDevices: async () => devices,
        remoteRevoke: async (id: string) => {
          calls.push(id);
          devices = devices.filter(device => device.device_id !== id);
          return true;
        },
      });
      document.addEventListener("click", event => taps.push(event.timeStamp), true);
      const path = "/src/store/workbenchStore.ts";
      const { useWorkbenchStore } = await import(path);
      useWorkbenchStore.getState().openSettings("hosts");
      return { calls, taps };
    });
    // 이 폭에서는 확인이 열리면 해제 확인이 기기 해제가 있던 자리로 온다(한국어 화면, 910~960px).
    await page.setViewportSize({ width: 940, height: 800 });
    const rows = page.locator(".host-invite .device-row");
    const phone = rows.filter({ hasText: "Phone" });
    const revoke = phone.getByRole("button", { name: "기기 해제" });
    const confirm = phone.getByRole("button", { name: "해제 확인" });
    await revoke.scrollIntoViewIfNeeded();
    const middle = async (button: typeof revoke) => {
      const box = (await button.boundingBox())!;
      return [box.x + box.width / 2, box.y + box.height / 2] as const;
    };

    const first = await middle(revoke);
    await page.touchscreen.tap(...first);
    await page.touchscreen.tap(...(where === "같은 자리를" ? first : await middle(confirm)));

    // 두 두드림이 두 번 두드리기라 할 만큼 붙어 있었는지 먼저 본다.
    await expect.poll(async () => (await log.evaluate(seen => seen.taps)).length).toBe(2);
    const taps = await log.evaluate(seen => seen.taps);
    expect(taps[1] - taps[0]).toBeLessThan(500);
    expect(await log.evaluate(seen => seen.calls)).toEqual([]);
    await expect(confirm).toBeVisible();
    await expect(rows).toHaveCount(2);

    // 확인을 연 두드림에서 0.5초가 지난 새 두드림은 의도한 확인이다.
    await page.waitForTimeout(600);
    await page.touchscreen.tap(...await middle(confirm));
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Tablet");
    expect(await log.evaluate(seen => seen.calls)).toEqual(["phone"]);
  });
}
