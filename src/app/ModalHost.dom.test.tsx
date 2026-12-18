/**
 * ModalHost(happy-dom): 어느 대화상자든 초점이 안으로 들어오고 Esc로 닫힌다 — 닫기 단추가
 * 없는 검색처럼 바깥 클릭만으로 닫던 것도 키보드로 빠져나올 수 있게.
 */

import { act, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n";
import type { SessionController } from "../features/terminal/sessionController";
import { TerminalProjects } from "../store/terminalProjects";
import { mockProject } from "../features/daemon/mockProject";
import type { DaemonClient } from "../features/daemon/client";
import type { TerminalProjectRequest } from "../generated/TerminalProjectRequest";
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
  return modal ? <Suspense fallback={null}><ModalHost platform="darwin" /></Suspense> : null;
}

async function openProjects() {
  await act(async () => { useWorkbenchStore.getState().openModal({ kind: "projects" }); });
  await act(async () => vi.dynamicImportSettled());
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
  it.each([
    [640, 40, true],
    [320, 300, true],
    [320, 40, false],
  ] as const)("일괄 재개 목록이 가로나 세로로 넘칠 때만 키보드로 진입한다 (%d × %d)", (width, height, overflow) => {
    // happy-dom은 레이아웃을 계산하지 않아 목록의 표시 영역과 내용 크기를 지정한다.
    const proto = HTMLUListElement.prototype;
    const sizes = { clientWidth: 320, clientHeight: 40, scrollWidth: width, scrollHeight: height };
    const spies = (Object.keys(sizes) as (keyof typeof sizes)[]).map(key =>
      vi.spyOn(proto, key, "get").mockReturnValue(sizes[key]));
    try {
      useWorkbenchStore.getState().openModal({ kind: "resume-agents", workloadIds: ["task-1"] });
      render();
      const list = host.querySelector<HTMLElement>(".resume-agents-list")!;
      const [cancel, confirm] = host.querySelectorAll<HTMLButtonElement>(".overlay-actions button");
      expect(document.activeElement).toBe(cancel);
      key(cancel, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(overflow ? list : confirm);
      key(document.activeElement!, { key: "Tab" });
      expect(document.activeElement).toBe(cancel);
    } finally {
      spies.forEach(spy => spy.mockRestore());
    }
  });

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

  it("이름이 같은 프로젝트도 현재 저장본 복원과 다른 프로젝트 전환의 저장 동작을 구분해 안내한다", async () => {
    const row = { id: "default", name: "Work", revision: "1", tabs: 2, bytes: 1024, updated_ms: 0 };
    const projects = {
      id: row.id, name: row.name, failed: () => false, subscribe: () => () => undefined,
      list: async () => [row, { ...row, id: "other" }], open: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    const [current, other] = host.querySelectorAll<HTMLButtonElement>(".projects li button:first-of-type");
    const name = host.querySelector<HTMLInputElement>("#project-name")!;
    const editName = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value);
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    editName("Work 2");
    act(() => current.click());
    expect(host.querySelector("#project-confirm")?.textContent).toContain(t("project.restoreHelp"));
    expect(host.querySelector("#project-confirm")?.textContent).toContain(t("project.unsavedSettings"));
    act(() => host.querySelector<HTMLButtonElement>('.projects [role="group"] button')!.click());
    expect(name.value).toBe("Work 2");
    editName(" Work ");
    act(() => other.click());
    expect(host.querySelector("#project-confirm")?.textContent).toContain(t("project.switchHelp"));
    expect(host.querySelector("#project-confirm")?.textContent).not.toContain(t("project.unsavedSettings"));
    expect(projects.open).not.toHaveBeenCalled();
  });

  it("동명 프로젝트 전환 확인에 선택한 저장본의 상세 정보를 유지한다", async () => {
    const rows = [
      { id: "a", name: "Work", revision: "1", tabs: 2, bytes: 1024, updated_ms: 0 },
      { id: "b", name: "Work", revision: "1", tabs: 5, bytes: 4096, updated_ms: 86400000 },
    ];
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: async () => rows, open: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    const [first, second] = host.querySelectorAll(".projects li");
    act(() => second.querySelector("button")!.click());
    const prompt = host.querySelector("#project-confirm")!.textContent;
    expect(prompt).toContain(second.querySelector("small")!.textContent);
    expect(prompt).not.toContain(first.querySelector("small")!.textContent);
    expect(projects.open).not.toHaveBeenCalled();
    const confirm = host.querySelectorAll<HTMLButtonElement>('.projects [role="group"] button')[1];
    await act(async () => { confirm.click(); });
    expect(projects.open).toHaveBeenCalledWith(expect.anything(), rows[1]);
  });

  it("프로젝트 검색 중 제목을 눌러도 첫 Escape는 검색어만 지우고 다음 Escape가 호출 위치로 돌아간다", async () => {
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: async () => [{ id: "work", name: "Work", revision: "1", tabs: 1, bytes: 1024, updated_ms: 0 }],
    };
    const opener = document.body.appendChild(document.createElement("button"));
    try {
      render({ projects: projects as unknown as SessionController["projects"] });
      opener.focus();
      await openProjects();
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(document.activeElement).toBe(dialog.querySelector("#project-name"));
      const search = dialog.querySelector<HTMLInputElement>("#project-search")!;
      search.focus();
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "missing");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(dialog.querySelector("li")).toBeNull();
      dialog.focus();
      key(document.activeElement!, { key: "Escape" });
      expect(dialog.isConnected).toBe(true);
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);
      expect(dialog.querySelector("li strong")?.textContent).toBe("Work");
      key(search, { key: "Escape" });
      expect(dialog.isConnected).toBe(false);
      expect(document.activeElement).toBe(opener);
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
      await openProjects();
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(document.getElementById(dialog.getAttribute("aria-describedby")!)?.textContent).toBeTruthy();
      const name = dialog.querySelector("input")!;
      expect(document.activeElement).toBe(name);
      for (const field of [name, dialog.querySelector("select")!]) {
        expect(field.closest("label")!.htmlFor).toBe(field.id);
      }
      const locale = dialog.querySelector<HTMLSelectElement>("#project-locale")!;
      act(() => {
        locale.value = "ko_KR.UTF-8";
        locale.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const buttons = dialog.querySelectorAll<HTMLButtonElement>("li button");
      const trigger = buttons[action === "restore" ? 0 : 1];
      act(() => { trigger.click(); });
      const group = dialog.querySelector<HTMLElement>('[role="group"]')!;
      const [cancel, confirm] = group.querySelectorAll("button");
      expect(document.activeElement).toBe(cancel);
      expect(cancel.getAttribute("aria-keyshortcuts")).toBe("Escape");
      for (const button of [cancel, confirm]) {
        const description = document.getElementById(button.getAttribute("aria-describedby")!)!.textContent!;
        expect(description).toContain("Work");
        expect(description.includes(t("project.unsavedSettings"))).toBe(action === "restore");
      }
      for (const shiftKey of [false, true]) {
        key(cancel, { key: "Tab", shiftKey });
        expect(document.activeElement).toBe(confirm);
        key(confirm, { key: "Tab", shiftKey });
        expect(document.activeElement).toBe(cancel);
      }
      key(cancel, { key: "Escape", keyCode: 229 });
      expect(group.isConnected).toBe(true);
      // WebKit에서 제목을 클릭하면 바깥 대화상자 자체가 초점을 받는다.
      dialog.focus();
      key(document.activeElement!, { key: "Tab" });
      expect(document.activeElement).toBe(confirm);
      dialog.focus();
      key(document.activeElement!, { key: "Escape" });
      expect(document.activeElement).toBe(trigger);
      expect(locale.value).toBe("ko_KR.UTF-8");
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

  it("저장 전 프로젝트 셸 언어는 닫았다 열어도 같은 창에서만 복원하고 저장 전에는 적용하지 않는다", async () => {
    const { panes, focusedLeafId } = useWorkbenchStore.getState();
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: async () => [{ id: "other", name: "Other", revision: "1", tabs: 1, bytes: 512, updated_ms: 0 }],
      save: vi.fn(), open: vi.fn(),
    };
    const open = async (leafId: string) => {
      await act(async () => {
        useWorkbenchStore.setState({ focusedLeafId: leafId });
      });
      await openProjects();
      return host.querySelector<HTMLSelectElement>("#project-locale")!;
    };
    try {
      const pane = { workloadId: null, title: "sh", cwd: null, phase: "live" as const, error: null, usage: null, flowBlocked: false };
      useWorkbenchStore.setState({ panes: {
        a: { ...pane, leafId: "a", viewId: "v1", sessionId: "s1" },
        b: { ...pane, leafId: "b", viewId: "v2", sessionId: "s2" },
      } });
      render({ projects: projects as unknown as SessionController["projects"] });
      const locale = await open("a");
      act(() => {
        locale.value = "ko_KR.UTF-8";
        locale.dispatchEvent(new Event("change", { bubbles: true }));
      });
      key(locale, { key: "Escape" });
      expect(locale.isConnected).toBe(false);
      const other = await open("b");
      expect(other.value).toBe("");
      const requestSwitch = () => act(() => host.querySelector<HTMLButtonElement>(".projects li button:first-of-type")!.click());
      requestSwitch();
      expect(host.querySelector("#project-confirm")?.textContent).toContain(t("project.unsavedOtherLocale"));
      act(() => host.querySelector<HTMLButtonElement>('.projects [role="group"] button')!.click());
      expect(projects.open).not.toHaveBeenCalled();
      act(() => host.querySelector<HTMLButtonElement>(".projects header button")!.click());
      expect((await open("a")).value).toBe("ko_KR.UTF-8");
      expect(useWorkbenchStore.getState().panes.a.environment?.LANG).toBeUndefined();
      expect(projects.save).not.toHaveBeenCalled();
      await act(async () => host.querySelector<HTMLButtonElement>(".project-actions button")!.click());
      expect(projects.save.mock.calls[0][0].panes.a.environment.LANG).toBe("ko_KR.UTF-8");
      requestSwitch();
      expect(host.querySelector("#project-confirm")?.textContent).not.toContain(t("project.unsavedOtherLocale"));
    } finally {
      act(() => useWorkbenchStore.setState({ panes, focusedLeafId }));
    }
  });

  it("프로젝트 저장 후 목록 갱신이 실패해도 이후 편집한 이름까지 저장됐다고 안내하지 않는다", async () => {
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]),
      save: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    const button = (key: string) => [...host.querySelectorAll("button")].find(el => el.textContent === t(key))!;
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    const edit = (name: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, name);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("project.save").click());
    const alert = host.querySelector("#project-error")!;
    expect(alert.textContent).toBe(t("project.savedListFailed"));
    edit("Next");
    expect(alert.textContent).toContain(t("project.save"));
    expect(alert.textContent).toContain(t("project.refresh"));
    edit("Default");
    expect(alert.textContent).toBe(t("project.savedListFailed"));
    edit("Next");
    await act(async () => button("project.refresh").click());
    expect(input.value).toBe("Next");
    expect(projects.save).toHaveBeenCalledOnce();
    expect(host.querySelector("#project-error")).toBeNull();
  });

  it.each(["save", "delete"] as const)("프로젝트 %s 성공 후 목록 조회만 실패하면 완료된 작업을 반복하지 않고 목록만 복구한다", async action => {
    const row = { id: "work", name: "Work", revision: "1", tabs: 2, bytes: 1024, updated_ms: 0 };
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: vi.fn().mockResolvedValueOnce([row]).mockRejectedValueOnce(new Error("offline"))
        .mockRejectedValueOnce(new Error("still offline"))
        .mockResolvedValueOnce([{ ...row, id: "other", name: "Other" }]),
      save: vi.fn((_state: unknown, name: string) => { projects.name = name; }), remove: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    const button = (key: string) => [...host.querySelectorAll("button")].find(el => el.textContent === t(key))!;
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "내 작업");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    if (action === "delete") act(() => button("project.delete").click());
    await act(async () => button("project." + action).click());

    const alert = host.querySelector<HTMLElement>('.projects [role="alert"]')!;
    expect(alert.textContent).toBe(t(action === "save" ? "project.savedListFailed" : "project.deletedListFailed"));
    expect(host.querySelector("#project-confirm")).toBeNull();
    if (action === "delete") expect(host.querySelector(".projects li")).toBeNull();
    const refresh = button("project.refresh");
    expect(refresh.getAttribute("aria-describedby")).toBe(alert.id);
    await act(async () => refresh.click());
    expect(host.querySelector("#project-error")?.textContent).toBe(
      t(action === "save" ? "project.savedListFailed" : "project.deletedListFailed"),
    );
    expect(host.textContent).not.toContain(t("project.empty"));
    await act(async () => button("project.refresh").click());
    expect(projects.list).toHaveBeenCalledTimes(4);
    expect(projects.save).toHaveBeenCalledTimes(action === "save" ? 1 : 0);
    expect(projects.remove).toHaveBeenCalledTimes(action === "delete" ? 1 : 0);
    expect(input.value).toBe("내 작업");
    expect(host.querySelector('.projects [role="alert"]')).toBeNull();
    expect(host.querySelector(".projects li")?.textContent).toContain("Other");
  });

  it("다른 프로젝트를 삭제하면 편집 중인 이름을 저장하지 않고 삭제 완료를 알린다", async () => {
    const row = { id: "work", name: "Work", revision: "1", tabs: 2, bytes: 1024, updated_ms: 0 };
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: vi.fn().mockResolvedValueOnce([row]).mockResolvedValueOnce([]), remove: vi.fn(), save: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Draft");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => host.querySelector<HTMLButtonElement>(`[aria-label="${t("project.delete")} Work"]`)!.click());
    await act(async () => host.querySelectorAll<HTMLButtonElement>('.projects [role="group"] button')[1].click());
    expect(projects.remove).toHaveBeenCalledWith(row);
    expect(projects.save).not.toHaveBeenCalled();
    expect(input.value).toBe("Draft");
    expect(host.querySelector("#project-save-status")?.textContent).toBe(t("project.deleted"));
  });

  it("삭제 요청 자체가 실패하면 완료로 안내하지 않고 확인창에서 목록을 다시 조회한다", async () => {
    const row = { id: "work", name: "Work", revision: "1", tabs: 2, bytes: 1024, updated_ms: 0 };
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: vi.fn().mockResolvedValue([row]), remove: vi.fn().mockRejectedValue(new Error("offline")),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    act(() => host.querySelector<HTMLButtonElement>(`[aria-label="${t("project.delete")} Work"]`)!.click());
    const group = host.querySelector<HTMLElement>('.projects [role="group"]')!;
    await act(async () => group.querySelectorAll("button")[1].click());
    const alert = host.querySelector('.projects [role="alert"]')!;
    expect(alert.textContent).toBe(t("project.deleteUnconfirmed"));
    expect(alert.textContent).toContain(t("project.refresh"));
    expect(host.querySelector("#project-save-status")?.textContent).not.toContain(t("project.deleted"));
    expect(group.isConnected).toBe(true);
    const refresh = [...group.querySelectorAll("button")].find(button => button.textContent === t("project.refresh"))!;
    await act(async () => refresh.click());
    expect(projects.remove).toHaveBeenCalledOnce();
    expect(projects.list).toHaveBeenCalledTimes(2);
    expect(host.querySelector('.projects [role="alert"]')).toBeNull();
    expect(host.querySelector(".projects li")?.textContent).toContain("Work");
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
    await openProjects();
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
      await openProjects();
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

  it("터미널 시작 중 복구 사본을 막고 시작 후 입력한 이름으로 복사한다", async () => {
    const { panes, focusedLeafId } = useWorkbenchStore.getState();
    const projects = {
      id: "default", name: "Default", failed: () => true, subscribe: () => () => undefined,
      list: async () => [], open: vi.fn(),
    };
    try {
      useWorkbenchStore.setState({ focusedLeafId: "a", panes: { a: {
        leafId: "a", viewId: "v", sessionId: null, workloadId: null, title: "sh",
        cwd: null, phase: "starting", error: null, usage: null, flowBlocked: false,
      } } });
      render({ projects: projects as unknown as SessionController["projects"] });
      await openProjects();
      const input = host.querySelector<HTMLInputElement>("#project-name")!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "복구");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const copy = [...host.querySelectorAll("button")].find(button => button.textContent === t("project.copy"))!;
      expect(copy.disabled).toBe(true);
      expect(document.getElementById(copy.getAttribute("aria-describedby")!)?.textContent).toBe(t("project.starting"));
      act(() => copy.click());
      expect(projects.open).not.toHaveBeenCalled();
      act(() => useWorkbenchStore.getState().paneSessionAssigned("a", "s", "w"));
      expect(copy.disabled).toBe(false);
      expect(copy.hasAttribute("aria-describedby")).toBe(false);
      await act(async () => copy.click());
      expect(projects.open).toHaveBeenCalledWith(expect.anything(), "복구", true);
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
      await openProjects();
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

  it.each(["project.create", "project.save"] as const)("프로젝트 이름의 URL 호스트에 공백 뒤 @가 있어도 입력을 유지하고 수정 후 제출한다 (%s)", async action => {
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: async () => [], open: vi.fn(), save: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    const submit = [...host.querySelectorAll("button")].find(button => button.textContent === t(action))!;
    const setName = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    setName("https://example.org @qa");
    expect(input.value).toBe("https://example.org @qa");
    expect(submit.disabled).toBe(true);
    expect(input.getAttribute("aria-errormessage")).toBe("project-name-unsafe");
    expect(host.querySelector('#project-name-unsafe[role="alert"]')?.textContent).toBe(t("project.nameUnsafe"));
    setName("https://example.org/ @qa");
    expect(submit.disabled).toBe(false);
    expect(input.hasAttribute("aria-errormessage")).toBe(false);
    await act(async () => submit.click());
    expect(action === "project.create" ? projects.open : projects.save)
      .toHaveBeenCalledWith(expect.anything(), "https://example.org/ @qa");
  });

  it.each([
    ["", "project.nameRequired"],
    ["   ", "project.nameRequired"],
    ["Docs\u202e", "project.nameUnsafe"],
  ] as const)("프로젝트 이름 %j의 오류를 알리고 수정 후 새 프로젝트를 연다", async (invalid, message) => {
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: async () => [], open: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    const create = [...host.querySelectorAll("button")].find(button => button.textContent === t("project.create"))!;
    const setName = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    setName(invalid);
    expect(create.disabled).toBe(true);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const warning = host.querySelector<HTMLElement>('.projects [role="alert"]');
    expect(warning).not.toBeNull();
    expect(warning!.textContent).toBe(t(message));
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(warning!.id);
    expect(input.getAttribute("aria-errormessage")).toBe(warning!.id);
    setName("Docs");
    expect(create.disabled).toBe(false);
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(input.hasAttribute("aria-errormessage")).toBe(false);
    expect(warning!.isConnected).toBe(false);
    await act(async () => create.click());
    expect(projects.open).toHaveBeenCalledWith(expect.anything(), "Docs");
  });

  it.each([
    ["project.create", "project.createUnconfirmed"],
    ["project.copy", "project.copyUnconfirmed"],
    ["project.save", "project.saveFailed"],
  ] as const)("%s 실패 후 목록 조회도 실패하면 기존 안내와 이름을 유지하고 수정한 이름으로 재시도한다", async (key, error) => {
    const submit = vi.fn().mockRejectedValueOnce(new Error("write failed")).mockResolvedValueOnce(undefined);
    const projects = {
      id: "default", name: "Default", failed: () => key === "project.copy", subscribe: () => () => undefined,
      list: vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]),
      open: key === "project.save" ? vi.fn() : submit, save: key === "project.save" ? submit : vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    const setName = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const button = (label: typeof key | "project.refresh") => [...host.querySelectorAll("button")].find(b => b.textContent === t(label))!;
    const alert = () => host.querySelector('#project-error[role="alert"]')?.textContent;
    setName(" Docs ");
    await act(async () => button(key).click());
    expect(alert()).toContain(t(error));
    await act(async () => button("project.refresh").click());
    expect(input.value).toBe(" Docs ");
    expect(alert()).toContain(t("project.listFailed"));
    expect(alert()).toContain(t(error));
    expect(submit).toHaveBeenCalledOnce();
    setName(" Docs 2 ");
    await act(async () => button(key).click());
    expect(submit.mock.calls.map(([, name]) => name)).toEqual(["Docs", "Docs 2"]);
    expect(alert() ?? "").not.toContain(t(error));
    expect(alert() ?? "").not.toContain(t("project.listFailed"));
  });

  it.each(["성공", "실패"])("생성 중 닫은 프로젝트 창의 늦은 %s 응답이 다시 연 창의 초안을 바꾸지 않는다", async outcome => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    const projects = new TerminalProjects({
      async terminalProject(request: TerminalProjectRequest) {
        if (request.action === "write" && request.name === "First") {
          started();
          await gate;
          if (outcome === "실패") throw Error("offline");
        }
        return mockProject(request);
      },
    } as DaemonClient);
    await projects.save(useWorkbenchStore.getState());
    const open = vi.spyOn(projects, "open");
    render({ projects });
    await openProjects();
    const name = () => host.querySelector<HTMLInputElement>("#project-name")!;
    const edit = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name(), value);
      name().dispatchEvent(new Event("input", { bubbles: true }));
    });
    edit("First");
    await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === t("project.create"))!.click(); });
    await writing;
    expect(name().readOnly).toBe(true);
    key(name(), { key: "Escape" });
    expect(name()).toBeNull();
    await openProjects();
    edit("Second");
    await act(async () => {
      release();
      const request = open.mock.results[0].value;
      if (outcome === "성공") await expect(request).resolves.toBeUndefined();
      else await expect(request).rejects.toThrow("offline");
    });
    expect(reload).not.toHaveBeenCalled();
    expect(name().value).toBe("Second");
    expect(host.querySelector("#project-error")).toBeNull();
    expect(host.querySelector("#project-save-status")?.textContent).toBe("");
    expect((await projects.list()).filter(row => row.name === "First")).toHaveLength(outcome === "성공" ? 1 : 0);
  });

  it.each(["project.create", "project.copy"] as const)("프로젝트 생성 중 중복 제출을 막고 실패하면 입력한 이름으로 다시 열도록 안내한다 (%s)", async key => {
    let conflict = key === "project.copy";
    let rejectOpen!: (error: Error) => void;
    const projects = {
      id: "default", name: "Default", failed: () => conflict, subscribe: () => () => undefined,
      list: async () => [], save: vi.fn(),
      open: vi.fn().mockReturnValueOnce(new Promise<void>((_, reject) => { rejectOpen = reject; })).mockResolvedValueOnce(undefined),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    const create = [...host.querySelectorAll("button")].find(button => button.textContent === t(key))!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " Docs ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => { create.click(); create.click(); });
    expect(projects.open).toHaveBeenCalledOnce();
    expect(create.disabled).toBe(true);
    expect(input.readOnly).toBe(true);
    await act(async () => rejectOpen(new Error("offline")));
    expect(input.value).toBe(" Docs ");
    expect(input.readOnly).toBe(false);
    expect(create.disabled).toBe(false);
    expect(host.querySelector("#project-error")?.textContent).toContain(t(key));
    expect(host.querySelector("#project-error")?.textContent).toContain(t("project.refresh"));
    create.focus();
    const descriptions = (button: HTMLButtonElement) => button.getAttribute("aria-describedby")?.split(" ") ?? [];
    expect(descriptions(create)).toContain("project-error");
    if (conflict) {
      const other = [...host.querySelectorAll("button")].find(button => button.textContent === t("project.create"))!;
      expect(descriptions(other)).not.toContain("project-error");
    }
    conflict = false;
    await act(async () => create.click());
    expect(projects.open).toHaveBeenCalledTimes(2);
    expect(projects.open).toHaveBeenLastCalledWith(expect.anything(), "Docs", ...(key === "project.copy" ? [true] : []));
    expect(projects.save).not.toHaveBeenCalled();
    expect(host.querySelector("#project-error")).toBeNull();
    if (create.isConnected) expect(descriptions(create)).not.toContain("project-error");
  });

  it.each(["NFC", "NFD"] as const)("현재 작업공간 이름과 한글 조합 방식만 다르면 생성과 복사를 막는다 (%s)", async form => {
    const projects = {
      id: "default", name: "서버 개발".normalize(form), failed: () => true, subscribe: () => () => undefined,
      list: async () => [], open: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    const other = "서버 개발".normalize(form === "NFC" ? "NFD" : "NFC");
    const change = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    change(other);
    expect(input.value).toBe(other);
    for (const key of ["project.create", "project.copy"]) {
      const button = [...host.querySelectorAll("button")].find(b => b.textContent === t(key))!;
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("aria-describedby")).toContain("project-name-help");
    }
    expect(host.querySelector("#project-name-help")?.textContent).toContain(t("project.nameUnchanged"));
    change(other + " 2");
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === t("project.create"))!.click());
    expect(projects.open).toHaveBeenCalledWith(expect.anything(), other + " 2");
  });

  it("현재 프로젝트 이름에 앞뒤 공백만 추가하면 생성할 수 없는 이유를 알리고 이름을 바꾸면 열린다", async () => {
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: async () => [], open: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    const action = (key: string) => [...host.querySelectorAll("button")].find(button => button.textContent === t(key))!;
    const create = action("project.create");
    const setName = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    setName(" Default ");
    expect(input.value).toBe(" Default ");
    expect(create.disabled).toBe(true);
    expect(action("project.save").disabled).toBe(false);
    expect(projects.open).not.toHaveBeenCalled();
    const hint = document.getElementById(create.getAttribute("aria-describedby")!);
    expect(hint?.querySelector('[role="status"]')?.textContent).toContain(t("project.nameUnchanged"));
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(hint!.id);
    setName(" Default 2 ");
    expect(hint?.textContent).not.toContain(t("project.nameUnchanged"));
    expect(create.disabled).toBe(false);
    expect(create.hasAttribute("aria-describedby")).toBe(false);
    await act(async () => create.click());
    expect(projects.open).toHaveBeenCalledOnce();
    expect(projects.open).toHaveBeenCalledWith(expect.anything(), "Default 2");
  });

  it("프로젝트 이름이 UTF-8 128바이트를 넘으면 사유를 알리고 줄이면 복구한다", async () => {
    const projects = {
      id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
      list: async () => [], open: vi.fn(), save: vi.fn(), remove: vi.fn(),
    };
    render({ projects: projects as unknown as SessionController["projects"] });
    await openProjects();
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

  it("앱 정보를 새 버전으로 다시 열면 이전 버전의 복사 완료를 표시하지 않는다", async () => {
    let finish!: () => void;
    const writeText = vi.fn().mockResolvedValue(undefined)
      .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render();
    const open = (version: string) => act(() => useWorkbenchStore.getState().openModal({ kind: "about", version }));
    const copy = () => host.querySelector<HTMLButtonElement>(".about-version")!;
    open("1.2.3");
    act(() => copy().click());
    open("1.2.3-custom");
    expect(copy().textContent).toContain("1.2.3-custom");
    await act(async () => finish());
    expect(host.querySelector('[role="status"]')).toBeNull();
    await act(async () => copy().click());
    expect(writeText).toHaveBeenLastCalledWith(`${t("app.name")} v1.2.3-custom`);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("terminal.contextMenu.copied"));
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
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe(t("app.name"));
      const description = document.getElementById(dialog.getAttribute("aria-describedby") ?? "");
      expect(description?.textContent).toBe(t("about.summary"));
      expect(dialog.contains(description)).toBe(true);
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

  it("종료 요청 실패 후 취소 버튼에서 다시 탐색하고 Esc로 호출 위치에 돌아간다", async () => {
    let finish!: () => void;
    const confirmQuit = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    cancelQuit.mockImplementationOnce(() => useWorkbenchStore.getState().closeModal());
    render({ confirmQuit, cancelQuit });
    const opener = document.body.appendChild(document.createElement("button"));
    try {
      opener.focus();
      act(() => useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 1 }));
      const cancel = host.querySelector<HTMLButtonElement>(".quit-cancel")!;
      const keep = host.querySelector<HTMLButtonElement>(".quit-choice")!;
      expect(document.activeElement).toBe(cancel);
      key(cancel, { key: "Tab" });
      expect(document.activeElement).toBe(keep);
      act(() => keep.click());
      expect(keep.disabled).toBe(true);
      // 모든 조작이 비활성인 동안 Tab을 누르면 모달 자체가 초점을 받는다.
      key(document.activeElement!, { key: "Tab" });
      expect(document.activeElement).toBe(host.querySelector('[role="dialog"]'));
      await act(async () => finish());
      expect(document.activeElement).toBe(cancel);
      key(cancel, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(host.querySelector("#quit-remember"));
      key(document.activeElement!, { key: "Escape" });
      expect(document.activeElement).toBe(opener);
    } finally { opener.remove(); }
  });

  it("종료 진행과 실패를 모달 안에서 알리고 재시도 성공 시 안내도 닫는다", async () => {
    let finish!: () => void;
    const confirmQuit = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 1 });
    render({ confirmQuit });
    const status = host.querySelector('[role="dialog"] [role="status"]');
    act(() => host.querySelector<HTMLButtonElement>(".quit-choice")!.click());
    expect(status?.textContent).toBe(t("quit.keeping"));
    expect(status?.closest('[aria-busy="true"]')).toBeNull();
    await act(async () => finish());
    expect(status?.textContent).toBe(t("quit.exitFailed"));
    act(() => host.querySelector<HTMLButtonElement>(".quit-choice-danger")!.click());
    expect(status?.textContent).toBe(t("quit.terminating"));
    await act(async () => {
      useWorkbenchStore.getState().closeModal();
      finish();
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("앱 종료 준비 중에는 유지 선택에 진행 상태를 표시한다", async () => {
    let finish!: () => void;
    const confirmQuit = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 1 });
    render({ confirmQuit });
    const keep = host.querySelector<HTMLButtonElement>(".quit-choice:not(.quit-choice-danger)")!;
    const label = () => keep.querySelector("strong")?.textContent;
    act(() => keep.click());
    try {
      expect(confirmQuit).toHaveBeenCalledWith(false, { remember: false });
      expect(keep.disabled).toBe(true);
      expect(label()).toBe(t("quit.keeping"));
    } finally {
      // 종료 요청 실패 시 컨트롤러는 오류를 알리고 창을 그대로 둔다.
      await act(async () => finish());
    }
    expect(keep.disabled).toBe(false);
    expect(label()).toBe(t("quit.keep"));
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
  it("비활성 탭 닫기 확인에는 현재 탭이 아닌 닫을 탭 이름을 설명한다", () => {
    const { tabs, activeTabId } = useWorkbenchStore.getState();
    try {
      useWorkbenchStore.setState({
        activeTabId: "dev",
        tabs: [
          { kind: "terminal", id: "dev", title: "Development", root: makeLeaf("a", "va") },
          { kind: "terminal", id: "prod", title: "Production", root: makeLeaf("b", "vb") },
        ],
      });
      useWorkbenchStore.getState().openModal({ kind: "close-panes", tabId: "prod", leafIds: ["b"] });
      render();
      const dialog = host.querySelector('[role="dialog"]')!;
      const description = document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent;
      expect(description).toContain(t("app.closeTab", { title: "Production" }));
      expect(description).not.toContain("Development");
      expect(description).toContain(t("terminal.close.description", { n: 1 }));
    } finally {
      act(() => useWorkbenchStore.setState({ tabs, activeTabId }));
    }
  });

  it.each(["detach", "terminate"])("탭 닫기 확인 중 다른 탭으로 이동한 터미널은 닫지 않는다 (%s)", action => {
    const { tabs, panes, activeTabId, focusedLeafId } = useWorkbenchStore.getState();
    const confirmClosePanes = vi.fn();
    try {
      useWorkbenchStore.setState({
        tabs: [
          { kind: "terminal", id: "src", title: "Source", root: makeLeaf("a", "va", "session") },
          { kind: "terminal", id: "dst", title: "Destination", root: null },
        ],
        activeTabId: "src", focusedLeafId: "a",
        panes: { a: { leafId: "a", viewId: "va", sessionId: "session", workloadId: "work", title: "sh",
          cwd: null, phase: "live", error: null, usage: null, flowBlocked: false } },
      });
      useWorkbenchStore.getState().openModal({ kind: "close-panes", tabId: "src", leafIds: ["a"] });
      render({ confirmClosePanes });
      act(() => { expect(useWorkbenchStore.getState().movePaneToTab("a", "dst", "split")).toBe(true); });
      const buttons = host.querySelectorAll<HTMLButtonElement>(".close-panes-dialog .overlay-actions button");
      act(() => buttons[action === "detach" ? 1 : 2].click());
      expect(confirmClosePanes).not.toHaveBeenCalled();
      expect(host.querySelector("#notice-message")?.textContent).toBe(t("terminal.close.targetChanged"));
    } finally {
      act(() => useWorkbenchStore.setState({ tabs, panes, activeTabId, focusedLeafId }));
    }
  });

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
