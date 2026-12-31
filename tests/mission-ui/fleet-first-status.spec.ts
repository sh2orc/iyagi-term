import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

// 도구가 여러 줄로 접히고 방 그림이 커서, 작은 화면에서는 스크롤하기 전에 어떤 작업의 상태도 보이지 않았다.
for (const hasTouch of [false, true]) test.describe(hasTouch ? "터치" : "마우스", () => {
  test.use({ hasTouch });
  // 740px 이하의 영어 화면은 머리줄이 세 줄로 접혀 한국어보다 먼저 잘렸다.
  // spare는 글꼴이 조금 달라도 상태가 잘리지 않도록 아래에 남겨 둘 최소 높이다.
  for (const { language, spare, ...size } of [
    { width: 320, height: 568, language: "ko", spare: 12 }, { width: 320, height: 568, language: "en", spare: 12 },
    { width: 844, height: 390, language: "ko", spare: 12 },
    { width: 740, height: 360, language: "ko", spare: 12 }, { width: 740, height: 360, language: "en", spare: 12 },
  ] as const) {
    test(`${size.width}×${size.height} ${language} 통합 관제는 스크롤 없이 첫 작업의 이름과 상태를 보인다`, async ({ page }) => {
      await prepare(page);
      await page.evaluate(async language => {
        const i18n = "/src/i18n/index.ts";
        (await import(i18n)).useI18nStore.setState({ language });
        const daemon = window.__mockDaemon!;
        daemon.reset();
        for (let i = 1; i <= 5; i++) await daemon.seedMission({ title: `${i}번 작업은 좁은 화면에서 두 줄로 바뀔 만큼 긴 이름을 쓴다`, agents: 2 });
        // 실제 데몬은 진행률을 함께 알려 주며, 그때 관제는 관리용 카드와 필터를 접어 둔다.
        const { items } = await daemon.client.missionList({ archived: false, cursor: null, limit: 50 });
        // 구역마다 방이 하나면 구역이 반 폭이 되어, 긴 경로가 머리말을 가장 높게 만든다.
        const rows = items.map((m, i) => ({ ...m, repository_id: `repo-${i}`, repository_path: `/work/projects/payment-service-redesign-${i}` }));
        daemon.client.missionList = async query => ({ items: query.archived ? [] : rows, next_cursor: null });
        daemon.client.missionProgress = async () => ({ items: items.map(m => ({
          mission_id: m.id, revision: m.revision, total: 4, done: 1, running: 1, blocked: 0, automatic_wait: 0, awaiting_input: 0,
          current_task: null, running_binding_ids: [], finalizing: 0, finalizing_since: null, repair_cycle: 0, repair_pending: false,
        })) });
      }, language);
      await page.getByTestId("mission-fleet-button").click();
      const rooms = page.locator("[data-space-id]");
      await expect(rooms).toHaveCount(5);
      // 데스크톱 크기에서 준비한 뒤 줄인다. 600px 이하에서 열린 화면이 없으면 모바일 홈이 열린다.
      await page.setViewportSize(size);
      await expect(rooms.first().locator(".fleet-room-summary > strong")).toBeInViewport({ ratio: 0.95 });
      const status = rooms.first().locator(".fleet-room-status b");
      await expect(status).toBeInViewport({ ratio: 0.95 });
      expect(await status.evaluate(el => Math.min(...[".mission-fleet-page", ".fleet-spaces"]
        .map(name => el.closest(name)!.getBoundingClientRect().bottom)) - el.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(spare);
      expect(await page.locator(".mission-fleet-page, .fleet-spaces").evaluateAll(all => all.map(el => el.scrollTop))).toEqual([0, 0]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(size.width);
      // 숨긴 이름표가 문서를 늘리면 초점 이동 때 앱 전체가 위로 밀린 채 돌아오지 않는다.
      const extra = () => page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
      expect(await extra()).toBe(0);

      // 한 줄로 줄인 도구는 옆으로 밀려 있어도 키보드로 닿으면 보인다.
      const arrange = page.locator(".fleet-camera").getByRole("button", { name: language === "ko" ? "방 배치" : "Arrange rooms", exact: true });
      await arrange.focus();
      await expect(arrange).toBeInViewport({ ratio: 0.95 });
      // 축소하면 방의 설명도 화면 낭독기용으로만 남는다.
      await page.locator(".fleet-camera").getByRole("button", { name: language === "ko" ? "축소" : "Zoom out", exact: true }).click();
      await expect(page.locator(".fleet-spaces")).toHaveAttribute("data-compact", "true");
      expect(await extra()).toBe(0);
    });
  }
});
