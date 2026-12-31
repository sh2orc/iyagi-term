import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 데스크톱 앱의 웹뷰(WKWebView)는 beforeunload를 보내지 않는다 — 호스트가 이탈 확인 패널을 내놓지 않으면 WebKit이 이벤트를
// 건너뛰고 pagehide만 보낸다. 그래서 저장하지 않는 AI 초안(비밀처럼 보이는 낱말)은 앱이 스스로 문서를 다시 여는
// 프로젝트 창이 떠나기 전에 알린다. 브라우저에서도 그 창이 알린 뒤 앱이 스스로 다시 로드할 때는 이탈 확인을 겹쳐
// 띄우지 않는다: 앱은 전환을 기록한 뒤 다시 로드하므로, 거기서 취소하면 선택만 바뀐 채 화면이 남았다.
const REFUSED = "토큰 갱신 흐름을 검토하고 테스트를 고친다";
const SAFE = "기본 테스트를 돌리고 실패를 고친다";
const NOTICE = "이 초안은 사라집니다";

async function writeGoal(page: Page, goal: string) {
  await page.locator(".automation-button").click();
  const intro = page.locator(".automation-ai-intro button");
  const field = page.locator("#automation-goal");
  await expect(intro.or(field).first()).toBeVisible();
  if (await intro.isVisible()) await intro.click();
  await field.fill(goal);
  // 실제 키 입력이 있어야 브라우저가 이탈 확인을 띄운다.
  await field.press("End");
  await page.locator(".automation-return").click();
}

async function openProjects(page: Page) {
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "projects" });
  });
  await expect(page.locator(".projects")).toHaveAttribute("aria-busy", "false");
}

async function start(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
    base_url: "http://localhost:11434/v1", model: "local",
  }));
}

for (const host of ["브라우저", "beforeunload가 오지 않는 앱 웹뷰"]) {
  test(`저장하지 않는 AI 초안은 새 프로젝트를 열기 전에 프로젝트 창이 알리고 전환을 끝까지 마친다 (${host})`, async ({ page }) => {
    if (host !== "브라우저") {
      await page.addInitScript(() => window.addEventListener("beforeunload", event => event.stopImmediatePropagation(), true));
    }
    const prompts: string[] = [];
    page.on("dialog", async prompt => {
      prompts.push(prompt.type());
      await prompt.dismiss();
    });
    await start(page);
    await writeGoal(page, REFUSED);
    await openProjects(page);
    const projects = page.locator(".projects");
    const notice = projects.locator("#project-create-draft");
    // 이름이 그대로면 새 프로젝트를 열 수 없다.
    await expect(notice).toHaveCount(0);
    await projects.getByLabel("프로젝트 이름").fill("다른 프로젝트");
    await expect(notice).toContainText(NOTICE);
    const create = projects.getByText("새 프로젝트 열기");
    expect(await create.getAttribute("aria-describedby")).toContain("project-create-draft");

    await page.evaluate(() => { (window as unknown as { before?: boolean }).before = true; });
    await create.click();
    await expect(projects).toHaveCount(0);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    // 새 문서이고, 선택과 화면이 같은 프로젝트다.
    expect(await page.evaluate(() => (window as unknown as { before?: boolean }).before)).toBeUndefined();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("iyagi.project.active")!).id)).not.toBe("default");
    expect(prompts).toEqual([]);
    // 안전 규칙은 그대로다 — 목표는 저장소 어디에도 없다.
    expect(await page.evaluate(() => JSON.stringify([Object.entries(sessionStorage), Object.entries(localStorage)]))).not.toContain(REFUSED);
  });
}

test("현재 프로젝트를 복원하는 확인에서도 알리고, 저장되는 초안에는 알리지 않는다", async ({ page }) => {
  await start(page);
  await writeGoal(page, SAFE);
  await openProjects(page);
  const projects = page.locator(".projects");
  const confirm = projects.getByRole("group");
  await projects.getByLabel("프로젝트 이름").fill("다른 프로젝트");
  await expect(projects.getByText("새 프로젝트 열기")).toBeEnabled();
  await expect(projects).not.toContainText(NOTICE);
  await projects.locator('li[aria-current="true"]').getByText("복원").click();
  await expect(confirm).toBeVisible();
  await expect(confirm).not.toContainText(NOTICE);
  await confirm.getByRole("button", { name: "취소", exact: true }).click();
  await projects.getByRole("button", { name: "닫기", exact: true }).click();
  await expect(projects).toHaveCount(0);

  await writeGoal(page, REFUSED);
  await openProjects(page);
  await projects.locator('li[aria-current="true"]').getByText("복원").click();
  await expect(confirm.locator("#project-confirm")).toContainText(NOTICE);
  // 취소하면 떠나지 않고 초안도 그대로다.
  await confirm.getByRole("button", { name: "취소", exact: true }).click();
  await projects.getByRole("button", { name: "닫기", exact: true }).click();
  await page.locator(".automation-button").click();
  await expect(page.locator("#automation-goal")).toHaveValue(REFUSED);
});
