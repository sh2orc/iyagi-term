import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 대상 터미널 선택(새 AI 규칙 폼)이 두 열 이상이면 줄의 폴더는 숨고 줄의 title(마우스 툴팁)에만 남는다 — 키보드로
 * 고르는 사람은 같은 제목의 터미널이 어느 폴더인지 볼 수 없었다. 키보드 초점을 받은 줄만 폴더를 이름 아래에 끝까지 편다.
 * 옆 줄의 자리는 그대로고, 마우스로 누른 줄은 펴지 않으며, 목록 맨 아래에서 펴져도 목록 안에 보인다.
 */

const LONG = "/work/project-alpha/services/api-gateway";
const SEARCH_NAME = "탭, 터미널 이름, AI 또는 경로 검색";

/** 창 둘(첫 창은 Claude Code를 긴 폴더에서)을 열고 새 AI 규칙 폼을 연다. `more`면 창 여덟 개짜리 탭 셋을 더 놓는다. */
async function openRuleForm(page: Page, more = false): Promise<void> {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin: boolean = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  await page.evaluate(async ({ folder, more }) => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { makeLeaf } = await import("/src/features/terminal/splitTree.ts");
    const state = useWorkbenchStore.getState();
    const first = Object.values(state.panes).find((pane) => pane.leafId !== state.focusedLeafId)!;
    (window.__mockDaemon!.client as MockDaemonClient).reportAgent(first.workloadId!, { agent: "claude", pid: 4242, detected_at_ms: 1 });
    state.paneCwd(first.leafId, folder);
    state.paneCwd(state.focusedLeafId!, "/work/app");
    if (!more) return;
    // 목록이 넘치도록 놓기만 한 창들 — 이 화면은 그 창을 그리지 않고 이름과 폴더만 읽는다.
    const current = useWorkbenchStore.getState();
    const tabs = [...current.tabs];
    const all = { ...current.panes };
    for (let t = 0; t < 3; t += 1) {
      let root: unknown = null;
      for (let i = 0; i < 8; i += 1) {
        const leafId = `more-${t}-${i}`;
        all[leafId] = { ...current.panes[first.leafId], leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`,
          workloadId: `wl-${leafId}`, agent: null, cwd: `/work/project-${t}/service-number-${i}/src` } as never;
        const leaf = makeLeaf(leafId, `view-${leafId}`);
        root = root ? { kind: "split", id: `split-${t}-${i}`, axis: "row", ratio: 0.5, first: root, second: leaf } : leaf;
      }
      tabs.push({ kind: "terminal", id: `tab-more-${t}`, title: `작업 ${t}`, root } as never);
    }
    useWorkbenchStore.setState({ tabs, panes: all });
  }, { folder: LONG, more });
  await expect(page.locator(".pane-title-agent, .agent-icon").first()).toBeVisible();
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  await expect(page.locator(".automation-picker-item input")).toHaveCount(more ? 26 : 2);
  // 이 폭에서 목록은 두 열 이상이다.
  const columns = await page.locator(".automation-picker-group").first()
    .evaluate((group) => getComputedStyle(group).gridTemplateColumns.split(" ").length);
  expect(columns).toBeGreaterThanOrEqual(2);
}

/** 줄 하나의 자리와 폴더 표시 — 폴더가 끝까지 보이는지(잘림·말줄임 없음)도 본다. */
const rowState = (page: Page, index: number) => page.locator(".automation-picker-item").nth(index).evaluate((row) => {
  const box = (selector: string) => row.querySelector(selector)?.getBoundingClientRect() ?? null;
  const folder = row.querySelector<HTMLElement>(".automation-picker-cwd")!;
  const list = row.closest(".automation-picker")!.getBoundingClientRect();
  const [self, title, agent, cwd] = [row.getBoundingClientRect(), box(".automation-picker-title")!, box(".automation-picker-agent"), folder.getBoundingClientRect()];
  return {
    shown: getComputedStyle(folder).display !== "none" && cwd.height > 0,
    whole: folder.scrollWidth <= folder.clientWidth && folder.scrollHeight <= folder.clientHeight,
    text: folder.textContent,
    underName: cwd.top >= title.bottom - 1 && cwd.left >= self.left && cwd.right <= self.right + 0.5 && cwd.bottom <= self.bottom + 0.5,
    agentBesideName: agent ? Math.abs(agent.top - title.top) < 4 : null,
    insideList: cwd.top >= list.top && cwd.bottom <= list.bottom,
    titleTop: Math.round(title.top),
    height: Math.round(self.height),
  };
});

test("여러 열에서 키보드 초점을 받은 줄만 폴더를 이름 아래에 끝까지 펴고, 옆 줄은 움직이지 않으며 초점이 떠나면 접힌다", async ({ page }) => {
  await openRuleForm(page);
  const boxes = page.locator(".automation-picker-item input");
  const before = [await rowState(page, 0), await rowState(page, 1)];
  expect(before.map((row) => row.shown)).toEqual([false, false]);

  const search = page.getByRole("searchbox", { name: SEARCH_NAME });
  await search.focus();
  await page.keyboard.press("ArrowDown");
  await expect(boxes.nth(0)).toBeFocused();
  const first = await rowState(page, 0);
  expect(first).toMatchObject({ shown: true, whole: true, text: LONG, underName: true, agentBesideName: true, insideList: true });
  // 같은 행의 옆 줄은 접힌 채 제자리다.
  expect(await rowState(page, 1)).toMatchObject({ shown: false, titleTop: before[1].titleTop, height: before[1].height });

  await page.keyboard.press("Tab");
  await expect(boxes.nth(1)).toBeFocused();
  expect(await rowState(page, 1)).toMatchObject({ shown: true, whole: true, text: "/work/app", underName: true, titleTop: before[1].titleTop });
  expect(await rowState(page, 0)).toMatchObject({ shown: false, titleTop: before[0].titleTop, height: before[0].height });
});

test("마우스로 누른 줄은 폴더를 펴지 않는다 — 고르기만 한다", async ({ page }) => {
  await openRuleForm(page);
  const boxes = page.locator(".automation-picker-item input");
  const before = await rowState(page, 0);
  await expect(boxes.nth(0)).not.toBeChecked();
  await page.locator(".automation-picker-item").nth(0).locator(".automation-picker-title").click();
  await expect(boxes.nth(0)).toBeChecked();
  expect(await rowState(page, 0)).toMatchObject({ shown: false, height: before.height });
});

test("목록이 넘칠 때 맨 아래에서 초점을 받은 줄의 폴더도 목록 안에 보인다", async ({ page }) => {
  await openRuleForm(page, true);
  const list = page.locator(".automation-picker");
  expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await page.getByRole("searchbox", { name: SEARCH_NAME }).focus();
  await page.keyboard.press("ArrowDown");
  const seen: number[] = [];
  for (let step = 0; step < 30 && seen.length < 26; step += 1) {
    const index = await page.evaluate(() =>
      [...document.querySelectorAll(".automation-picker-item input")].indexOf(document.activeElement as HTMLInputElement));
    if (index >= 0) {
      expect(await rowState(page, index), `줄 ${index}`).toMatchObject({ shown: true, whole: true, insideList: true });
      seen.push(index);
    }
    await page.keyboard.press("Tab");
  }
  expect(seen).toHaveLength(26);
  // 끝까지 내려오는 동안 목록이 실제로 스크롤됐다.
  expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
});
