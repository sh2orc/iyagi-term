import { expect, test, type Locator } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 붙여넣은 원문을 유지하고 앞뒤 공백을 뺀 UTF-8 크기를 바로 보인다. 200바이트를
 * 넘으면 오류 문구와 위험 색 테두리로 바뀌며, 만들기는 규칙을 만들지 않고 그 칸으로 돌려보낸다.
 */

const border = (field: Locator) => field.evaluate((element) => getComputedStyle(element).borderTopColor);

test("자동 입력 문구 칸은 저장될 크기를 바이트로 바로 보이고, 한도를 넘으면 만들지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openAutomation()));
  await page.locator('label:has(input[name="automation-trigger"][value="output"])').click();
  const phrase = page.locator("#automation-phrase");
  const size = page.locator("#automation-phrase-bytes");
  const rules = page.locator(".automation-rules > li");
  await expect(rules).toHaveCount(0);
  await expect(size).toHaveCount(0);
  const normal = await border(phrase);

  const pasted = `  ${"a".repeat(201)}  `;
  const source = page.locator("#automation-text");
  await source.fill(pasted);
  await source.selectText();
  await source.press("ControlOrMeta+c");
  await source.fill("continue");
  await page.locator(".automation-advanced > summary").click();
  for (const id of ["automation-phrase", "automation-stop"]) {
    const field = page.locator(`#${id}`);
    await field.press("ControlOrMeta+v");
    await expect(field).toHaveValue(pasted);
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator(`#${id}-bytes`)).toHaveText(/^문구가 현재 201바이트입니다\./);
    await page.locator(".automation-form button[type=submit]").click();
    await expect(rules).toHaveCount(0);
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(pasted);
    await field.fill(`  ${"a".repeat(200)}  `);
  }
  await page.locator("#automation-stop").fill("");
  await expect(size).toHaveText("200/200바이트");
  await expect(phrase).not.toHaveAttribute("aria-invalid", "true");

  // 한글 67자는 칸이 받지만 201바이트다 — 치는 동안 오류로 바뀌고 테두리가 위험 색이 된다.
  await phrase.fill("");
  await phrase.pressSequentially("가".repeat(67));
  await expect(phrase).toHaveValue("가".repeat(67));
  await expect(size).toHaveText(
    "문구가 현재 201바이트입니다. 200바이트 이하로 줄여야 저장할 수 있습니다(한글은 한 글자에 3바이트, 이모지는 보통 하나에 4바이트 이상).",
  );
  await expect(size).toHaveClass("automation-error");
  await expect(phrase).toHaveAttribute("aria-invalid", "true");
  await expect(phrase).toHaveAttribute("aria-describedby", "automation-phrase-bytes");
  await phrase.evaluate((element) => (element as HTMLElement).blur());
  expect(await border(phrase)).not.toBe(normal);

  // 만들기는 규칙을 만들지 않고 그 칸으로 돌려보낸다.
  await page.locator("#automation-text").fill("continue");
  await page.locator(".automation-form button[type=submit]").click();
  await expect(page.locator('.automation-form [role="alert"]')).toHaveText("문구는 보이는 글자 3자 이상, 200바이트 이하여야 합니다. 탭 등 제어 문자는 제거하세요.");
  await expect(phrase).toBeFocused();
  await expect(rules).toHaveCount(0);

  // 이모지 51개(204바이트)도 같고, 50개(200바이트)는 한도 안이라 만든다.
  await phrase.fill("😀".repeat(51));
  await expect(size).toHaveText(/^문구가 현재 204바이트입니다\./);
  await phrase.fill("😀".repeat(50));
  await expect(size).toHaveText("200/200바이트");
  await expect(phrase).not.toHaveAttribute("aria-invalid", "true");
  await page.locator(".automation-form button[type=submit]").click();
  await expect(rules).toHaveCount(1);
});
