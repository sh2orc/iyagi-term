import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

// 작성 폼의 규칙을 버전 관리로 가져온 뒤 데몬 응답이 비어 올 때: 초안은 폼과 패널에 남고 같은 조작으로 다시 시도할 수 있어야 한다.
async function composeRule(page: Page, reply: null | Record<string, never>) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async reply => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "original", api_key: "never-copy-the-key" });
    const original = client.automationVersions.bind(client);
    client.automationVersions = async request => {
      if (request.action === "save") document.body.dataset.saves = String(Number(document.body.dataset.saves ?? 0) + 1);
      // 요청은 데몬에 닿지 않고 응답만 비어 온다.
      return document.body.dataset.emptyVersions === request.action ? reply as never : original(request);
    };
  }, reply);
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").press("Enter");
  await page.locator("#automation-goal").fill("폼에서 쓴 목표");
  return page.locator(".automation-versions");
}

const emptyReplies = (page: Page, action: string) => page.evaluate(action => { document.body.dataset.emptyVersions = action; }, action);
const importRule = (page: Page) => page.getByRole("button", { name: "작성한 규칙을 버전 관리로 가져오기" }).press("Enter");

for (const [name, reply] of [["null", null], ["빈 객체", {}]] as const) {
  test(`버전 초안 저장에 빈 응답(${name})이 와도 작성 폼과 패널의 초안을 지우지 않고 다시 저장할 수 있다`, async ({ page }) => {
    const panel = await composeRule(page, reply);
    await importRule(page);
    const goal = panel.getByLabel("목표 프롬프트");
    await expect(goal).toHaveValue("폼에서 쓴 목표");
    await emptyReplies(page, "save");
    await panel.getByRole("button", { name: "버전 초안 저장" }).press("Enter");
    await expect(panel.getByRole("alert")).toContainText("요청 결과를 확인할 수 없습니다");
    await expect(goal).toHaveValue("폼에서 쓴 목표");
    await expect(page.locator("#automation-goal")).toHaveValue("폼에서 쓴 목표");

    await emptyReplies(page, "");
    await panel.getByRole("button", { name: "버전 초안 저장" }).press("Enter");
    await expect(panel.getByRole("status")).toContainText("검증 대기");
    await expect(goal).toHaveValue("폼에서 쓴 목표");
    await expect(page.locator("body")).toHaveAttribute("data-saves", "2");
  });

  test(`버전 조회에 빈 응답(${name})이 와도 화면과 작성 폼을 지키고, 다시 조회하면 가져온 초안을 복구한다`, async ({ page }) => {
    const panel = await composeRule(page, reply);
    await emptyReplies(page, "read");
    await importRule(page);
    await expect(panel.getByRole("alert")).toContainText("버전을 열 수 없습니다");
    await expect(page.locator("#automation-goal")).toHaveValue("폼에서 쓴 목표");

    await emptyReplies(page, "");
    await panel.getByRole("button", { name: "버전 다시 조회" }).press("Enter");
    await expect(panel.getByLabel("목표 프롬프트")).toHaveValue("폼에서 쓴 목표");
    await expect(panel.getByRole("status")).toContainText("가져왔습니다");
  });
}
