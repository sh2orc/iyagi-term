import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const sameField of [false, true]) {
  test(sameField ? "같은 설정을 동시에 바꾸면 마지막 저장값으로 두 탭이 일치한다"
    : "저장 이벤트가 도착하기 전에 다른 설정을 바꿔도 두 탭의 변경이 유지된다", async ({ page }) => {
    await prepare(page);
    const popup = page.waitForEvent("popup");
    await page.evaluate(() => { window.open("about:blank", "_blank"); });
    const other = await popup;
    for (const tab of [page, other]) {
      if (tab === other) await prepare(tab);
      await tab.getByRole("button", { name: "설정", exact: true }).click();
      if (sameField || tab === other) {
        await tab.locator(".settings-nav button").filter({ hasText: /^터미널/ }).click();
      }
    }
    const first = page.getByRole("combobox", { name: sameField ? "커서 모양" : "테마", exact: true });
    const second = other.getByRole("combobox", { name: "커서 모양", exact: true });
    await expect(first).toHaveValue(sameField ? "block" : "system");
    await expect(second).toHaveValue("block");

    // 같은 이벤트 루프 작업에서 두 폼을 변경해 storage 이벤트가 중간에 끼지 않게 한다.
    await other.evaluate(({ id, cursorId, value }) => {
      const change = (doc: Document, field: string, next: string) => {
        const select = doc.getElementById(field) as HTMLSelectElement;
        select.value = next;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      };
      change(window.opener.document, id, value);
      const saved = JSON.parse(localStorage.getItem("iyagi.terminal-preferences.v1")!).state;
      if (saved[value === "light" ? "theme" : "cursorStyle"] !== value) throw new Error("첫 탭 저장 실패");
      change(document, cursorId, "bar");
    }, { id: await first.evaluate(el => el.id), cursorId: await second.evaluate(el => el.id),
      value: sameField ? "underline" : "light" });

    const verify = async () => {
      await expect(first).toHaveValue(sameField ? "bar" : "light");
      await expect(second).toHaveValue("bar");
      for (const tab of [page, other]) {
        const saved = await tab.evaluate(() => JSON.parse(localStorage.getItem("iyagi.terminal-preferences.v1")!).state);
        expect(saved).toMatchObject({ theme: sameField ? "system" : "light", cursorStyle: "bar" });
        if (!sameField) await expect(tab.locator("html")).toHaveAttribute("data-theme", "light");
      }
    };
    await verify();
    await page.reload();
    await other.reload();
    await verify();
  });
}
