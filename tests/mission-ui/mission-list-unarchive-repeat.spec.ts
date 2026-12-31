import { expect, test, type Page } from "@playwright/test";
import { prepare } from "./helpers";

/** 보관한 작업 하나만 있는 ☰ 목록을 보관됨 보기로 연다. */
async function openArchived(page: Page, width = 1440) {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    const mission_id = await daemon.seedMission({ title: "하나" });
    for (const action of ["cancel", "archive"] as const) await daemon.client.missionControl({
      request_id: crypto.randomUUID(), mission_id, expected_revision: daemon.missions()[0].revision, action,
    });
  });
  await page.getByTestId("mission-list-button").click();
  await page.setViewportSize({ width, height: 800 });
  const archived = page.getByTestId("mission-list-filter-archived");
  await archived.click();
  const unarchive = page.getByTestId("mission-list-unarchive");
  await expect(unarchive).toBeVisible();
  return { archived, box: (await unarchive.boundingBox())!, reset: page.locator(".mission-list-reset") };
}

type Kind = "mouse" | "touch";

/** 실제 마우스나 터치로 누른다. `clickCount` 2는 더블클릭의 둘째 누름이다(터치는 브라우저가 센다). */
async function press(page: Page, kind: Kind, x: number, y: number, clickCount = 1) {
  if (kind === "touch") return page.touchscreen.tap(x, y);
  await page.mouse.move(x, y);
  await page.mouse.down({ clickCount });
  await page.mouse.up({ clickCount });
}

/** 지금부터 누른 것마다 입력 종류와 누르기 시작한 곳을 적는다. */
async function recordPresses(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { __presses: seen });
    addEventListener("pointerdown", event => {
      const target = event.target as HTMLElement;
      const button = target.closest("button");
      seen.push(`${event.pointerType} ${button ? button.dataset.action ?? button.className : target.matches(".modal-backdrop") ? "배경" : "빈 곳"}`);
    }, true);
  });
  return () => page.evaluate(() => (window as unknown as { __presses: string[] }).__presses);
}

const center = ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) =>
  [x + width / 2, y + height / 2] as const;

for (const kind of ["mouse", "touch"] as const) test.describe(kind === "mouse" ? "마우스" : "터치", () => {
  test.use({ hasTouch: kind === "touch" });

  test("보관 해제를 빠르게 두 번 눌러도 보관됨 보기를 유지하고, 초기화 단추는 누르는 즉시 동작한다", async ({ page }) => {
    const { archived, box, reset } = await openArchived(page);
    const presses = await recordPresses(page);
    await press(page, kind, ...center(box));
    await expect(reset).toBeVisible(); // 둘째 누름보다 먼저 초기화 단추가 나타난 순서다.
    await press(page, kind, ...center(box), 2);
    await expect(archived).toHaveAttribute("aria-pressed", "true");
    await press(page, kind, ...center((await reset.boundingBox())!));
    await expect(page.getByTestId("mission-list-filter-all")).toHaveAttribute("aria-pressed", "true");
    await expect(archived).toHaveAttribute("aria-pressed", "false");
    // 보기를 바꾼 것은 둘째 누름이 아니라 초기화 단추를 누른 셋째 누름이다.
    expect(await presses()).toEqual([`${kind} mission-list-unarchive`, `${kind} 빈 곳`, `${kind} mission-list-reset`]);
  });

  test("390px에서 보관 해제의 다시 시도를 빠르게 두 번 눌러도 목록이 닫히지 않고, 배경을 누르면 바로 닫힌다", async ({ page }) => {
    const { box } = await openArchived(page, 390);
    await page.evaluate(async () => {
      const path = "/src/features/daemon/client.ts";
      const { RpcClientError } = await import(path);
      const { client } = window.__mockDaemon!;
      const real = client.missionControl.bind(client);
      client.missionControl = async () => { client.missionControl = real; throw new RpcClientError("STORAGE_UNAVAILABLE", "retry"); };
    });
    await press(page, kind, ...center(box));
    const list = page.getByTestId("mission-list");
    const retry = list.locator('.mission-list-row [data-action="retry"]');
    await expect(retry).toBeEnabled();
    const presses = await recordPresses(page);
    // 풀린 행과 오류 안내가 함께 빠져 창이 짧아지면, 단추 아래쪽을 누르던 자리는 배경이 된다.
    const { x, y, width, height } = (await retry.boundingBox())!;
    const spot = [x + width / 2, y + height - 2] as const;
    await press(page, kind, ...spot);
    await expect(page.locator(".mission-list-reset")).toBeVisible();
    await press(page, kind, ...spot, 2);
    expect(await presses()).toEqual([`${kind} retry`, `${kind} 배경`]);
    await expect(list).toBeVisible();
    await press(page, kind, 20, 700);
    await expect(list).toHaveCount(0);
  });
});

test("좁은 영어 화면에서도 초기화 단추가 보관 해제 단추가 있던 자리를 덮지 않는다", async ({ page }) => {
  const { reset } = await openArchived(page, 320);
  await page.evaluate(async () => {
    const path = "/src/i18n/index.ts";
    (await import(path)).useI18nStore.setState({ language: "en" });
  });
  const left = (await page.getByTestId("mission-list-unarchive").boundingBox())!.x;
  await page.getByTestId("mission-list-unarchive").click();
  await expect(reset).toBeVisible();
  const { x, width } = (await reset.boundingBox())!;
  expect(x + width).toBeLessThanOrEqual(left);
});
