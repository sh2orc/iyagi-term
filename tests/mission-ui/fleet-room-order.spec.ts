import { expect, test, type Page } from "@playwright/test";
import { prepare } from "./helpers";

// 통합 관제는 최근 갱신순이라 작업이 갱신될 때마다 그 방이 맨 앞으로 옮겨졌다. 보던 방이 밀려나고,
// 방을 선택해 두면 목록이 그 방을 따라 저절로 아래로 스크롤됐다. 이제 보는 동안은 자리를 지킨다.

const rooms = (page: Page) => page.locator("[data-space-id]");
const order = (page: Page) => rooms(page).evaluateAll(all => all.map(room => room.getAttribute("data-space-id")!));
const refresh = (page: Page) => page.locator(".mission-list-header").getByRole("button", { name: "갱신", exact: true });
const scrollTop = (page: Page) => page.locator(".fleet-spaces").evaluate(list => list.scrollTop);

async function openFleet(page: Page, count: number): Promise<string[]> {
  await prepare(page);
  await page.evaluate(async count => {
    window.__mockDaemon!.reset();
    for (let i = 1; i <= count; i++) await window.__mockDaemon!.seedMission({ title: `방 ${i}`, agents: 1 });
  }, count);
  await page.getByTestId("mission-fleet-button").click();
  await expect(rooms(page)).toHaveCount(count);
  return order(page);
}

/** 작업 하나에 새 소식을 넣고, 그 갱신이 목록에 닿아 화면을 다시 그릴 때까지 기다린다. */
async function update(page: Page, id: string): Promise<void> {
  await page.evaluate(async id => {
    const store = "/src/features/missions/store.ts";
    const { useMissionStore } = await import(store);
    const before = useMissionStore.getState().missions[id]?.updated_at;
    await window.__mockDaemon!.addMessage(id, { text: "진행 상황" });
    while (useMissionStore.getState().missions[id]?.updated_at === before) await new Promise(done => setTimeout(done, 20));
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  }, id);
}

test("작업이 갱신돼도 방은 제자리에 있고, 갱신을 누르면 다시 정렬한다", async ({ page }) => {
  const kept = await openFleet(page, 7);
  const last = kept[6];
  await update(page, last);
  await expect(refresh(page)).toHaveAttribute("data-reorder", "true");
  expect(await order(page)).toEqual(kept);

  // 작업 화면에 다녀와도 같은 자리다.
  await rooms(page).first().click();
  await page.locator(".fleet-inspector").getByRole("button", { name: "팀 관제" }).click();
  await expect(page.getByTestId("mission-page")).toBeVisible();
  await page.getByTestId("mission-fleet-button").click();
  await expect(rooms(page)).toHaveCount(7);
  expect(await order(page)).toEqual(kept);

  await refresh(page).click();
  await expect(rooms(page).first()).toHaveAttribute("data-space-id", last);
  await expect(refresh(page)).not.toHaveAttribute("data-reorder", "true");
});

// WebKit은 초점이 있는 검색창의 크기가 바뀌면 검색창이 보이게 페이지를 맨 위로 올린다. 표시가 버튼 너비를 바꾸면 안 된다.
test("순서가 달라졌다는 표시가 켜지고 꺼져도 내려 읽던 페이지가 맨 위로 올라가지 않는다", async ({ page }) => {
  const kept = await openFleet(page, 24);
  await expect(page.getByTestId("mission-list-search")).toBeFocused();
  const fleet = page.locator(".mission-fleet-page");
  const settled = () => fleet.evaluate(async el => {
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    return el.scrollTop;
  });
  const top = await fleet.evaluate(el => el.scrollTop = 150);
  expect(await settled()).toBe(top);
  await update(page, kept[23]);
  await expect(refresh(page)).toHaveAttribute("data-reorder", "true");
  expect(await settled()).toBe(top);
  // 갱신은 표시를 끈다. 누르는 동작이 페이지를 움직이지 않게 스크립트로 누른다.
  await refresh(page).evaluate((button: HTMLButtonElement) => button.click());
  await expect(refresh(page)).not.toHaveAttribute("data-reorder", "true");
  expect(await settled()).toBe(top);
});

test("방을 선택해 두고 다른 곳을 읽는 동안 새 작업이 생겨도 목록이 선택한 방으로 돌아가지 않는다", async ({ page }) => {
  await openFleet(page, 20);
  await rooms(page).first().click();
  await expect(page.locator(".fleet-inspector")).toBeVisible();
  await page.locator(".fleet-spaces").hover();
  await page.mouse.wheel(0, 600);
  await expect.poll(() => scrollTop(page)).toBeGreaterThan(300);
  const top = await scrollTop(page);
  await page.evaluate(async () => {
    const id = await window.__mockDaemon!.seedMission({ title: "새 방", agents: 1 });
    await window.__mockDaemon!.addMessage(id, { text: "시작" });
  });
  await expect(rooms(page)).toHaveCount(21);
  await expect(rooms(page).first()).toContainText("새 방");
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await scrollTop(page)).toBe(top);
});

// 선택한 작업이 바뀌면 실행 현황을 다시 읽는 동안 상세 패널이 잠깐 접힌다. 그때 읽던 위치가 맨 위로 돌아가곤 했다.
test("작업 상세를 내려 읽는 중에 그 작업에 소식이 와도 읽던 위치가 맨 위로 돌아가지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 640 });
  await prepare(page);
  await page.evaluate(async () => {
    window.__mockDaemon!.reset();
    for (let i = 1; i <= 6; i++) await window.__mockDaemon!.seedMission({ title: `방 ${i}`, agents: 4 });
  });
  await page.getByTestId("mission-fleet-button").click();
  await rooms(page).first().click();
  const panel = page.locator(".fleet-inspector");
  await expect(panel.locator(".fleet-agent-run")).toHaveCount(4);
  const top = await panel.evaluate(el => el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2));
  expect(top).toBeGreaterThan(50);
  const id = (await rooms(page).first().getAttribute("data-space-id"))!;
  await page.evaluate(id => window.__mockDaemon!.addAgents(id, 1), id);
  await expect(panel.locator(".fleet-agent-run")).toHaveCount(5);
  expect(await panel.evaluate(el => el.scrollTop)).toBe(top);
  // 목록 갱신이 1초쯤 뒤에 따라와 실행 현황을 한 번 더 읽는다.
  await page.waitForTimeout(1500);
  expect(await panel.evaluate(el => el.scrollTop)).toBe(top);
});

for (const mode of ["방을 선택해 둔 채", "위쪽을 읽으려고 스크롤해 둔 채"]) {
  test(`${mode} 다른 방들이 갱신돼도 목록이 저절로 스크롤되지 않는다`, async ({ page }) => {
    const kept = await openFleet(page, 24);
    if (mode === "방을 선택해 둔 채") {
      await rooms(page).first().click();
      await expect(page.locator(".fleet-inspector")).toBeVisible();
    } else {
      await page.locator(".fleet-spaces").hover();
      await page.mouse.wheel(0, 400);
      await expect.poll(() => scrollTop(page)).toBeGreaterThan(100);
    }
    const top = await scrollTop(page);
    for (const id of kept.slice(-4)) await update(page, id);
    await expect(refresh(page)).toHaveAttribute("data-reorder", "true");
    expect(await order(page)).toEqual(kept);
    expect(await scrollTop(page)).toBe(top);
  });
}
