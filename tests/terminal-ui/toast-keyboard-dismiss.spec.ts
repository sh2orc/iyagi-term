import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("토스트 버튼의 접근 가능한 이름에 성공·오류 메시지와 닫기 동작이 함께 표시된다", async ({ page }) => {
  await prepare(page);
  const dismiss = page.locator(".toast").getByRole("button");
  for (const message of ["복사했습니다.", "복사하지 못했습니다."]) {
    await page.evaluate(async (text) => (await import("/src/store/workbenchStore.ts")).flashToast(text), message);
    await expect(dismiss).toHaveText(message);
    await expect(dismiss).toHaveAccessibleName(`${message} — 알림 닫기`);
  }
});

test("같은 토스트를 연속으로 띄우면 기존 상태 영역의 낭독 내용이 매번 갱신된다", async ({ page }) => {
  await prepare(page);
  const show = (message: string) => page.evaluate(async text => {
    const { flashToast } = await import("/src/store/workbenchStore.ts");
    flashToast(text);
  }, message);
  const toast = page.locator(".toast");
  const message = "복사했습니다.";
  await show(message);
  await expect(toast).toHaveRole("status");
  await expect(toast).toHaveAttribute("aria-live", "polite");
  await expect(toast).toHaveAttribute("aria-atomic", "true");
  const region = await toast.evaluateHandle(node => node);
  const dismiss = toast.getByRole("button", { name: "복사했습니다. — 알림 닫기", exact: true });
  await dismiss.focus();
  const first = await toast.ariaSnapshot();

  for (const count of [2, 3]) {
    await show(message);
    await expect.poll(() => toast.ariaSnapshot(), { timeout: 1500 }).toContain(`같은 알림이 ${count}회 표시되었습니다.`);
    expect(await toast.evaluate((node, original) => node === original, region)).toBe(true);
    await expect(dismiss).toBeFocused();
    await expect(dismiss).toHaveText(message);
  }

  await show("복사하지 못했습니다.");
  await expect(toast).toHaveText("복사하지 못했습니다.");
  await show(message);
  await expect.poll(() => toast.ariaSnapshot()).toBe(first);
  await page.keyboard.press("Enter");
  await expect(toast).toHaveCount(0);
  await show(message);
  await expect(toast).toHaveText(message);
});

for (const input of ["마우스", "Space"] as const) {
  test(`토스트 닫기를 누른 사이 새 알림이 도착하면 최신 안내를 유지한다 (${input})`, async ({ page }) => {
    await prepare(page);
    // 자동 닫힘 없이 누를 때와 뗄 때 사이의 교체만 재현한다.
    const show = (message: string) => page.evaluate(async text => {
      const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
      useWorkbenchStore.getState().setToast(text);
    }, message);
    const dismiss = page.locator(".toast").getByRole("button");
    await show("연결 중입니다.");
    await expect(dismiss).toHaveText("연결 중입니다.");
    if (input === "마우스") {
      await dismiss.hover();
      await page.mouse.down();
    } else {
      await dismiss.focus();
      await page.keyboard.down("Space");
    }

    const latest = "연결하지 못했습니다. 다시 시도하세요.";
    await show(latest);
    await expect(dismiss).toHaveText(latest);
    if (input === "마우스") await page.mouse.up();
    else await page.keyboard.up("Space");

    await expect(dismiss).toHaveAccessibleName(`${latest} — 알림 닫기`, { timeout: 1000 });
    if (input === "마우스") {
      await dismiss.click();
    } else {
      await expect(dismiss).toBeFocused();
      await page.keyboard.press("Space");
    }
    await expect(dismiss).toHaveCount(0);
  });
}

for (const key of ["Enter", "Space", "Escape"] as const) {
  test(`토스트를 ${key}로 닫으면 이전에 사용하던 버튼으로 초점이 돌아간다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const origin = page.getByTestId("new-tab-button");
    await origin.focus();
    await page.evaluate(async () => (await import("/src/store/workbenchStore.ts")).flashToast("작업 완료"));
    const toast = page.locator(".toast");
    await expect(toast).toHaveRole("status");
    await expect(origin).toBeFocused();
    const dismiss = toast.getByRole("button", { name: "작업 완료 — 알림 닫기" });
    await dismiss.focus();
    await page.keyboard.press(key);
    await expect(toast).toHaveCount(0);
    await expect(origin).toBeFocused({ timeout: 1000 });
  });
}

for (const key of ["Enter", "Space"] as const) {
  test(`toast can be dismissed with ${key} without intercepting input elsewhere`, async ({ page }) => {
    await prepare(page);
    await page.evaluate(async () => {
      (await import("/src/store/workbenchStore.ts")).flashToast("keyboard notice");
      const input = document.createElement("input");
      input.id = "toast-keyboard-test-input";
      document.body.appendChild(input);
    });

    const toast = page.locator(".toast");
    const input = page.locator("#toast-keyboard-test-input");
    await expect(toast).toHaveText("keyboard notice");
    await input.focus();
    await page.keyboard.press(key);
    await expect(toast).toBeVisible();
    if (key === "Space") await expect(input).toHaveValue(" ");

    const dismiss = toast.getByRole("button", { name: /알림 닫기|Dismiss notification/ });
    await dismiss.focus();
    await expect(dismiss).toBeFocused();
    await page.keyboard.press(key);
    await expect(toast).toHaveCount(0);
  });
}

test("키보드로 터미널 출력을 복사하면 기존 상태 영역에 실패와 재시도 결과가 전달된다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => {
    let first = true;
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async (text: string) => {
        if (text !== "copytest") throw new Error("Unexpected selection");
        if (first) {
          first = false;
          throw new DOMException("Denied", "NotAllowedError");
        }
      },
    });
  });

  const terminal = page.locator(".terminal-pane .xterm-helper-textarea:focus");
  await expect(terminal).toHaveCount(1);
  const darwin = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.type("copytest");
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  await expect(page.locator(".search-dialog .palette-input")).toBeFocused();
  await page.keyboard.type("copytest");
  await page.keyboard.press("Enter");
  await expect(page.locator('.search-dialog [role="status"]')).toHaveText("1개 중 1번째");
  await page.keyboard.press("Escape");
  await expect(terminal).toHaveCount(1);
  const regions = await page.evaluateHandle(() => Array.from(document.querySelectorAll('[role="status"]')));
  for (const message of ["클립보드에 복사하지 못했습니다.", "클립보드에 복사했습니다."]) {
    await page.keyboard.press(darwin ? "Meta+c" : "Control+Shift+c");
    await expect(page.locator(".toast")).toHaveText(message);
    const announced = await regions.evaluate((nodes, text) =>
      nodes.some(node => node.isConnected && node.textContent === text), message);
    expect(announced).toBe(true);
    await expect(terminal).toHaveCount(1);
  }
});
