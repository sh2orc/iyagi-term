import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

const routes = [
  { page: ".settings-page", trigger: '.top-actions button[aria-label="설정"]', module: "/src/app/SettingsPage.tsx" },
  { page: ".automation-page", trigger: ".automation-button", module: "/src/features/automation/AutomationPagePlainTab.tsx" },
];

for (const route of routes) {
  test(`${route.page} 코드는 처음 누를 때 한 번만 요청하고 클릭 전에는 화면을 전환하지 않는다`, async ({ page }) => {
    const requests: string[] = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (routes.some(entry => entry.module === path)) requests.push(path);
    });
    await prepare(page);
    const button = page.locator(route.trigger);
    const target = page.locator(route.page);
    await button.hover();
    expect(requests).toEqual([]);
    await page.mouse.down();
    await expect.poll(() => requests, { timeout: 2000 }).toEqual([route.module]);
    await expect(target).toHaveCount(0);

    // 단추 밖에서 놓으면 준비한 코드만 남고 화면은 그대로다.
    await page.mouse.move(10, 200);
    await page.mouse.up();
    await expect(button).toBeVisible();
    await expect(target).toHaveCount(0);
    // 위에서 요청한 모듈이 준비된 상태를 시간 지연 없이 만든다.
    const loading = await page.evaluateHandle(async path => {
      await import(path);
      const seen: string[] = [];
      const observer = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (node instanceof HTMLElement && node.matches('[role="status"]')) seen.push(node.textContent ?? "");
        }
      });
      observer.observe(document.getElementById("root")!, { childList: true, subtree: true });
      return { seen, observer };
    }, route.module);
    // WebKit은 앱의 요청이 끝나기 전에 부른 위 import를 따로 요청하기도 한다. 클릭이 더하지 않으면 된다.
    const prepared = [...requests];
    await button.click();
    await expect(target).toBeVisible();
    expect(await loading.evaluate(({ seen, observer }) => {
      observer.disconnect();
      return seen;
    })).not.toContain("불러오는 중…");
    expect(requests).toEqual(prepared);
  });
}

test("Space를 누른 동안 시작한 요청이 늦어져도 키를 놓으면 같은 요청을 기다린다", async ({ page }) => {
  const route = routes[0];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  await page.route(url => url.pathname === route.module, async request => {
    requests++;
    await pending;
    await request.continue();
  });
  await prepare(page);
  await page.locator(route.trigger).focus();
  await page.keyboard.down("Space");
  try {
    await expect.poll(() => requests).toBe(1);
    await expect(page.locator(route.page)).toHaveCount(0);
    await page.keyboard.up("Space");
    await expect(page.getByRole("status").filter({ hasText: "불러오는 중…" })).toBeVisible();
  } finally {
    release();
  }
  await expect(page.locator(route.page)).toBeVisible();
  expect(requests).toBe(1);
});

test("목록에서 AI 작업을 열면 화면 코드와 상태 조회를 기다리는 동안 로딩 안내가 한 자리에 유지된다", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await prepare(page);
  const resume = await page.evaluateHandle(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.stageForAcceptance(await daemon.seedMission({ title: "조회 테스트" }));
    const read = daemon.client.missionSnapshot.bind(daemon.client);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    daemon.client.missionSnapshot = async params => { await pending; return read(params); };
    return release;
  });
  let releasePage!: () => void;
  const pendingPage = new Promise<void>(resolve => { releasePage = resolve; });
  await page.route("**/src/features/missions/MissionPage.tsx*", async route => {
    await pendingPage;
    await route.continue();
  });
  const loading = page.getByRole("tabpanel").getByRole("status").filter({ hasText: /불러오는 중|가져오는 중/ });
  const position = () => loading.evaluate(el => {
    const text = document.createRange();
    text.selectNodeContents(el);
    const { x, y, width, height } = text.getBoundingClientRect();
    return [x + width / 2, y + height / 2];
  });
  try {
    await page.getByTestId("mission-list-button").click();
    await page.locator(".mission-list-open").first().click();
    await expect(loading).toHaveCount(1);
    const initial = await position();
    releasePage();
    await expect(page.getByTestId("mission-page")).toBeVisible();
    await expect(loading).toHaveCount(1);
    expect(await position()).toEqual(initial);
  } finally {
    releasePage();
    await resume.evaluate(release => release());
  }
  await expect(page.getByTestId("toggle-detail")).toBeVisible();
  await expect(loading).toHaveCount(0);
});

for (const width of [1200, 320]) {
  test(`자동화에서 빈 규칙 목록이 먼저 도착해도 예약 로딩 안내가 밀리지 않는다 (${width}px)`, async ({ page }) => {
    // 워크벤치가 열릴 때 시작한 두 조회를 화면 전환 뒤까지 보류한다.
    await page.addInitScript(() => {
      const wait = (event: string) => new Promise<void>(resolve =>
        window.addEventListener(event, () => resolve(), { once: true }));
      const rules = wait("release-rules");
      const schedules = wait("release-schedules");
      Object.defineProperty(window, "__mockDaemon", {
        configurable: true,
        set(daemon: NonNullable<typeof window.__mockDaemon>) {
          Object.defineProperty(window, "__mockDaemon", { value: daemon, configurable: true, writable: true });
          const { client } = daemon;
          const list = client.automationList.bind(client);
          const scheduled = client.scheduleListPage!.bind(client);
          client.automationList = async () => { await rules; return list(); };
          client.scheduleListPage = async params => { await schedules; return scheduled(params); };
        },
      });
    });
    await prepare(page);
    await page.locator(".automation-button").click();
    await page.setViewportSize({ width, height: 800 });
    const status = page.locator(".automation-side").getByRole("status");
    const rules = status.filter({ hasText: "규칙 목록을 불러오는 중" });
    const schedules = status.filter({ hasText: "예약 목록을 불러오는 중" });
    await expect(rules).toHaveCount(1);
    await expect(schedules).toHaveCount(1);
    const top = () => schedules.evaluate(el => el.getBoundingClientRect().top);
    const before = await top();
    await page.evaluate(() => window.dispatchEvent(new Event("release-rules")));
    await expect(page.getByText("아직 규칙이 없습니다.", { exact: true })).toBeVisible();
    await expect(rules).toHaveCount(0);
    await expect(schedules).toHaveCount(1);
    // 자리 표시 높이는 macOS 글꼴 기준이라 다른 글꼴에서는 몇 픽셀 다르다. 막으려는 것은 목록 높이(149px)만큼의 이동이다.
    expect(Math.abs(await top() - before)).toBeLessThanOrEqual(process.platform === "darwin" ? 1 : 8);
    await page.evaluate(() => window.dispatchEvent(new Event("release-schedules")));
    const emptySchedules = status.filter({ hasText: "대기 중인 예약이 없습니다." });
    await expect(emptySchedules).toBeVisible();
    await expect(emptySchedules).toHaveCount(1);
    await expect(schedules).toHaveCount(0);
  });
}

test("설정에서 호환성 조회가 끝나도 기본 표와 상세 보기 버튼이 이동하지 않는다", async ({ page }) => {
  await prepare(page);
  await page.locator('.top-actions button[aria-label="설정"]').click();
  await expect(page.locator(".settings-nav")).toBeVisible();
  const resume = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const snapshot = client.systemSnapshot.bind(client);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    client.systemSnapshot = async () => { await pending; return snapshot(); };
    return release;
  });
  await page.locator(".settings-nav").getByText("호환성", { exact: true }).click();
  const panel = page.locator(".settings-panel:visible");
  const loading = panel.getByRole("status").filter({ hasText: "현재 환경의 지원 정보를 불러오는 중" });
  const rows = panel.locator("tbody tr");
  const positions = () => panel.locator(".compat-column-tools button[aria-expanded], table")
    .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
  await expect(loading).toHaveCount(1);
  await expect(rows).toHaveCount(3);
  const before = await positions();
  expect(before).toHaveLength(2);
  await resume.evaluate(release => release());
  await expect(rows).toHaveCount(4);
  await expect(loading).toHaveCount(0);
  expect(await positions()).toEqual(before);
});
