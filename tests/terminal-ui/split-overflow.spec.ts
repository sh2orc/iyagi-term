import { expect, test, type Page } from "@playwright/test";

async function mountSplit(page: Page, count: number) {
  // Only the probe should own the workbench store and keyboard focus.
  await page.route("**/src/main.tsx*", route => route.fulfill({ contentType: "text/javascript", body: "" }));
  await page.goto("/");
  await page.evaluate(async count => {
    const React = await import("/node_modules/.vite/deps/react.js").then(module => module.default ?? module);
    const { createRoot } = await import("/node_modules/.vite/deps/react-dom_client.js").then(module => module.default ?? module);
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { gridLayout, makeLeaf } = await import("/src/features/terminal/splitTree.ts");
    const { SplitContainer } = await import("/src/features/terminal/SplitContainer.tsx");
    const { ControllerContext } = await import("/src/app/controllerContext.ts");
    const { TerminalRegistry } = await import("/src/features/terminal/registry.ts");
    await import("/src/app/workbench.css");
    const terminal = () => ({
      open() {}, write() {}, resize() {}, dispose() {},
      onData() { return { dispose() {} }; },
      hasSelection() { return false; }, getSelection() { return ""; },
      attachCustomKeyEventHandler() {}, loadAddon() {}, element: null,
    });
    const registry = new TerminalRegistry({ createTerminal: terminal });
    const controller = {
      registry,
      paneMouseTrackingActive: () => false,
      paneHoveredLink: () => null,
      paneHasSelection: () => false,
      paneFontSize: () => 13,
      gitBranchForPane: async () => null,
      focusPaneTerminal: () => {},
    };
    let id = 0;
    const leaves = Array.from({ length: count }, (_, index) => makeLeaf(`leaf-${index}`, `view-${index}`, `session-${index}`));
    const root = count === 2
      ? { kind: "split", id: "pair", axis: "row", ratio: 0.25, first: leaves[0], second: leaves[1] }
      : gridLayout(leaves, () => `split-${++id}`);
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "many", title: "many", root }],
      activeTabId: "many",
      focusedLeafId: null,
      panes: Object.fromEntries(leaves.map((leaf, index) => [leaf.id, {
        leafId: leaf.id, viewId: leaf.view_id, sessionId: `session-${index}`, workloadId: `work-${index}`,
        title: "zsh", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
      }])),
    });
    const host = document.createElement("div");
    host.className = "split-scroll";
    host.id = "probe-split-scroll";
    host.style.width = count === 2 ? "1004px" : "700px";
    host.style.height = "292px";
    document.body.appendChild(host);
    createRoot(host).render(React.createElement(ControllerContext.Provider, { value: controller },
      React.createElement(SplitContainer, { tabId: "many" })));
  }, count);
  await expect(page.locator("#probe-split-scroll .terminal-pane")).toHaveCount(count);
}

test("ten nested terminal panes stay reachable through the outer scroll", async ({ page }) => {
  await mountSplit(page, 10);
  const before = await page.locator("#probe-split-scroll").evaluate(scroller => ({
    clientWidth: scroller.clientWidth,
    scrollWidth: scroller.scrollWidth,
    overflow: getComputedStyle(scroller).overflow,
  }));
  expect(before).toEqual({ clientWidth: 700, scrollWidth: 1216, overflow: "auto" });
  await page.locator("#probe-split-scroll .terminal-pane").last().evaluate(pane => {
    pane.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  const after = await page.locator("#probe-split-scroll").evaluate(scroller => {
    const last = [...scroller.querySelectorAll(".terminal-pane")].at(-1)!;
    return {
      right: last.getBoundingClientRect().right,
      viewportRight: scroller.getBoundingClientRect().right,
      scrollLeft: scroller.scrollLeft,
    };
  });
  expect(after.right).toBeLessThanOrEqual(after.viewportRight + 1);
  expect(after.scrollLeft).toBeGreaterThan(0);
});

test("세 창이 모두 최소 폭일 때 방향키를 눌러도 창을 넓히면 원래 분할 비율로 돌아온다", async ({ page }) => {
  await mountSplit(page, 3);
  const host = page.locator("#probe-split-scroll");
  await host.evaluate(async el => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { listLeaves } = await import("/src/features/terminal/splitTree.ts");
    const [tab] = useWorkbenchStore.getState().tabs;
    const [a, b, c] = listLeaves(tab.root);
    useWorkbenchStore.setState({ tabs: [{ ...tab, root: {
      kind: "split", id: "outer", axis: "row", ratio: 0.5, first: a,
      second: { kind: "split", id: "inner", axis: "row", ratio: 0.5, first: b, second: c },
    } }] });
    el.style.width = "1204px";
  });
  const divider = host.locator(".split-root > .split-row > .divider");
  const first = host.locator(".terminal-pane").first();
  await expect(first).toHaveCSS("width", "600px");
  await host.evaluate(el => { el.style.width = "728px"; });
  await expect(first).toHaveCSS("width", "240px");
  await expect(divider).toHaveAttribute("aria-valuemin", "33");
  await expect(divider).toHaveAttribute("aria-valuemax", "33");
  await divider.press("ArrowLeft");
  await expect(divider).toBeFocused();
  await host.evaluate(el => { el.style.width = "1204px"; });
  await expect(first).toHaveCSS("width", "600px");
});

for (const input of ["keyboard", "drag"]) {
  test(`after shrinking, the first ${input} adjustment starts at the visible divider`, async ({ page }) => {
    await mountSplit(page, 2);
    const host = page.locator("#probe-split-scroll");
    const first = host.locator(".terminal-pane").first();
    const divider = host.getByRole("separator");
    await expect(first).toHaveCSS("width", "250px");
    await host.evaluate(el => { el.style.width = "604px"; });
    await expect(first).toHaveCSS("width", "240px");
    await host.evaluate(el => { el.style.width = "1004px"; });
    await expect(first).toHaveCSS("width", "250px");
    await host.evaluate(el => { el.style.width = "604px"; });
    await expect(first).toHaveCSS("width", "240px");
    await expect(divider).toHaveAttribute("aria-valuemin", "40");
    await expect(divider).toHaveAttribute("aria-valuenow", "40");
    await expect(divider).toHaveAttribute("aria-valuemax", "60");
    if (input === "keyboard") {
      await divider.press("ArrowRight");
    } else {
      await divider.hover();
      const box = (await divider.boundingBox())!;
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 12, box.y + box.height / 2);
      await page.mouse.up();
    }
    await expect(first).toHaveCSS("width", "252px");
    await expect(divider).toHaveAttribute("aria-valuenow", "42");
  });
}

for (const key of ["ArrowRight", "Enter"]) {
  test(`IME ${key} preserves the visible and saved split ratios`, async ({ page }) => {
    await mountSplit(page, 2);
    const host = page.locator("#probe-split-scroll");
    const divider = host.getByRole("separator");
    const first = host.locator(".terminal-pane").first();
    await host.evaluate(el => { el.style.width = "604px"; });
    await expect(divider).toHaveAttribute("aria-valuenow", "40");
    await divider.focus();
    const handled = await divider.evaluate((el, key) => {
      const event = new KeyboardEvent("keydown", {
        key, bubbles: true, cancelable: true, isComposing: key !== "Enter",
      });
      // WebKit can report only keyCode 229 when committing a composition.
      if (key === "Enter") Object.defineProperty(event, "keyCode", { value: 229 });
      return !el.dispatchEvent(event);
    }, key);
    expect({ handled, width: (await first.boundingBox())?.width }).toEqual({ handled: false, width: 240 });
    await expect(divider).toBeFocused();
    await host.evaluate(el => { el.style.width = "1004px"; });
    await expect(first).toHaveCSS("width", "250px");
    await expect(divider).toHaveAttribute("aria-valuenow", "25");
    await divider.press(key);
    await expect(first).toHaveCSS("width", key === "Enter" ? "500px" : "270px");
  });
}

test.describe("좁은 작업공간의 터치 분할선", () => {
  test.use({ hasTouch: true, viewport: { width: 640, height: 480 } });

  test("터치 드래그가 스크롤로 취소되지 않고 마지막 위치까지 반영된다", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "CDP touch input");
    await mountSplit(page, 2);
    const host = page.locator("#probe-split-scroll");
    await host.evaluate(el => { el.style.width = "604px"; });
    const divider = host.getByRole("separator");
    await expect(divider).toHaveAttribute("aria-valuenow", "40");
    await divider.scrollIntoViewIfNeeded();
    await expect(divider).toBeInViewport({ ratio: 1 });
    const box = (await divider.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (const dx of [20, 40, 60]) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + dx, y }] });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(host.locator(".terminal-pane").first()).toHaveCSS("width", "300px");
    await expect(divider).toHaveAttribute("aria-valuenow", "50");
  });
});
