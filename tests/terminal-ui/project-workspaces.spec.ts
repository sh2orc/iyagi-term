import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

const manager = (page: Page) => page.getByRole("dialog", { name: "프로젝트 워크스페이스" });
async function projects(page: Page) {
  const mac = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(mac ? "Meta+k" : "Control+k");
  const search = page.getByRole("dialog", { name: "명령 팔레트" }).getByRole("combobox");
  await expect(search).toBeFocused();
  await search.fill("워크스페이스");
  await search.press("Enter");
  const dialog = manager(page);
  await expect(dialog.getByLabel("프로젝트 이름")).toBeFocused();
  await expect(dialog.getByText("현재 프로젝트 저장")).toBeEnabled();
  return dialog;
}
const layout = (page: Page) => page.evaluate(async () => {
  const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
  const state = useWorkbenchStore.getState();
  return { tabs: state.tabs.map(t => t.id), focused: state.focusedLeafId,
    panes: Object.values(state.panes).map(({ leafId, viewId, sessionId, cwd, environment }) =>
      ({ leafId, viewId, sessionId, cwd, lang: environment?.LANG })) };
});
test.beforeEach(async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
});

test("좁은 뷰포트로 바꿔도 프로젝트 모달과 이름 초안을 유지한다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("좁은 화면 초안");
  await page.setViewportSize({ width: 365, height: 640 });
  await expect(page.locator(".mobile-app")).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(name).toHaveValue("좁은 화면 초안");
  const box = await dialog.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(365);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("프로젝트 저장·전환·복원과 취소 가능한 정리는 키보드로 동작하고 세션 ID를 보존한다", async ({ page }) => {
  await page.getByTestId("new-tab-button").click();
  await page.locator(".empty-actions button").first().click();
  await expect.poll(async () => (await layout(page)).panes.filter(p => p.sessionId).length).toBe(2);
  let dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("TOKEN=do-not-store");
  await expect(dialog.getByText("현재 프로젝트 저장")).toBeDisabled();
  await name.fill("클라이언트");
  await dialog.getByRole("combobox").selectOption("ko_KR.UTF-8");
  // 저장 직후 사용자가 다른 컨트롤로 이동한 경우 지연된 초점 복구가 가로채지 않아야 한다.
  await dialog.getByRole("status").evaluate(status => {
    const observer = new MutationObserver(() => {
      if (!status.textContent?.includes("갱신")) return;
      observer.disconnect();
      status.closest(".projects")?.querySelector("select")?.focus();
    });
    observer.observe(status, { childList: true, characterData: true, subtree: true });
  });
  await dialog.getByText("현재 프로젝트 저장").press("Enter");
  await expect(dialog.getByRole("status")).toContainText("갱신");
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await expect(dialog.getByRole("combobox")).toBeFocused();
  const saved = await layout(page);
  expect(saved.panes.find(p => p.leafId === saved.focused)?.lang).toBe("ko_KR.UTF-8");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("do-not-store");
  await name.fill("두 번째");
  await dialog.getByText("새 프로젝트 열기").press("Enter");
  await expect(manager(page)).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  expect((await layout(page)).tabs).toHaveLength(1);
  dialog = await projects(page);
  await dialog.getByRole("button", { name: "복원 클라이언트" }).press("Enter");
  await dialog.getByRole("button", { name: "복원", exact: true }).press("Enter");
  await expect(manager(page)).toHaveCount(0);
  await expect.poll(() => layout(page)).toEqual(saved);
  // The browser fixture starts a fresh daemon without a journal on reload.
  await expect(page.locator('.pane-body[data-phase="failed"]')).toBeVisible();
  await expect(page.getByRole("button", { name: "재시도", exact: true })).toBeFocused();
  dialog = await projects(page);
  const remove = dialog.getByRole("button", { name: "삭제 두 번째" });
  await remove.press("Enter");
  await expect(dialog.getByRole("group")).toContainText("출력 기록은 유지");
  await page.keyboard.press("Escape");
  await expect(remove).toBeFocused();
  await remove.press("Enter");
  await dialog.getByRole("button", { name: "삭제", exact: true }).press("Enter");
  await expect(dialog.getByRole("status")).toContainText("갱신");
  await expect(remove).toHaveCount(0);
  expect(await layout(page)).toEqual(saved);
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const launch = client.workloadLaunch.bind(client);
    client.workloadLaunch = async request => {
      sessionStorage.setItem("observed-locale", request.env_overrides.LANG ?? "");
      return launch(request);
    };
  });
  await page.getByRole("button", { name: "새 셸", exact: true }).press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const restarted = await layout(page);
  expect(restarted.tabs).toEqual(saved.tabs);
  expect(restarted.focused).toBe(saved.focused);
  const prior = saved.panes.find(p => p.leafId === saved.focused)!;
  const replacement = restarted.panes.find(p => p.leafId === saved.focused)!;
  expect(replacement.sessionId).not.toEqual(prior.sessionId);
  expect(replacement.lang).toEqual(prior.lang);
  expect(await page.evaluate(() => sessionStorage.getItem("observed-locale"))).toBe("ko_KR.UTF-8");
});

test("손상된 로컬 배치에서 데몬 저장본을 복구한다", async ({ page }) => {
  const dialog = await projects(page);
  await dialog.getByText("현재 프로젝트 저장").press("Enter");
  await expect(dialog.getByRole("status")).toContainText("갱신");
  const saved = await layout(page);
  await page.addInitScript(() => localStorage.setItem("iyagi.workspace.v3", "{broken"));
  await page.reload();
  await expect.poll(() => layout(page)).toEqual(saved);
});

test("분할 비율과 스크롤 거리를 저장하고 출력과 민감한 제목은 배치에서 제외한다", async ({ page }) => {
  const mac = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(mac ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  const saved = await layout(page);
  const sessionId = saved.panes.find(p => p.leafId === saved.focused)!.sessionId!;
  await page.evaluate(id => {
    const text = "\x1b]0;token=protected-example\x07" + "history-only-sample\r\n".repeat(180);
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(id, new TextEncoder().encode(text));
  }, sessionId);
  await page.locator(".terminal-pane.focused .terminal-view").hover();
  await expect.poll(async () => {
    await page.mouse.wheel(0, -700);
    return page.evaluate(async () => {
      const state = (await import("/src/store/workbenchStore.ts")).useWorkbenchStore.getState();
      return state.panes[state.focusedLeafId!].scrollOffset ?? 0;
    });
  }).toBeGreaterThan(0);
  const dialog = await projects(page);
  await dialog.getByText("현재 프로젝트 저장").press("Enter");
  await expect(dialog.getByRole("status")).toContainText("갱신");
  const raw: string = await page.evaluate(() => JSON.parse(localStorage.getItem("iyagi.mock.terminal.projects")!)[0].raw);
  expect(raw).not.toContain("history-only-sample");
  expect(raw).not.toContain("protected-example");
  const stored = JSON.parse(raw);
  expect(stored.tabs[0].root.kind).toBe("split");
  expect(stored.tabs[0].root.ratio).toBeGreaterThan(0);
  expect(stored.panes[saved.focused!].scrollOffset).toBeGreaterThan(0);
  await page.reload();
  await expect.poll(() => layout(page)).toEqual(saved);
  const recovered = await page.evaluate(async () => {
    const state = (await import("/src/store/workbenchStore.ts")).useWorkbenchStore.getState();
    if (state.tabs[0]?.kind !== "terminal") throw Error("Missing restored terminal tab");
    return { root: state.tabs[0].root, offset: state.panes[state.focusedLeafId!].scrollOffset };
  });
  expect(recovered.root).toEqual(stored.tabs[0].root);
  expect(recovered.offset).toBe(stored.panes[saved.focused!].scrollOffset);
});
