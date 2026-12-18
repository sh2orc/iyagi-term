import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutRoster } from "../features/terminal/layoutRoster";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { useWorkbenchHistory } from "./workbenchHistory";
import { LayoutBlockView, LayoutRosterView } from "./LayoutEditorPage";
import * as paths from "./layoutPath";
import { panePhaseText, workloadStateText } from "../features/monitor/statusStrings";

const roster: LayoutRoster = {
  unplaced: [{ sessionId: "s1", workloadId: "w1", title: "Build", cwd: "/work/payments/src/web", state: "RUNNING", agent: null }],
  placed: [{ leafId: "p1", tabId: "t1", tabTitle: "Release", title: "Shell", cwd: null, phase: "live", agent: null }],
};

describe("배치 편집 터미널 목록 검색", () => {
  let host: HTMLDivElement;
  let root: Root;
  const dragPlaced = vi.fn();
  const dragUnplaced = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root.render(<LayoutRosterView roster={roster} onPlacedPointerDown={dragPlaced} onUnplacedPointerDown={dragUnplaced} />));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  function filter(value: string) {
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("같은 이름의 미배치 터미널 열기 버튼은 경로와 번호로 구별하고 검색해도 이름을 유지한다", () => {
    const unplaced = ["/work/api", "/work/web", "/work/api", "/work/docs"].map((cwd, i) => ({
      ...roster.unplaced[0], sessionId: "s" + i, workloadId: "w" + i, title: i === 3 ? "Docs" : "Shell", cwd,
    }));
    const open = vi.fn();
    act(() => root.render(<LayoutRosterView roster={{ unplaced, placed: [] }} onOpenUnplaced={open} />));
    const buttons = () => [...host.querySelectorAll<HTMLButtonElement>(".layout-roster-open")];
    const labels = () => buttons().map(button => button.getAttribute("aria-label"));
    const shell = t("layoutEditor.roster.openTerminalInNewTab", { title: "Shell" });
    expect(labels()).toEqual([
      shell + " · /work/api #1", shell + " · /work/web", shell + " · /work/api #2",
      t("layoutEditor.roster.openTerminalInNewTab", { title: "Docs" }),
    ]);
    filter("web");
    expect(labels()).toEqual([shell + " · /work/web"]);
    act(() => buttons()[0].click());
    expect(open).toHaveBeenCalledWith(unplaced[1]);
    filter("");
  });

  it("같은 작업 폴더를 공유하는 워크로드의 축약 경로는 검색마다 폴더별로 한 번만 계산한다", () => {
    const unplaced = Array.from({ length: 2000 }, (_, i) => ({
      ...roster.unplaced[0], sessionId: "s" + i, workloadId: "w" + i, cwd: `/work/packages/project-${i % 100}/web`,
    }));
    act(() => root.render(<LayoutRosterView roster={{ unplaced, placed: [] }} />));
    const tail = vi.spyOn(paths, "tailPath");
    try {
      for (const id of [1, 10]) {
        tail.mockClear();
        filter(`project-${id}/`);
        const visible = host.querySelectorAll("[data-layout-roster-session]:not([hidden])");
        expect(visible).toHaveLength(20);
        expect(visible[0].getAttribute("data-layout-roster-session")).toBe("s" + id);
        expect(tail.mock.calls.length).toBeLessThanOrEqual(100);
      }
    } finally { tail.mockRestore(); }
  });

  it("연속 검색에서 남아 있는 미배치 행은 경로를 다시 렌더링하지 않는다", () => {
    const unplaced = Array.from({ length: 250 }, (_, i) => ({
      ...roster.unplaced[0], sessionId: "s" + i, workloadId: "w" + i, title: "item " + i,
    }));
    const tail = vi.spyOn(paths, "tailPath");
    try {
      act(() => root.render(<LayoutRosterView roster={{ unplaced, placed: [] }} />));
      expect(tail).toHaveBeenCalledTimes(250);
      tail.mockClear();
      for (const query of ["i", "it", "ite", "item", "item 249"]) filter(query);
      expect(host.querySelectorAll("[data-layout-roster-session]")).toHaveLength(1);
      expect(host.querySelector("[data-layout-roster-session]")?.textContent).toContain("item 249");
      expect(tail.mock.calls.length).toBe(0);
      filter("");
      expect(tail).toHaveBeenCalledTimes(249);
    } finally { tail.mockRestore(); }
  });

  it("미배치 터미널 2,000건에서 검색어를 지워도 기존 행을 다시 만들지 않는다", () => {
    const unplaced = Array.from({ length: 2000 }, (_, i) => ({
      ...roster.unplaced[0], sessionId: "s" + i, workloadId: "w" + i, title: "item " + i,
    }));
    const tail = vi.spyOn(paths, "tailPath");
    try {
      act(() => root.render(<LayoutRosterView roster={{ unplaced, placed: [] }} onOpenUnplaced={vi.fn()} />));
      const visible = () => host.querySelectorAll("[data-layout-roster-session]:not([hidden])");
      const first = visible()[0];
      filter("item 1999");
      expect(visible()).toHaveLength(1);
      expect(visible()[0].textContent).toContain("item 1999");
      tail.mockClear();
      filter("");
      expect(tail.mock.calls.length).toBe(0);
      const restored = visible();
      expect(restored).toHaveLength(2000);
      expect(restored[0]).toBe(first);
    } finally { tail.mockRestore(); }
  });

  it("뒤로·앞으로 이동하면 방문별 목록 필터와 결과를 복원한다", async () => {
    const original = useWorkbenchStore.getState();
    const state = history.state;
    function Routes() {
      useWorkbenchHistory();
      return useWorkbenchStore(s => s.page) === "layout" ? <LayoutRosterView roster={roster} /> : null;
    }
    const page = (name: "terminal" | "layout") => act(async () => useWorkbenchStore.getState().setPage(name));
    const input = () => host.querySelector<HTMLInputElement>(".layout-roster-filter");
    try {
      history.replaceState(null, "");
      useWorkbenchStore.setState({ page: "terminal" });
      await act(async () => root.render(<Routes />));
      await page("layout");
      filter("payments");
      await page("terminal");
      await page("layout");
      expect(input()?.value).toBe("");
      filter("release");
      await act(async () => history.back());
      expect(input()).toBeNull();
      await act(async () => history.back());
      expect(input()?.value).toBe("payments");
      expect(host.querySelectorAll("li")).toHaveLength(1);
      expect(host.querySelector("[data-layout-roster-session]")).not.toBeNull();
      await act(async () => history.forward());
      await act(async () => history.forward());
      expect(input()?.value).toBe("release");
      expect(host.querySelectorAll("li")).toHaveLength(1);
      expect(host.querySelector("[data-layout-roster-leaf]")).not.toBeNull();
    } finally {
      act(() => root.render(null));
      history.replaceState(state, "");
      useWorkbenchStore.setState(original, true);
    }
  });

  it("축약 전 경로와 그룹명을 검색하고 원래 세션이나 블록을 끌 수 있다", () => {
    filter(" PAYMENTS ");
    const session = host.querySelector('[data-layout-roster-session="s1"]')!;
    expect(host.querySelectorAll("li")).toHaveLength(1);
    session.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(dragUnplaced).toHaveBeenCalledWith(roster.unplaced[0], expect.anything());

    filter("release");
    const leaf = host.querySelector('[data-layout-roster-leaf="p1"]')!;
    expect(host.querySelectorAll("li")).toHaveLength(1);
    leaf.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(dragPlaced).toHaveBeenCalledWith("p1", expect.anything());
  });

  it("배치 여부와 관계없이 화면에 보이는 축약 경로와 원본 경로를 모두 찾는다", () => {
    const windowsPath = "C:\\work\\Billing\\Frontend";
    const paths = { ...roster, placed: [{ ...roster.placed[0], cwd: windowsPath }] };
    act(() => root.render(<LayoutRosterView roster={paths} />));
    const placed = '[data-layout-roster-leaf="p1"]';
    const unplaced = '[data-layout-roster-session="s1"]';
    expect(host.querySelector(placed)?.textContent).toContain("…/Billing/Frontend");
    expect(host.querySelector(unplaced)?.textContent).toContain("…/src/web");

    for (const query of ["billing/frontend", "…/Billing/Frontend", windowsPath]) {
      filter(query);
      expect(host.querySelector(placed), query).not.toBeNull();
      expect(host.querySelector(unplaced), query).toBeNull();
    }
    filter("…/src/web");
    expect(host.querySelector(placed)).toBeNull();
    expect(host.querySelector(unplaced)).not.toBeNull();
    filter("");
    expect(host.querySelectorAll("li")).toHaveLength(2);
  });

  it("POSIX 폴더 이름의 역슬래시와 하위 경로를 구별하고 검색을 지우면 원래 순서를 복원한다", () => {
    const paths = ["/home/work/app\\api", "/home/work/app/api"];
    const unplaced = paths.map((cwd, i) => ({
      ...roster.unplaced[0], sessionId: "s" + i, workloadId: "w" + i, cwd,
    }));
    act(() => root.render(<LayoutRosterView roster={{ placed: [], unplaced }} />));
    const results = () => [...host.querySelectorAll("li")].map(row => row.title);
    filter("/work/app/api");
    expect(results()).toEqual([paths[1]]);
    filter("…/work/app\\api");
    expect(results()).toEqual([paths[0]]);
    filter("/work/app\\api/src");
    expect(results()).toEqual([]);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("layoutEditor.roster.noMatches"));
    filter("");
    expect(results()).toEqual(paths);
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it("폴더 경로 끝에 구분자가 있어도 해당 폴더와 하위 폴더를 찾고 이름이 비슷한 폴더는 제외한다", () => {
    const paths = {
      placed: [{ ...roster.placed[0], cwd: "C:\\work\\api" }],
      unplaced: [
        { ...roster.unplaced[0], cwd: "C:\\work\\api\\src" },
        { ...roster.unplaced[0], sessionId: "s2", cwd: "C:\\work\\api-old" },
      ],
    };
    act(() => root.render(<LayoutRosterView roster={paths} />));
    for (const term of ["C:\\work\\api\\", "work/api/"]) {
      filter(term);
      expect(host.querySelector('[data-layout-roster-leaf="p1"]'), term).not.toBeNull();
      expect(host.querySelector('[data-layout-roster-session="s1"]'), term).not.toBeNull();
      expect(host.querySelector('[data-layout-roster-session="s2"]'), term).toBeNull();
    }
  });

  it("축약된 상위 폴더까지 경로 구분자를 섞어 검색해도 같은 터미널을 찾는다", () => {
    const paths = {
      placed: [{ ...roster.placed[0], cwd: "C:\\work\\Billing\\Frontend" }],
      unplaced: [{ ...roster.unplaced[0], cwd: "\\\\server\\work\\Billing\\Backend" }],
    };
    act(() => root.render(<LayoutRosterView roster={paths} />));
    for (const query of ["C:/work/billing/Frontend", "work\\billing/front", "…\\billing\\frontend"]) {
      filter(query);
      expect(host.querySelectorAll("li"), query).toHaveLength(1);
      expect(host.querySelector("li")?.getAttribute("title")).toBe(paths.placed[0].cwd);
    }
    filter("//server/work/billing/back");
    expect(host.querySelectorAll("li")).toHaveLength(1);
    expect(host.querySelector("li")?.getAttribute("title")).toBe(paths.unplaced[0].cwd);
  });

  it("macOS의 NFD 한글 경로·제목도 입력기 검색어(NFC)로 찾는다", () => {
    const korean: LayoutRoster = {
      unplaced: [{ sessionId: "s2", workloadId: "w2", title: "빌드".normalize("NFD"), cwd: "/work/프로젝트".normalize("NFD"), state: "RUNNING", agent: null }],
      placed: [],
    };
    act(() => root.render(<LayoutRosterView roster={korean} />));
    filter("프로젝트");
    expect(host.querySelectorAll("li")).toHaveLength(1);
    filter("빌드");
    expect(host.querySelectorAll("li")).toHaveLength(1);
  });

  it("상태를 라벨로 보여 주고 같은 상태 라벨로 찾는다", () => {
    const states: LayoutRoster = {
      unplaced: [{ sessionId: "s1", workloadId: "w1", title: "Build", cwd: "/work/build", state: "STARTING", agent: null }],
      placed: [
        { leafId: "p1", tabId: "t1", tabTitle: "Release", title: "Failed shell", cwd: null, phase: "failed", agent: null },
        { leafId: "p2", tabId: "t1", tabTitle: "Release", title: "Done shell", cwd: null, phase: "exited", agent: null },
      ],
    };
    act(() => root.render(<LayoutRosterView roster={states} />));
    expect(host.querySelector('[data-layout-roster-session="s1"]')?.textContent).toContain(workloadStateText("STARTING"));
    expect(host.querySelector('[data-layout-roster-leaf="p1"]')?.textContent).toContain(panePhaseText("failed"));
    expect(host.querySelector('[data-layout-roster-leaf="p2"]')?.textContent).toContain(panePhaseText("exited"));

    filter(panePhaseText("failed"));
    expect(host.querySelectorAll("li")).toHaveLength(1);
    expect(host.querySelector('[data-layout-roster-leaf="p1"]')).not.toBeNull();
    filter(workloadStateText("STARTING"));
    expect(host.querySelectorAll("li")).toHaveLength(1);
    expect(host.querySelector('[data-layout-roster-session="s1"]')).not.toBeNull();
  });

  it("검색 결과 수와 빈 상태를 갱신하고 Escape로 전체 목록을 복원한다", () => {
    const input = host.querySelector<HTMLInputElement>(".layout-roster-filter")!;
    const count = () => host.querySelector(".layout-roster h2 .layout-roster-count")?.textContent;
    expect(count()).toBe("2");
    filter("uil");
    expect(count()).toBe("1");
    expect(host.querySelectorAll("li")).toHaveLength(1);
    expect(host.querySelector("li")?.textContent).toContain("Build");
    filter("missing");
    expect(count()).toBe("0");
    expect(host.querySelectorAll("section:not([hidden])")).toHaveLength(0);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("layoutEditor.roster.noMatches"));
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(input.value).toBe("");
    expect(count()).toBe("2");
    expect(host.querySelectorAll("section:not([hidden])")).toHaveLength(2);
    expect(host.querySelectorAll("li")).toHaveLength(2);
    expect(host.querySelector('[role="status"]')).toBeNull();
  });
});

describe("배치 편집의 블록·배치됨 항목을 키보드로 연다", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  const key = (element: Element, name: string) =>
    act(() => void element.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));

  it("배치됨 항목은 Tab으로 고를 수 있고, 고르면 보드의 블록을 짚으며, Enter·Space·두 번 누르기로 그 터미널로 간다", () => {
    const open = vi.fn();
    const highlight = vi.fn();
    act(() => root.render(<LayoutRosterView roster={roster} onOpenPlaced={open} onHighlight={highlight} />));
    const placed = host.querySelector<HTMLLIElement>('[data-layout-roster-leaf="p1"]')!;
    expect(placed.getAttribute("role")).toBe("button");
    expect(placed.tabIndex).toBe(0);

    act(() => placed.focus());
    expect(highlight).toHaveBeenLastCalledWith("p1");
    key(placed, "a");
    expect(open).not.toHaveBeenCalled();
    key(placed, "Enter");
    key(placed, " ");
    act(() => void placed.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(open.mock.calls).toEqual([[roster.placed[0]], [roster.placed[0]], [roster.placed[0]]]);
    act(() => placed.blur());
    expect(highlight).toHaveBeenLastCalledWith(null);

    // 배치 안 된 항목은 이미 따로 "새 탭에서 열기" 단추가 있어 항목 자체는 단추가 아니다.
    expect(host.querySelector('[data-layout-roster-session="s1"]')!.hasAttribute("role")).toBe(false);
  });

  it("보드의 블록은 열 수 있을 때만 Tab으로 고르고 Enter·Space로 연다 — 미니 미리보기는 고르지 않는다", () => {
    const open = vi.fn();
    act(() => root.render(<LayoutBlockView leafId="a" pane={null} focused={false} highlighted={false} onOpen={open} />));
    const block = host.querySelector<HTMLDivElement>('[data-layout-leaf-id="a"]')!;
    expect(block.getAttribute("role")).toBe("button");
    expect(block.tabIndex).toBe(0);
    key(block, "Enter");
    key(block, " ");
    key(block, "Tab");
    expect(open).toHaveBeenCalledTimes(2);

    act(() => root.render(<LayoutBlockView leafId="a" pane={null} focused={false} highlighted={false} />));
    expect(host.querySelector('[data-layout-leaf-id="a"]')!.hasAttribute("tabindex")).toBe(false);
  });

  it.each([
    ["roster", "Enter"], ["roster", " "], ["block", "Enter"], ["block", " "],
  ])("%s는 %s 조합 입력과 키 반복으로 여러 번 열지 않는다", (kind, keyName) => {
    const open = vi.fn();
    act(() => root.render(kind === "roster"
      ? <LayoutRosterView roster={roster} onOpenPlaced={open} />
      : <LayoutBlockView leafId="a" pane={null} focused={false} highlighted={false} onOpen={open} />));
    const target = host.querySelector<HTMLElement>(kind === "roster" ? '[data-layout-roster-leaf="p1"]' : '[data-layout-leaf-id="a"]')!;
    const press = (options: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true, ...options });
      act(() => target.dispatchEvent(event));
      return event.defaultPrevented;
    };
    expect(press({ isComposing: true })).toBe(false);
    expect(press({ ctrlKey: true })).toBe(false);
    expect(press({ altKey: true })).toBe(false);
    expect(press({ metaKey: true })).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(press({})).toBe(true);
    expect(press({ repeat: true })).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
