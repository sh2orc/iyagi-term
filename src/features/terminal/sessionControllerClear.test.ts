import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { makeLeaf } from "./splitTree";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";

/** 화면 지우기 단축키(Cmd+Shift+K / Ctrl+Shift+K): 메뉴의 "화면 지우기"와 같은 조건으로 초점 창만 지운다. */
describe("SessionController — clear-terminal 단축키", () => {
  const clear = vi.fn();
  let controller: SessionController;

  beforeEach(() => {
    clear.mockClear();
    const registry = new TerminalRegistry({
      createTerminal: () => ({
        open: () => undefined,
        write: () => undefined,
        resize: () => undefined,
        dispose: () => undefined,
        onData: () => ({ dispose: () => undefined }),
        hasSelection: () => false,
        getSelection: () => "",
        attachCustomKeyEventHandler: () => undefined,
        loadAddon: () => undefined,
        element: null,
        options: { fontSize: 13 },
        clear,
        // clearTerminalHistory는 일반 화면이면 clear()를 부른다.
        buffer: { active: { type: "normal" } },
      }) as unknown as TerminalLike,
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
    });
    registry.acquire("v1");
    controller = new SessionController({ client: {} as unknown as DaemonClient, registry, platform: "darwin" });
  });

  const focus = (phase: PaneMeta["phase"] | null) => {
    const pane: PaneMeta = {
      leafId: "l1", viewId: "v1", sessionId: null, workloadId: null, title: "zsh", cwd: null,
      phase: phase ?? "live", error: null, usage: null, flowBlocked: false,
    };
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "t1", title: "t1", root: makeLeaf("l1", "v1") }],
      activeTabId: "t1",
      focusedLeafId: phase === null ? null : "l1",
      panes: { l1: pane },
    });
  };

  it("보고 있는 창이 살아 있거나 끝났으면 지운다", () => {
    focus("live");
    controller.dispatchShortcut("clear-terminal");
    focus("exited");
    controller.dispatchShortcut("clear-terminal");
    expect(clear).toHaveBeenCalledTimes(2);
  });

  it("시작·재생 중이거나 초점 창이 없으면 아무것도 하지 않는다(곧 재생 출력이 다시 채운다)", () => {
    for (const phase of ["starting", "replaying", null] as const) {
      focus(phase);
      controller.dispatchShortcut("clear-terminal");
    }
    expect(clear).not.toHaveBeenCalled();
  });
});
