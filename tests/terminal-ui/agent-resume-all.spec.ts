import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 데몬이 다시 시작되면 pane마다 에이전트 대화가 한꺼번에 끝난다 — 예전에는 pane마다 "이어서 열기"를
 * 눌렀다. 끝난 대화가 둘 이상이면 오버레이에 "모두 이어서 열기(N)"가 붙어 한 번에 연다(앱을 다시 열 때와
 * 같은 시작 줄). 좁은 pane(최소 240px)에서도 버튼이 pane 밖으로 넘치거나 글자가 접히지 않는다.
 * 600px 이하 창은 휴대폰 화면이라, 가장 작은 데스크톱 창(640px)을 나누고 분할선으로 한쪽을 최소 폭까지 줄인다.
 */

const panePhases = (page: Page) =>
  page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).map((p) => p.phase).join(","))`);

test("끝난 에이전트 대화가 여럿이면 한 번에 이어서 열고, 좁은 pane에서도 버튼이 넘치지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 700 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
  await expect.poll(() => panePhases(page)).toBe("live,live");
  // 나누면 318px씩이다 — 분할선을 키보드로 옮겨 왼쪽 pane을 최소 폭(240px)으로 만든다.
  const divider = page.getByRole("separator", { name: /^좌우 분할선/ });
  for (let i = 0; i < 3; i++) await divider.press("Shift+ArrowLeft");
  await expect.poll(() => page.locator(".terminal-pane").first().evaluate((pane) => Math.round(pane.getBoundingClientRect().width))).toBe(240);

  // 데몬 재시작 뒤처럼 두 pane의 대화(Claude Code·Codex)가 끝나 이어서 열기를 기다린다.
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const panes = { ...m.useWorkbenchStore.getState().panes };
    Object.keys(panes).forEach((id, i) => {
      panes[id] = { ...panes[id], phase: "exited", agent: null, resume: {
        recordId: "rec-" + i, agent: i ? "codex" : "claude", agentSessionId: "0123456789abcde" + i,
        cwd: "/home", title: "대화 " + i, program: "/usr/bin/" + (i ? "codex" : "claude"),
      } };
    });
    m.useWorkbenchStore.setState({ panes });
  })`);
  const resumeAll = page.getByRole("button", { name: "모두 이어서 열기(2)" });
  await expect(resumeAll).toHaveCount(2);

  for (const pane of await page.locator(".terminal-pane").all()) {
    const box = (await pane.boundingBox())!;
    for (const button of await pane.locator(".pane-overlay-resume button").all()) {
      const rect = (await button.boundingBox())!;
      expect(rect.x).toBeGreaterThanOrEqual(box.x);
      expect(rect.x + rect.width).toBeLessThanOrEqual(box.x + box.width);
      // 줄을 바꾸지 않으면 버튼 글자가 세 줄로 접힌다(높이 56px) — 한 줄 버튼은 24px이다.
      expect(rect.height).toBeLessThan(32);
    }
  }

  await resumeAll.first().click();
  await expect.poll(() => panePhases(page), { timeout: 10_000 }).toBe("live,live");
  await expect(page.locator(".pane-overlay-resume")).toHaveCount(0);
});
