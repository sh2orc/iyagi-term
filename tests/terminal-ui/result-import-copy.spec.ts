import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const error of ["NotAllowedError", "AbortError"]) {
  test(`명령 복사 실패(${error}) 후 키보드로 직접 복사하거나 재시도할 수 있다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
    await page.evaluate(async error => {
      const load = (path: string) => import(path);
      const React = (await load("/node_modules/.vite/deps/react.js")).default;
      const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
      const { ResultImport } = await load("/src/features/missions/ResultImport.tsx");
      const host = document.body.appendChild(document.createElement("div"));
      host.id = "result-copy";
      let first = true;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        async writeText(text: string) {
          if (first) {
            first = false;
            throw new DOMException("blocked", error);
          }
          host.dataset.copied = text;
        },
      } });
      createRoot(host).render(React.createElement(ResultImport, {
        mission: { id: "m", title: "Build" },
        candidate: { id: "c", base_oid: "a".repeat(40), commit_oid: "b".repeat(40) },
        head: { headOid: null, loading: false, error: false }, accepted: true,
      }));
    }, error);
    const row = page.getByTestId("import-command-branch");
    const command = await row.locator("code").innerText();
    const button = row.getByTestId("copy-branch");
    await button.press("Enter");
    await expect(row.getByRole("status")).toContainText("직접 선택해 복사하세요");
    await page.keyboard.press("Tab");
    const manual = row.getByRole("textbox", { name: /직접 선택해 복사하세요/ });
    await expect(manual).toBeFocused();
    expect(await manual.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart!, el.selectionEnd!))).toBe(command);
    await page.keyboard.press("Shift+Tab");
    await expect(button).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.locator("#result-copy")).toHaveAttribute("data-copied", command);
    await expect(manual).toHaveCount(0);
  });
}
