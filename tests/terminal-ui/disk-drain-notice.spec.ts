import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 디스크 여유 공간 급감 사전 안내: 여유가 하한(2 GiB)에 닿기 30분 전쯤, 같은 속도로 줄고 있을 때만
 * 토스트·알림 센터로 알린다. 공간이 돌아오면 알림은 저절로 걷는다. 여유가 넉넉하면 같은 속도라도 조용하다.
 */

const TITLE = "디스크 여유 공간이 빠르게 줄고 있습니다";
/** 표본 하나가 대신하는 시간 — 1초마다 오는 표본으로 10분 창을 몇 초 안에 지나간다. */
const STEP_SECONDS = 20;

interface ScriptedDisk {
  startGiB: number;
  /** 분당 줄어드는 양(GiB) */
  rateGiBPerMin: number;
  recovered: boolean;
}

type MockHostSample = {
  monotonic_ms: number;
  disks: Array<{ mount: string; free_bytes: { value: string } }>;
};

/** mock 데몬의 디스크 표본을 각본대로 바꾼다: 시작 여유에서 매 표본 일정한 속도로 줄어든다. */
async function scriptDisk(page: Page, startGiB: number, rateGiBPerMin: number): Promise<void> {
  await page.evaluate(({ startGiB, rateGiBPerMin, step }) => {
    (window as unknown as { __diskDrainScript: ScriptedDisk }).__diskDrainScript = { startGiB, rateGiBPerMin, recovered: false };
    const client = (window.__mockDaemon!.client as unknown as { nextHostSample(): MockHostSample });
    const original = client.nextHostSample.bind(client);
    let elapsed = 0;
    let first: number | null = null;
    client.nextHostSample = () => {
      const plan = (window as unknown as { __diskDrainScript: ScriptedDisk }).__diskDrainScript;
      const sample = original();
      elapsed += 1;
      first ??= sample.monotonic_ms;
      sample.monotonic_ms = first + elapsed * step * 1000;
      const GiB = 1024 ** 3;
      const free = plan.recovered ? 30 * GiB : (plan.startGiB - (plan.rateGiBPerMin * (elapsed - 1) * step) / 60) * GiB;
      // 마운트 이름을 바꿔 감시가 빈 기준에서 시작하게 한다 — 바꾸기 전의 표본과 잇지 않는다.
      const disk = sample.disks[0];
      sample.disks[0] = { ...disk, mount: "/disk-drain-spec", free_bytes: { ...disk.free_bytes, value: String(Math.round(free)) } };
      return sample;
    };
  }, { startGiB, rateGiBPerMin, step: STEP_SECONDS });
}

/** 앱이 쓰는 모듈 주소 — 개발 서버가 모듈에 시각을 붙여 다시 불러도 같은 인스턴스를 읽게 한다. */
const moduleUrl = (path: string): string =>
  `performance.getEntriesByType("resource").map((entry) => entry.name).find((name) => name.includes("${path}"))`;

/**
 * 토스트는 몇 초면 사라져 화면에서 놓치기 쉽다 — 스토어의 토스트 글 바뀜을 null 포함해 전부 남긴다.
 * 같은 순간의 같은 글이 두 번 적히는 일(스토어가 표본 처리 중 다시 알린다)은 한 번으로 센다.
 */
async function recordToasts(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    window.__toasts = [];
    return import(${moduleUrl("/src/store/workbenchStore.ts")}).then((m) =>
      m.useWorkbenchStore.subscribe((state, previous) => {
        if (state.toast !== previous.toast) window.__toasts.push(state.toast);
      }));
  })()`);
}

const toasts = (page: Page): Promise<string[]> => page.evaluate(() => {
  const raw = (window as unknown as { __toasts: Array<string | null> }).__toasts;
  return raw.filter((text, index) => text !== null && text !== raw[index - 1]);
});

/** 알림 센터에 남은 급감 알림의 [제목, 설명]. 패널을 열지 않아도 읽는다 — 알림이 없으면 벨 자체가 없다. */
const drainNotices = (page: Page): Promise<Array<[string, string | null]>> =>
  page.evaluate(`import(${moduleUrl("/src/features/notifications/notificationStore.ts")}).then((m) =>
    m.useNotificationStore.getState().items.filter((item) => item.notificationType === "disk_drain").map((item) => [item.title, item.detail]))`);

const rows = (page: Page) => page.locator(".notif-item").filter({ hasText: TITLE });

test("여유가 30분 안에 하한에 닿는 속도로 줄면 한 번 알리고, 공간이 돌아오면 걷는다", async ({ page }) => {
  await prepare(page);
  await recordToasts(page);
  // 10 GiB에서 분당 0.37 GiB: 하한까지 약 20분이라 6번째 표본부터 조건이 맞고, 1분을 더 확인한
  // 9번째 표본(160초)에 알린다 — 그때 0.987 GiB가 빠졌고 여유는 9 GiB다.
  await scriptDisk(page, 10, 0.37);

  await expect.poll(async () => (await toasts(page)).some(text => text.includes(TITLE)), { timeout: 20_000 }).toBe(true);
  const toast = page.getByRole("status").and(page.locator(".toast"));
  await expect(toast).toContainText(TITLE);
  await expect(toast).toHaveAttribute("aria-live", "polite");
  const live = page.getByRole("status").or(page.getByRole("alert")).filter({ hasText: TITLE });
  expect(await live.allTextContents()).toEqual([await toast.textContent()]);
  // 토스트만 봐도 얼마나 급한지 알 수 있다.
  expect((await toasts(page)).find(text => text.includes(TITLE))).toBe(`${TITLE} — 여유 9 GiB, 약 19분 뒤 2 GiB 하한`);
  await expect.poll(async () => (await drainNotices(page)).length, { timeout: 5_000 }).toBe(1);
  expect(await drainNotices(page)).toEqual([[
    TITLE,
    "최근 3분에 1010.3 MiB 줄었습니다. 여유 9 GiB — 이 속도면 약 19분 뒤 2 GiB 하한에 닿아 " +
      "터미널 기록 저장이 실패하거나 새 터미널이 시작되지 않을 수 있습니다. 디스크 공간을 확보하세요.",
  ]]);

  await page.locator(".notif-bell").click();
  await expect(rows(page)).toHaveCount(1);
  await rows(page).getByRole("button", { name: `${TITLE} 상세 내용` }).click();
  await expect(rows(page)).toContainText("디스크 공간을 확보하세요.");
  // 같은 급감이 이어져도 알림은 하나다.
  await page.waitForTimeout(4_000);
  expect((await toasts(page)).filter(text => text.includes(TITLE))).toHaveLength(1);
  await expect(rows(page)).toHaveCount(1);

  await page.evaluate(() => { (window as unknown as { __diskDrainScript: ScriptedDisk }).__diskDrainScript.recovered = true; });
  await expect(rows(page)).toHaveCount(0, { timeout: 5_000 });
  expect(await drainNotices(page)).toEqual([]);
});

test("여유가 넉넉하면 같은 속도로 줄어도 알리지 않는다", async ({ page }) => {
  test.setTimeout(60_000);
  await prepare(page);
  await recordToasts(page);
  // 40 GiB에서 같은 속도: 하한까지 100분 넘게 남았다.
  await scriptDisk(page, 40, 0.37);
  // 9분(표본 27개)치를 흘려 본다 — 알람이 나는 시점(160초)을 훨씬 지난다.
  await page.waitForTimeout(27_000);
  expect((await toasts(page)).some(text => text.includes(TITLE))).toBe(false);
  expect(await drainNotices(page)).toEqual([]);
  // 표본은 실제로 흘렀다 — 여유가 40 GiB에서 36 GiB대로 줄어 있다.
  await expect(page.locator(".strip-segment").filter({ hasText: "Disk" })).toContainText(/여유 3[5-9](\.\d)? GiB/);
});
