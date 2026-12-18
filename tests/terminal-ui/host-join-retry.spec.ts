import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("호스트 연결 시간 초과 후 직접 입력한 값과 초점을 유지해 Enter로 재시도한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { HostClientManager } = await import("/src/features/bridge/hostClients.ts");
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    let attempts = 0;
    HostClientManager.prototype.add = async (input) => {
      if (++attempts === 1) {
        await new Promise(resolve => window.addEventListener("fail-connect", resolve, { once: true }));
        throw new Error("connection timed out");
      }
      if (attempts !== 2 || input.name !== "Build" || input.direct_addr !== "100.64.4.5:47391") {
        throw new Error("Unexpected retry");
      }
      return { host_id: input.host_id, name: input.name, direct_addr: input.direct_addr,
        color: "blue", control_alive: true, data_alive: true };
    };
    useWorkbenchStore.getState().openSettings("hosts");
  });
  const manual = page.locator(".host-join details:last-child");
  await manual.locator("summary").click();
  const fields = manual.locator("input");
  const values = ["ab".repeat(32), "100.64.4.5:47391", "ABCDEF23", "Build"];
  for (const [index, value] of values.entries()) await fields.nth(index).fill(value);
  await page.keyboard.press("Enter");
  await expect(manual.locator("button")).toBeDisabled();
  await expect(fields.last()).not.toBeEditable();
  await page.evaluate(() => window.dispatchEvent(new Event("fail-connect")));
  const alert = page.locator(".hosts-panel > [role=alert]");
  await expect(alert).toContainText("호스트에 연결하지 못했습니다");
  for (const [index, value] of values.entries()) await expect(fields.nth(index)).toHaveValue(value);
  await expect(fields.last()).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await expect(page.locator(".host-notice")).toHaveText("호스트를 추가했습니다.");
  await expect(alert).toHaveCount(0);
  await expect(fields.last()).toHaveValue("");
});

test("초대 코드 입력란에서 연결 전 대상 주소와 축약한 호스트 ID만 확인한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("hosts");
  });
  const card = page.locator(".host-join");
  const field = card.getByLabel("초대 코드", { exact: true });
  const address = "100.64.4.5:47391";
  const host = "ab".repeat(28) + "cd".repeat(4);
  await field.fill(`IYAGI1/${host}/${address}/ABCDEF23/${Date.now() + 300_000}`);
  await expect(field).toBeFocused();
  const description = `${address} 호스트 ID 확인 abababab…cdcdcdcd`;
  await expect(field).toHaveAccessibleDescription(description);
  await expect(card.getByRole("button", { name: "이 호스트에 연결" })).toHaveAccessibleDescription(description);
  await field.fill("ABCDEF23");
  await expect(field).toHaveAccessibleDescription(await card.getByRole("alert").innerText());
  await field.fill("");
  await expect(field).toHaveAccessibleDescription("");
});

test("직접 연결에서 Enter로 누락된 필드를 찾고 공백을 고치면 오류 설명이 사라진다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("hosts");
  });
  const manual = page.locator(".host-join details:last-child");
  await manual.locator("summary").click();
  const id = manual.getByLabel("호스트 EndpointId");
  const address = manual.getByLabel("직접 주소");
  const alert = manual.getByRole("alert");
  await id.fill("   ");
  await expect(alert).toHaveCount(0);
  await address.press("Enter");
  await expect(id).toBeFocused();
  await expect(id).toHaveAccessibleDescription("호스트 EndpointId를 입력하세요.");
  await expect(id).toHaveAttribute("aria-invalid", "true");
  await id.fill("ab".repeat(32));
  await expect(id).toHaveAccessibleDescription("");
  await id.press("Enter");
  await expect(address).toBeFocused();
  await expect(address).toHaveAccessibleDescription("직접 주소를 IP와 포트 형식으로 입력하세요.");
  await address.fill("   ");
  await expect(address).toHaveAttribute("aria-invalid", "true");
  await address.fill("bad");
  await expect(address).toHaveAccessibleDescription(/Tailscale/);
  await address.fill("100.64.4.5:47391");
  await expect(alert).toHaveCount(0);
  await expect(address).toHaveAccessibleDescription("");
  await expect(manual.locator("button")).toBeEnabled();
});

test("수동 짝짓기 코드를 자르지 않고 앞뒤 공백을 제외한 8자리만 제출한다", async ({ page }) => {
  await prepare(page);
  const codes: string[] = [];
  await page.exposeFunction("recordPairingCode", (code: string) => codes.push(code));
  await page.evaluate(async () => {
    const { HostClientManager } = await import("/src/features/bridge/hostClients.ts");
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    HostClientManager.prototype.add = async input => {
      await (window as Window & { recordPairingCode(code: string): Promise<void> }).recordPairingCode(input.pairing_code);
      return { host_id: input.host_id, name: "Build", direct_addr: input.direct_addr,
        color: "blue", control_alive: true, data_alive: true };
    };
    useWorkbenchStore.getState().openSettings("hosts");
  });
  const manual = page.locator(".host-join details:last-child");
  await manual.locator("summary").click();
  const fields = manual.locator("input");
  await fields.nth(0).fill("ab".repeat(32));
  await fields.nth(1).fill("100.64.4.5:47391");
  const code = fields.nth(2);
  await code.focus();
  await page.keyboard.insertText("ABCDEF234");
  expect(await code.inputValue()).toBe("ABCDEF234");
  await expect(manual.getByRole("alert")).toContainText("8자리");
  await expect(manual.locator("button")).toBeDisabled();
  await code.press("Enter");
  expect(codes).toEqual([]);
  await code.fill("");
  await page.keyboard.insertText(" abcdef23 ");
  await expect(manual.locator("button")).toBeEnabled();
  await code.press("Enter");
  await expect(page.locator(".host-notice")).toBeVisible();
  expect(codes).toEqual(["ABCDEF23"]);
});
