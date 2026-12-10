import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("자동 입력의 체크박스는 키보드 초점일 때만 상자에서 띄운 강조 테두리를 그린다 — 배경과 구분되게", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await prepare(page);
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  const box = page.locator(".automation-picker-item input").first();
  // 테두리 모양과, 테두리 색과 그 뒤 배경(가장 가까운 불투명 배경)의 명도 대비(WCAG).
  const ring = () => box.evaluate((el) => {
    const luminance = (color: string) => {
      const [r, g, b] = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map((part) => {
        const v = Number(part) / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    let behind = el.parentElement;
    while (behind && /rgba\(.*, 0\)|transparent/.test(getComputedStyle(behind).backgroundColor)) behind = behind.parentElement;
    const style = getComputedStyle(el);
    const [light, dark] = [luminance(style.outlineColor), luminance(getComputedStyle(behind!).backgroundColor)].sort((a, b) => b - a);
    return {
      focused: el === document.activeElement,
      focusVisible: el.matches(":focus-visible"),
      style: style.outlineStyle,
      width: style.outlineWidth,
      offset: style.outlineOffset,
      contrast: (light + 0.05) / (dark + 0.05),
    };
  });

  // 마우스로 누르면(두 번 — 선택은 그대로) 테두리가 없다. WebKit은 눌러도 초점을 주지 않는다.
  await box.click();
  await box.click();
  expect((await ring()).style).toBe("none");
  await page.mouse.move(5, 790);

  // 키보드: macOS WebKit은 Option+Tab이어야 체크박스까지 간다.
  const key = browserName === "webkit" ? "Alt+Tab" : "Tab";
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((theme) => {
      if (theme === "light") document.documentElement.dataset.theme = "light";
      else delete document.documentElement.dataset.theme;
    }, theme);
    await page.locator('input[name="automation-target"]:checked').focus();
    for (let i = 0; i < 6 && !(await ring()).focused; i += 1) await page.keyboard.press(key);
    const focused = await ring();
    expect(focused.focusVisible, theme).toBe(true);
    // 브라우저 기본 링은 "auto 1px"로 체크된 상자의 파랑에 붙어 보이지 않았다.
    expect(focused, theme).toMatchObject({ style: "solid", width: "2px", offset: "2px" });
    expect(focused.contrast, theme).toBeGreaterThanOrEqual(3);
  }
});
