import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 같은 view로 다시 붙는 자리에서 OSC 0/2/7 보고 처리기가 파서에 쌓이지 않는지,
 * 그리고 최신 attach의 대상만 처리되는지 브라우저 런타임에서 확인한다.
 *
 * 파이프라인만 없어지고 xterm 인스턴스는 남는 경우(failReplayDeadline·failLoopingPane
 * 뒤에 recoverRemoteHost·attachSessionToNewPane이 attachPane을 다시 부르는 경로)를
 * 그대로 재현한다. 처리기 수는 테스트 값이 아니라 xterm 파서의 실제 목록
 * (OscParser._handlers)을 읽는다 — 재부착마다 세 처리기가 더 붙으면 누수다.
 */

type AnyRecord = Record<string, any>;

/** React 파이버에서 ControllerContext.Provider의 value(컨트롤러)를 찾아 window에 둔다. */
async function installController(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { ControllerContext } = await import("/src/app/controllerContext.ts");
    const root = document.getElementById("root");
    if (!root) throw new Error("root 컨테이너가 없습니다");
    const key = Object.keys(root).find((name) => name.startsWith("__reactContainer$"));
    if (!key) throw new Error("React 컨테이너 키를 찾지 못했습니다");
    const start = (root as unknown as AnyRecord)[key] as AnyRecord | undefined;
    const seen = new Set<unknown>();
    const queue: unknown[] = [start];
    let controller: unknown = null;
    while (queue.length > 0 && !controller) {
      const node = queue.shift() as AnyRecord | undefined;
      if (!node || typeof node !== "object" || seen.has(node)) continue;
      seen.add(node);
      const type = node.type as AnyRecord | undefined;
      const value = (node.memoizedProps as AnyRecord | undefined)?.value as AnyRecord | undefined;
      if (value && typeof value.attachPane === "function"
        && (type === ControllerContext || type === (ControllerContext as unknown as AnyRecord).Provider)) {
        controller = value;
        break;
      }
      if (node.child) queue.push(node.child);
      if (node.sibling) queue.push(node.sibling);
    }
    if (!controller) throw new Error("컨트롤러를 찾지 못했습니다");
    (window as unknown as AnyRecord).__controller = controller;
  });
}

/** 지금 pane과 그 xterm 파서에 실제로 붙어 있는 OSC 처리기 수. */
async function probe(page: Page) {
  return page.evaluate(async () => {
    const controller = (window as unknown as AnyRecord).__controller;
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const pane = Object.values(useWorkbenchStore.getState().panes)
      .find((candidate: AnyRecord) => candidate.sessionId && candidate.viewId) as AnyRecord;
    const entry = controller.registry.get(pane.viewId);
    const handlers = entry.terminal._core._inputHandler._parser._oscParser._handlers;
    return {
      leafId: pane.leafId as string,
      viewId: pane.viewId as string,
      sessionId: pane.sessionId as string,
      workloadId: (pane.workloadId ?? null) as string | null,
      osc0: handlers[0]?.length ?? 0,
      osc2: handlers[2]?.length ?? 0,
      osc7: handlers[7]?.length ?? 0,
      osc9: handlers[9]?.length ?? 0,
      osc777: handlers[777]?.length ?? 0,
    };
  });
}

/**
 * 파이프라인만 치우고 같은 view로 다시 붙인다. 그 사이 파서에 새 OSC 처리기가
 * 등록되는 횟수와, 실제로 다시 붙은 횟수를 돌려준다.
 */
async function reattach(page: Page, times: number) {
  return page.evaluate(async (count) => {
    const controller = (window as unknown as AnyRecord).__controller;
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const pane = Object.values(useWorkbenchStore.getState().panes)
      .find((candidate: AnyRecord) => candidate.sessionId && candidate.viewId) as AnyRecord;
    const terminal = controller.registry.get(pane.viewId).terminal;
    const parser = terminal.parser;
    const original = parser.registerOscHandler.bind(parser);
    let added = 0;
    let attached = 0;
    parser.registerOscHandler = (ident: number, handler: (data: string) => boolean) => {
      added += 1;
      return original(ident, handler);
    };
    try {
      for (let index = 0; index < count; index += 1) {
        const pipeline = controller.pipelines.get(pane.viewId);
        if (pipeline) {
          pipeline.dispose();
          controller.pipelines.delete(pane.viewId);
        }
        await controller.attachPane(pane.leafId, pane.sessionId, pane.workloadId ?? null);
        if (controller.pipelines.get(pane.viewId)) attached += 1;
      }
    } finally {
      parser.registerOscHandler = original;
    }
    return { added, attached };
  }, times);
}

/** 터미널에 OSC 0 제목을 직접 써서 파서 처리기를 실제로 태운다. */
async function writeTitle(page: Page, title: string): Promise<void> {
  await page.evaluate(async (text) => {
    const controller = (window as unknown as AnyRecord).__controller;
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const pane = Object.values(useWorkbenchStore.getState().panes)
      .find((candidate: AnyRecord) => candidate.sessionId && candidate.viewId) as AnyRecord;
    controller.registry.get(pane.viewId).terminal.write(`\x1b]0;${text}\x07`);
  }, title);
}

const paneTerminalTitle = (page: Page, leafId: string) =>
  page.evaluate(async (id) => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    return ((useWorkbenchStore.getState().panes as AnyRecord)[id]?.terminalTitle ?? null) as string | null;
  }, leafId);

const panePhases = (page: Page) =>
  page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).map((p) => p.phase).join(","))`);

/** 보고 대상을 새 것으로 바꾼 뒤 제목을 쓴다 — 최신 대상만 처리돼야 한다. */
async function swapReportingTarget(page: Page, title: string): Promise<void> {
  await page.evaluate(async (text) => {
    const controller = (window as unknown as AnyRecord).__controller;
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { registerTerminalReporting } = await import("/src/features/terminal/xtermSetup.ts");
    const pane = Object.values(useWorkbenchStore.getState().panes)
      .find((candidate: AnyRecord) => candidate.sessionId && candidate.viewId) as AnyRecord;
    const terminal = controller.registry.get(pane.viewId).terminal;
    const captured: string[] = [];
    (window as unknown as AnyRecord).__capturedTitles = captured;
    registerTerminalReporting(terminal, { onTitle: (value: string) => { captured.push(value); } });
    terminal.write(`\x1b]0;${text}\x07`);
  }, title);
}

const capturedTitles = (page: Page) =>
  page.evaluate(() => ((window as unknown as AnyRecord).__capturedTitles ?? []) as string[]);

test("같은 view로 다시 붙어도 OSC 보고 처리기가 늘지 않고 최신 대상만 받는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await installController(page);

  const before = await probe(page);
  // 실제 xterm 파서 목록을 읽고 있다 — 비어 있으면 경로가 틀린 것이다.
  expect(before.osc0).toBeGreaterThan(0);
  expect(before.osc2).toBeGreaterThan(0);
  expect(before.osc7).toBeGreaterThan(0);

  const { added, attached } = await reattach(page, 3);
  // 재부착이 실제로 일어났다.
  expect(attached).toBe(3);
  // 그 사이 파서에 새 OSC 처리기가 하나도 등록되지 않는다.
  expect(added).toBe(0);

  const after = await probe(page);
  expect(after.viewId).toBe(before.viewId);
  expect({
    osc0: after.osc0, osc2: after.osc2, osc7: after.osc7, osc9: after.osc9, osc777: after.osc777,
  }).toEqual({
    osc0: before.osc0, osc2: before.osc2, osc7: before.osc7, osc9: before.osc9, osc777: before.osc777,
  });

  // 마지막 attach의 대상이 살아 있다 — 제목이 그 pane에 보고된다.
  await expect.poll(() => panePhases(page), { timeout: 10_000 }).toBe("live");
  await writeTitle(page, "재부착 뒤 제목");
  await expect.poll(() => paneTerminalTitle(page, before.leafId), { timeout: 10_000 }).toBe("재부착 뒤 제목");

  // 보고 대상을 바꾸면 새 대상만 처리한다 — 옛 대상은 더 이상 불리지 않는다.
  await swapReportingTarget(page, "바뀐 대상 제목");
  await expect.poll(() => capturedTitles(page), { timeout: 10_000 }).toContain("바뀐 대상 제목");
  expect(await paneTerminalTitle(page, before.leafId)).toBe("재부착 뒤 제목");
});
