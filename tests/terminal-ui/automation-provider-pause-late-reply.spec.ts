import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

// 전체 자동 실행 일시정지의 응답이 오기 전에 자동 입력 화면을 닫거나 옮겨도, 데몬이 받아들인
// 일시정지는 상단 막대에 남아야 한다. 규칙이 없으면 배경 조회가 돌지 않아 스스로 맞춰지지 않는다.
for (const leave of ["터미널로", "설정 화면으로"] as const) {
  test(`일시정지 응답 전에 ${leave} 떠나도 상단 막대가 일시정지를 보인다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
    await page.evaluate(() => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const read = client.automationProviders.bind(client);
      const w = window as unknown as { releasePause?: () => void };
      client.automationProviders = async request => {
        const report = await read(request);
        if (request.action === "pause") await new Promise<void>(resolve => { w.releasePause = resolve; });
        return report;
      };
    });
    await page.locator(".automation-button").press("Enter");
    const pause = page.getByRole("region", { name: "제공자 상태와 요청 기록" })
      .getByRole("button", { name: "전체 자동 실행 일시정지" });
    await expect(pause).toHaveAttribute("aria-disabled", "false");
    await pause.press("Enter");
    await expect.poll(() => page.evaluate(() => typeof (window as { releasePause?: unknown }).releasePause)).toBe("function");
    if (leave === "터미널로") await page.getByRole("button", { name: /터미널로/ }).press("Enter");
    else await page.evaluate(async () => (await import("/src/store/workbenchStore.ts")).useWorkbenchStore.getState().setPage("settings"));
    await expect(page.locator("main.automation-page")).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { releasePause: () => void }).releasePause());
    await expect(page.locator(".automation-global-toggle")).toHaveAttribute("aria-label", "전체 자동 실행 재개");
    await expect(page.locator(".automation-global-badge")).toHaveText("전체 실행 일시정지 중");
  });
}

const MISSED = "전체 자동 실행 일시정지 · 제공자 상태가 그사이에 바뀌어 이 요청이 적용되지 않았습니다. "
  + "제공자 상태를 새로고침한 뒤 다시 시도하세요.";
const STATUS = "상태를 확인할 수 없습니다. 제공자 상태를 새로고침한 뒤 다시 시도하세요.";

// 일시정지 하나를 붙잡은 채 자동 입력 화면을 닫는다. 돌려준 함수를 부르면 그 일시정지가
// provider_conflict로 거절된다. window.failReads를 켜 두면 그동안 상태 조회도 실패한다.
async function pauseThenClose(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const read = client.automationProviders.bind(client);
    const w = window as unknown as { refusePause?: () => void; failReads?: boolean };
    let refuse = true;
    client.automationProviders = async request => {
      if (request.action === "read" && w.failReads) throw new Error("provider status offline");
      if (request.action !== "pause" || !refuse) return read(request);
      refuse = false;
      await new Promise<void>(resolve => { w.refusePause = resolve; });
      throw new RpcClientError("REQUEST_CONFLICT", "refresh provider status", false, { reason_code: "provider_conflict" });
    };
  });
  const pause = page.getByRole("region", { name: "제공자 상태와 요청 기록" })
    .getByRole("button", { name: "전체 자동 실행 일시정지" });
  await page.locator(".automation-button").press("Enter");
  await expect(pause).toHaveAttribute("aria-disabled", "false");
  await pause.press("Enter");
  await expect.poll(() => page.evaluate(() => typeof (window as { refusePause?: unknown }).refusePause)).toBe("function");
  await page.getByRole("button", { name: /터미널로/ }).press("Enter");
  await expect(page.locator("main.automation-page")).toHaveCount(0);
  return () => page.evaluate(() => (window as unknown as { refusePause: () => void }).refusePause());
}

// 화면을 닫은 뒤 일시정지가 거절되면 알릴 곳이 없다. 다시 열기 전에 거절되든 다시 연 직후에
// 거절되든 열린 패널이 실패를 알리고, 새로 일시정지를 누르면 그 안내를 지운다.
for (const refused of ["다시 열기 전", "다시 연 직후"] as const) test(`화면을 닫은 뒤 ${refused} 일시정지가 거절되면 열린 패널이 실패를 알린다`, async ({ page }) => {
  const refuse = await pauseThenClose(page);
  const panel = page.getByRole("region", { name: "제공자 상태와 요청 기록" });
  const pause = panel.getByRole("button", { name: "전체 자동 실행 일시정지" });
  if (refused === "다시 열기 전") await refuse();
  await page.locator(".automation-button").press("Enter");
  if (refused === "다시 연 직후") {
    await expect(pause).toHaveAttribute("aria-disabled", "false");
    await refuse();
  }
  const notice = panel.getByRole("alert");
  await expect(notice).toHaveText(MISSED);
  // 화면을 연 채 실패했을 때처럼 새로고침 단추가 이 안내를 설명으로 가리킨다.
  const refresh = panel.getByRole("button", { name: "제공자 상태 새로고침" });
  await expect(refresh).toHaveAccessibleDescription(MISSED);
  await expect(page.locator(".automation-global-toggle")).toHaveAttribute("aria-label", "전체 자동 실행 일시정지");
  await expect(pause).toHaveAttribute("aria-disabled", "false");
  await pause.press("Enter");
  await expect(notice).toHaveCount(0);
  await expect(refresh).toHaveAccessibleDescription("");
  await expect(panel.getByRole("button", { name: "전체 자동 실행 재개" })).toBeVisible();
  // 한 번 알린 실패는 다음에 열 때 다시 나오지 않는다.
  await page.getByRole("button", { name: /터미널로/ }).press("Enter");
  await page.locator(".automation-button").press("Enter");
  await expect(panel.getByRole("button", { name: "전체 자동 실행 재개" })).toHaveAttribute("aria-disabled", "false");
  await expect(notice).toHaveCount(0);
});

// 늦은 거절 안내는 일시정지·재개를 시작할 때만 지워지므로, 그 안내가 남은 채 상태 조회가 실패하면
// 두 안내가 함께 뜬다. 화면 오류가 있는 동안 일시정지는 잠기므로 화면 오류가 먼저 사라진다.
test("두 실패 안내가 함께 뜨면 새로고침 단추가 둘 다 설명으로 가리키고 사라진 안내는 참조에서 뺀다", async ({ page }) => {
  const refuse = await pauseThenClose(page);
  await refuse();
  const failReads = (on: boolean) => page.evaluate(value => { (window as unknown as { failReads: boolean }).failReads = value; }, on);
  await failReads(true);
  await page.locator(".automation-button").press("Enter");
  const panel = page.getByRole("region", { name: "제공자 상태와 요청 기록" });
  const status = panel.locator("#provider-status-error");
  const missed = panel.locator("#provider-missed-error");
  const refresh = panel.getByRole("button", { name: "제공자 상태 새로고침" });
  const pause = panel.getByRole("button", { name: "전체 자동 실행 일시정지" });
  await expect(status).toHaveText(STATUS);
  await expect(missed).toHaveText(MISSED);
  await expect(panel.getByRole("alert")).toHaveCount(2);
  await expect(refresh).toHaveAttribute("aria-describedby", "provider-status-error provider-missed-error");
  await expect(refresh).toHaveAccessibleDescription(`${STATUS} ${MISSED}`);
  await expect(pause).toHaveAttribute("aria-disabled", "true");
  // 조회가 회복되면 화면 오류만 사라지고 참조에서도 빠진다.
  await failReads(false);
  await expect(refresh).toHaveAttribute("aria-disabled", "false");
  await refresh.press("Enter");
  await expect(status).toHaveCount(0);
  await expect(missed).toHaveText(MISSED);
  await expect(refresh).toHaveAttribute("aria-describedby", "provider-missed-error");
  await expect(refresh).toHaveAccessibleDescription(MISSED);
  // 새 일시정지를 시작하면 남은 안내도 사라지고 설명 연결이 없어진다.
  await expect(pause).toHaveAttribute("aria-disabled", "false");
  await pause.press("Enter");
  await expect(missed).toHaveCount(0);
  await expect(refresh).not.toHaveAttribute("aria-describedby");
  await expect(refresh).toHaveAccessibleDescription("");
  await expect(panel.getByRole("button", { name: "전체 자동 실행 재개" })).toBeVisible();
});
