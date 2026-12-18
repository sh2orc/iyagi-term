import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const input of ["더블클릭", "연속 클릭", "Enter 연타", "Enter 반복", "같은 셸 메뉴 연속 선택"]) {
  test(`새 터미널에서 ${input} 시 한 세션만 요청하고 생성 실패 후 재시도할 수 있다`, async ({ page }) => {
    await prepare(page);
    const live = page.locator('.pane-body[data-phase="live"]');
    await expect(live).toHaveCount(1);
    const create = page.locator(".shell-picker > button.primary").first();
    const calls = await page.evaluateHandle(() => {
      const client = window.__mockDaemon!.client;
      const launch = client.workloadLaunch.bind(client);
      const requests: string[] = [];
      const gate = new Promise<void>(resolve =>
        window.addEventListener("reject-first-launch", () => resolve(), { once: true }));
      client.workloadLaunch = async request => {
        requests.push(request.request_id);
        if (requests.length === 1) {
          await gate;
          throw new Error("launch failed");
        }
        return launch(request);
      };
      return requests;
    });

    if (input === "더블클릭") await create.dblclick();
    else if (input === "연속 클릭") {
      await create.click();
      await expect.poll(() => calls.evaluate(ids => ids.length)).toBe(1);
      await create.click();
    } else if (input === "Enter 연타") {
      await create.press("Enter");
      await create.press("Enter");
    } else if (input === "같은 셸 메뉴 연속 선택") {
      const toggle = page.locator(".shell-picker-toggle");
      const shell = page.locator(".shell-picker-start").first();
      await toggle.click();
      await shell.click();
      await expect.poll(() => calls.evaluate(ids => ids.length)).toBe(1);
      await toggle.press("Enter");
      await shell.press("Enter");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(await calls.jsonValue()).toHaveLength(1);
    } else {
      await create.focus();
      await page.keyboard.down("Enter");
      await create.focus();
      await page.keyboard.down("Enter");
      await page.keyboard.up("Enter");
    }
    await expect.poll(() => calls.evaluate(ids => ids.length)).toBeGreaterThan(0);
    await expect(page.locator(".terminal-pane")).toHaveCount(2);
    await page.evaluate(() => window.dispatchEvent(new Event("reject-first-launch")));
    const failed = page.locator('.pane-body[data-phase="failed"]');
    await expect(failed).toHaveCount(1);
    expect(await calls.jsonValue()).toHaveLength(1);
    await failed.getByRole("button", { name: "재시도", exact: true }).click();
    await expect(failed).toHaveCount(0);
    await expect(live).toHaveCount(2);
    const requests = await calls.jsonValue();
    expect(requests).toHaveLength(2);
    expect(new Set(requests).size).toBe(2);
  });
}

test("원격 세션 생성 실패를 안내하고 재시도할 때 선택한 셸과 작업 경로를 유지한다", async ({ page }) => {
  await prepare(page);
  const calls = await page.evaluateHandle(() => {
    window.__mockHosts!.add("host-a", "Host A");
    const client = window.__mockHosts!.client("host-a");
    client.hostListShells = async () => [
      { program: "/bin/bash", kind: "unix", distro: null, isDefault: true },
      { program: "/usr/bin/fish", kind: "unix", distro: null, isDefault: false },
    ];
    const launch = client.workloadLaunch.bind(client);
    const requests: { program: string; argv: string[]; cwd: string }[] = [];
    client.workloadLaunch = async request => {
      const { program, argv, cwd } = request;
      requests.push({ program, argv, cwd });
      if (requests.length === 1) throw new Error("세션 시작에 실패했습니다");
      return launch(request);
    };
    return requests;
  });
  await page.locator(".shell-picker .host-select").selectOption("host-a");
  await page.locator(".shell-picker-toggle").click();
  await page.locator(".shell-picker-start").filter({ hasText: "fish" }).click();
  const alert = page.locator('.pane-body[data-phase="failed"] .pane-overlay-error');
  await expect(alert).toHaveRole("alert");
  const retry = alert.getByRole("button", { name: "재시도", exact: true });
  await expect(retry).toHaveAccessibleDescription("세션 시작에 실패했습니다");
  await retry.press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  const requests = await calls.jsonValue();
  expect(requests).toHaveLength(2);
  expect([requests[0].program, ...requests[0].argv]).toContain("/usr/bin/fish");
  expect(requests[1]).toEqual(requests[0]);
});
