import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 실제 PolicyEditor의 메모리 상한 칸 — 설정 › 실행 프로필 › 새 프로필. 눈금이 없어(step="any") 어떤 값이든 입력할 수
 * 있지만 그 때문에 브라우저의 네이티브 ▲▼은 1 GiB씩 움직였다. 증감은 0.01 GiB씩 움직이는 −/+ 단추와 화살표 키가 맡고,
 * 네이티브 ▲▼은 가려 둔다.
 */
const CAP = ".profile-form .caps-editor label:nth-of-type(1)";

async function openMemoryCap(page: Page): Promise<Locator> {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav button").filter({ hasText: /^실행 프로필/ }).click();
  await page.getByRole("button", { name: "+ 새 프로필", exact: true }).click();
  const input = page.locator(`${CAP} input`);
  await input.scrollIntoViewIfNeeded();
  // 적용 가능 상단 목록이 늦게 들어와 칸 자리가 밀린다 — 자리를 재서 잰다.
  await page.waitForTimeout(800);
  return input;
}

test("메모리 상한 −/+ 단추는 0.01 GiB씩 움직이고 바닥·끝을 넘지 않는다", async ({ page }) => {
  const input = await openMemoryCap(page);
  const decrease = page.getByRole("button", { name: "메모리 상한 −" });
  const increase = page.getByRole("button", { name: "메모리 상한 +" });

  await input.fill("0.3");
  await increase.click();
  await increase.click();
  await expect(input).toHaveValue("0.32");
  await decrease.click();
  await expect(input).toHaveValue("0.31");

  await input.fill("");
  await decrease.click();
  await expect(input).toHaveValue("0.01");
  await input.fill("17179869183");
  await increase.click();
  await expect(input).toHaveValue("17179869183");
  await input.fill("17179869183");
  await decrease.click();
  await expect(input).toHaveValue("17179869182.99");
});

test("네이티브 ▲▼ 자리를 눌러도 값이 바뀌지 않는다 — 1 GiB씩 움직이는 ▲▼은 가려 두었다", async ({ page }) => {
  const input = await openMemoryCap(page);
  // 두 엔진의 ▲▼ 자리: 오른쪽 끝에서 12–21px, 위쪽 절반(2026-12-21 실측).
  for (const [from, fraction] of [["5", 0.3], ["5", 0.4], ["0.3", 0.5]] as const) {
    for (const inset of [12, 15, 21]) {
      await input.fill(from);
      const box = await input.boundingBox();
      if (!box) throw new Error("메모리 상한 칸이 없다");
      const x = box.x + box.width - inset, y = box.y + box.height * fraction;
      await page.mouse.move(x, y);
      await page.waitForTimeout(200);
      await page.mouse.click(x, y);
      await expect(input, `-${inset}px @${fraction}`).toHaveValue(from);
    }
  }
});

test("키보드·입력·경계는 그대로다: 화살표 키 0.01, 소수 셋째 자리 입력, 0과 u64 초과는 막힌다", async ({ page }) => {
  const input = await openMemoryCap(page);
  await input.fill("0.3");
  await input.press("ArrowUp");
  await expect(input).toHaveValue("0.31");
  await input.press("ArrowDown");
  await input.press("ArrowDown");
  await expect(input).toHaveValue("0.29");

  await input.fill("0.125");
  await expect(input).toHaveValue("0.125");
  expect(await input.evaluate((node) => (node as HTMLInputElement).checkValidity()), "0.125 GiB는 데몬이 받는 값").toBe(true);
  await input.fill("0");
  expect(await input.evaluate((node) => (node as HTMLInputElement).checkValidity())).toBe(false);
  await input.fill("17179869184");
  expect(await input.evaluate((node) => (node as HTMLInputElement).checkValidity())).toBe(false);

  // 라벨 글자를 눌러도 값이 바뀌지 않고 입력 칸이 라벨의 대상이다.
  await input.fill("0.3");
  await page.locator(CAP).click({ position: { x: 4, y: 4 } });
  await expect(input).toHaveValue("0.3");
  await expect(input).toBeFocused();
});

test.describe("좁은 화면의 메모리 상한", () => {
  test.use({ hasTouch: true });

  test("320px에서 −/+ 단추 전체가 보이고 터치로 0.01씩 값을 바꾼다", async ({ page }) => {
    // 좁은 폭에서 처음 열면 전화 UI가 뜬다 — 넓은 화면에서 폼을 연 뒤 줄인다(위 예약 칸 시험과 같은 순서).
    const input = await openMemoryCap(page);
    await page.setViewportSize({ width: 320, height: 568 });
    const stepper = page.locator(`${CAP} .stepper`);
    const buttons = stepper.getByRole("button");
    expect(await stepper.evaluate((el) => el.getBoundingClientRect().right), "단추가 화면 오른쪽을 넘지 않는다").toBeLessThanOrEqual(320);
    await buttons.last().scrollIntoViewIfNeeded();
    await expect(buttons.first()).toBeInViewport({ ratio: 1 });
    await expect(buttons.last()).toBeInViewport({ ratio: 1 });
    await input.fill("0.3");
    await buttons.last().tap();
    await expect(input).toHaveValue("0.31");
    await buttons.first().tap();
    await buttons.first().tap();
    await expect(input).toHaveValue("0.29");
  });
});
