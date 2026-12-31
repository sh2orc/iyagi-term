import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import * as layoutDrag from "../features/terminal/layoutDrag";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { useI18nStore } from "../i18n";
import { TerminalProjects } from "../store/terminalProjects";
import type { SavedWorkspace } from "../store/workspaceStorage";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

it("배치 목록에서 초점을 옮기면 강조가 바뀌는 그룹만 다시 그린다", async () => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const names = vi.spyOn(layoutDrag, "layoutTabName");
  try {
    const tabs = ["one", "two", "three"].map(id => ({
      kind: "terminal" as const, id, title: id,
      root: { kind: "leaf" as const, id, view_id: id, session_id: null },
    }));
    useWorkbenchStore.setState({ tabs, activeTabId: "one", page: "layout", panes: Object.fromEntries(
      tabs.map(({ id }) => [id, {
        leafId: id, viewId: id, sessionId: null, workloadId: null, title: id,
        cwd: null, phase: "starting" as const, error: null, usage: null, flowBlocked: false,
      }]),
    ) });
    await act(async () => {
      root.render(<Workbench client={client} platform="darwin" home="/home/test" />);
      await import("./LayoutEditorPage");
    });
    names.mockClear();
    for (const id of ["one", "two"]) {
      act(() => host.querySelector<HTMLElement>(`[data-layout-roster-leaf="${id}"]`)!.focus());
      expect([...host.querySelectorAll(".layout-block.highlighted")].map(el => el.getAttribute("data-layout-leaf-id"))).toEqual([id]);
    }
    expect(names.mock.calls.map(([, id]) => id)).toEqual(["one", "one", "two"]);
  } finally {
    names.mockRestore();
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["isComposing", "keyCode", "compositionstart"] as const)(
  "배치 편집에서 IME %s Escape는 그룹 이름 편집을 유지하고 다음 일반 Escape는 취소한다",
  async (signal) => {
    const previous = useWorkbenchStore.getState();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    try {
      previous.addTab("tab-1", "원래 이름");
      await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
      await act(async () => {
        useWorkbenchStore.getState().setPage("layout");
        await import("./LayoutEditorPage");
      });
      act(() => host.querySelector<HTMLButtonElement>(".layout-group-rename")!.click());
      const input = host.querySelector<HTMLInputElement>(".layout-group-title-input")!;
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      act(() => {
        setValue.call(input, "편집 중인 이름");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });

      if (signal === "compositionstart") input.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      const escape = new KeyboardEvent("keydown", {
        key: "Escape", bubbles: true, cancelable: true, isComposing: signal === "isComposing",
      });
      if (signal === "keyCode") Object.defineProperty(escape, "keyCode", { value: 229 });
      act(() => { input.dispatchEvent(escape); });

      expect(escape.defaultPrevented).toBe(false);
      expect(input.isConnected).toBe(true);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("편집 중인 이름");
      if (signal === "compositionstart") input.dispatchEvent(new Event("compositionend", { bubbles: true }));
      act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(input.isConnected).toBe(false);
      expect(useWorkbenchStore.getState().page).toBe("layout");
      expect(host.querySelector(".layout-group-title")?.textContent).toBe("원래 이름");
    } finally {
      act(() => root.unmount());
      host.remove();
      client.dispose();
      useWorkbenchStore.setState(previous);
    }
  },
);

it.each(["blur", "Enter"])("줄여 표시한 그룹 이름을 그대로 %s로 닫으면 원본과 자동 이름 상태를 유지한다", async action => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const title = "env -u NO_COLOR -u FORCE_COLOR -u CLICOLOR -u CLICOLOR_FORCE /bin/zsh -l -i";
  try {
    previous.addTab("legacy", title);
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => {
      useWorkbenchStore.getState().setPage("layout");
      await import("./LayoutEditorPage");
    });
    const tab = () => useWorkbenchStore.getState().tabs.find(item => item.id === "legacy");
    const original = tab();
    act(() => host.querySelector<HTMLButtonElement>(".layout-group-rename")!.click());
    const input = host.querySelector<HTMLInputElement>(".layout-group-title-input")!;
    expect(input.value).toBe("zsh");
    act(() => {
      if (action === "blur") input.blur();
      else input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(input.isConnected).toBe(false);
    expect(tab()).toEqual(original);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["Escape", "Enter"] as const)("그룹 이름 편집을 %s로 끝낼 때 편집 버튼으로 초점이 돌아온다", async keyName => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  try {
    previous.addTab("tab-1", "원래 이름");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => {
      useWorkbenchStore.getState().setPage("layout");
      await import("./LayoutEditorPage");
    });
    const button = host.querySelector<HTMLButtonElement>(".layout-group-rename")!;
    act(() => button.click());
    const input = host.querySelector<HTMLInputElement>(".layout-group-title-input")!;
    expect(document.activeElement).toBe(input);
    if (keyName === "Enter") {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "새 이름");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true })); });
    expect(input.isConnected).toBe(false);
    expect(document.activeElement).toBe(host.querySelector(".layout-group-rename"));
    expect(host.querySelector(".layout-group-title")?.textContent).toBe(keyName === "Enter" ? "새 이름" : "원래 이름");
    if (keyName === "Escape") {
      const escape = (repeat: boolean) => act(() => {
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", repeat, bubbles: true, cancelable: true }));
      });
      // 이름 편집을 취소한 키를 계속 누르고 있어도 배치 화면까지 닫히지 않는다.
      escape(true);
      expect(useWorkbenchStore.getState().page).toBe("layout");
      escape(false);
      expect(useWorkbenchStore.getState().page).toBe("terminal");
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("탭 선택이 바뀌면 배치 편집기의 해당 열기 버튼만 현재 탭으로 안내한다", async () => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  try {
    previous.addTab("first", "Server");
    previous.addTab("second", "Server");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => {
      useWorkbenchStore.getState().setPage("layout");
      await import("./LayoutEditorPage");
    });
    await act(async () => useWorkbenchStore.getState().setActiveTab("second"));
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".layout-group-open")];
    expect(buttons).toHaveLength(2);
    const current = () => buttons.map(button => button.getAttribute("aria-current"));
    expect(current()).toEqual([null, "true"]);
    await act(async () => useWorkbenchStore.getState().setActiveTab("first"));
    expect(current()).toEqual(["true", null]);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("예약 셸 시작 중 그룹 삭제를 막으면 목록을 유지하고 그룹 삭제 재시도를 안내한다", async () => {
  const previous = useWorkbenchStore.getState();
  const { language } = useI18nStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  try {
    useI18nStore.setState({ language: "ko" });
    const pane = {
      leafId: "p", viewId: "v", sessionId: null, workloadId: null, title: "Shell",
      cwd: null, phase: "starting" as const, error: null, usage: null, flowBlocked: false,
      reservedPlacement: true, reservedLaunchUncertain: true,
    };
    useWorkbenchStore.setState({
      page: "layout", activeTabId: "keep", panes: { p: pane },
      tabs: [
        { kind: "terminal", id: "keep", title: "개발", root: null },
        { kind: "terminal", id: "target", title: "서버", root: { kind: "leaf", id: "p", view_id: "v", session_id: null } },
      ],
    });
    await act(async () => {
      root.render(<Workbench client={client} platform="darwin" home="/home/test" />);
      await import("./LayoutEditorPage");
    });
    const remove = host.querySelector<HTMLButtonElement>('[data-layout-tab-id="target"] .layout-group-delete')!;
    await act(async () => remove.click());
    expect(useWorkbenchStore.getState().tabs.map(tab => tab.title)).toEqual(["개발", "서버"]);
    expect(useWorkbenchStore.getState().panes.p).toEqual(pane);
    expect(host.querySelector('.toast[role="status"]')?.textContent).toMatch(/예약 셸.*그룹 삭제.*다시/);
    act(() => useWorkbenchStore.setState({ panes: { p: { ...pane, phase: "exited", reservedLaunchUncertain: false } } }));
    await act(async () => remove.click());
    expect(useWorkbenchStore.getState().tabs.map(tab => tab.id)).toEqual(["keep"]);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
    useI18nStore.setState({ language });
  }
});

it("이름이 같은 그룹도 삭제 전에 버튼 이름과 툴팁으로 대상을 구별한다", async () => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  try {
    previous.addTab("first", "Server");
    previous.addTab("second", "Server");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => {
      useWorkbenchStore.getState().setPage("layout");
      await import("./LayoutEditorPage");
    });
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".layout-group-delete")];
    expect(buttons).toHaveLength(2);
    expect(buttons[0].getAttribute("aria-label")).not.toBe(buttons[1].getAttribute("aria-label"));
    for (const [index, button] of buttons.entries()) {
      expect(button.title).toBe(button.getAttribute("aria-label"));
      expect(button.title).toContain("Server");
      expect(button.title).toContain(String(index + 1));
    }
    await act(async () => buttons[1].click());
    expect(useWorkbenchStore.getState().tabs.map(tab => tab.id)).toEqual(["first"]);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("초기 프로젝트 복원으로 바뀐 그룹 이름은 실행 취소 이력에 넣지 않는다", async () => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  let finish!: (workspace: SavedWorkspace) => void;
  const pending = new Promise<SavedWorkspace>(resolve => { finish = resolve; });
  const prepare = vi.spyOn(TerminalProjects.prototype, "prepare").mockReturnValue(pending);
  const tab = { kind: "terminal" as const, id: "same", title: "로컬", titleEdited: true, root: null };
  const shortcut = (shiftKey = false) => act(() => {
    host.querySelector(".layout-group-rename")!.dispatchEvent(new KeyboardEvent("keydown", {
      key: "z", ctrlKey: true, shiftKey, bubbles: true, cancelable: true,
    }));
  });
  const title = () => host.querySelector(".layout-group-title")?.textContent;
  try {
    useWorkbenchStore.setState({ page: "layout", tabs: [tab], panes: {}, activeTabId: tab.id, focusedLeafId: null });
    await act(async () => {
      root.render(<Workbench client={client} platform="darwin" home="/home/test" />);
      await import("./LayoutEditorPage");
    });
    expect(title()).toBe("로컬");
    await act(async () => {
      finish({ tabs: [{ ...tab, title: "복원본" }], panes: {}, activeTabId: tab.id, focusedLeafId: null });
    });
    expect(title()).toBe("복원본");
    shortcut();
    expect(title()).toBe("복원본");
    act(() => useWorkbenchStore.getState().renameTab(tab.id, "직접 편집"));
    shortcut();
    expect(title()).toBe("복원본");
    shortcut(true);
    expect(title()).toBe("직접 편집");
  } finally {
    prepare.mockRestore();
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("그룹 삭제 ×를 두 번 누르거나 두드려도 그 자리에 밀려온 옆 그룹은 지우지 않고, 새로 누르면 지운다", async () => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  try {
    for (const id of ["a", "b", "c", "d", "e"]) previous.addTab(id, id);
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => {
      useWorkbenchStore.getState().setPage("layout");
      await import("./LayoutEditorPage");
    });
    const groups = () => useWorkbenchStore.getState().tabs.map(tab => tab.id).join("");
    // 지우면 다음 그룹의 ×가 같은 자리에 온다 — 이어지는 누름은 늘 지금의 첫 그룹에 닿는다.
    const press = (detail: number, touchedAt?: number) => act(async () => {
      const button = host.querySelector<HTMLButtonElement>(".layout-group-delete")!;
      if (touchedAt !== undefined) {
        const down = new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" });
        Object.defineProperty(down, "timeStamp", { value: touchedAt });
        button.dispatchEvent(down);
      }
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
    });
    await press(1);
    await press(2);
    expect(groups(), "더블클릭의 둘째 누름").toBe("bcde");
    await press(1);
    expect(groups(), "새로 누른 클릭").toBe("cde");
    // WebKit의 두드림은 이어 두드려도 누름 횟수 1로 온다 — 앞선 두드림부터 0.5초 안의 것만 거른다.
    await press(1, 1e9);
    await press(1, 1e9 + 300);
    expect(groups(), "0.3초 뒤의 두드림").toBe("de");
    // 키보드의 누름(횟수 0)은 거른 두드림 바로 뒤에도 받는다 — 지운 뒤 초점이 옆 그룹의 열기로 가므로 이어 지워지지 않는다.
    await press(0);
    expect(groups(), "키보드").toBe("e");
    await press(1, 1e9 + 500);
    expect(groups(), "0.5초 뒤의 두드림").toBe("");
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("보드의 단추는 길게 누른 Enter의 반복을 받지 않고 새로 누른 Enter는 받는다 — 되돌리기 단축키는 그대로다", async () => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  try {
    for (const id of ["a", "b"]) previous.addTab(id, id);
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => {
      useWorkbenchStore.getState().setPage("layout");
      await import("./LayoutEditorPage");
    });
    // 막지 않은 Enter keydown은 브라우저가 초점 단추의 클릭으로 바꾼다 — 막혔는지를 돌려준다.
    const enterIgnored = (selector: string, repeat: boolean) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat });
      act(() => { host.querySelector(selector)!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    // ×로 지우면 초점은 옆 그룹의 열기로, 그룹이 없으면 새 그룹으로 간다.
    for (const selector of [".layout-group-open", ".layout-group-new", ".layout-group-delete"]) {
      expect(enterIgnored(selector, true), `${selector} 반복`).toBe(true);
      expect(enterIgnored(selector, false), `${selector} 새 누름`).toBe(false);
    }
    const groups = () => useWorkbenchStore.getState().tabs.map(tab => tab.id).join("");
    await act(async () => host.querySelector<HTMLButtonElement>(".layout-group-delete")!.click());
    expect(groups()).toBe("b");
    act(() => {
      host.querySelector(".layout-board")!.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(groups()).toBe("ab");
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});
