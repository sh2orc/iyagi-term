import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

it.each(["isComposing", "keyCode"] as const)(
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

      const escape = new KeyboardEvent("keydown", {
        key: "Escape", bubbles: true, cancelable: true, isComposing: signal === "isComposing",
      });
      if (signal === "keyCode") Object.defineProperty(escape, "keyCode", { value: 229 });
      act(() => { input.dispatchEvent(escape); });

      expect(escape.defaultPrevented).toBe(false);
      expect(input.isConnected).toBe(true);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("편집 중인 이름");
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
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});
