/**
 * 대상 터미널 선택(폼의 TerminalPicker)의 키보드 초점 — happy-dom(*.dom.test.tsx).
 *
 * "모두 해제"와 "선택만 보기"에서 마지막 항목을 끄는 일은 선택을 비운다. 그때 "선택만 보기" 토글과 "모두 해제"
 * 단추는 둘 다 비활성화라 초점을 받지 못한다 — 브라우저는 비활성화된 초점 요소의 초점을 body로 떨어뜨려서, 였던
 * 처리기(초점을 토글로 옮김)는 키보드 사용자의 자리를 잃게 했다(실제 Chromium·WebKit에서 재현,
 * tests/terminal-ui/automation-target-selection-focus.spec.ts). 초점은 다시 그린 목록의 첫 터미널로,
 * 목록이 비었으면 검색 칸으로 간다. happy-dom은 비활성화로 초점을 치우지 않으므로 여기서는 초점의 자리만 본다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useScheduleStore } from "../schedule/scheduleStore";
import { makeLeaf } from "../terminal/splitTree";
import { useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

let root: Root | null = null;
let container: HTMLElement | null = null;

function pane(leafId: string): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`,
    title: "zsh", terminalTitle: null, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
  } as PaneMeta;
}

const buttonNamed = (el: HTMLElement, key: string): HTMLButtonElement => {
  const button = [...el.querySelectorAll<HTMLButtonElement>("button")]
    .find((item) => item.textContent?.trim() === t(key));
  expect(button, t(key)).toBeTruthy();
  return button!;
};
const boxes = (el: HTMLElement) => [...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")];
const checked = (el: HTMLElement) => boxes(el).map((box) => box.checked);
const search = (el: HTMLElement) => el.querySelector<HTMLInputElement>('.automation-form input[type="search"]');
const active = (): Element | null => document.activeElement;
/** 처리기가 다음 프레임에 옮기는 초점까지 기다린다. */
const afterFrame = (): Promise<void> => act(async () => { await new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); }); });

/** 창 둘이 열린 자동 입력 화면에서 새 AI 규칙 폼을 연다 — 화면을 연 창 a가 미리 선택돼 있다. */
async function openForm(): Promise<HTMLElement> {
  useWorkbenchStore.setState({
    tabs: [{
      kind: "terminal", id: "tab-1", title: "work",
      root: { kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") },
    }],
    panes: { a: pane("a"), b: pane("b") },
    page: "automation", homeDir: null, automationLeafId: "a", modal: null, toast: null,
    focusedLeafId: "a",
  } as never);
  const client = {
    automationList: async () => ({ rules: [], history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
  } as unknown as AutomationPageClient;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { container!.querySelector<HTMLButtonElement>(".automation-ai-intro button")!.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(checked(container!)).toEqual([true, false]);
  return container!;
}

async function typeInto(input: HTMLInputElement | null, value: string): Promise<void> {
  expect(input, "검색 칸").toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useWorkbenchStore.setState({ tabs: [], panes: {}, focusedLeafId: null, automationLeafId: null, homeDir: null });
  // 대상 검색어는 화면이 아니라 저장소에 남는다 — 다음 시험의 폼에 섞이지 않게 한다.
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null, terminalQuery: "" });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.unstubAllGlobals();
});

it("대상 검색의 아래 화살표는 조합 중이거나 결과가 없으면 검색 칸에 머물고 첫 결과로 이동해도 선택을 유지한다", async () => {
  const el = await openForm();
  const input = search(el)!;
  input.focus();
  const down = (options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true, ...options });
    act(() => { input.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  await typeInto(input, "missing");
  expect(down()).toBe(false);
  expect(active()).toBe(input);
  await typeInto(input, "zsh #2");
  expect(checked(el)).toEqual([false]);
  for (const options of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { altKey: true }]) {
    expect(down(options)).toBe(false);
    expect(active()).toBe(input);
  }
  expect(down()).toBe(true);
  expect(active()).toBe(boxes(el)[0]);
  expect(input.value).toBe("zsh #2");
  await typeInto(input, "");
  expect(checked(el)).toEqual([true, false]);
});

it("UNC 홈과 작업 경로의 구분자가 달라도 축약 경로 검색과 초기화가 선택을 유지한다", async () => {
  const el = await openForm();
  await act(async () => {
    useWorkbenchStore.setState(({ panes }) => ({
      homeDir: "//server/share/user/",
      panes: {
        a: { ...panes.a, cwd: "\\\\SERVER\\share\\user\\build" },
        b: { ...panes.b, cwd: "\\\\SERVER\\share\\user2\\build" },
      },
    }));
  });
  const input = search(el)!;
  await typeInto(input, "~\\missing");
  expect(boxes(el)).toHaveLength(0);
  await typeInto(input, " WORK  ~\\build ");
  expect(checked(el)).toEqual([true]);
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(input.value).toBe("");
  expect(checked(el)).toEqual([true, false]);
});

it("터미널 시작·실패·재시도를 빈 목록과 구분해 알리고 연결되면 선택할 수 있다", async () => {
  const el = await openForm();
  const field = boxes(el)[0].closest("fieldset")!;
  const setPhase = async (phase: PaneMeta["phase"]) => {
    await act(async () => {
      useWorkbenchStore.setState({
        panes: { a: { ...pane("a"), phase, sessionId: phase === "live" ? "sess-a" : null } },
      });
    });
  };
  const status = () => field.querySelector(".automation-empty[role=status]")?.textContent;
  await setPhase("starting");
  expect(field.textContent).not.toContain(t("automation.form.target.none"));
  expect(status()).toBe(t("terminal.overlay.starting"));
  await setPhase("failed");
  expect(status()).toBe(t("automation.form.target.failed"));
  await setPhase("starting");
  expect(status()).toBe(t("terminal.overlay.starting"));
  await setPhase("live");
  expect(field.querySelector(".automation-empty")).toBeNull();
  expect(boxes(el)).toHaveLength(1);
  await act(async () => { boxes(el)[0].click(); });
  expect(checked(el)).toEqual([true]);
  await setPhase("exited");
  expect(status()).toBe(t("automation.form.target.none"));
});

describe("선택이 비는 길의 키보드 초점", () => {
  it("모두 해제 뒤 초점은 목록의 첫 터미널로 간다 — 비활성화되는 토글에 남기지 않는다", async () => {
    const el = await openForm();
    await act(async () => { boxes(el)[1].click(); });
    expect(checked(el)).toEqual([true, true]);
    const clear = buttonNamed(el, "automation.plan.clearSelection");
    await act(async () => { clear.focus(); });
    expect(active()).toBe(clear);
    // Enter는 브라우저의 기본 동작으로 단추를 누른다.
    await act(async () => { clear.click(); });
    await afterFrame();
    expect(checked(el)).toEqual([false, false]);
    const toggle = buttonNamed(el, "automation.plan.selectedOnly");
    expect(toggle.disabled).toBe(true);
    expect(clear.disabled).toBe(true);
    expect(active()).toBe(boxes(el)[0]);
  });

  it("모두 해제 직후 다음 프레임 전에 검색 칸으로 옮긴 초점을 빼앗지 않는다", async () => {
    const el = await openForm();
    const clear = buttonNamed(el, "automation.plan.clearSelection");
    clear.focus();
    act(() => { clear.click(); });
    expect(checked(el)).toEqual([false, false]);
    // 초점 복구가 예약된 동안 사용자가 다음 컨트롤로 이동한다.
    search(el)!.focus();
    await afterFrame();
    expect(active()).toBe(search(el));
  });

  it("선택만 보기에서 마지막 선택을 끄면 초점은 목록의 첫 터미널로 간다", async () => {
    const el = await openForm();
    const toggle = buttonNamed(el, "automation.plan.selectedOnly");
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(boxes(el)).toHaveLength(1);
    // Space는 브라우저의 기본 동작으로 체크를 끈다.
    await act(async () => { boxes(el)[0].click(); });
    await afterFrame();
    expect(checked(el)).toEqual([false, false]);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.disabled).toBe(true);
    expect(active()).toBe(boxes(el)[0]);
  });

  it("검색 결과가 비어 있으면 모두 해제 뒤 초점은 검색 칸으로 간다", async () => {
    const el = await openForm();
    await typeInto(search(el), "zzz-no-match");
    expect(boxes(el)).toHaveLength(0);
    await act(async () => { buttonNamed(el, "automation.plan.clearSelection").click(); });
    await afterFrame();
    expect(checked(el)).toEqual([]);
    expect(active()).toBe(search(el));
  });

  it("선택이 남아 있으면 초점은 선택만 보기 단추에 머문다", async () => {
    const el = await openForm();
    await act(async () => { boxes(el)[1].click(); });
    const toggle = buttonNamed(el, "automation.plan.selectedOnly");
    await act(async () => { toggle.click(); });
    await act(async () => { boxes(el)[0].click(); });
    await afterFrame();
    // 끈 줄은 사라지고 b만 보인다.
    expect(checked(el)).toEqual([true]);
    expect(toggle.disabled).toBe(false);
    expect(active()).toBe(toggle);
  });

  it("일반 목록에서 마지막 선택을 꺼도 그 체크칸의 초점은 그대로다", async () => {
    const el = await openForm();
    const first = boxes(el)[0];
    await act(async () => { first.focus(); });
    await act(async () => { first.click(); });
    await afterFrame();
    expect(checked(el)).toEqual([false, false]);
    expect(active()).toBe(first);
  });
});

describe("대상 선택 컨트롤의 접근 가능한 이름", () => {
  it("선택·해제 개수를 한 곳에서 안내하고 검색 중에는 검색 결과가 대신 알린다", async () => {
    const el = await openForm();
    const count = el.querySelector(".automation-selection > span")!;
    const expectCount = (n: number) => {
      expect(count.getAttribute("aria-live")).toBe("polite");
      expect(count.getAttribute("aria-atomic")).toBe("true");
      expect(count.textContent).toBe(t("automation.plan.selected", { n, total: 2 }));
    };
    expectCount(1);
    await act(async () => { boxes(el)[1].click(); });
    expectCount(2);
    await typeInto(search(el), "zsh");
    expect(count.getAttribute("aria-live")).toBe("off");
    await act(async () => { boxes(el)[0].click(); });
    expect(count.closest("fieldset")!.querySelector('[role="status"]')?.textContent)
      .toContain(t("automation.form.target.searchCount", { matches: 2, selected: 1 }));
    await act(async () => { buttonNamed(el, "automation.plan.selectedOnly").click(); });
    expectCount(1);
    await act(async () => { buttonNamed(el, "automation.plan.selectedOnly").click(); });
    await typeInto(search(el), "");
    await act(async () => { buttonNamed(el, "automation.plan.clearSelection").click(); });
    await afterFrame();
    expectCount(0);
  });

  it("체크박스는 터미널마다 구분되는 이름을 갖고, 토글은 눌린 상태를 알린다", async () => {
    const el = await openForm();
    // 제목이 같은 터미널 둘 — 탭 이름(work)과 차례로 구분한다.
    expect(boxes(el).map((box) => box.getAttribute("aria-label"))).toEqual(["work · zsh #1", "work · zsh #2"]);
    // "이 탭 모두"는 탭 이름을 함께 말한다(선택만 보기에서는 나오지 않는다).
    const tab = el.querySelector<HTMLButtonElement>(".automation-picker-head button");
    expect(tab?.getAttribute("aria-label")).toBe(`${t("automation.form.target.selectTab")} · work`);
    expect(search(el)?.getAttribute("aria-label")).toBe(t("automation.form.target.search"));
    const toggle = buttonNamed(el, "automation.plan.selectedOnly");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
  });
});
