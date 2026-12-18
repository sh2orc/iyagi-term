import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../store/workbenchStore";
import { PROJECT_POINTER } from "../store/workspaceStorage";
import { App } from "./App";

vi.mock("./Workbench", () => ({
  Workbench: () => <main>{useWorkbenchStore(s => s.settingsGroup)}</main>,
}));
vi.mock("../features/mobile/MobileApp", () => ({ MobileApp: () => <main>mobile</main> }));

it("복사한 프로젝트에서 뒤로·앞으로 이동해도 원본의 같은 ID 탭으로 전환하지 않는다", async () => {
  const original = useWorkbenchStore.getState();
  const pointer = localStorage.getItem(PROJECT_POINTER);
  const state = history.state;
  const url = location.href;
  const root = createRoot(document.createElement("div"));
  const copy = "12345678-1234-1234-1234-123456789abc";
  const tabs = ["one", "two"].map(id => ({ kind: "terminal" as const, id, title: id, root: null }));
  try {
    localStorage.removeItem(PROJECT_POINTER);
    history.replaceState(null, "", "/index.html?preview=1");
    useWorkbenchStore.setState({ tabs, activeTabId: "one", focusedLeafId: null, page: "terminal" });
    await act(async () => root.render(<App key="original" />));
    await act(async () => useWorkbenchStore.getState().setActiveTab("two"));
    await act(async () => history.back());
    expect(useWorkbenchStore.getState().activeTabId).toBe("one");
    await act(async () => history.forward());
    expect(useWorkbenchStore.getState().activeTabId).toBe("two");
    await act(async () => useWorkbenchStore.getState().openSettings("profiles"));

    // 프로젝트 전환은 선택 포인터를 쓰고 같은 URL에서 앱을 다시 로드한다.
    await act(async () => root.render(null));
    localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: copy, revision: "1" }));
    useWorkbenchStore.setState({ page: "terminal", settingsGroup: null, activeTabId: "two" });
    await act(async () => root.render(<App key="copy" />));
    await act(async () => history.back());
    expect(useWorkbenchStore.getState().page).toBe("terminal");
    await act(async () => history.back());
    expect(useWorkbenchStore.getState().activeTabId).toBe("two");
    await act(async () => history.forward());
    await act(async () => history.forward());
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "profiles", activeTabId: "two" });
    expect(JSON.parse(localStorage.getItem(PROJECT_POINTER)!).id).toBe(copy);
  } finally {
    act(() => root.unmount());
    if (pointer === null) localStorage.removeItem(PROJECT_POINTER);
    else localStorage.setItem(PROJECT_POINTER, pointer);
    history.replaceState(state, "", url);
    useWorkbenchStore.setState(original, true);
  }
});

it("알 수 없는 화면이 방문 기록에 있어도 유효한 설정 링크로 진입한다", async () => {
  const original = useWorkbenchStore.getState();
  const state = history.state;
  const url = location.href;
  const root = createRoot(document.createElement("div"));
  try {
    useWorkbenchStore.setState({ page: "terminal", settingsGroup: null });
    history.replaceState({ iyagiWorkbench: { page: "unknown" } }, "", "/index.html#settings-title");
    await act(async () => root.render(<App />));
    expect(useWorkbenchStore.getState().page).toBe("settings");
    expect(useWorkbenchStore.getState().settingsGroup).toBe("general");
    expect(history.state.iyagiWorkbench.page).toBe("settings");
  } finally {
    act(() => root.unmount());
    history.replaceState(state, "", url);
    useWorkbenchStore.setState(original, true);
  }
});

it("좁은 브라우저에서 설정 URL 새로고침 후 뒤로 갔다 앞으로 가도 같은 그룹을 연다", async () => {
  const original = useWorkbenchStore.getState();
  const width = window.innerWidth;
  const url = location.href;
  const state = history.state;
  const container = document.createElement("div");
  const root = createRoot(container);
  const push = vi.spyOn(history, "pushState");
  // 화면 전환 후 React.lazy의 동적 import와 Suspense 갱신까지 기다린다.
  const settleScreen = () => act(async () => vi.dynamicImportSettled());
  try {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    // 새로고침 시 앱 상태는 초기화되고 브라우저의 URL과 방문 기록은 남는다.
    const base = { activeTabId: null, focusedLeafId: null, automationLeafId: null };
    history.replaceState({ iyagiWorkbench: { ...base, page: "terminal", settingsGroup: null } }, "", "/index.html?preview=2");
    history.pushState({ iyagiWorkbench: { ...base, page: "settings", settingsGroup: "profiles" } }, "", "#settings-title");
    const settingsUrl = location.href;
    push.mockClear();
    await act(async () => root.render(<StrictMode><App /></StrictMode>));
    await settleScreen();
    expect.soft(container.textContent).toBe("profiles");
    await act(async () => history.back());
    await settleScreen();
    expect(container.textContent).toBe("mobile");
    await act(async () => history.forward());
    await settleScreen();
    expect(location.href).toBe(settingsUrl);
    expect(container.textContent).toBe("profiles");
    expect(push).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    push.mockRestore();
    history.replaceState(state, "", url);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    useWorkbenchStore.setState(original, true);
  }
});

it("프로젝트 전환 후 늦게 복원된 첫 탭이 원본 프로젝트의 방문 기록을 덮어쓰지 않는다", async () => {
  const original = useWorkbenchStore.getState();
  const pointer = localStorage.getItem(PROJECT_POINTER);
  const state = history.state;
  const url = location.href;
  const root = createRoot(document.createElement("div"));
  const copy = "12345678-1234-1234-1234-123456789abc";
  const tabs = ["one", "two"].map(id => ({ kind: "terminal" as const, id, title: id, root: null }));
  const entry = {
    projectId: "default", page: "terminal", activeTabId: "one", focusedLeafId: null,
    settingsGroup: null, automationLeafId: null,
  };
  try {
    history.replaceState({ iyagiWorkbench: entry, iyagiPosition: 3 }, "", "/index.html?preview=1");
    localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: copy, revision: "1" }));
    useWorkbenchStore.setState({ tabs: [], page: "terminal", activeTabId: null, focusedLeafId: null });
    await act(async () => root.render(<App />));
    await act(async () => useWorkbenchStore.setState({ tabs, activeTabId: "two" }));
    expect(history.state.iyagiWorkbench).toEqual(entry);

    await act(async () => useWorkbenchStore.getState().setActiveTab("one"));
    expect(history.state.iyagiWorkbench).toMatchObject({ projectId: copy, activeTabId: "one" });
    await act(async () => useWorkbenchStore.getState().openSettings("profiles"));
    expect(location.hash).toBe("#settings/profiles");
    await act(async () => history.back());
    expect(location.hash).toBe("");
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "terminal", activeTabId: "one" });
    await act(async () => history.back());
    expect(history.state.iyagiWorkbench).toEqual(entry);
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "terminal", activeTabId: "two" });
    await act(async () => history.forward());
    expect(history.state.iyagiWorkbench.projectId).toBe(copy);
    expect(useWorkbenchStore.getState().activeTabId).toBe("one");
    await act(async () => history.forward());
    expect(location.hash).toBe("#settings/profiles");
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "profiles" });
  } finally {
    act(() => root.unmount());
    if (pointer === null) localStorage.removeItem(PROJECT_POINTER);
    else localStorage.setItem(PROJECT_POINTER, pointer);
    history.replaceState(state, "", url);
    useWorkbenchStore.setState(original, true);
  }
});

it("같은 프로젝트의 탭을 늦게 불러와도 방문 기록의 선택과 앞으로 가기를 유지한다", async () => {
  const original = useWorkbenchStore.getState();
  const pointer = localStorage.getItem(PROJECT_POINTER);
  const state = history.state;
  const root = createRoot(document.createElement("div"));
  const tabs = ["one", "two"].map(id => ({ kind: "terminal" as const, id, title: id, root: null }));
  const entry = {
    projectId: "default", page: "terminal", activeTabId: "one", focusedLeafId: null,
    settingsGroup: null, automationLeafId: null,
  };
  try {
    localStorage.removeItem(PROJECT_POINTER);
    history.replaceState({ iyagiWorkbench: entry }, "");
    history.pushState({ iyagiWorkbench: { ...entry, activeTabId: "two" } }, "");
    await act(async () => history.back());
    useWorkbenchStore.setState({ tabs: [], page: "terminal", activeTabId: null, focusedLeafId: null });
    await act(async () => root.render(<StrictMode><App /></StrictMode>));
    await act(async () => useWorkbenchStore.setState({ tabs, activeTabId: "two" }));
    expect(useWorkbenchStore.getState().activeTabId).toBe("one");
    expect(history.state.iyagiWorkbench).toEqual(entry);
    await act(async () => history.forward());
    expect(useWorkbenchStore.getState().activeTabId).toBe("two");
  } finally {
    act(() => root.unmount());
    if (pointer === null) localStorage.removeItem(PROJECT_POINTER);
    else localStorage.setItem(PROJECT_POINTER, pointer);
    history.replaceState(state, "");
    useWorkbenchStore.setState(original, true);
  }
});

it("좁은 화면에서 자동 입력을 복원할 때 글꼴을 기다리는 동안 화면 코드도 읽는다", async () => {
  const original = useWorkbenchStore.getState();
  const state = history.state;
  const container = document.createElement("div");
  const root = createRoot(container);
  const loadPage = vi.fn(() => ({ AutomationPagePlainTab: () => null }));
  vi.doMock("../features/automation/AutomationPagePlainTab", loadPage);
  vi.stubGlobal("innerWidth", 320);
  let finish!: () => void;
  const fonts = new Promise<void>(resolve => { finish = resolve; });
  try {
    history.replaceState({ iyagiWorkbench: { page: "automation", automationLeafId: null } }, "");
    await act(async () => root.render(<App loadFonts={() => fonts} />));
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(container.querySelector(".app-startup")).not.toBeNull();
    await act(async () => vi.dynamicImportSettled());
    expect(loadPage).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(container.querySelector(".app-startup")).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    vi.doUnmock("../features/automation/AutomationPagePlainTab");
    history.replaceState(state, "");
    useWorkbenchStore.setState(original, true);
  }
});
