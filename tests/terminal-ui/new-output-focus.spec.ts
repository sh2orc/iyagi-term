import { expect, test } from "@playwright/test";

for (const theme of ["dark", "light"]) {
  test(`새 출력 버튼과 창 배경이 같아도 Tab 초점에 구분선이 보인다 (${theme})`, async ({ page, browserName }) => {
    await page.setContent(`
      <html data-theme="${theme}"><body>
        <div style="position: relative; height: 200px; background: var(--accent-strong)">
          <button class="new-output-below">새 출력 ↓</button>
        </div>
      </body></html>
    `);
    await page.addStyleTag({ path: "src/app/workbench.css" });
    await page.addStyleTag({ path: "src/features/terminal/newOutputButton.css" });
    const button = page.getByRole("button", { name: "새 출력 ↓" });
    const separator = "rgb(255, 255, 255) 0px 0px 0px 2px";
    const shadow = () => button.evaluate(el => getComputedStyle(el).boxShadow);
    expect(await shadow()).not.toContain(separator);
    await page.keyboard.press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
    await expect(button).toBeFocused();
    expect(await shadow()).toContain(separator);
  });
}
