import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 설정 > 터미널 > 글꼴 패밀리: 적은 글꼴이 이 컴퓨터에 없으면(설치 안 됨·오타) 칸 아래에 알린다. 예전에는
 * "D2Codng" 같은 오타 하나로 터미널이 웹뷰 기본 글꼴(Times 같은 비고정폭)로 떨어져 글자 사이가 벌어져도
 * 설정 화면은 아무것도 말하지 않았다. 측정은 실제 캔버스로 한다 — 앱에 든 나눔고딕코딩은 어느 엔진에나 있다.
 */

async function openTerminalSettings(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openSettings("terminal"))`);
}

test("없는 글꼴은 칸 아래에 알리고, 하나도 없으면 경고색으로 이름을 확인하라고 한다", async ({ page }) => {
  await openTerminalSettings(page);
  const row = page.locator('[data-setting-id="fontFamily"]');
  const input = row.locator("input");
  const hint = row.getByTestId("font-family-missing");
  const commit = async (text: string) => {
    await input.fill(text);
    await input.press("Enter");
  };

  await commit("D2Codng");
  await expect(hint).toHaveText("이 컴퓨터에 없는 글꼴이라 다른 글꼴로 그립니다: D2Codng. 이름과 띄어쓰기를 확인하세요.");
  await expect(hint).toHaveClass(/setting-hint-warn/);
  await expect(input).toHaveAttribute("aria-describedby", (await hint.getAttribute("id"))!);
  // 칸 바로 아래, 칸과 같은 오른쪽 끝에 놓이고 설정 행 밖으로 넘치지 않는다.
  const [field, note, box] = await Promise.all([input.boundingBox(), hint.boundingBox(), row.boundingBox()]);
  expect(note!.y).toBeGreaterThanOrEqual(field!.y + field!.height);
  expect(Math.abs(note!.x + note!.width - (field!.x + field!.width))).toBeLessThanOrEqual(1);
  expect(note!.y + note!.height).toBeLessThanOrEqual(box!.y + box!.height);

  // 앞의 오타만 없고 뒤의 내장 글꼴은 있다 — 건너뛰는 것만 차분히 알린다.
  await commit('D2Codng, "Nanum Gothic Coding", monospace');
  await expect(hint).toHaveText("이 컴퓨터에 없어 건너뛰는 글꼴: D2Codng");
  await expect(hint).not.toHaveClass(/setting-hint-warn/);

  await commit('"Nanum Gothic Coding", monospace');
  await expect(hint).toHaveCount(0);
  await expect(input).not.toHaveAttribute("aria-describedby");
});
