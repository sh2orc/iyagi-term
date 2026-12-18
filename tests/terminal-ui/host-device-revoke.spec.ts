import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("짝지은 기기 해제 실패 후 키보드로 같은 기기만 재시도하고 수신 주소 초안을 유지한다", async ({ page, browserName }) => {
  await prepare(page);
  const log = await page.evaluateHandle(async () => {
    const calls: string[] = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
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
        if (calls.length === 1) {
          await pending;
          throw new Error("mock failure");
        }
        devices = devices.filter(device => device.device_id !== id);
        return true;
      },
    });
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    useWorkbenchStore.getState().openSettings("hosts");
    return { calls, release };
  });
  const card = page.locator(".host-invite");
  const rows = card.locator(".device-row");
  await expect(rows).toHaveCount(2);
  await page.setViewportSize({ width: 320, height: 667 });
  await card.locator(".host-network summary").press("Enter");
  const address = card.getByRole("textbox", { name: /수신 주소/ });
  await address.focus();
  await page.keyboard.type("100.100.10.8:48100");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const phone = rows.filter({ hasText: "Phone" });
  await expect(phone.getByRole("button", { name: "기기 해제" })).toBeFocused();
  await page.keyboard.press("Enter");
  const confirm = phone.getByRole("button", { name: "해제 확인" });
  await expect(confirm).toBeVisible();
  await expect(phone.getByRole("button", { name: "취소" })).toBeFocused();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(confirm).toBeDisabled();
  await page.keyboard.press("Enter");
  await log.evaluate(m => m.release());
  await expect(card.getByRole("alert")).toContainText("mock failure");
  await expect(confirm).toBeFocused();
  await expect(confirm).toBeEnabled();
  await expect(rows).toHaveCount(2);
  expect(await log.evaluate(m => m.calls)).toEqual(["phone"]);
  await expect(address).toHaveValue("100.100.10.8:48100");
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Tablet");
  await expect(card.getByRole("alert")).toHaveCount(0);
  await expect(address).toHaveValue("100.100.10.8:48100");
  await expect(card.getByRole("heading", { name: "짝지은 기기 · 1" })).toBeFocused();
  expect(await log.evaluate(m => m.calls)).toEqual(["phone", "phone"]);
});
