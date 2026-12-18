import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { useWorkbenchStore, type TabState } from "../../store/workbenchStore";
import type { SessionController } from "./sessionController";
import { gridLayout, makeLeaf, MAX_PANES_PER_TAB } from "./splitTree";
import { TerminalContextMenu } from "./TerminalContextMenu";

function tab(id: string, count: number): TabState {
  let seq = 0;
  const leaves = Array.from({ length: count }, (_, i) => makeLeaf(id + i, "view-" + id + i));
  return { kind: "terminal", id, title: id, root: gridLayout(leaves, () => id + "-split-" + seq++) };
}

it("다른 탭이 모두 가득 차고 새 탭 분리도 불가능할 때만 이동을 막고 이유를 표시한다", () => {
  const previous = useWorkbenchStore.getState();
  const controller = { paneHasSelection: () => false, paneFontSize: () => 13 } as unknown as SessionController;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const full = tab("target", MAX_PANES_PER_TAB);
  const move = () => document.querySelector<HTMLButtonElement>('[data-id="move-to"]')!;
  try {
    useWorkbenchStore.setState({
      tabs: [tab("src", 1), full], modal: null,
      panes: { src0: { leafId: "src0", viewId: "view-src0", hostId: "local", sessionId: "s", workloadId: null,
        title: "shell", cwd: "/", phase: "live", error: null, usage: null, flowBlocked: false } },
    });
    act(() => root.render(
      <ControllerContext.Provider value={controller}>
        <TerminalContextMenu leafId="src0" anchor={{ x: 0, y: 0, link: null, cwd: "/", handoff: null }} onClose={vi.fn()} />
      </ControllerContext.Provider>,
    ));
    expect(move().getAttribute("aria-disabled")).toBe("true");
    expect(move().title).toBe(t("moveTarget.full", { max: MAX_PANES_PER_TAB }));
    act(() => move().click());
    expect(useWorkbenchStore.getState().modal).toBeNull();

    act(() => useWorkbenchStore.setState({ tabs: [tab("src", 2), full] }));
    expect(move().hasAttribute("aria-disabled")).toBe(false);
    act(() => useWorkbenchStore.setState({ tabs: [tab("src", 1), tab("target", MAX_PANES_PER_TAB - 1)] }));
    expect(move().title).toBe("");
    act(() => move().click());
    expect(useWorkbenchStore.getState().modal).toMatchObject({ kind: "move-pane", leafId: "src0" });
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState(previous);
    container.remove();
  }
});
