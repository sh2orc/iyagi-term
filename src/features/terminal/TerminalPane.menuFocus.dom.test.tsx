/**
 * 창 머리글 ⋯ 메뉴를 닫은 뒤의 키보드 초점(happy-dom). 메뉴는 연 순간 첫 항목에 초점을 준다(ActionMenu).
 * 닫을 때 초점을 돌려주는 자리:
 *  - 키보드로 연 사람(Tab으로 단추에 와서 Enter)은 연 단추로 — 터미널로 보내면 Tab이 셸로 가서(완성) 다음
 *    조작으로 못 간다. 상단 바의 팝오버·메뉴와 같은 규칙이다(focusTerminal.ts useSurfaceFocus).
 *  - 마우스로 연 사람은 보고 있는 터미널로 — 치던 글을 이어서 친다.
 *  - 바깥을 눌러 닫으면 초점은 누른 곳의 것이다. 옮기면 누른 창이 아니라 메뉴를 연 창으로 돌아가 치는 글이
 *    엉뚱한 셸에 간다.
 * 언제: 닫는 순간 바로, 그리고 같은 누름 안에서 그 초점이 다시 비워지면 비워지는 그 순간 — 다음 프레임이나
 * React가 뒤로 미룬 커밋을 기다리면 닫은 직후 친 글이 빠진다.
 *
 * 브라우저의 사건 순서를 그대로 따라 한다(실제 엔진 Chromium·WebKit의 추적으로 확인,
 * tests/terminal-ui/pane-menu-focus.spec.ts): 처리기 → 마이크로태스크 → 누름의 기본 동작(단추를 누르면 Chromium은
 * 그 단추에 초점을 주고 WebKit은 초점을 비운다; 초점을 받지 못하는 자리면 둘 다 초점을 비운다) → 마이크로태스크 →
 * 다음 입력. React의 동기 커밋은 React 처리기 안에서 끝나고, 네이티브 처리기(메뉴의 바깥 누름)에서 시작한 커밋은
 * 그 뒤의 작업에서야 온다. 초점이 있는 요소가 DOM에서 떨어질 때 Chromium은 초점이 떠나는 사건을 주지만 WebKit은
 * 주지 않고 여기(happy-dom)도 주지 않는다 — 창이 다시 그려지는 경우는 그 뒤의 확인으로만 돌아온다.
 */
import { act, useLayoutEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useMaximizedPane } from "./paneMaximize";
import type { SessionController } from "./sessionController";
import { makeLeaf, type SplitNode } from "./splitTree";
import { TerminalPane } from "./TerminalPane";

vi.mock("./TerminalView", () => ({ TerminalView: () => null }));
vi.mock("./GitBranchBadge", () => ({ GitBranchBadge: () => null }));

const two: SplitNode = {
  kind: "split", id: "split-1", axis: "row", ratio: 0.5,
  first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b"),
};

function pane(leafId: string): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`, title: "zsh", terminalTitle: "zsh",
    cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
  } as PaneMeta;
}

let root: Root | null = null;
let host: HTMLElement | null = null;
/** 창의 터미널 대신 쓰는 입력 칸 — xterm처럼 누르면(mousedown) 기본 동작을 막고 자기 입력 칸에 초점을 준다. */
const terminals: Record<string, { area: HTMLElement; input: HTMLTextAreaElement }> = {};
/** 각 창의 터미널이 받은 키 — xterm이 keydown을 셸로 보내는 것 대신. */
const typed: Record<string, string[]> = {};
let focusPaneTerminal: ReturnType<typeof vi.fn>;
let requestClosePanes: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: two }],
    panes: { a: pane("a"), b: pane("b") },
    activeTabId: "tab-1",
    focusedLeafId: "a",
    page: "terminal",
    modal: null,
    renamingTabId: null,
    broadcastInput: false,
  });
  for (const key of Object.keys(terminals)) delete terminals[key];
  for (const key of Object.keys(typed)) delete typed[key];
});

afterEach(async () => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  useWorkbenchStore.setState({ panes: {}, tabs: [], focusedLeafId: null, modal: null, renamingTabId: null, page: "terminal" });
  useMaximizedPane.setState({ leafId: null });
  vi.unstubAllGlobals();
  // 메뉴를 닫을 때 붙이는 초점 감시자는 그 누름의 작업이 끝날 때(0ms 타이머) 떨어진다 — 다음 시험 전에 돌려 남지 않게 한다.
  await act(async () => { await new Promise<void>((resolve) => { setTimeout(resolve, 0); }); });
});

/**
 * TerminalView·SplitContainer의 몫: 최대화가 되면 창은 다른 자리 종류로 다시 그려져 새 인스턴스로 바뀌고(메뉴를
 * 든 인스턴스는 사라진다), 터미널 DOM은 layout 효과에서 떨어졌다가 새 자리에 붙는다(같은 요소).
 */
function XtermHost(props: { leafId: string }): JSX.Element {
  const holder = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const area = terminals[props.leafId].area;
    holder.current!.appendChild(area);
    return () => {
      // 초점이 있는 요소가 DOM에서 떨어지면 브라우저는 초점을 비운다. WebKit은 이때 초점이 떠나는 사건을 주지
      // 않는다 — 이 시험은 그쪽(사건 없이 비워지는 쪽)을 재현한다. Chromium처럼 사건이 오는 경우는 머리글 누름이 덮는다.
      const focused = document.activeElement;
      if (focused && area.contains(focused)) {
        const mute = (event: Event) => { event.stopPropagation(); };
        window.addEventListener("focusout", mute, true);
        (focused as HTMLElement).blur();
        window.removeEventListener("focusout", mute, true);
      }
      area.remove();
    };
  }, [props.leafId]);
  return <div ref={holder} />;
}

function HarnessPane(props: { leafId: string }): JSX.Element {
  const maximized = useMaximizedPane((state) => state.leafId === props.leafId);
  const place = maximized ? "maximized" : "in-grid";
  return (
    <>
      <TerminalPane key={`pane:${place}`} leafId={props.leafId} maximizedOf={maximized ? 2 : undefined} />
      {/* TerminalView는 창 안이라 창과 함께 교체된다 — 여기서도 같은 때에. */}
      <XtermHost key={`xterm:${place}`} leafId={props.leafId} />
    </>
  );
}

function mount(ids: string[]): void {
  focusPaneTerminal = vi.fn((leafId: string) => { terminals[leafId]?.input.focus(); });
  requestClosePanes = vi.fn();
  const controller = {
    focusPaneTerminal, requestClosePanes, clearInterventionBadge: vi.fn(),
    paneMouseTrackingActive: () => false, paneHoveredLink: () => null, paneHasSelection: () => false, paneFontSize: () => 13,
    hostManager: null,
  } as unknown as SessionController;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  for (const leafId of ids) {
    const area = document.createElement("div");
    const input = document.createElement("textarea");
    area.appendChild(input);
    area.addEventListener("mousedown", (event) => { event.preventDefault(); input.focus(); });
    // 창의 onFocus: 입력 칸이 초점을 받으면 보는 창도 따라간다.
    area.addEventListener("focusin", () => { useWorkbenchStore.getState().focusPane(leafId); });
    input.addEventListener("keydown", (event) => { (typed[leafId] ??= []).push(event.key); });
    terminals[leafId] = { area, input };
  }
  act(() => root!.render(
    <ControllerContext.Provider value={controller}>
      {ids.map(leafId => <HarnessPane key={leafId} leafId={leafId} />)}
    </ControllerContext.Provider>,
  ));
}

const menuButton = (leafId: string): HTMLButtonElement =>
  host!.querySelector<HTMLButtonElement>(`[data-leaf-id="${leafId}"] .pane-menu`)!;
/** 고를 수 있는 항목만 — 메뉴는 첫 항목이 아니라 고를 수 있는 첫 항목에 초점을 준다. 창이 둘 이상이면 첫 항목은 최대화다. */
const menuItems = (): HTMLButtonElement[] =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button[role="menuitem"]')].filter((item) => !item.disabled);
const menuOpen = (): boolean => document.querySelector('[role="menu"]') !== null;
const paneHeader = (leafId: string): HTMLElement => host!.querySelector(`[data-leaf-id="${leafId}"] .pane-title`)!;

/** `origin`대로 ⋯ 메뉴를 연다 — 키보드: 단추에 초점을 둔 채 Enter, 마우스: 치다가 단추를 누른다(초점은 터미널에 남는다). */
function openMenu(origin: "keyboard" | "mouse", leafId = "a"): HTMLButtonElement {
  act(() => { if (origin === "keyboard") menuButton(leafId).focus(); else terminals[leafId].input.focus(); });
  act(() => menuButton(leafId).click());
  expect(menuOpen()).toBe(true);
  expect(document.activeElement).toBe(menuItems()[0]);
  return menuButton(leafId);
}

/** 초점이 있는 곳으로 글 하나를 보낸다(초점이 없으면 body) — 아무것도 기다리지 않는다. */
const typeNow = (key: string): void => {
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
};

/** 초점이 있는 곳에서 메뉴가 다룰 키를 누르고 그대로 글을 하나 친다 — 메뉴가 다룬 키인가를 돌려준다. */
function pressThenType(key: string): boolean {
  const handled = { value: false };
  act(() => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(event);
    handled.value = event.defaultPrevented;
    typeNow("x");
  });
  return handled.value;
}

/** 다음 프레임이 아직 오지 않았다 — 브라우저의 rAF는 그 프레임에서야 돈다. */
const holdNextFrame = (): void => { vi.stubGlobal("requestAnimationFrame", () => 99); };

/** Chromium 계열과 WebKit 계열 — 단추를 눌렀을 때 초점을 주는가가 다르다. */
type Engine = "blink" | "webkit";

/**
 * 마우스로 누르고, 그 누름이 끝난 직후(React가 뒤로 미룬 커밋보다 먼저) `then`을 한다.
 * 순서는 브라우저와 같다: 처리기 → 마이크로태스크 → 기본 동작 → 마이크로태스크 → 다음 일.
 */
function mouseDownOn(element: HTMLElement, engine: Engine = "blink", then?: () => void): Promise<void> {
  const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  return act(async () => {
    element.dispatchEvent(event);
    await Promise.resolve();
    if (!event.defaultPrevented) {
      const field = element.closest<HTMLElement>("input, textarea, select, [contenteditable]:not([contenteditable='false'])");
      const control = engine === "blink" ? element.closest<HTMLElement>("button, a[href], [tabindex]") : null;
      if (field) field.focus();
      else if (control) control.focus();
      else (document.activeElement as HTMLElement | null)?.blur();
    }
    await Promise.resolve();
    then?.();
  });
}

/** 포인터 없이 닫는다 — 창 크기가 바뀌면 메뉴가 닫힌다. */
const closeWithoutPointer = (): void => { act(() => { window.dispatchEvent(new Event("resize")); }); };

/**
 * 방금 DOM에서 빠진 초점 요소를 잠시 그대로 초점으로 보고하는 엔진 — 초점이 비어 있을 때(body) 빠진 요소를
 * 돌려준다(focusTerminal.ts focusIsLost가 대비하는 경우). 끝나면 원래대로.
 */
function reportStaleWhenUnfocused(stale: Element): () => void {
  let proto: object | null = document;
  while (proto && !Object.getOwnPropertyDescriptor(proto, "activeElement")) proto = Object.getPrototypeOf(proto);
  const real = Object.getOwnPropertyDescriptor(proto!, "activeElement")!.get!;
  Object.defineProperty(document, "activeElement", {
    configurable: true,
    get: () => (real.call(document) === document.body && !stale.isConnected ? stale : real.call(document)),
  });
  return () => { delete (document as { activeElement?: unknown }).activeElement; };
}

describe("창 ⋯ 메뉴를 키보드로 연 경우 — 닫으면 연 단추로", () => {
  it("AI CLI 종료로 초점이 있던 인계 항목이 사라져도 방향키 탐색과 Esc 복귀가 이어진다", () => {
    const { paneAgent } = useWorkbenchStore.getState();
    paneAgent("a", { agent: "codex", pid: 42, detected_at_ms: 1 });
    mount(["a"]);
    const button = openMenu("keyboard");
    const handoff = menuItems()[0];
    expect(handoff.textContent).toBe(t("handoff.title"));

    act(() => paneAgent("a", null));
    expect(handoff.isConnected).toBe(false);
    expect(document.activeElement?.getAttribute("role")).toBe("menu");
    act(() => typeNow("Enter"));
    expect(menuOpen()).toBe(true);
    act(() => typeNow("ArrowDown"));
    expect(document.activeElement).toBe(menuItems()[0]);
    expect(pressThenType("Escape")).toBe(true);
    expect(menuOpen()).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(requestClosePanes).not.toHaveBeenCalled();
  });

  it("인계 항목이 사라지기 전에 다른 창으로 옮긴 초점은 가져오지 않는다", () => {
    const { paneAgent } = useWorkbenchStore.getState();
    paneAgent("a", { agent: "codex", pid: 42, detected_at_ms: 1 });
    mount(["a", "b"]);
    openMenu("keyboard");
    const handoff = menuItems()[0];
    act(() => terminals.b.input.focus());
    act(() => paneAgent("a", null));
    expect(handoff.isConnected).toBe(false);
    expect(document.activeElement).toBe(terminals.b.input);
  });

  it("Esc", () => {
    mount(["a"]);
    const button = openMenu("keyboard");
    expect(pressThenType("Escape")).toBe(true);
    expect(menuOpen()).toBe(false);
    expect(document.activeElement).toBe(button);
    // 터미널로 보내지 않는다 — 거기서 Tab은 셸의 완성이다.
    expect(focusPaneTerminal).not.toHaveBeenCalled();
    expect(typed.a).toBeUndefined();
  });

  it("Tab", () => {
    mount(["a"]);
    const button = openMenu("keyboard");
    expect(pressThenType("Tab")).toBe(true);
    expect(menuOpen()).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
  });

  it("항목을 Enter로 고르면 닫히고 동작을 한 뒤 연 단추에 남는다", () => {
    mount(["a"]);
    const button = openMenu("keyboard");
    const close = menuItems().at(-1)!;
    act(() => close.focus());
    expect(pressThenType("Enter")).toBe(true);
    expect(menuOpen()).toBe(false);
    expect(requestClosePanes).toHaveBeenCalledTimes(1);
    expect(requestClosePanes).toHaveBeenCalledWith(["a"]);
    expect(document.activeElement).toBe(button);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
  });

  it.each([["blink"], ["webkit"]] as const)("항목을 마우스로 눌러 닫아도 연 단추다 (%s) — 어떻게 닫았는가가 아니라 어떻게 열었는가가 정한다", async (engine) => {
    mount(["a"]);
    const button = openMenu("keyboard");
    const close = menuItems().at(-1)!;
    await mouseDownOn(close, engine);
    act(() => { close.click(); typeNow("x"); });
    expect(menuOpen()).toBe(false);
    expect(requestClosePanes).toHaveBeenCalledWith(["a"]);
    expect(document.activeElement).toBe(button);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
    expect(typed.a).toBeUndefined();
  });
});

describe("창 ⋯ 메뉴를 마우스로 연 경우 — 닫으면 보고 있는 터미널로, 닫은 직후 친 글이 빠지지 않는다", () => {
  it("Esc 직후", () => {
    holdNextFrame();
    mount(["a"]);
    openMenu("mouse");
    expect(pressThenType("Escape")).toBe(true);
    expect(menuOpen()).toBe(false);
    expect(typed.a).toEqual(["x"]);
    expect(document.activeElement).toBe(terminals.a.input);
    expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
    expect(focusPaneTerminal).toHaveBeenCalledWith("a");
  });

  it.each([["blink"], ["webkit"]] as const)("항목 클릭 직후 (%s)", async (engine) => {
    holdNextFrame();
    mount(["a"]);
    const button = openMenu("mouse");
    const close = menuItems().at(-1)!;
    // WebKit은 항목을 누른 순간 초점을 비운다 — 닫을 때 초점은 아무 데도 없다.
    await mouseDownOn(close, engine);
    expect(document.activeElement).toBe(engine === "webkit" ? document.body : close);
    act(() => { close.click(); typeNow("x"); });
    expect(menuOpen()).toBe(false);
    expect(requestClosePanes).toHaveBeenCalledWith(["a"]);
    expect(typed.a).toEqual(["x"]);
    expect(document.activeElement).toBe(terminals.a.input);
    expect(document.activeElement).not.toBe(button);
  });

  it("항목(최대화)이 창을 다시 그려 입력 칸이 떨어졌다 붙어도 직후", async () => {
    holdNextFrame();
    mount(["a"]);
    // 실제 엔진 추적(Chromium·WebKit): 최대화한 뒤 초점이 다음 프레임(약 14ms)에야 돌아와 그 사이 친 글이
    // body로 갔다. 입력 칸이 떨어질 때 초점이 떠나는 사건은 없고(WebKit), 메뉴를 든 창 인스턴스도 사라진다 —
    // 같은 누름의 커밋이 끝난 뒤의 확인만이 돌려줄 수 있다.
    const before = host!.querySelector('[data-leaf-id="a"]')!;
    openMenu("mouse");
    const maximize = menuItems()[0];
    act(() => maximize.focus());
    await mouseDownOn(maximize, "webkit");
    // 누름(=그 안에서 끝나는 React의 동기 커밋: 창 교체·입력 칸 이동) → 마이크로태스크 → 다음 글.
    act(() => { maximize.click(); });
    expect(host!.querySelector('[data-leaf-id="a"]')).not.toBe(before);
    expect(terminals.a.input.isConnected).toBe(true);
    await act(async () => { await Promise.resolve(); });
    expect(document.activeElement).toBe(terminals.a.input);
    act(() => typeNow("x"));
    expect(useMaximizedPane.getState().leafId).toBe("a");
    expect(menuOpen()).toBe(false);
    expect(typed.a).toEqual(["x"]);
    expect(document.activeElement).toBe(terminals.a.input);
  });
});

describe("실제 엔진의 추적으로 확인한 경우 — 머리글을 눌러 닫은 직후", () => {
  // 2026-12-15, Chromium·WebKit: 동기 복구 직후 브라우저의 기본 동작이 초점을 비웠고(BODY), 복구는 React가 뒤로
  // 미룬 커밋에서야(약 13ms) 다시 와서 그 사이에 친 글이 body로 갔다.
  it.each([["keyboard"], ["mouse"]] as const)("%s로 연 메뉴 — 다른 창의 머리글을 누른 직후 친 글이 그 창에 닿는다", async (origin) => {
    holdNextFrame();
    mount(["a", "b"]);
    const button = openMenu(origin);
    await mouseDownOn(paneHeader("b"), "blink", () => typeNow("x"));
    expect(menuOpen()).toBe(false);
    expect(typed.b).toEqual(["x"]);
    expect(typed.a).toBeUndefined();
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("b");
    expect(document.activeElement).toBe(terminals.b.input);
    expect(document.activeElement).not.toBe(button);
    expect(focusPaneTerminal).toHaveBeenCalledWith("b");
    expect(focusPaneTerminal).not.toHaveBeenCalledWith("a");
  });

  it("같은 창의 머리글을 누른 직후", async () => {
    holdNextFrame();
    mount(["a", "b"]);
    openMenu("mouse");
    await mouseDownOn(paneHeader("a"), "webkit", () => typeNow("x"));
    expect(menuOpen()).toBe(false);
    expect(typed.a).toEqual(["x"]);
    expect(typed.b).toBeUndefined();
    expect(document.activeElement).toBe(terminals.a.input);
  });
});

describe("초점이 메뉴 밖의 다른 조작에 살아 있으면 건드리지 않는다", () => {
  it.each([["keyboard"], ["mouse"]] as const)("%s로 연 메뉴 — 초점이 창의 × 단추로 옮겨진 뒤 닫히면 그대로 둔다", (origin) => {
    mount(["a"]);
    const button = openMenu(origin);
    const closePane = host!.querySelector<HTMLButtonElement>('[data-leaf-id="a"] .pane-close')!;
    act(() => closePane.focus());
    expect(menuOpen()).toBe(true);
    closeWithoutPointer();
    expect(menuOpen()).toBe(false);
    expect(document.activeElement).toBe(closePane);
    expect(document.activeElement).not.toBe(button);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
  });

  it("항목이 연 입력 칸(대화상자의 autoFocus)이 초점을 가지면 닫은 직후라도 빼앗지 않는다", async () => {
    mount(["a"]);
    const dialogInput = document.body.appendChild(document.createElement("input"));
    // 메뉴는 먼저 닫히고(그때 터미널로 돌아간다) 항목의 동작이 뒤따른다 — 대화상자의 입력 칸이 이긴다.
    requestClosePanes.mockImplementation(() => { dialogInput.focus(); });
    try {
      openMenu("mouse");
      const close = menuItems().at(-1)!;
      await mouseDownOn(close);
      await act(async () => { close.click(); await Promise.resolve(); });
      expect(requestClosePanes).toHaveBeenCalledWith(["a"]);
      expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(dialogInput);
    } finally {
      dialogInput.remove();
    }
  });

  it.each([
    ["대화상자가 열려 있으면", { modal: { kind: "notice", message: "x" } as const }],
    ["탭 이름을 고치는 중이면", { renamingTabId: "tab-1" }],
    ["다른 화면이면", { page: "settings" as const }],
  ])("%s — 메뉴가 닫혀도 그 입력 칸·화면의 초점을 터미널로 빼앗지 않는다", (_name, patch) => {
    mount(["a"]);
    openMenu("mouse");
    useWorkbenchStore.setState(patch);
    closeWithoutPointer();
    expect(menuOpen()).toBe(false);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
  });
});

describe("메뉴를 열어 둔 채 바깥을 누르면 초점은 누른 곳의 것이다", () => {
  it.each([["keyboard"], ["mouse"]] as const)("%s로 연 메뉴 — 다른 창의 터미널을 누르면 그 창이 초점을 가진다", async (origin) => {
    mount(["a", "b"]);
    openMenu(origin);
    await mouseDownOn(terminals.b.area, "blink", () => typeNow("x"));
    expect(menuOpen()).toBe(false);
    expect(typed.b).toEqual(["x"]);
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("b");
    expect(document.activeElement).toBe(terminals.b.input);
    // 메뉴를 연 창으로 돌려보내지 않는다.
    expect(focusPaneTerminal).not.toHaveBeenCalled();
  });
});

describe("닫기 감시자 — 수명과 복구 조건", () => {
  // closeMenu는 돌려준 초점이 같은 누름 안에서 다시 비워지는지를 문서의 capture focusout 감시자로 본다. 감시자는
  // 그 누름의 작업이 끝날 때(0ms 타이머) 떨어지고, 복구는 초점이 아무 데도 없을 때만 한다 — 그 사이 다른
  // 컨트롤이 초점을 받으면 그 컨트롤의 것이다.
  const control = (id: string): HTMLInputElement => {
    const input = document.createElement("input");
    input.id = id;
    return document.body.appendChild(input);
  };
  /** 처리기가 끝난 뒤의 마이크로태스크까지 — act 밖에서 기다린다. 비동기 act는 React가 밀린 일을 비우며 매크로태스크에 양보해서, 감시자를 걷는 0ms 타이머까지 돌 수 있다. */
  const settled = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  /** 그 누름의 작업이 끝날 때까지 — 감시자를 걷는 0ms 타이머까지 돈다. */
  const endOfTask = (): Promise<void> => act(async () => { await new Promise<void>((resolve) => { setTimeout(resolve, 0); }); });
  /** closeMenu가 문서에 붙인 감시자 수 — 지금부터 add·remove를 센다. 떼기는 두 번 불릴 수 있다(넘기기 때 한 번, 작업 끝에 한 번) — 두 번째는 아무 일도 아니다. */
  function watchCount(): () => number {
    const isWatcher = (args: unknown[]) => args[0] === "focusout" && args[2] === true;
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    return () => Math.max(0, add.mock.calls.filter(isWatcher).length - remove.mock.calls.filter(isWatcher).length);
  }
  /**
   * 브라우저가 옮기는 초점을 재현한다(누른 입력 칸의 기본 동작). 다른 요소로 옮겨갈 때는 초점이 떠나는 요소의
   * focusout(relatedTarget는 받는 쪽) → 틈(이때 마이크로태스크가 돌고 activeElement는 body) → 받는 쪽의 focus
   * 순서이고, 틈에서 다른 누군가 초점을 가져갔으면 브라우저는 옮김을 마치지 않는다. JS가 el.focus()로 옮길 때는
   * 스택이 차 있어 이 틈에 마이크로태스크가 돌지 않는다. 받는 쪽이 없으면 그냥 비워진다.
   */
  async function browserMovesFocus(to: HTMLElement | null): Promise<void> {
    const from = document.activeElement as HTMLElement | null;
    if (to === null) {
      act(() => { from?.blur(); });
      await settled();
      return;
    }
    let proto: object | null = document;
    while (proto && !Object.getOwnPropertyDescriptor(proto, "activeElement")) proto = Object.getPrototypeOf(proto);
    const real = Object.getOwnPropertyDescriptor(proto!, "activeElement")!.get!;
    const gap = { open: false };
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => (gap.open ? document.body : real.call(document)) });
    try {
      await act(async () => {
        from?.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: to }));
        gap.open = true;
        await Promise.resolve();
        gap.open = false;
      });
    } finally {
      delete (document as { activeElement?: unknown }).activeElement;
    }
    if (real.call(document) === from) act(() => to.focus());
  }
  type Kind = "Esc" | "항목 클릭" | "머리글 클릭";
  type Origin = "keyboard" | "mouse";
  const closes: ReadonlyArray<[Kind, Origin]> = [
    ["Esc", "mouse"], ["Esc", "keyboard"], ["항목 클릭", "mouse"], ["항목 클릭", "keyboard"], ["머리글 클릭", "mouse"], ["머리글 클릭", "keyboard"],
  ];

  /** 초점이 있는 곳에서 키를 누른다(글은 치지 않는다). */
  const pressKey = (key: string): void => {
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  };

  it.each(closes)("%s(으)로 닫은 직후 %s로 연 메뉴 — 다른 컨트롤에 둔 초점은 그 작업이 끝날 때까지 유지된다", async (kind, origin) => {
    mount(["a", "b"]);
    const watch = watchCount();
    const first = control("first");
    const second = control("second");
    let watchersAlive = -1;
    let afterHandOff = -1;
    openMenu(origin);
    if (kind === "머리글 클릭") {
      // 누름의 기본 동작과 그 뒤의 복구까지 지나간 직후(같은 작업 안) 다른 컨트롤이 초점을 받는다.
      await mouseDownOn(paneHeader("b"), "blink", () => {
        watchersAlive = watch();
        first.focus();
        afterHandOff = watch();
      });
    } else {
      act(() => {
        if (kind === "Esc") pressKey("Escape");
        else menuItems().at(-1)!.click();
        // 닫은 직후, 아무것도 기다리기 전 — 감시자는 아직 살아 있다.
        watchersAlive = watch();
        first.focus();
        afterHandOff = watch();
      });
    }
    expect(menuOpen()).toBe(false);
    expect(watchersAlive).toBe(1);
    expect(document.activeElement).toBe(first);
    // 다른 컨트롤이 초점을 받으면 메뉴의 일은 끝이다 — 감시자는 거기서 물러난다.
    expect(afterHandOff).toBe(0);
    act(() => second.focus());
    expect(document.activeElement).toBe(second);
    await endOfTask();
    expect(watch()).toBe(0);
    expect(document.activeElement).toBe(second);
    // 복구는 닫는 순간(머리글 클릭이면 브라우저가 비운 뒤 한 번 더)만 — 다른 컨트롤의 초점을 빼앗지 않았다.
    expect(focusPaneTerminal).toHaveBeenCalledTimes(kind === "머리글 클릭" ? 2 : origin === "mouse" ? 1 : 0);
  });

  it("작업이 끝난 뒤에는 다른 컨트롤이 초점을 잃어도 메뉴는 나서지 않는다", async () => {
    mount(["a"]);
    const first = control("first");
    openMenu("mouse");
    act(() => { pressKey("Escape"); first.focus(); });
    await endOfTask();
    expect(document.activeElement).toBe(first);
    act(() => first.blur());
    await settled();
    expect(document.activeElement).toBe(document.body);
    expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
  });

  it("닫을 때마다 감시자가 하나 붙고, 메뉴를 다시 열어 초점이 새 메뉴로 옮겨가면 앞 것은 물러난다", async () => {
    mount(["a"]);
    const watch = watchCount();
    openMenu("mouse");
    act(() => { pressKey("Escape"); });
    expect(watch()).toBe(1);
    openMenu("mouse");
    // 초점이 새 메뉴의 항목으로 옮겨갔다 — 앞 메뉴의 감시자는 그때 그만 둔다.
    expect(watch()).toBe(0);
    act(() => { pressKey("Escape"); });
    expect(watch()).toBe(1);
    await endOfTask();
    expect(watch()).toBe(0);
  });

  it("초점이 다른 요소로 옮겨가는 틈(activeElement=body)에서는 복구하지 않는다 — 브라우저가 옮기던 초점을 가로채지 않는다", async () => {
    mount(["a", "b"]);
    const other = control("other");
    const watch = watchCount();
    openMenu("mouse");
    act(() => { pressKey("Escape"); });
    // 처리기가 끝난 뒤의 마이크로태스크까지 — 실제 브라우저에서 그 다음에야 다른 누름이 온다(작업은 아직 끝나지 않았다).
    await settled();
    expect(document.activeElement).toBe(terminals.a.input);
    expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
    expect(watch()).toBe(1);
    await browserMovesFocus(other);
    expect(document.activeElement).toBe(other);
    expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
    await endOfTask();
    expect(document.activeElement).toBe(other);
  });

  it("초점이 받는 쪽 없이 비워지면(초점이 떠나는 사건 relatedTarget 없음) 돌려준다 — 감시자의 원래 임무", async () => {
    mount(["a", "b"]);
    const watch = watchCount();
    openMenu("mouse");
    act(() => { pressKey("Escape"); });
    await settled();
    expect(document.activeElement).toBe(terminals.a.input);
    expect(watch()).toBe(1);
    await browserMovesFocus(null);
    expect(document.activeElement).toBe(terminals.a.input);
    expect(focusPaneTerminal).toHaveBeenCalledTimes(2);
  });

  it("다른 컨트롤이 초점을 받은 뒤에는 그 초점이 비워져도 메뉴는 나서지 않는다", async () => {
    mount(["a"]);
    const first = control("first");
    const watch = watchCount();
    openMenu("mouse");
    act(() => { pressKey("Escape"); first.focus(); });
    await settled();
    expect(document.activeElement).toBe(first);
    expect(watch()).toBe(0);
    await browserMovesFocus(null);
    expect(document.activeElement).toBe(document.body);
    expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
  });
});

describe("초점이 있던 항목이 빠진 뒤에도 잠시 그 항목을 초점으로 보고하는 엔진", () => {
  it("Esc로 닫으면 다른 엔진과 같이 한 번만 돌려준다", () => {
    mount(["a"]);
    openMenu("mouse");
    const item = document.activeElement as HTMLButtonElement;
    const restore = reportStaleWhenUnfocused(item);
    try {
      expect(pressThenType("Escape")).toBe(true);
      expect(menuOpen()).toBe(false);
      expect(item.isConnected).toBe(false);
    } finally {
      restore();
    }
    expect(typed.a).toEqual(["x"]);
    expect(document.activeElement).toBe(terminals.a.input);
    expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
  });

  it.each([["keyboard"], ["mouse"]] as const)("%s로 연 메뉴 — 머리글을 눌러 비워진 초점도 누른 창으로 돌려준다", async (origin) => {
    mount(["a", "b"]);
    openMenu(origin);
    const item = document.activeElement as HTMLButtonElement;
    const restore = reportStaleWhenUnfocused(item);
    try {
      await mouseDownOn(paneHeader("b"), "blink", () => typeNow("x"));
    } finally {
      restore();
    }
    expect(menuOpen()).toBe(false);
    expect(item.isConnected).toBe(false);
    expect(typed.b).toEqual(["x"]);
    expect(document.activeElement).toBe(terminals.b.input);
    expect(focusPaneTerminal).toHaveBeenCalledWith("b");
    expect(focusPaneTerminal).not.toHaveBeenCalledWith("a");
  });
});

describe("메뉴가 없었으면 초점을 건드리지 않는다", () => {
  it("초점이 비어 있는 채로 그려진 창은 터미널로 초점을 옮기지 않는다", () => {
    mount(["a"]);
    expect(menuOpen()).toBe(false);
    expect(document.activeElement).not.toBe(terminals.a.input);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
  });
});
