import { expect, test } from "@playwright/test";

// 저장 이력이 없는 최소 크기 창에서 Windows용 모의 셸 4개를 표시한다.
test.use({
  locale: "ko-KR",
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  viewport: { width: 640, height: 400 },
});

for (const remember of [true, false]) {
  test(`첫 실행에서 저장 여부를 확인하고 ${remember ? "기본 셸로 저장" : "이번에만 실행"}한다`, async ({ page }) => {
    await page.goto("/");
    const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
    const shells = dialog.getByRole("group").getByRole("button");
    const save = dialog.getByRole("checkbox", { name: "선택한 셸을 기본으로 저장" });
    await expect(shells).toHaveCount(4);
    await expect(shells.first()).toBeFocused();
    await expect(save).toBeChecked();
    await expect(save).toBeInViewport({ ratio: 0.99 });
    await expect(dialog.getByRole("button", { name: "취소" })).toBeInViewport({ ratio: 0.99 });

    if (!remember) {
      // 표시 영역이 더 낮아져 목록을 스크롤해도 안내와 저장 옵션은 함께 보인다.
      await page.setViewportSize({ width: 640, height: 320 });
      await page.keyboard.press("End");
      await expect(shells.last()).toBeFocused();
      await expect(shells.last()).toBeInViewport({ ratio: 0.99 });
      await expect(dialog.getByRole("heading")).toBeInViewport({ ratio: 0.99 });
      await expect(save).toBeInViewport({ ratio: 0.99 });
      await page.keyboard.press("Tab");
      await expect(save).toBeFocused();
      await page.keyboard.press("Space");
      await expect(save).not.toBeChecked();
      await page.keyboard.press("Shift+Tab");
      await expect(shells.last()).toBeFocused();
    }
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.pane-body[data-phase="live"] .xterm-helper-textarea')).toBeFocused();
    const saved = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("iyagi.shellprofiles.v1") ?? "null")?.state?.defaultProfileId ?? null);
    expect(saved).toBe(remember ? "powershell" : null);
  });
}

test("첫 셸 시작 중과 실패 후에 선택한 셸을 표시하고 Enter로 같은 셸을 재시도한다", async ({ page }) => {
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
  await dialog.getByRole("checkbox").uncheck();
  const probe = await page.evaluateHandle(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    const attempts: string[][] = [];
    let fail!: () => void;
    const pending = new Promise<never>((_, reject) => {
      fail = () => reject(new RpcClientError("SPAWN_FAILED", "pty spawn failed", false, { reason_code: "spawn_host_exhausted" }));
    });
    client.workloadLaunch = request => {
      attempts.push([request.program, ...request.argv]);
      return attempts.length === 1 ? pending : launch(request);
    };
    return { attempts, fail };
  });

  await dialog.getByRole("button", { name: /^WSL/ }).press("Enter");
  const title = page.locator(".pane-title-text");
  await expect(page.locator('.pane-overlay[role="status"]')).toContainText("세션 시작 중");
  await expect.poll(() => probe.evaluate(p => p.attempts.length)).toBe(1);
  await expect(title).toHaveText("WSL — Ubuntu");
  await probe.evaluate(p => p.fail());
  const error = page.locator('.pane-overlay[role="alert"]');
  await expect(error).toContainText("잠시 후 다시 시도");
  await expect(title).toHaveText("WSL — Ubuntu");
  await expect(error.getByRole("button", { name: "재시도" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"] .xterm-helper-textarea')).toBeFocused();
  await expect(title).toHaveText("WSL — Ubuntu");
  const attempts = await probe.evaluate(p => p.attempts);
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
});
