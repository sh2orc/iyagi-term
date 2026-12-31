import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

// 배포 변경 확인은 연 단추 옆에 뜨고 취소가 초점을 받는다. 확인을 연 Enter를 누르고 있으면 그 반복이 취소를 누르고,
// 초점이 돌아온 단추가 확인을 다시 열어, 손을 뗄 때까지 열림과 닫힘을 되풀이했다.
test("배포 롤백 단추에서 Enter를 누르고 있어도 확인이 열렸다 닫히기를 되풀이하지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  await expect(page.locator('.pane-body[data-phase="live"]').last()).toBeVisible();
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "original", api_key: "never-copy-the-key" });
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-versions");
  await panel.locator("summary").press("Enter");
  await expect(panel.getByLabel("제공자 모델")).toHaveValue("original");
  const approve = async () => {
    await panel.getByRole("button", { name: "초안 검증" }).press("Enter");
    await panel.getByRole("button", { name: "변경사항 비교" }).press("Enter");
    await panel.getByRole("checkbox", { name: /변경사항과 터미널/ }).press("Space");
    await panel.getByRole("button", { name: "설정 승인" }).press("Enter");
    await expect(panel.getByRole("status")).toContainText("승인 완료");
  };
  // 첫 버전을 게시하고, 둘째 버전을 터미널 하나에만 내보내 관찰 중인 단계적 배포를 만든다.
  await panel.getByLabel("버전 규칙 이름").fill("단계 검토");
  await panel.getByLabel("목표 프롬프트").fill("첫 번째 설정");
  await panel.getByRole("button", { name: "버전 초안 저장" }).press("Enter");
  await approve();
  await panel.getByRole("checkbox", { name: "이 버전을 규칙에 적용합니다" }).check();
  await panel.getByRole("button", { name: "승인한 버전 게시" }).press("Enter");
  await expect(panel.getByRole("status")).toContainText("게시 완료");
  await panel.getByLabel("제공자 모델").fill("pilot");
  await panel.getByRole("button", { name: "버전 초안 저장" }).press("Enter");
  await approve();
  await panel.getByRole("checkbox", { name: "소량 대상부터 배포" }).press("Space");
  const plan = panel.getByRole("group", { name: "소량 배포 설정" });
  await plan.getByRole("checkbox").first().press("Space");
  await plan.getByLabel("최소 관찰 시간(초)").fill("3600");
  await plan.getByRole("checkbox").last().press("Space");
  await plan.getByRole("button", { name: "소량 배포 시작" }).press("Enter");
  const rollout = panel.getByRole("region", { name: "단계적 배포" });
  await expect(rollout).toContainText("관찰 중");

  const revert = rollout.getByRole("button", { name: "v1 즉시 롤백" });
  const confirm = rollout.getByRole("group", { name: "배포 변경 확인" });
  // 이미 눌린 키를 다시 누르면 반복 입력이 된다. 첫 누름과 반복마다 같은 상태인지 본다.
  const hold = async (seen: () => Promise<unknown>) => {
    for (let press = 0; press < 4; press++) {
      await page.keyboard.down("Enter");
      await page.waitForTimeout(100);
      await seen();
    }
    await page.keyboard.up("Enter");
  };
  await revert.focus();
  // 확인을 연 Enter는 초점을 받은 취소를 누르지 않는다.
  await hold(() => expect(confirm.getByRole("button", { name: "취소" })).toBeFocused());
  // 취소를 누른 Enter는 초점이 돌아온 단추로 확인을 다시 열지 않는다.
  await hold(async () => {
    await expect(confirm).toHaveCount(0);
    await expect(revert).toBeFocused();
  });
  await expect(rollout).toContainText("관찰 중");
  // 새로 누른 Enter는 그대로 받는다: 확인을 열고, 확정 단추에서 롤백한다.
  await page.keyboard.press("Enter");
  await confirm.getByRole("button", { name: "즉시 롤백 확인" }).press("Enter");
  await expect(rollout).toContainText("이전 버전 복구 완료");
});
