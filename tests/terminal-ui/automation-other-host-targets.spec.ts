import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

/**
 * 다른 호스트에서 연 터미널은 자동 입력의 대상 목록에 없다 — 규칙은 이 컴퓨터의 데몬이 치고, 그 데몬은 다른
 * 호스트의 세션을 모른다(대상으로 보내면 "종료된 터미널"로 규칙 전체를 거절한다). 말없이 빠지지 않게 그 수를
 * 알리고, "모든 터미널"로 만든 규칙도 이 컴퓨터의 터미널만 받는다는 안내를 남긴다.
 */
test("다른 호스트의 터미널은 대상 목록에 없고 빠진 수를 알린다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const local = await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { makeLeaf } = await import("/src/features/terminal/splitTree.ts");
    const state = useWorkbenchStore.getState();
    const mine = Object.values(state.panes).filter((pane) => pane.sessionId != null && pane.phase === "live");
    // 다른 호스트(h-2)에서 연 터미널이 든 탭 — 보이지 않는 탭이라 터미널 화면은 만들어지지 않는다.
    useWorkbenchStore.setState({
      tabs: [...state.tabs, { ...state.tabs[0], id: "tab-other", title: "other", root: makeLeaf("leaf-other", "view-other") }],
      panes: {
        ...state.panes,
        "leaf-other": { ...mine[0], leafId: "leaf-other", viewId: "view-other", hostId: "h-2", sessionId: "sess-other",
          workloadId: undefined, title: "claude other", terminalTitle: null },
      },
    });
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const sent: unknown[] = [];
    Object.assign(window, { sent });
    const create = client.automationCreate.bind(client);
    client.automationCreate = async (params) => {
      sent.push(params.spec.target);
      return create(params);
    };
    return mine.map((pane) => pane.sessionId);
  });
  expect(local.length).toBeGreaterThan(0);

  await page.locator(".automation-button").click();
  const form = page.locator(".automation-form");
  await expect(form.locator(".automation-picker-item")).toHaveCount(local.length);
  await expect(form).not.toContainText("claude other");
  const hint = form.getByText("다른 호스트에서 연 터미널 1개는 대상이 아닙니다. 자동 입력은 이 컴퓨터의 터미널에만 보냅니다.");
  await expect(hint).toBeVisible();
  // 안내는 대상 칸 안에서 줄을 바꾼다 — 폼 밖으로 나가지 않는다.
  const [hintBox, formBox] = [(await hint.boundingBox())!, (await form.boundingBox())!];
  expect(hintBox.x + hintBox.width).toBeLessThanOrEqual(formBox.x + formBox.width + 1);

  // 이 컴퓨터의 터미널을 모두 고른 규칙은 그 세션만 보내고, 거절되지 않는다.
  for (const item of await form.locator(".automation-picker-item input:not(:checked)").all()) await item.check();
  await page.locator('label:has(input[name="automation-trigger"][value="idle"])').click();
  await page.getByRole("button", { name: "continue", exact: true }).click();
  await page.getByRole("button", { name: "만들기", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { sent: unknown[] }).sent)).toEqual([
    { kind: "sessions", session_ids: expect.arrayContaining(local) },
  ]);
  const [target] = await page.evaluate(() => (window as unknown as { sent: { session_ids: string[] }[] }).sent);
  expect(target.session_ids).toHaveLength(local.length);
  await expect(page.locator("#automation-form-error")).toHaveCount(0);

  // "모든 터미널"에서도 같은 안내가 남는다.
  await page.locator('label:has(input[name="automation-target"][value="all"])').click();
  await expect(hint).toBeVisible();
});

/**
 * 이름과 순번은 대상이 아닌 다른 호스트의 터미널까지 세어 붙인다 — 알림이 같은 터미널을 부르는 이름과 같고,
 * 탭 표시줄이 같은 이름의 탭에 붙이는 순번과도 같다.
 */
test("같은 이름의 탭·같은 제목이면 다른 호스트의 터미널까지 세어 순번을 붙인다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { makeLeaf } = await import("/src/features/terminal/splitTree.ts");
    const state = useWorkbenchStore.getState();
    const [mine] = Object.values(state.panes).filter((pane) => pane.sessionId != null && pane.phase === "live");
    // 앞 탭 "work"에는 다른 호스트의 "claude"만, 뒤 탭 "work"에는 이 컴퓨터의 "claude"가 있다.
    useWorkbenchStore.setState({
      tabs: [
        { ...state.tabs[0], id: "tab-other", title: "work", root: makeLeaf("leaf-other", "view-other") },
        ...state.tabs.map((tab) => tab.kind === "terminal" ? { ...tab, title: "work" } : tab),
      ],
      panes: {
        ...state.panes,
        [mine.leafId]: { ...mine, terminalTitle: "claude" },
        "leaf-other": { ...mine, leafId: "leaf-other", viewId: "view-other", hostId: "h-2", sessionId: "sess-other",
          workloadId: undefined, title: "claude", terminalTitle: "claude" },
      },
    });
  });

  await page.locator(".automation-button").click();
  const form = page.locator(".automation-form");
  await expect(form.locator(".automation-picker-tab")).toHaveText(["work #2"]);
  await expect(form.locator(".automation-picker-title")).toHaveText(["work · claude #2"]);
  await expect(form.getByRole("checkbox", { name: "work · claude #2", exact: true })).toBeVisible();
});

/**
 * 끝난 터미널도 닫기 전까지는 그 자리에 남아 있다 — 순번에서 빼면 남은 터미널의 번호가 당겨져, 이미 쌓인 알림의
 * 이름이 다른 터미널을 가리킨다.
 */
test("끝나고 자리에 남은 터미널도 세어 순번을 붙인다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { makeLeaf } = await import("/src/features/terminal/splitTree.ts");
    const state = useWorkbenchStore.getState();
    const [mine] = Object.values(state.panes).filter((pane) => pane.sessionId != null && pane.phase === "live");
    // 앞 탭 "work"의 "claude"는 끝났고(자리에 남아 있다), 뒤 탭 "work"의 "claude"는 살아 있다.
    useWorkbenchStore.setState({
      tabs: [
        { ...state.tabs[0], id: "tab-ended", title: "work", root: makeLeaf("leaf-ended", "view-ended") },
        ...state.tabs.map((tab) => tab.kind === "terminal" ? { ...tab, title: "work" } : tab),
      ],
      panes: {
        ...state.panes,
        [mine.leafId]: { ...mine, terminalTitle: "claude" },
        "leaf-ended": { ...mine, leafId: "leaf-ended", viewId: "view-ended", sessionId: "sess-ended", workloadId: undefined,
          title: "claude", terminalTitle: "claude", phase: "exited" },
      },
    });
  });

  await page.locator(".automation-button").click();
  const form = page.locator(".automation-form");
  // 고를 수 있는 것은 살아 있는 터미널 하나뿐이고, 그 이름은 놓인 자리의 순번 그대로다.
  await expect(form.locator(".automation-picker-tab")).toHaveText(["work #2"]);
  await expect(form.locator(".automation-picker-title")).toHaveText(["work · claude #2"]);
  // 끝난 터미널은 다른 호스트의 터미널로 세지 않는다.
  await expect(form).not.toContainText("다른 호스트에서 연 터미널");
});

/**
 * 대상 터미널을 탭에서 빼면 규칙 카드는 그 대상을 "닫힌 터미널"로만 불러, 대상이 여럿이면 어느 터미널이었는지 남지
 * 않았다. 지금은 빠지기 직전의 이름에 닫힘 표시를 붙인다 — 알림이 그 터미널을 부르는 이름과 같다.
 */
test("대상 터미널을 닫으면 규칙 카드는 빠지기 직전의 이름으로 부른다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(live).toHaveCount(2);
  // 두 터미널에 같은 제목을 주고(OSC 0), 둘을 대상으로 하는 규칙을 만든다.
  const tab = await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { listLeaves } = await import("/src/features/terminal/splitTree.ts");
    const { tabs, panes } = useWorkbenchStore.getState();
    const placed = tabs.find((candidate) => candidate.kind === "terminal" && candidate.root)!;
    const ids = listLeaves(placed.root!).flatMap((leaf) => panes[leaf.id]?.sessionId ?? []);
    const client = window.__mockDaemon!.client as MockDaemonClient;
    for (const id of ids) client.emitProgramOutput(id, new TextEncoder().encode("\x1b]0;빌드\x07"));
    await client.automationCreate({ spec: {
      name: "driver", target: { kind: "sessions", session_ids: ids }, agents: null,
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue", submit: true, pause_on_user_input: true,
    } });
    return placed.title;
  });
  await expect(page.locator(".terminal-pane .pane-title").filter({ hasText: "빌드" })).toHaveCount(2);

  // 접힌 규칙 카드는 펼쳐서 대상 줄을 본다.
  const expand = async () => {
    const toggle = page.locator('.automation-rule-toggle[aria-expanded="false"]');
    await expect(page.locator("li.automation-rule")).toHaveCount(1);
    if (await toggle.count() > 0) await toggle.first().click();
    await expect(toggle).toHaveCount(0);
  };
  await page.locator(".automation-button").click();
  await expand();
  const names = page.locator(".automation-rule .automation-target-name");
  await expect(names).toHaveText([`${tab} · 빌드 #1`, `${tab} · 빌드 #2`]);

  // 첫 대상의 이름을 눌러 그 터미널로 가서 닫는다(터미널도 끝낸다).
  await names.first().click();
  const panes = page.locator(".terminal-pane");
  await expect(panes).toHaveCount(2);
  await page.locator(".terminal-pane:focus-within .pane-close").click();
  const confirm = page.locator('[role="dialog"][data-kind="close-panes"]');
  await expect.poll(async () => await confirm.count() > 0 || await panes.count() < 2).toBe(true);
  if (await confirm.count() > 0) {
    // 창을 연 누름에 이어진 누름으로 읽히지 않게 잠시 쉰다(확인 창은 0.5초 안의 이어진 누름을 무시한다).
    await page.waitForTimeout(600);
    await confirm.getByRole("button", { name: "터미널도 종료" }).click();
  }
  await expect(panes).toHaveCount(1);

  await page.locator(".automation-button").click();
  await expand();
  // 닫은 대상은 빠지기 직전의 이름으로, 남은 대상은 지금 이름(제목만으로 구별된다)으로 읽힌다.
  await expect(page.locator(".automation-rule")).toContainText(`${tab} · 빌드 #1 (닫힘)`);
  await expect(page.locator(".automation-rule")).not.toContainText("닫힌 터미널");
  await expect(page.locator(".automation-rule .automation-target-name").filter({ hasText: /^빌드$/ })).toHaveCount(1);
});
