import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("단계 편집기의 키보드 이동과 낭독 안내가 같은 단계를 가리킨다", async ({ page, browserName }) => {
  await prepare(page);
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  await page.getByRole("radio", { name: "차례대로 보내기" }).press("Space");
  const editor = page.locator(".automation-steps");
  const field = (n: number) => editor.getByRole("textbox", { name: `${n}단계`, exact: true });
  const button = (name: string) => editor.getByRole("button", { name, exact: true });
  const status = editor.getByRole("status");

  await field(1).fill("plan");
  await field(2).fill("review");
  await expect(button("1단계를 위로")).toBeDisabled();
  await expect(button("2단계를 아래로")).toBeDisabled();
  await field(1).press("Tab");
  // macOS WebKit에서 Tab이 입력 칸만 순회하는 설정이면 Option+Tab이 버튼도 순회한다.
  if (browserName === "webkit" && process.platform === "darwin" && await field(2).evaluate(el => el === document.activeElement)) {
    await field(1).press("Alt+Tab");
  }
  await expect(button("1단계를 아래로")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(field(2)).toBeFocused();
  await expect(field(2)).toHaveValue("plan");
  await expect(status).toMatchAriaSnapshot("- status: 1단계를 전체 2단계 중 2번째로 옮겼습니다.");

  await button("+ 단계 더하기").press("Space");
  await expect(field(3)).toBeFocused();
  await expect(status).toHaveText("3단계를 추가했습니다.");
  await button("3단계 빼기").press("Enter");
  await expect(field(2)).toBeFocused();
  await expect(status).toHaveText("3단계를 삭제했습니다. 전체 2단계 중 2번째를 편집합니다.");
});
