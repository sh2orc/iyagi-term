import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { resolveLanguage, t, useI18nStore } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import type { SessionController } from "../features/terminal/sessionController";
import { ControllerContext } from "./controllerContext";
import { ProjectDialog } from "./ProjectDialog";

// 대화상자는 날짜를 시스템 로캘이 아니라 앱 언어로 적는다.
const appLanguage = () => resolveLanguage(useI18nStore.getState().language);

function warnsOnUnload() {
  return !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
}

it("프로젝트 16개를 표시할 때 터미널 제목 갱신은 건너뛰고 언어 저장은 최신 제목을 유지한다", async () => {
  const previous = useWorkbenchStore.getState();
  const rows = Array.from({ length: 16 }, (_, i) => ({
    id: String(i), name: `Project ${i}`, revision: "1", tabs: 1, bytes: 1024, updated_ms: i,
  }));
  const projects = {
    id: "0", name: rows[0].name, failed: () => false, subscribe: () => () => undefined,
    list: async () => rows, save: vi.fn(),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let commits = 0;
  try {
    useWorkbenchStore.setState({ focusedLeafId: "a", panes: { a: {
      leafId: "a", viewId: "view-a", sessionId: "s", workloadId: null, title: "sh",
      cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
    } } });
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <Profiler id="projects" onRender={() => { commits++; }}><ProjectDialog /></Profiler>
      </ControllerContext.Provider>,
    ));
    expect(host.querySelectorAll("li")).toHaveLength(16);
    commits = 0;
    for (let i = 1; i <= 10; i++) {
      act(() => useWorkbenchStore.getState().paneTerminalTitle("a", `build ${i}`));
    }
    expect(commits).toBe(0);
    const locale = host.querySelector<HTMLSelectElement>("#project-locale")!;
    expect(warnsOnUnload()).toBe(false);
    act(() => {
      locale.value = "ko_KR.UTF-8";
      locale.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(warnsOnUnload()).toBe(true);
    const save = [...host.querySelectorAll("button")].find(b => b.textContent === t("project.save"))!;
    await act(async () => save.click());
    expect(warnsOnUnload()).toBe(false);
    expect(projects.save.mock.calls[0][0].panes.a).toMatchObject({
      title: "build 10", environment: { LANG: "ko_KR.UTF-8" },
    });
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState(previous);
  }
});

it("프로젝트 이름 입력과 복원 실패 시 변경 없는 목록의 행을 다시 렌더링하지 않는다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rows = Array.from({ length: 16 }, (_, i) => ({
    id: String(i), name: `Project ${i}`, revision: "1", tabs: 2, bytes: 1024, updated_ms: i,
  }));
  const projects = {
    id: "0", name: rows[0].name, failed: () => false, subscribe: () => () => undefined,
    list: async () => rows,
    open: vi.fn().mockRejectedValue(new Error("revision changed")),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const format = vi.spyOn(Date.prototype, "toLocaleString");
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    expect(host.querySelectorAll("li")).toHaveLength(rows.length);
    expect(format).toHaveBeenCalledTimes(rows.length);
    format.mockClear();
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (const letter of "abcdefghij") {
      act(() => {
        set.call(input, input.value + letter);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    expect(input.value).toBe("Project 0abcdefghij");
    expect(format).toHaveBeenCalledTimes(0);
    act(() => host.querySelector<HTMLButtonElement>("li:last-child button")!.click());
    expect(host.querySelector("#project-confirm strong")?.textContent).toBe("Project 15");
    const restore = host.querySelector<HTMLButtonElement>('[role="group"] button:nth-of-type(2)')!;
    act(() => restore.click());
    expect(host.querySelector("ul")!.hidden).toBe(true);
    expect(restore.disabled).toBe(true);
    await act(async () => {});
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(restore.disabled).toBe(false);
    expect(format).toHaveBeenCalledTimes(0);
  } finally {
    act(() => root.unmount());
    format.mockRestore();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([16, 1000])("프로젝트 %i개에서 검색·이름 입력 중 복구 충돌과 만료 시각을 다시 계산하지 않는다", async size => {
  let reads = 0;
  const rows = Array.from({ length: size }, (_, i) => ({
    get id() { reads++; return String(i); },
    name: `Project ${i}`, revision: "1", tabs: 1, bytes: 1024, updated_ms: i,
  }));
  const deleted = Array.from({ length: 32 }, (_, i) => ({
    id: `old-${i}`, revision: `rev-${i}`, name: `Old ${i}`, expires_ms: Date.now() + 300_000 + i * 1000,
  }));
  const projects = {
    id: String(size - 1), name: "Last", failed: () => false, subscribe: () => () => undefined,
    list: async (onDeleted: (items: typeof deleted) => void) => { onDeleted(deleted.slice()); return rows; },
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const format = vi.spyOn(Date.prototype, "toLocaleTimeString");
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    expect(host.querySelectorAll('[id^="undo-rev-"]')).toHaveLength(32);
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    reads = 0;
    format.mockClear();
    for (const id of ["project-name", "project-search"]) {
      const input = host.querySelector<HTMLInputElement>(`#${id}`)!;
      for (const letter of "Project") act(() => {
        set.call(input, input.value + letter);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    expect(reads).toBe(0);
    expect(format).not.toHaveBeenCalled();
    deleted[0] = { ...deleted[0], id: "0", expires_ms: deleted[0].expires_ms + 60_000 };
    await act(async () => host.querySelector<HTMLButtonElement>("#project-full ~ button")!.click());
    expect(host.querySelector("#undo-rev-0")?.textContent).toContain(t("project.undoIdConflict"));
    expect(host.querySelector("#undo-rev-0")?.textContent).toContain(new Date(deleted[0].expires_ms).toLocaleTimeString(appLanguage()));
  } finally {
    act(() => root.unmount());
    format.mockRestore();
    host.remove();
  }
});

it.each([16, 17, 100, 1000])("동일한 프로젝트 %i개를 새로고침하거나 검색할 때 행을 다시 만들지 않는다", async size => {
  // 실제 데몬은 최대 16개만 반환한다. 초과 목록은 렌더링 부하 측정용이다.
  const rows = Array.from({ length: size }, (_, i) => ({
    id: String(i), name: `Project ${i}`, revision: "1", tabs: 2, bytes: 1024, updated_ms: i,
  }));
  const projects = {
    id: "0", name: rows[0].name, failed: () => false, subscribe: () => () => undefined,
    list: vi.fn(async () => rows.map(row => ({ ...row }))),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const format = vi.spyOn(Date.prototype, "toLocaleString");
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    expect(host.querySelectorAll("li")).toHaveLength(size);
    expect(format).toHaveBeenCalledTimes(size);
    format.mockClear();
    const refresh = host.querySelector<HTMLButtonElement>("#project-full ~ button")!;
    act(() => refresh.click());
    expect(refresh.disabled).toBe(true);
    await act(async () => {});
    expect(projects.list).toHaveBeenCalledTimes(2);
    expect(refresh.disabled).toBe(false);
    expect(format).toHaveBeenCalledTimes(0);

    const search = host.querySelector<HTMLInputElement>("#project-search")!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const typeSearch = (value: string) => act(() => {
      set.call(search, value);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // 기존에는 모든 행이 일치하는 7회 입력에 날짜를 7 × size번 다시 포맷했다.
    for (const letter of "Project") typeSearch(search.value + letter);
    expect(host.querySelectorAll("li")).toHaveLength(size);
    expect(format).toHaveBeenCalledTimes(0);
    typeSearch(`Project ${size - 1}`);
    expect(host.querySelectorAll("li")).toHaveLength(1);
    typeSearch("");
    expect(host.querySelectorAll("li")).toHaveLength(size);
    expect(format).toHaveBeenCalledTimes(0);

    rows[size - 1].name = "Updated";
    rows[size - 1].updated_ms = 86_400_000;
    const updatedDate = new Date(rows[size - 1].updated_ms).toLocaleString(appLanguage());
    format.mockClear();
    await act(async () => refresh.click());
    expect(host.querySelector("li:last-child strong")?.textContent).toBe("Updated");
    expect(host.querySelector("li:last-child small")?.textContent).toContain(updatedDate);
    expect(format).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    format.mockRestore();
    host.remove();
  }
});

it.each([
  ["서버  Alpha", "서버 alpha"],
  ["서버 Alpha", "  서버   ALPHA  "],
])("프로젝트 이름과 검색어의 연속 공백을 무시하고 원문은 유지한다 (%s, %s)", async (name, query) => {
  const row = { id: "1", name, revision: "1", tabs: 1, bytes: 1024, updated_ms: 0 };
  const projects = {
    id: "1", name, failed: () => false, subscribe: () => () => undefined,
    list: async () => [row, { ...row, id: "2", name: "서버 Beta" }],
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    const search = host.querySelector<HTMLInputElement>("#project-search")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, query);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([...host.querySelectorAll("li strong")].map(el => el.textContent)).toEqual([name]);
    expect(search.value).toBe(query);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("저장 실패 안내는 현재 프로젝트 저장 버튼에 연결되고 같은 이름으로 재시도하면 성공으로 바뀐다", async () => {
  const projects = {
    id: "0", name: "Alpha", failed: () => false, subscribe: () => () => undefined,
    list: async () => [], save: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    expect(input.getAttribute("aria-required")).toBe("true");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Beta");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...host.querySelectorAll("button")].find(b => b.textContent === t("project.save"))!;
    await act(async () => save.click());
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(t("project.save"));
    expect(save.getAttribute("aria-describedby")).toBe(alert.id);
    expect(host.querySelector("#project-save-status")?.textContent).toBe("");
    expect(input.value).toBe("Beta");
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    expect(projects.save.mock.calls.map(([, name]) => name)).toEqual(["Beta", "Beta"]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(save.hasAttribute("aria-describedby")).toBe(false);
    expect(host.querySelector("#project-save-status")?.textContent).toBe(t("project.saved"));
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(["Delta", "Alpha"])("저장 실패 후 재시도 중에 고친 이름(%s)은 창을 닫고 저장이 끝나도 유지한다", async latestName => {
  let finish!: () => void;
  const projects = {
    id: "0", name: "Alpha", failed: () => false, subscribe: () => () => undefined,
    list: async () => [],
    save: vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce((_, name) => new Promise<void>(resolve => {
        finish = () => { projects.name = name; resolve(); };
      })),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const open = () => act(async () => root.render(
    <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
      <ProjectDialog />
    </ControllerContext.Provider>,
  ));
  const input = () => host.querySelector<HTMLInputElement>("#project-name")!;
  const edit = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  try {
    await open();
    const save = [...host.querySelectorAll("button")].find(b => b.textContent === t("project.save"))!;
    edit("Beta");
    expect(warnsOnUnload()).toBe(true);
    edit(" Alpha ");
    expect(warnsOnUnload()).toBe(false);
    edit("Beta");
    await act(async () => save.click());
    expect(host.querySelector("#project-error")?.textContent).toBe(t("project.saveFailed"));
    expect(warnsOnUnload()).toBe(true);
    expect(input().value).toBe("Beta");
    edit("Gamma");
    act(() => { save.click(); save.click(); });
    expect(save.disabled).toBe(true);
    expect(host.querySelector("#project-save-status")?.textContent).toBe(t("project.loading"));
    expect(projects.save.mock.calls.map(([, name]) => name)).toEqual(["Beta", "Gamma"]);
    edit(latestName);
    act(() => root.render(null));
    await act(async () => finish());
    await open();
    expect(projects.name).toBe("Gamma");
    expect(input().value).toBe(latestName);
    expect(warnsOnUnload()).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("저장 실패 후에도 연속 검색의 빈 결과를 알리고 검색어만 지울 수 있다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rows = ["Alpha", "Beta"].map((name, i) => ({
    id: String(i), name, revision: "1", tabs: 1, bytes: 1024, updated_ms: i,
  }));
  const projects = {
    id: "0", name: "Alpha", failed: () => false, subscribe: () => () => undefined,
    list: vi.fn().mockResolvedValue(rows), save: vi.fn().mockRejectedValue(new Error("save failed")),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    const button = (key: string) => [...host.querySelectorAll("button")].find(b => b.textContent === t(key))!;
    await act(async () => button("project.save").click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("project.saveFailed"));
    const search = host.querySelector<HTMLInputElement>("#project-search")!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const type = (value: string) => {
      set.call(search, value);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const statuses = [...host.querySelectorAll('[role="status"]')];
    const press = (key: string) => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
    search.focus();
    act(() => type("be"));
    expect(host.querySelector("ul")!.textContent).toContain("Beta");
    press("ArrowDown");
    expect(document.activeElement).toBe(host.querySelector("li button"));
    press("Escape");
    expect(document.activeElement).toBe(search);
    expect(host.querySelectorAll("li")).toHaveLength(2);
    const status = statuses.find(node => node.textContent === t("project.resultCount", { count: 2 }));
    expect(status).toBeDefined();
    act(() => type("be"));
    expect(status?.textContent).toBe(t("project.resultCount", { count: 1 }));
    act(() => { type("bet"); type("beta"); type("betax"); });
    expect(host.querySelectorAll("li")).toHaveLength(0);
    expect(status?.textContent).toBe(t("project.noMatches"));
    expect(status?.isConnected).toBe(true);
    act(() => button("library.clearSearch").click());
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("");
    expect(host.querySelectorAll("li")).toHaveLength(2);
    expect(host.textContent).not.toContain(t("project.noMatches"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("project.saveFailed"));
    expect(projects.list).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("프로젝트 목록의 날짜와 복구 기한은 시스템 로캘이 아니라 앱 언어로 적는다 — 언어를 바꾸면 다시 적고, 조회 중에 바꿔도 새 날짜까지 그 언어다", async () => {
  const saved = useI18nStore.getState().language;
  const rows = [
    { id: "0", name: "Current", revision: "1", tabs: 1, bytes: 1024, updated_ms: Date.UTC(2026, 11, 24, 7, 38, 30) },
    { id: "1", name: "Other", revision: "1", tabs: 2, bytes: 1024, updated_ms: Date.UTC(2026, 11, 23, 7, 38, 30) },
  ];
  // 살아 있는 프로젝트와 ID가 겹치는 복구 항목이 있으면 새로고침 단추가 보인다.
  const deleted = [{ id: "1", revision: "rev-old", name: "Old", expires_ms: Date.now() + 300_000 }];
  const projects = {
    id: "0", name: "Current", failed: () => false, subscribe: () => () => undefined,
    list: vi.fn(async (onDeleted: (items: typeof deleted) => void) => { onDeleted(deleted.slice()); return rows.map(row => ({ ...row })); }),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const date = (language: "ko" | "en", row = 1) => new Date(rows[row].updated_ms).toLocaleString(language);
  const until = (language: "ko" | "en") => new Date(deleted[0].expires_ms).toLocaleTimeString(language);
  const details = (row = 1) => host.querySelector(`#project-details-${row}`)?.textContent ?? "";
  try {
    // 두 언어의 표기가 달라야 아래 확인이 언어를 가린다.
    expect(date("en")).not.toBe(date("ko"));
    expect(until("en")).not.toBe(until("ko"));
    act(() => useI18nStore.getState().setLanguage("en"));
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    for (const language of ["en", "ko", "en"] as const) {
      act(() => useI18nStore.getState().setLanguage(language));
      expect(details()).toContain(date(language));
      expect(host.querySelector("#undo-rev-old")?.textContent).toContain(until(language));
    }

    let reply!: (value: typeof rows) => void;
    projects.list.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === t("project.refresh"))!.click());
    expect(projects.list).toHaveBeenCalledTimes(2);
    act(() => useI18nStore.getState().setLanguage("ko"));
    // 목록에 없던 시각이어야 새로 적는다 — 다른 줄과 같은 시각이면 이미 적어 둔 표시를 다시 쓴다.
    rows[1] = { ...rows[1], updated_ms: rows[1].updated_ms + 2 * 86_400_000 };
    await act(async () => reply(rows.map(row => ({ ...row }))));
    expect(details()).toContain(date("ko"));
    expect(details(0)).toContain(date("ko", 0));
  } finally {
    act(() => root.unmount());
    host.remove();
    act(() => useI18nStore.getState().setLanguage(saved));
  }
});
