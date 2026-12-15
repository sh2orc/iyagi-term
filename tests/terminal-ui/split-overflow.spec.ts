import { expect, test } from "@playwright/test";

test("ten nested terminal panes stay reachable through the outer scroll", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(async () => {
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
    const leaves = Array.from({ length: 10 }, (_, index) => makeLeaf(`leaf-${index}`, `view-${index}`, `session-${index}`));
    const root = gridLayout(leaves, () => `split-${++id}`);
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
    host.style.width = "700px";
    host.style.height = "292px";
    document.body.appendChild(host);
    createRoot(host).render(React.createElement(ControllerContext.Provider, { value: controller },
      React.createElement(SplitContainer, { tabId: "many" })));
  });
  await expect(page.locator("#probe-split-scroll .terminal-pane")).toHaveCount(10);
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
