/**
 * ModalHost(happy-dom): 어느 대화상자든 초점이 안으로 들어오고 Esc로 닫힌다 — 닫기 단추가
 * 없는 검색처럼 바깥 클릭만으로 닫던 것도 키보드로 빠져나올 수 있게.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n";
import type { SessionController } from "../features/terminal/sessionController";
import { makeLeaf } from "../features/terminal/splitTree";
import { usePreferences } from "../store/preferences";
import { useWorkbenchStore, type ModalState } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { useModalFocusReturn } from "./focusTerminal";
import { ModalHost } from "./Modals";

let host: HTMLDivElement;
let root: Root;
const cancelQuit = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useWorkbenchStore.getState().closeModal();
  cancelQuit.mockReset();
  vi.unstubAllGlobals();
});

function TestModals() {
  const modal = useWorkbenchStore(s => s.modal);
  useModalFocusReturn(modal);
  return modal ? <ModalHost platform="darwin" /> : null;
}

function render(controller: Partial<SessionController> = { cancelQuit, quitPending: false, clearSearchHighlights: vi.fn() }): void {
  act(() => root.render(
    <ControllerContext.Provider value={controller as SessionController}>
      <TestModals />
    </ControllerContext.Provider>,
  ));
}

function key(target: Element, init: KeyboardEventInit): void {
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
}

describe("ModalHost", () => {
  it("프로젝트별 다시 묶기에서 취소 다음 Tab으로 긴 미리보기 목록에 진입하고 Shift+Tab으로 돌아온다", () => {
    const applyRegroup = vi.fn();
    render({ applyRegroup });
    const groups = Array.from({ length: 20 }, (_, index) => ({
      key: String(index), title: `project-${index}`, leafIds: [`pane-${index}`], fromTabIds: ["src"],
      keepTabId: null, relayout: false, renamed: false,
    }));
    act(() => useWorkbenchStore.getState().openModal({ kind: "regroup", plan: {
      options: { noProjectTitle: "기타" }, groups, changed: true, tabsBefore: 1, tabsAfter: groups.length,
    } }));
    const list = host.querySelector<HTMLElement>(".regroup-list")!;
    const [apply, cancel] = host.querySelectorAll<HTMLButtonElement>(".regroup-dialog button");
    expect(document.activeElement).toBe(apply);
    cancel.focus();
    key(cancel, { key: "Tab" });
    expect(document.activeElement).toBe(list);
    expect(document.getElementById(list.getAttribute("aria-labelledby")!)).toBe(host.querySelector(".regroup-summary"));
    key(list, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(cancel);
    expect(applyRegroup).not.toHaveBeenCalled();
  });

  it.each(["merge-tab", "move-pane"] as const)("%s 목록과 취소 사이에서 초점을 순환하고 Esc로 호출 위치에 돌아간다", kind => {
    const { tabs } = useWorkbenchStore.getState();
    const opener = document.body.appendChild(document.createElement("button"));
    const move = vi.fn();
    try {
      const source = { kind: "terminal", id: "src", title: "src", root: makeLeaf("a", "va") } as const;
      useWorkbenchStore.setState({ tabs: [source, { kind: "terminal", id: "dst", title: "dst", root: makeLeaf("b", "vb") }] });
      render({ mergeTabs: move, movePaneToTab: move });
      opener.focus();
      act(() => useWorkbenchStore.getState().openModal(kind === "merge-tab" ? { kind, tabId: "src" } : { kind, leafId: "a" }));
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      const list = dialog.querySelector<HTMLElement>('[role="listbox"]')!;
      const cancel = dialog.querySelector<HTMLElement>('[aria-keyshortcuts="Escape"]')!;
      const hint = document.getElementById(dialog.getAttribute("aria-describedby")!)!;
      expect(hint.textContent).toContain("Enter");
      expect(list.getAttribute("aria-describedby")).toBe(hint.id);
      expect(document.activeElement).toBe(list);
      for (const shiftKey of [false, true]) {
        key(list, { key: "Tab", shiftKey });
        expect(document.activeElement).toBe(cancel);
        key(cancel, { key: "Tab", shiftKey });
        expect(document.activeElement).toBe(list);
      }
      for (const keyName of ["Enter", "Escape"]) {
        key(list, { key: keyName, isComposing: true });
        key(list, { key: keyName, repeat: true });
        expect(dialog.isConnected).toBe(true);
      }
      act(() => useWorkbenchStore.setState({ tabs: [source] }));
      expect(document.activeElement).toBe(cancel);
      expect(cancel.getAttribute("aria-describedby")).toBe(hint.id);
      expect(hint.textContent).not.toContain("Enter");
      key(cancel, { key: "Escape" });
      expect(document.activeElement).toBe(opener);
      expect(move).not.toHaveBeenCalled();
    } finally {
      opener.remove();
      act(() => useWorkbenchStore.setState({ tabs }));
    }
  });

  it.each(["Escape", "button"])("시작 셸 선택은 라벨과 안내를 연결하고 %s로 닫으면 실행 없이 호출 위치로 돌아간다", async method => {
    const newTerminal = vi.fn();
    render({ newTerminal });
    const opener = document.body.appendChild(document.createElement("button"));
    try {
      opener.focus();
      await act(async () => { useWorkbenchStore.getState().openModal({ kind: "shell-select" }); });
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      const hint = dialog.getAttribute("aria-describedby")!;
      expect(document.getElementById(hint)?.textContent).toBeTruthy();
      const save = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      expect(save.closest("label")?.htmlFor).toBe(save.id);
      expect(save.getAttribute("aria-describedby")).toBe(hint);
      const cancel = dialog.querySelector<HTMLButtonElement>('[aria-keyshortcuts="Escape"]')!;
      save.focus();
      key(save, { key: "Tab" });
      expect(document.activeElement).toBe(cancel);
      key(cancel, { key: "Tab" });
      const first = dialog.querySelector<HTMLElement>(".shell-select-item") ?? save;
      expect(document.activeElement).toBe(first);
      key(first, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(cancel);
      key(cancel, { key: "Escape", isComposing: true });
      expect(dialog.isConnected).toBe(true);
      if (method === "Escape") key(cancel, { key: "Escape" });
      else act(() => cancel.click());
      expect(document.activeElement).toBe(opener);
      expect(dialog.isConnected).toBe(false);
      expect(newTerminal).not.toHaveBeenCalled();
    } finally {
      opener.remove();
    }
  });

  it.each(["restore", "delete"] as const)("프로젝트 %s 확인에서 초점을 순환하고 Esc로 한 단계씩 돌아간다", async action => {
    const { panes, focusedLeafId } = useWorkbenchStore.getState();
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: async () => [{ id: "work", name: "Work", revision: "1", tabs: 2, bytes: 1024, updated_ms: 0 }],
      open: vi.fn(), remove: vi.fn(),
    };
    const opener = document.body.appendChild(document.createElement("button"));
    try {
      useWorkbenchStore.setState({ focusedLeafId: "a", panes: { a: {
        leafId: "a", viewId: "v", sessionId: "s", workloadId: null, title: "sh",
        cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
      } } });
      render({ projects: projects as unknown as SessionController["projects"] });
      opener.focus();
      await act(async () => { useWorkbenchStore.getState().openModal({ kind: "projects" }); });
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(document.getElementById(dialog.getAttribute("aria-describedby")!)?.textContent).toBeTruthy();
      const name = dialog.querySelector("input")!;
      expect(document.activeElement).toBe(name);
      for (const field of [name, dialog.querySelector("select")!]) {
        expect(field.closest("label")!.htmlFor).toBe(field.id);
      }
      const buttons = dialog.querySelectorAll<HTMLButtonElement>("li button");
      const trigger = buttons[action === "restore" ? 0 : 1];
      act(() => { trigger.click(); });
      const group = dialog.querySelector<HTMLElement>('[role="group"]')!;
      const [cancel, confirm] = group.querySelectorAll("button");
      expect(document.activeElement).toBe(cancel);
      expect(cancel.getAttribute("aria-keyshortcuts")).toBe("Escape");
      for (const button of [cancel, confirm]) {
        expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toContain("Work");
      }
      for (const shiftKey of [false, true]) {
        key(cancel, { key: "Tab", shiftKey });
        expect(document.activeElement).toBe(confirm);
        key(confirm, { key: "Tab", shiftKey });
        expect(document.activeElement).toBe(cancel);
      }
      key(cancel, { key: "Escape", keyCode: 229 });
      expect(group.isConnected).toBe(true);
      key(cancel, { key: "Escape" });
      expect(document.activeElement).toBe(trigger);
      key(trigger, { key: "Escape", repeat: true });
      expect(dialog.isConnected).toBe(true);
      key(trigger, { key: "Escape" });
      expect(dialog.isConnected).toBe(false);
      expect(document.activeElement).toBe(opener);
      expect(projects.open).not.toHaveBeenCalled();
      expect(projects.remove).not.toHaveBeenCalled();
    } finally {
      opener.remove();
      act(() => useWorkbenchStore.setState({ panes, focusedLeafId }));
    }
  });

  it.each(["create", "copy"])("프로젝트가 16개면 %s 요청을 막고 새로고침 후 이름을 유지해 다시 시도한다", async action => {
    const rows = Array.from({ length: 16 }, (_, i) => ({
      id: i ? String(i) : "default", name: i ? "Work " + i : "Default", revision: "1", tabs: 1, bytes: 512, updated_ms: 0,
    }));
    const projects = {
      id: "default", name: "Default", failed: () => action === "copy", subscribe: () => () => undefined,
      list: async () => [...rows], open: vi.fn(), save: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await act(async () => { useWorkbenchStore.getState().openModal({ kind: "projects" }); });
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "새 작업");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const button = (key: string) => [...host.querySelectorAll("button")].find(el => el.textContent === t(key))!;
    const launch = button("project." + action);
    await act(async () => launch.click());
    expect(projects.open).not.toHaveBeenCalled();
    expect(launch.disabled).toBe(true);
    expect(button("project.save").disabled).toBe(false);
    expect(document.getElementById(launch.getAttribute("aria-describedby")!)?.textContent).toBe(t("project.full", { max: 16 }));

    rows.pop();
    await act(async () => button("project.refresh").click());
    expect(input.value).toBe("새 작업");
    expect(launch.disabled).toBe(false);
    expect(launch.hasAttribute("aria-describedby")).toBe(false);
    await act(async () => launch.click());
    expect(projects.open.mock.calls).toEqual([[expect.anything(), "새 작업", ...(action === "copy" ? [true] : [])]]);
  });

  it.each(["이름", "언어"])("프로젝트 저장 중 %s 변경 후 이전 요청의 완료 안내를 표시하지 않는다", async field => {
    const { panes, focusedLeafId } = useWorkbenchStore.getState();
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: vi.fn().mockResolvedValue([]), save: vi.fn().mockResolvedValue(undefined),
    };
    try {
      useWorkbenchStore.setState({ focusedLeafId: "a", panes: { a: {
        leafId: "a", viewId: "v", sessionId: "s", workloadId: null, title: "sh",
        cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
      } } });
      render({ projects: projects as unknown as SessionController["projects"] });
      await act(async () => { useWorkbenchStore.getState().openModal({ kind: "projects" }); });
      const save = [...host.querySelectorAll("button")].find(button => button.textContent === t("project.save"))!;
      const status = host.querySelector("#project-save-status")!;
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      if (field === "이름") projects.save.mockReturnValueOnce(pending);
      else projects.list.mockReturnValueOnce(pending.then(() => []));

      await act(async () => { save.click(); });
      expect(status.textContent).toBe(t("project.loading"));
      const input = host.querySelector<HTMLInputElement>("#project-name")!;
      const locale = host.querySelector<HTMLSelectElement>("#project-locale")!;
      act(() => {
        if (field === "이름") {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Next");
          input.dispatchEvent(new Event("input", { bubbles: true }));
        } else {
          locale.value = "ko_KR.UTF-8";
          locale.dispatchEvent(new Event("change", { bubbles: true }));
        }
      });
      await act(async () => { finish(); });
      expect(field === "이름" ? input.value : locale.value).toBe(field === "이름" ? "Next" : "ko_KR.UTF-8");
      expect(status.textContent).toBe("");
      expect(save.disabled).toBe(false);
      expect(projects.save).toHaveBeenCalledOnce();

      await act(async () => { save.click(); });
      expect(status.textContent).toBe(t("project.saved"));
      if (field === "이름") expect(projects.save.mock.calls[1][1]).toBe("Next");
      else expect(projects.save.mock.calls[1][0].panes.a.environment.LANG).toBe("ko_KR.UTF-8");
    } finally {
      act(() => useWorkbenchStore.setState({ panes, focusedLeafId }));
    }
  });

  it("터미널 시작 전에는 프로젝트 저장·생성·복원을 막고 시작 후 저장할 수 있다", async () => {
    const { panes, focusedLeafId } = useWorkbenchStore.getState();
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: async () => [{ id: "work", name: "Work", revision: "1", tabs: 1, bytes: 1024, updated_ms: 0 }],
      open: vi.fn(), save: vi.fn(), remove: vi.fn(),
    };
    try {
      useWorkbenchStore.setState({ focusedLeafId: "a", panes: { a: {
        leafId: "a", viewId: "v", sessionId: "s", workloadId: null, title: "sh",
        cwd: null, phase: "starting", error: null, usage: null, flowBlocked: false,
      } } });
      render({ projects: projects as unknown as SessionController["projects"] });
      await act(async () => { useWorkbenchStore.getState().openModal({ kind: "projects" }); });
      const input = host.querySelector<HTMLInputElement>("#project-name")!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Next");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const action = (key: string) => [...host.querySelectorAll("button")].find(button => button.textContent === t(key))!;
      const save = action("project.save");
      const create = action("project.create");
      expect(save.disabled).toBe(true);
      expect(create.disabled).toBe(true);
      expect(save.getAttribute("aria-describedby")).toBe("project-save-status");
      expect(document.getElementById("project-save-status")?.textContent).toBe(t("project.starting"));

      act(() => host.querySelector<HTMLButtonElement>(`[aria-label="${t("project.restore")} Work"]`)!.click());
      const restore = action("project.restore");
      expect(restore.disabled).toBe(true);
      expect(projects.open).not.toHaveBeenCalled();
      act(() => action("terminal.close.cancel").click());

      act(() => useWorkbenchStore.getState().panePhase("a", "live"));
      expect(save.disabled).toBe(false);
      expect(create.disabled).toBe(false);
      await act(async () => save.click());
      expect(projects.save).toHaveBeenCalledOnce();
    } finally {
      act(() => useWorkbenchStore.setState({ panes, focusedLeafId }));
    }
  });

  it("프로젝트 이름이 UTF-8 128바이트를 넘으면 사유를 알리고 줄이면 복구한다", async () => {
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: async () => [], open: vi.fn(), save: vi.fn(), remove: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await act(async () => { useWorkbenchStore.getState().openModal({ kind: "projects" }); });
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    const setName = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    setName("한".repeat(43));
    const problem = host.querySelector<HTMLElement>("#project-name-length");
    expect(problem?.textContent).toBe(t("project.nameTooLong", { bytes: 129 }));
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(problem!.id);
    expect(input.getAttribute("aria-errormessage")).toBe(problem!.id);
    const save = [...host.querySelectorAll("button")].find(button => button.textContent === t("project.save"))!;
    expect(save.disabled).toBe(true);

    setName("한".repeat(42));
    expect(host.querySelector("#project-name-length")).toBeNull();
    expect(input.hasAttribute("aria-errormessage")).toBe(false);
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(save.disabled).toBe(false);
  });

  it.each<[ModalState]>([
    [{ kind: "memory-diagnostics", report: "memory report" }],
    [{ kind: "close-panes", leafIds: ["a"] }],
    [{ kind: "quit", sessions: 1 }],
  ])("%j 확인창은 입력 라벨과 설명을 연결하고 Tab 순환 뒤 Esc로 호출 위치에 돌아간다", modal => {
    cancelQuit.mockImplementationOnce(() => useWorkbenchStore.getState().closeModal());
    render();
    const opener = document.body.appendChild(document.createElement("button"));
    try {
      opener.focus();
      act(() => useWorkbenchStore.getState().openModal(modal));
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      const field = dialog.querySelector<HTMLElement>("input, textarea")!;
      expect(dialog.querySelector<HTMLLabelElement>("label")!.htmlFor).toBe(field.id);
      expect(field.getAttribute("aria-describedby")).toBe(dialog.getAttribute("aria-describedby"));
      for (const attr of ["aria-labelledby", "aria-describedby"]) {
        expect(document.getElementById(dialog.getAttribute(attr)!)?.textContent).toBeTruthy();
      }
      const cancel = dialog.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="Escape"]')!;
      expect(document.activeElement).toBe(modal.kind === "memory-diagnostics" ? field : cancel);
      if (modal.kind === "close-panes") act(() => field.click());
      const stops = Array.from(dialog.querySelectorAll<HTMLElement>("input, textarea, button:not(:disabled)"));
      stops[0].focus();
      for (const shiftKey of [false, true]) {
        const order = shiftKey ? stops.slice(1).reverse() : stops.slice(1);
        for (const next of [...order, stops[0]]) {
          key(document.activeElement!, { key: "Tab", shiftKey });
          expect(document.activeElement).toBe(next);
        }
      }
      key(field, { key: "Escape" });
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(opener);
      expect(cancelQuit).toHaveBeenCalledTimes(modal.kind === "quit" ? 1 : 0);
    } finally {
      opener.remove();
    }
  });

  it("팔레트에서 양방향 Tab을 순환하고 반복 Esc는 무시한 뒤 새 Esc로 닫아 호출 위치를 복원한다", () => {
    render();
    const trigger = document.body.appendChild(document.createElement("button"));
    try {
      trigger.focus();
      act(() => useWorkbenchStore.getState().openModal({ kind: "palette" }));
      const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
      expect(document.activeElement).toBe(input);
      key(input, { key: "Tab", shiftKey: true });
      const add = host.querySelector<HTMLButtonElement>(".library-add")!;
      expect(document.activeElement).toBe(add);
      key(add, { key: "Tab" });
      expect(document.activeElement).toBe(input);
      key(input, { key: "Escape", repeat: true });
      expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
      expect(document.activeElement).toBe(input);
      key(input, { key: "Escape" });
      expect(useWorkbenchStore.getState().modal).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it("팔레트에서 ?로 도움말을 열고 닫으면 팔레트를 처음 호출한 버튼으로 돌아간다", () => {
    render();
    const trigger = document.body.appendChild(document.createElement("button"));
    try {
      trigger.focus();
      act(() => useWorkbenchStore.getState().openModal({ kind: "palette" }));
      const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "?");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      key(input, { key: "Enter" });
      const close = host.querySelector<HTMLButtonElement>('[data-kind="shortcut-help"] button')!;
      expect(document.activeElement).toBe(close);
      key(close, { key: "Escape" });
      expect(useWorkbenchStore.getState().modal).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it("앱 정보는 조합·반복 Esc를 무시하고 일반 Esc로 닫아 호출 위치로 돌아간다", () => {
    render();
    const trigger = document.body.appendChild(document.createElement("button"));
    try {
      trigger.focus();
      act(() => useWorkbenchStore.getState().openModal({ kind: "about", version: "1.2.3" }));
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      const close = dialog.querySelector<HTMLButtonElement>("footer button")!;
      const copy = dialog.querySelector<HTMLButtonElement>(".about-version")!;
      expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe(t("app.name"));
      expect(document.activeElement).toBe(close);
      key(close, { key: "Tab" });
      expect(document.activeElement).toBe(copy);
      expect(copy.getAttribute("aria-label")).toContain("v1.2.3");
      for (const flags of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
        key(copy, { key: "Escape", ...flags });
        expect(document.activeElement).toBe(copy);
      }
      key(copy, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(close);
      expect(close.getAttribute("aria-keyshortcuts")).toBe("Escape");
      key(close, { key: "Escape" });
      expect(useWorkbenchStore.getState().modal).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it.each(["Escape", "button", "backdrop"])("단축키 도움말은 제목·안내를 연결하고 초점을 가둔 뒤 %s로 닫으면 호출 단추로 돌린다", (method) => {
    render();
    const trigger = document.body.appendChild(document.createElement("button"));
    try {
      trigger.focus();
      act(() => useWorkbenchStore.getState().openModal({ kind: "shortcut-help" }));
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      const close = dialog.querySelector("button")!;
      const list = dialog.querySelector<HTMLElement>('[role="region"]')!;
      const title = document.getElementById(dialog.getAttribute("aria-labelledby")!)!;
      expect(title.textContent).toBeTruthy();
      expect(list.getAttribute("aria-labelledby")).toBe(title.id);
      expect(list.querySelector("table")!.getAttribute("aria-label")).toBe(title.textContent);
      expect([...list.querySelectorAll("kbd")].some(key => key.textContent === "?")).toBe(true);
      expect(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent).toContain("Esc");
      expect(close.getAttribute("aria-keyshortcuts")).toBe("Escape");
      expect(document.activeElement).toBe(close);
      const disabled = dialog.appendChild(document.createElement("button"));
      disabled.disabled = true;
      const token = dialog.appendChild(document.createElement("input"));
      token.type = "hidden";
      token.tabIndex = 0;
      const hidden = dialog.appendChild(document.createElement("div"));
      hidden.setAttribute("inert", "");
      hidden.appendChild(document.createElement("button"));
      for (const shiftKey of [false, true]) {
        key(close, { key: "Tab", shiftKey });
        expect(document.activeElement).toBe(list);
        trigger.focus();
        expect(document.activeElement).toBe(list);
        key(list, { key: "Tab", shiftKey });
        expect(document.activeElement).toBe(close);
      }
      trigger.focus();
      expect(document.activeElement).toBe(close);
      if (method === "button") act(() => close.click());
      else if (method === "backdrop") act(() => {
        dialog.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      });
      else key(close, { key: "Escape" });
      expect(useWorkbenchStore.getState().modal).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it("모달 밖으로 초점이 이동했을 때 마지막 컨트롤이 비활성화됐으면 첫 유효한 단추로 돌아간다", () => {
    render();
    const outside = document.body.appendChild(document.createElement("button"));
    try {
      outside.focus();
      act(() => useWorkbenchStore.getState().openModal({ kind: "shortcut-help" }));
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      const first = dialog.querySelector("button")!;
      const temporary = dialog.appendChild(document.createElement("button"));
      temporary.focus();
      expect(document.activeElement).toBe(temporary);
      temporary.disabled = true;
      outside.focus();
      expect(document.activeElement).toBe(first);
      key(first, { key: "Escape" });
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("초점이 밖(터미널 입력 칸)에 남은 채 열리면 안으로 옮기고, Esc로 닫는다", () => {
    const terminal = document.createElement("textarea");
    document.body.appendChild(terminal);
    terminal.focus();
    useWorkbenchStore.getState().openModal({ kind: "notice", message: "too large" });
    render();
    expect(host.contains(document.activeElement), "대화상자 안의 단추에 초점").toBe(true);
    key(document.activeElement!, { key: "Escape" });
    expect(useWorkbenchStore.getState().modal).toBeNull();
    terminal.remove();
  });

  it.each<[string, ModalState]>([
    ["검색", { kind: "search" }],
    ["pane 닫기 확인", { kind: "close-panes", leafIds: ["a"] }],
    ["붙여넣기 안내", { kind: "notice", message: "too large" }],
  ])("닫기 단추가 없어도 %s은(는) Esc로 닫힌다", (_name, modal) => {
    useWorkbenchStore.getState().openModal(modal);
    render();
    expect(host.contains(document.activeElement)).toBe(true);
    key(document.activeElement!, { key: "Escape" });
    expect(useWorkbenchStore.getState().modal).toBeNull();
  });

  it("조합 중인 Esc(한글 입력기)와 이미 처리된 Esc는 닫지 않는다", () => {
    useWorkbenchStore.getState().openModal({ kind: "search" });
    render();
    const input = document.activeElement!;
    key(input, { key: "Escape", isComposing: true });
    key(input, { key: "Escape", keyCode: 229 });
    // 이미 다른 처리기가 막은 Esc(WebKit이 조합 확정 때 229 없이 보내는 경우를 멱등으로).
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    act(() => { input.dispatchEvent(handled); });
    expect(useWorkbenchStore.getState().modal?.kind).toBe("search");
  });

  it("종료 확인은 자기 Esc(취소)를 그대로 쓴다 — 취소를 두 번 부르지 않는다", () => {
    useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 1 });
    render();
    key(document.activeElement!, { key: "Escape" });
    expect(cancelQuit).toHaveBeenCalledTimes(1);
  });

  it("다시 묻지 않기를 눌러도 터미널 종료를 처리하는 동안은 기존 설정을 유지한다", async () => {
    const previous = usePreferences.getState().quitBehavior;
    usePreferences.getState().setQuitBehavior("ask");
    let finish!: () => void;
    const confirmQuit = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    try {
      useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 1 });
      render({ confirmQuit });
      act(() => { host.querySelector<HTMLInputElement>(".quit-remember input")!.click(); });
      act(() => { host.querySelector<HTMLButtonElement>(".quit-choice-danger")!.click(); });
      expect(usePreferences.getState().quitBehavior).toBe("ask");
      expect(confirmQuit).toHaveBeenCalledWith(true, { remember: true });
    } finally {
      await act(async () => { finish(); });
      usePreferences.getState().setQuitBehavior(previous);
    }
  });
});


describe("닫기 확인창의 파괴적 선택 표시", () => {
  it.each(["detach", "terminate"])("탭 닫기 확인 중 같은 자리에 연결된 새 세션은 닫지 않는다 (%s)", action => {
    const { panes } = useWorkbenchStore.getState();
    const confirmClosePanes = vi.fn();
    const pane = {
      leafId: "a", viewId: "view", sessionId: "old", workloadId: "work", title: "sh",
      cwd: null, phase: "live" as const, error: null, usage: null, flowBlocked: false,
    };
    try {
      render({ confirmClosePanes });
      act(() => {
        useWorkbenchStore.setState({ panes: { a: pane } });
        useWorkbenchStore.getState().openModal({ kind: "close-panes", tabId: "tab", leafIds: ["a"] });
      });
      const buttons = host.querySelectorAll<HTMLButtonElement>(".close-panes-dialog .overlay-actions button");
      act(() => useWorkbenchStore.setState({ panes: { a: {
        ...pane, viewId: "replacement", sessionId: "new", workloadId: "other",
      } } }));
      act(() => buttons[action === "detach" ? 1 : 2].click());
      expect(confirmClosePanes).not.toHaveBeenCalled();
      expect(host.querySelector('[role="alert"] #notice-message')?.textContent).toBe(t("terminal.close.targetChanged"));
      act(() => useWorkbenchStore.getState().openModal({ kind: "close-panes", tabId: "tab", leafIds: ["a"] }));
      const fresh = host.querySelectorAll<HTMLButtonElement>(".close-panes-dialog .overlay-actions button");
      act(() => fresh[action === "detach" ? 1 : 2].click());
      expect(confirmClosePanes.mock.calls).toEqual([[["a"], action === "terminate", "tab", false]]);
    } finally {
      act(() => useWorkbenchStore.setState({ panes }));
    }
  });

  it.each<[string, ModalState]>([
    ["pane 닫기", { kind: "close-panes", leafIds: ["a"] }],
    ["모든 탭 닫기", { kind: "close-panes", leafIds: ["a"], closeAllTabs: true }],
  ])("%s: 종료만 위험 표시를 갖고 취소·분리는 그대로다", (_name, modal) => {
    render();
    act(() => useWorkbenchStore.getState().openModal(modal));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const [cancel, detach, terminate] = [...dialog.querySelectorAll<HTMLButtonElement>(".overlay-actions button")];
    // 초점은 여전히 취소에 있다 — 위험한 선택으로 초점이 먼저 가지 않는다.
    expect(document.activeElement).toBe(cancel);
    expect(cancel.getAttribute("aria-keyshortcuts")).toBe("Escape");
    expect(cancel.classList.contains("danger")).toBe(false);
    expect(detach.classList.contains("danger")).toBe(false);
    expect(terminate.classList.contains("danger")).toBe(true);
    // 기존 계약은 그대로: 단일 pane에서 "기억"을 켜면 분리가 꺼진다(모든 탭 닫기에는 확인란이 없다).
    if (modal.kind === "close-panes" && !modal.closeAllTabs) {
      expect(detach.disabled).toBe(false);
      act(() => { dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
      expect(detach.disabled).toBe(true);
      expect(terminate.disabled).toBe(false);
    }
  });
});

it.each([{ name: "Tab", shiftKey: false }, { name: "Shift+Tab", shiftKey: true }])("모달의 끝에서 $name도 뒤의 터미널로 빠지지 않고 안에서 순환한다", ({ shiftKey }) => {
  const terminal = document.createElement("textarea");
  document.body.appendChild(terminal);
  try {
    useWorkbenchStore.getState().openModal({ kind: "notice", message: "too large" });
    render();
    const button = host.querySelector<HTMLButtonElement>("button")!;
    expect(document.activeElement).toBe(button);
    const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
    act(() => { button.dispatchEvent(event); });
    // happy-dom은 기본 Tab 이동을 수행하지 않으므로, 막지 못한 경우만 브라우저처럼 뒤로 볼낸다.
    if (!event.defaultPrevented) terminal.focus();
    expect(useWorkbenchStore.getState().modal?.kind).toBe("notice");
    expect(document.activeElement).toBe(button);
    expect(event.defaultPrevented).toBe(true);
  } finally {
    terminal.remove();
  }
});
