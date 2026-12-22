import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("대기열 서랍 맨 위에서 관리 실행 현황을 보고, 대기 작업의 우선순위를 바꿔도 초점이 같은 칸에 남는다", async ({ page }) => {
  await page.setViewportSize({ width: 610, height: 720 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as import("../../src/features/daemon/mockClient").MockDaemonClient;
    client.admitTick = () => {};
    for (const name of ["alpha", "beta"]) {
      await client.workloadLaunch({
        request_id: crypto.randomUUID(), profile_id: name, cwd: "/tmp", program: name,
        argv: [], env_overrides: {}, mode: "managed", executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
        policy: { reservation_bytes: "0", cpu_slots: 1, enforcement: "observe",
          memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
      });
    }
    // 실제 데몬은 대기열을 우선순위 순으로 알린다 — 바꾼 행이 자리를 옮긴다.
    const ordered = client as unknown as { queueEntries(): { priority: number }[] };
    const entries = ordered.queueEntries.bind(client);
    ordered.queueEntries = () => entries().sort((a, b) => a.priority - b.priority);
  });
  await page.locator(".strip-managed").click();
  const drawer = page.locator(".queue-drawer");
  const overview = drawer.locator(".job-overview");
  // 셸 터미널은 세지 않는다 — 대기 중인 관리 실행 둘뿐이다.
  await expect(overview.locator(".job-overview-counts")).toHaveText(/실행 중 0.*대기 중 2.*종료 0\/2/);
  await expect(overview.locator("progress")).toHaveAttribute("max", "2");

  const rows = drawer.locator(".queue-list .queue-entry");
  await expect(rows).toHaveCount(2);
  // 첫 행을 낮추면 그 행이 아래로 옮겨진다(React가 초점 있는 노드를 옮기는 방향).
  const moved = await rows.first().locator(".queue-title").textContent();
  const priority = rows.first().getByRole("combobox");
  await expect(priority).toHaveAccessibleName(/우선순위/);
  await priority.focus();
  await priority.selectOption("2");
  await expect(rows.last().locator(".queue-title")).toHaveText(moved!);
  await expect(rows.last().locator(".queue-priority")).toHaveText("낮음");
  await expect(rows.last().getByRole("combobox")).toHaveValue("2");
  await expect(rows.last().getByRole("combobox")).toBeFocused();

  for (const language of ["ko", "en"] as const) {
    await page.evaluate(async language => {
      const path = "/src/i18n/index.ts";
      (await import(path)).useI18nStore.setState({ language });
    }, language);
    expect(await drawer.evaluate(el => el.scrollWidth - el.clientWidth), language).toBeLessThanOrEqual(1);
    for (const control of [overview.getByRole("button"), ...await rows.getByRole("combobox").all()]) {
      await expect(control).toBeInViewport({ ratio: 1 });
    }
  }

  // 새 실행은 같은 자리에서 시작한다(설정 → 실행 화면).
  await overview.getByRole("button").click();
  await expect(page.locator("form.managed-run")).toBeVisible();
});
