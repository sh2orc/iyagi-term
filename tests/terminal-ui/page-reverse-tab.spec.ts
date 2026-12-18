import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

const pages = [
  { name: "배치 편집", trigger: ".layout-editor-button", first: ".layout-editor-actions button:first-child", last: "[data-layout-roster-leaf]" },
  { name: "자동 입력", trigger: ".automation-button", first: ".automation-return", last: ".automation-history-disclosure > summary" },
  { name: "설정", trigger: '.top-actions button[aria-label="설정"]', first: ".settings-return", last: ".settings-panel:visible select:visible" },
];

for (const { name, trigger, first, last } of pages) {
  test(`${name}에서 Shift+Tab은 Tab의 역순으로 이동하고 양 끝에서 문서를 나가고 다시 들어온다`, async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Chromium의 문서 경계 초점 동작을 검증한다.");
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.locator(trigger).press("Enter");
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toBeFocused();
    const start = main.locator(first);
    const end = main.locator(last).last();
    await expect(end).toBeVisible();

    // 같은 이름의 단추도 구별하도록 실제 DOM 요소별로 번호를 부여한다.
    const identify = await main.evaluateHandle(root => {
      const ids = new Map<Element, number>();
      return () => {
        const active = document.activeElement;
        if (active === document.body) return null;
        if (!active || !root.contains(active)) throw new Error("다른 화면으로 초점이 이동했습니다.");
        if (!ids.has(active)) ids.set(active, ids.size);
        return ids.get(active)!;
      };
    });
    const step = async (key: string) => {
      await page.keyboard.press(key);
      return identify.evaluate(read => read());
    };

    expect(await step("Shift+Tab")).toBeNull();
    expect(await step("Tab")).toBe(0);
    await expect(start).toBeFocused();
    const forward = [0];
    while (true) {
      const id = await step("Tab");
      if (id === null) break;
      expect(forward, "문서 끝에 도달하기 전에 초점이 순환했습니다.").not.toContain(id);
      forward.push(id);
    }
    for (const id of forward.reverse()) {
      expect(await step("Shift+Tab")).toBe(id);
      if (id === forward[0]) await expect(end).toBeFocused();
    }
    await expect(start).toBeFocused();
    expect(await step("Shift+Tab")).toBeNull();
    await step("Tab");
    await expect(start).toBeFocused();
  });
}
