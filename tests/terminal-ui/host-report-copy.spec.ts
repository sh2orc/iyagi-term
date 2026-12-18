import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function openReport(page: Page) {
  await prepare(page);
  await page.evaluate(async () => {
    window.__mockHosts!.add("ab".repeat(32), "Build");
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("hosts");
  });
  const row = page.locator(".host-row");
  const check = row.getByRole("button", { name: /연결 진단/ });
  await check.click();
  const report = row.locator(".host-probe");
  await expect(report).toContainText("데몬이 응답했습니다.");
  return {
    check, report,
    copy: report.getByRole("button", { name: "진단 결과 복사" }),
    status: report.locator(".host-actions").getByRole("status"),
  };
}

test("키보드로 진단 결과를 닫고 다시 열어도 같은 호스트의 진단 버튼에서 탐색을 이어간다", async ({ page, browserName }) => {
  const { check, report, copy } = await openReport(page);
  const tab = browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";
  await expect(check).toHaveAccessibleName(/연결 진단: Build/);
  await check.focus();
  await page.keyboard.press(tab);
  await expect(copy).toBeFocused();
  await page.keyboard.press(tab);
  await expect(report.getByRole("button", { name: "진단 닫기" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(report).toHaveCount(0);
  await expect(check).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(report).toBeVisible();
  await expect(check).toBeFocused();
  await page.keyboard.press(tab);
  await expect(copy).toBeFocused();
});

test("진단 결과 복사가 성공한 뒤 거부되면 직접 복사하거나 같은 버튼으로 재시도할 수 있다", async ({ page }) => {
  const { copy, report, status } = await openReport(page);
  const writes = await page.evaluateHandle(() => {
    const calls: string[] = [];
    Object.defineProperty(navigator, "clipboard", { value: {
      async writeText(text: string) {
        calls.push(text);
        if (calls.length === 2) throw new DOMException("denied", "NotAllowedError");
      },
    } });
    return calls;
  });

  await copy.press("Enter");
  await expect(status).toHaveText("진단 결과를 복사했습니다.");
  const [text] = await writes.jsonValue();
  expect(text).toContain("데몬이 응답했습니다.");
  expect(text).not.toContain("/home/test");

  await page.keyboard.press("Enter");
  await expect(status).toHaveText("진단 결과를 복사하지 못했습니다. 다시 시도하거나 아래 내용을 직접 복사하세요.");
  const manual = report.getByRole("textbox", { name: "진단 결과" });
  await expect(manual).toHaveValue(text);
  await expect(manual).not.toBeEditable();
  await expect(manual).toBeFocused();
  expect(await manual.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, text.length]);

  await copy.press("Enter");
  await expect(status).toHaveText("진단 결과를 복사했습니다.");
  await expect(manual).toHaveCount(0);
  expect(await writes.jsonValue()).toEqual([text, text, text]);
});

test("복사 대기 중에는 중복 요청을 막고 이전 복사의 완료를 새 진단에 표시하지 않는다", async ({ page }) => {
  const { check, copy, report, status } = await openReport(page);
  const pending = await page.evaluateHandle(() => {
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    let calls = 0;
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText() { calls++; return wait; },
    } });
    return { finish, count: () => calls };
  });
  await copy.press("Enter");
  await expect(status).toHaveText("복사 중…");
  await expect(copy).toBeDisabled();
  await page.keyboard.press("Enter");
  expect(await pending.evaluate(p => p.count())).toBe(1);

  await page.evaluate(() => window.__mockHosts!.setConnected("ab".repeat(32), false));
  await check.click();
  await expect(report).toContainText("터미널 연결이 일부 끊어졌습니다.");
  await pending.evaluate(p => {
    p.finish();
    return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect(status).toBeEmpty();
  await expect(copy).toBeEnabled();
});
