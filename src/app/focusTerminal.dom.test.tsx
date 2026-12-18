/**
 * focusTerminal(happy-dom): refocusActiveTerminal는 초점이 아무 데도 없을 때만 보고 있는
 * 탭의 터미널로 돌려준다 — 다른 컨트롤의 초점, 열린 대화상자·이름 편집, AI 작업 탭은
 * 건드리지 않는다. 탭 막대 항목·다른 pane의 입력 칸·호출자가 자기 것이라 밝힌 단추에서는
 * 옮긴다. useSurfaceFocus는 패널·팝오버·메뉴의 초점 규칙이다: 마우스로 열면 터미널(또는
 * 팝오버 안의 첫 단추)에, 키보드로 열면 단추에 초점을 두고, 닫혀 초점이 사라지면
 * 키보드로 연 경우 단추로, 아니면 보고 있는 터미널로 돌려준다.
 */

import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeLeaf, type SplitNode } from "../features/terminal/splitTree";
import { useWorkbenchStore, type PaneMeta } from "../store/workbenchStore";
import { refocusActiveTerminal, useSurfaceFocus } from "./focusTerminal";

const two: SplitNode = {
  kind: "split", id: "split-1", axis: "row", ratio: 0.5,
  first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b"),
};

function pane(leafId: string): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`, title: "zsh", cwd: null,
    phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
  } as PaneMeta;
}

let focus: ReturnType<typeof vi.fn>;

beforeEach(() => {
  focus = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // 다음 프레임을 기다리지 않고 바로 본다.
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: two }],
    panes: { a: pane("a"), b: pane("b") },
    activeTabId: "tab-1",
    focusedLeafId: "b",
    page: "terminal",
    modal: null,
    renamingTabId: null,
  });
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const run = (): void => {
  act(() => refocusActiveTerminal({ focusPaneTerminal: focus }));
};

it("아무 것도 초점을 갖고 있지 않으면 보고 있는 pane의 터미널로 돌려준다", () => {
  run();
  expect(focus).toHaveBeenCalledWith("b");
});

it("탭 막대 항목에 초점이 남아 있어도 돌려준다 — 탭을 눌렀으면 그 탭에서 작업하려는 뜻이다", () => {
  const bar = document.createElement("nav");
  bar.className = "tab-bar";
  const tab = document.createElement("div");
  tab.tabIndex = 0;
  bar.appendChild(tab);
  document.body.appendChild(bar);
  tab.focus();
  run();
  expect(focus).toHaveBeenCalledWith("b");
});

it("복원 예약 뒤 다른 탭으로 키보드 초점을 옮기면 터미널이 가로채지 않는다", () => {
  let frame!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frame = callback; return 1; });
  const bar = document.createElement("nav");
  bar.className = "tab-bar";
  const selected = document.createElement("button");
  const next = document.createElement("button");
  bar.append(selected, next);
  document.body.appendChild(bar);
  selected.focus();
  run();
  next.focus();
  frame(0);
  expect(document.activeElement).toBe(next);
  expect(focus).not.toHaveBeenCalled();
});

it("다른 입력 칸·단추가 초점을 갖고 있으면 건드리지 않는다", () => {
  const input = document.createElement("input");
  document.body.appendChild(input);
  input.focus();
  run();
  expect(focus).not.toHaveBeenCalled();
});

it("보고 있는 pane 안의 단추(오버레이)가 초점을 갖고 있으면 건드리지 않는다", () => {
  const pane = document.createElement("div");
  pane.setAttribute("data-leaf-id", "b");
  const button = document.createElement("button");
  pane.appendChild(button);
  document.body.appendChild(pane);
  button.focus();
  run();
  expect(focus).not.toHaveBeenCalled();
});

it("상단 바 단추(벨·토글)가 초점을 갖고 있으면 건드리지 않는다 — 키보드로 닫은 사람은 그대로 머문다", () => {
  const bar = document.createElement("header");
  bar.className = "top-bar";
  const button = document.createElement("button");
  bar.appendChild(button);
  document.body.appendChild(bar);
  button.focus();
  run();
  expect(focus).not.toHaveBeenCalled();
});

it("호출자가 자기 단추라고 밝히면 그 단추에서 옮긴다 — '+ 새 터미널'이 만든 pane이 입력을 받게", () => {
  const picker = document.createElement("div");
  picker.className = "shell-picker";
  const button = document.createElement("button");
  picker.appendChild(button);
  document.body.appendChild(picker);
  button.focus();
  act(() => refocusActiveTerminal({ focusPaneTerminal: focus }));
  expect(focus).not.toHaveBeenCalled();
  act(() => refocusActiveTerminal({ focusPaneTerminal: focus }, ".shell-picker"));
  expect(focus).toHaveBeenCalledTimes(1);
  expect(focus).toHaveBeenCalledWith("b");
});

it.each([["a", 1], ["b", 0]] as const)(
  "다른 pane(a=%s)의 터미널 입력 칸에 초점이 남아 있으면 보고 있는 pane으로 옮긴다",
  (focused, calls) => {
    const pane = document.createElement("div");
    pane.setAttribute("data-leaf-id", focused);
    const terminal = document.createElement("textarea");
    terminal.className = "xterm-helper-textarea";
    pane.appendChild(terminal);
    document.body.appendChild(pane);
    terminal.focus();
    run();
    expect(focus).toHaveBeenCalledTimes(calls);
  },
);

it.each([
  ["대화상자가 열려 있으면", { modal: { kind: "notice", message: "x" } as const }],
  ["탭 이름을 고치는 중이면", { renamingTabId: "tab-1" }],
  ["다른 화면(설정)을 보고 있으면", { page: "settings" as const }],
  ["보고 있는 pane이 활성 탭 것이 아니면(AI 작업 탭)", { activeTabId: "mission-1" }],
])("%s 건드리지 않는다", (_name, patch) => {
  useWorkbenchStore.setState(patch);
  run();
  expect(focus).not.toHaveBeenCalled();
});

// ---- useSurfaceFocus: 패널·팝오버·메뉴의 초점 규칙 ----

/** 트리거 단추 하나와, 열리면 안에 단추가 하나 있는 표면. */
function Surface(props: { open: boolean; popup: boolean; controller: { focusPaneTerminal: typeof focus } | null }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  useSurfaceFocus(props.open, props.controller, trigger, props.popup ? surface : undefined);
  return (
    <>
      <button ref={trigger} type="button">open</button>
      {props.open ? <div ref={surface} className="surface"><button type="button">inside</button></div> : null}
    </>
  );
}

let surfaceRoot: Root | null = null;
let surfaceHost: HTMLElement | null = null;

/** `popup`이면 팝오버·메뉴(초점을 안으로), 아니면 패널(초점을 건드리지 않음). */
function mountSurface(controller: { focusPaneTerminal: typeof focus } | null = { focusPaneTerminal: focus }, popup = false) {
  surfaceHost = document.createElement("div");
  document.body.appendChild(surfaceHost);
  surfaceRoot = createRoot(surfaceHost);
  const render = (open: boolean): void => {
    act(() => surfaceRoot?.render(<Surface open={open} popup={popup} controller={controller} />));
  };
  render(false);
  const el = surfaceHost;
  return {
    el,
    render,
    trigger: el.querySelector<HTMLButtonElement>("button")!,
    inside: () => el.querySelector<HTMLButtonElement>(".surface button"),
  };
}

/** 다른 pane의 터미널 입력 칸에 초점을 둔다 — 마우스로 쓰다가 단추를 누른 상태. */
function typingInAnotherPane(): HTMLTextAreaElement {
  const pane = document.createElement("div");
  pane.setAttribute("data-leaf-id", "a");
  const terminal = document.createElement("textarea");
  terminal.className = "xterm-helper-textarea";
  pane.appendChild(terminal);
  document.body.appendChild(pane);
  terminal.focus();
  return terminal;
}

afterEach(() => {
  act(() => surfaceRoot?.unmount());
  surfaceRoot = null;
  surfaceHost?.remove();
  surfaceHost = null;
});

it("키보드로 연 패널: 단추가 초점을 지키고, 안의 단추를 눌러 닫히면 연 단추로 돌아온다", () => {
  const surface = mountSurface();
  act(() => surface.trigger.focus());
  surface.render(true);
  expect(document.activeElement).toBe(surface.trigger);
  act(() => surface.inside()!.focus());
  surface.render(false);
  expect(document.activeElement).toBe(surface.trigger);
  expect(focus).not.toHaveBeenCalled();
});

it("마우스로 연 패널: 열어도 초점을 건드리지 않고, 안의 단추를 눌러 닫히면 보고 있는 터미널로 돌려준다", () => {
  const surface = mountSurface();
  const terminal = typingInAnotherPane();
  surface.render(true);
  expect(document.activeElement).toBe(terminal);
  act(() => surface.inside()!.focus());
  surface.render(false);
  expect(focus).toHaveBeenCalledTimes(1);
  expect(focus).toHaveBeenCalledWith("b");
});

it("마우스로 연 팝오버·메뉴: 초점이 안의 첫 단추로 간다 — 터미널에 남으면 Esc가 닿지 않는다", () => {
  const surface = mountSurface(undefined, true);
  typingInAnotherPane();
  surface.render(true);
  expect(document.activeElement).toBe(surface.inside());
  surface.render(false);
  expect(focus).toHaveBeenCalledWith("b");
});

it("키보드로 연 팝오버·메뉴: 단추에 초점이 머문다(기존 Tab 경로), 안에서 닫으면 단추로", () => {
  const surface = mountSurface(undefined, true);
  act(() => surface.trigger.focus());
  surface.render(true);
  expect(document.activeElement).toBe(surface.trigger);
  act(() => surface.inside()!.focus());
  surface.render(false);
  expect(document.activeElement).toBe(surface.trigger);
  expect(focus).not.toHaveBeenCalled();
});

it("바깥을 눌러 닫아 초점이 다른 곳에 살아 있으면 건드리지 않는다", () => {
  const surface = mountSurface(undefined, true);
  surface.render(true);
  const outside = document.createElement("input");
  document.body.appendChild(outside);
  outside.focus();
  surface.render(false);
  expect(document.activeElement).toBe(outside);
  expect(focus).not.toHaveBeenCalled();
});

it("컨트롤러가 없어도(SSR·단독 렌더) 키보드로 연 표면은 연 단추로 돌아온다", () => {
  const surface = mountSurface(null);
  act(() => surface.trigger.focus());
  surface.render(true);
  act(() => surface.inside()!.focus());
  surface.render(false);
  expect(document.activeElement).toBe(surface.trigger);
});

it("컨트롤러가 없을 때 마우스로 연 표면이 닫혀도 터미널로는 건드리지 않는다(오류도 없다)", () => {
  const surface = mountSurface(null);
  typingInAnotherPane();
  surface.render(true);
  act(() => surface.inside()!.focus());
  surface.render(false);
  expect(document.activeElement).toBe(document.body);
});

describe("빈 탭(Cmd+T·탭 막대 +)", () => {
  /** 빈 탭 화면의 "새 터미널" 단추를 붙여 둔다(Workbench EmptyProject와 같은 모양). */
  const emptyProject = (): HTMLButtonElement => {
    const page = document.createElement("div");
    page.className = "empty-project";
    page.innerHTML = '<div class="empty-actions"><button class="primary">새 터미널</button><button>관리 실행</button></div>';
    document.body.appendChild(page);
    return page.querySelector("button")!;
  };

  it("초점이 아무 데도 없으면 \"새 터미널\" 단추로 — Enter로 바로 셸을 연다", () => {
    useWorkbenchStore.setState({ tabs: [{ kind: "terminal", id: "tab-2", title: "탭 2", root: null }], activeTabId: "tab-2" });
    const primary = emptyProject();
    run();
    expect(document.activeElement).toBe(primary);
    expect(focus).not.toHaveBeenCalled();
  });

  it("탭이 하나도 없을 때도, 탭 막대에 남은 초점도 옮긴다", () => {
    useWorkbenchStore.setState({ tabs: [], activeTabId: null });
    const primary = emptyProject();
    const bar = document.createElement("nav");
    bar.className = "tab-bar";
    const tab = document.createElement("div");
    tab.tabIndex = 0;
    bar.appendChild(tab);
    document.body.appendChild(bar);
    tab.focus();
    run();
    expect(document.activeElement).toBe(primary);
  });

  it("다른 컨트롤의 초점·열린 대화상자·다른 화면은 건드리지 않는다", () => {
    useWorkbenchStore.setState({ tabs: [{ kind: "terminal", id: "tab-2", title: "탭 2", root: null }], activeTabId: "tab-2" });
    emptyProject();
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    run();
    expect(document.activeElement).toBe(input);
    input.blur();
    for (const blocked of [{ modal: { kind: "managed-run" } }, { page: "automation" }] as const) {
      useWorkbenchStore.setState(blocked as never);
      run();
      expect(document.activeElement).toBe(document.body);
      useWorkbenchStore.setState({ modal: null, page: "terminal" });
    }
  });
});
