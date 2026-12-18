import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { SessionController } from "../features/terminal/sessionController";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";
import { useWorkbenchHistory } from "./workbenchHistory";
import { t } from "../i18n";

it("설정 진입 후 뒤로·앞으로 이동하면 제목과 그룹 초점이 표시된 화면을 따른다", async () => {
  const previous = useWorkbenchStore.getState();
  const title = document.title, state = history.state, url = location.href;
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const restore = vi.spyOn(SessionController.prototype, "restoreWorkspace").mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function RoutedWorkbench() {
    useWorkbenchHistory();
    return <Workbench client={client} platform="darwin" home="/home/test" />;
  }
  try {
    history.replaceState(null, "", "/");
    await act(async () => root.render(<RoutedWorkbench />));
    await act(async () => {
      useWorkbenchStore.getState().openSettings("general");
      await import("./SettingsPage");
    });
    expect(document.title).toBe(t("settings.title") + " — IYAGI Terminal");
    expect(document.activeElement?.id).toBe("settings-title");
    const terminal = [...host.querySelectorAll<HTMLButtonElement>(".settings-nav > button")]
      .find(button => button.querySelector("span")?.textContent === t("settings.terminal"))!;
    terminal.focus();
    await act(async () => terminal.click());
    const checkGroup = (group: string, focus: "panel" | "group" = "group") => {
      expect(document.title).toBe(t("settings.title") + " — IYAGI Terminal");
      const current = host.querySelector('.settings-nav [aria-current="page"]');
      expect(current?.querySelector("span")?.textContent).toBe(t("settings." + group));
      const panel = host.querySelector(".settings-panel:not([hidden])");
      expect(panel?.getAttribute("aria-label")).toBe(t("settings." + group));
      expect(document.activeElement).toBe(focus === "panel" ? panel : current);
    };
    checkGroup("terminal", "panel");
    await act(async () => history.back());
    checkGroup("general");
    await act(async () => history.forward());
    checkGroup("terminal");
    const field = host.querySelector<HTMLInputElement>('.settings-panel:not([hidden]) [data-setting-id="fontFamily"] input')!;
    field.focus();
    expect(document.activeElement).toBe(field);
    await act(async () => history.back());
    checkGroup("general");
  } finally {
    act(() => root.unmount());
    host.remove();
    restore.mockRestore();
    client.dispose();
    useWorkbenchStore.setState(previous);
    history.replaceState(state, "", url);
    document.title = title;
  }
});

it.each(["settings", "layout"] as const)("%s에서 Escape로 돌아오면 작업 이름과 본문이 연결된 선택 탭에 초점을 둔다", async page => {
  const previous = useWorkbenchStore.getState();
  const title = document.title;
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const restore = vi.spyOn(SessionController.prototype, "restoreWorkspace").mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    if (page === "settings") previous.openMissionTab("focus-mission", "배포 준비");
    else previous.openAgentViewTab("focus-mission", "focus-task", "배포 준비");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => useWorkbenchStore.getState().setPage(page));
    await act(async () => { await vi.dynamicImportSettled(); });
    const heading = host.querySelector<HTMLElement>(page === "settings" ? "#settings-title" : "#layout-editor-title")!;
    expect(document.activeElement).toBe(heading);
    expect(heading.textContent).toBe(t(page === "settings" ? "settings.title" : "layoutEditor.title"));
    expect(heading.closest("main")?.getAttribute("aria-labelledby")).toBe(heading.id);
    await act(async () => {
      heading.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await act(async () => { await new Promise(requestAnimationFrame); });
    const tab = host.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
    expect(tab.getAttribute("aria-label")).toBe("배포 준비");
    expect(host.querySelector('[role="tabpanel"]:not([hidden])')?.getAttribute("aria-labelledby")).toBe(tab.id);
    expect(document.title).toContain("배포 준비");
    expect(document.activeElement === tab).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
    restore.mockRestore();
    client.dispose();
    useWorkbenchStore.setState(previous);
    document.title = title;
  }
});

it("첫 링크로 탭과 도구 모음을 건너뛰고 URL 변경 없이 본문에 초점을 둔다", async () => {
  const previous = useWorkbenchStore.getState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const restore = vi.spyOn(SessionController.prototype, "restoreWorkspace").mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    // 첫 실행 모달이 열린 동안에는 본문으로 초점을 옮길 수 없다.
    await act(async () => { await vi.dynamicImportSettled(); });
    const cancel = host.querySelector<HTMLButtonElement>(".shell-select .modal-actions button")!;
    await act(async () => cancel.click());
    expect(useWorkbenchStore.getState().modal).toBeNull();
    const url = location.href;
    const first = host.querySelector<HTMLElement>(".workbench :is(a[href], button, input, [tabindex]):not([tabindex='-1'])")!;
    expect(first.getAttribute("href")).toBe("#workbench-main");
    expect(first.tabIndex).toBe(0);
    const main = host.querySelector<HTMLElement>("#workbench-main")!;
    expect(main.tabIndex).toBe(-1);
    first.focus();
    expect(document.activeElement).toBe(first);
    const activate = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 });
    act(() => { first.dispatchEvent(activate); });
    expect(activate.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(main);
    expect(location.href).toBe(url);
  } finally {
    act(() => root.unmount());
    host.remove();
    restore.mockRestore();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["darwin", "windows", "linux"] as const)("%s 창 이동 단축키는 일반 입력란의 커서 이동과 선택을 가로채지 않는다", async platform => {
  const previous = useWorkbenchStore.getState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const restore = vi.spyOn(SessionController.prototype, "restoreWorkspace").mockResolvedValue(undefined);
  const dispatch = vi.spyOn(SessionController.prototype, "dispatchShortcut").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const controls = document.body.appendChild(document.createElement("div"));
  controls.innerHTML = '<input type="text"><textarea></textarea><div data-leaf-id="pane"><div class="xterm"><textarea></textarea></div></div>';
  const press = (selector: string) => {
    const target = controls.querySelector<HTMLElement>(selector)!;
    target.focus();
    const event = new KeyboardEvent("keydown", {
      key: "ArrowLeft", code: "ArrowLeft", bubbles: true, cancelable: true,
      ...(platform === "darwin" ? { metaKey: true } : { ctrlKey: true, shiftKey: true }),
    });
    act(() => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  try {
    await act(async () => root.render(<Workbench client={client} platform={platform} home="/home/test" />));
    act(() => useWorkbenchStore.setState({ focusedLeafId: "pane", modal: null }));
    expect(press("input")).toBe(false);
    expect(press("textarea")).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(press(".xterm textarea")).toBe(true);
    expect(dispatch).toHaveBeenCalledWith("focus-pane-left");
    await act(async () => {
      useWorkbenchStore.getState().openModal({ kind: "shortcut-help" });
      await import("./Modals");
    });
    expect(press(".xterm textarea")).toBe(false);
    expect(dispatch).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    controls.remove();
    host.remove();
    restore.mockRestore();
    dispatch.mockRestore();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("배치 목록 검색에서 조합 키 229는 팔레트를 열지 않고 조합이 끝난 뒤의 ⌘K만 연다", async () => {
  const previous = useWorkbenchStore.getState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const restore = vi.spyOn(SessionController.prototype, "restoreWorkspace").mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => {
      useWorkbenchStore.getState().setPage("layout");
      await import("./LayoutEditorPage");
    });
    const filter = host.querySelector<HTMLInputElement>(".layout-roster-filter")!;
    filter.focus();
    const press = (keyCode: number) => {
      const event = new KeyboardEvent("keydown", {
        key: keyCode === 229 ? "Process" : "k", code: "KeyK", metaKey: true, keyCode, bubbles: true, cancelable: true,
      });
      act(() => { filter.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const prevented = press(229);
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(prevented).toBe(false);
    expect(document.activeElement).toBe(filter);
    expect(press(75)).toBe(true);
    expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
  } finally {
    act(() => root.unmount());
    host.remove();
    restore.mockRestore();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["compositionstart", "isComposing", "keyCode 229", "blur"])("배치 목록 검색 중 %s Escape는 조합에 맡기고 검색을 지운 뒤에만 화면을 닫는다", async signal => {
  const previous = useWorkbenchStore.getState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const restore = vi.spyOn(SessionController.prototype, "restoreWorkspace").mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => {
      useWorkbenchStore.getState().setPage("layout");
      await import("./LayoutEditorPage");
    });
    const filter = host.querySelector<HTMLInputElement>(".layout-roster-filter")!;
    filter.focus();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(filter, "missing");
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const empty = () => host.querySelector('.layout-roster [role="status"]');
    expect(empty()?.textContent).toBe(t("layoutEditor.roster.noMatches"));
    const escape = (keyCode: number, isComposing = false) => {
      const event = new KeyboardEvent("keydown", { key: "Escape", keyCode, isComposing, bubbles: true, cancelable: true });
      act(() => { filter.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    if (signal === "compositionstart" || signal === "blur") {
      filter.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    }
    const prevented = escape(signal === "keyCode 229" ? 229 : 27, signal === "isComposing");
    expect(useWorkbenchStore.getState().page).toBe("layout");
    expect(prevented).toBe(false);
    expect(filter.value).toBe("missing");
    if (signal === "compositionstart") filter.dispatchEvent(new Event("compositionend", { bubbles: true }));
    if (signal === "blur") {
      filter.blur();
      filter.focus();
      expect(filter.value).toBe("missing");
    }
    expect(escape(27)).toBe(true);
    expect(useWorkbenchStore.getState().page).toBe("layout");
    expect(filter.value).toBe("");
    expect(empty()).toBeNull();
    expect(document.activeElement).toBe(filter);
    expect(escape(27)).toBe(true);
    expect(useWorkbenchStore.getState().page).toBe("terminal");
  } finally {
    act(() => root.unmount());
    host.remove();
    restore.mockRestore();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});
