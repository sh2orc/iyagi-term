import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

let host: HTMLDivElement;
let root: Root;
const dispatchShortcut = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkbenchStore.getState().openModal({ kind: "palette" });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(
    <ControllerContext.Provider value={{ dispatchShortcut } as unknown as SessionController}>
      <ModalHost platform="darwin" />
    </ControllerContext.Provider>,
  ));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useWorkbenchStore.getState().closeModal();
  dispatchShortcut.mockClear();
  vi.unstubAllGlobals();
});

function press(target: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}

function edit(input: HTMLInputElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("명령 팔레트 키보드", () => {
  it("비활성 명령을 건너뛰고 검색 결과의 첫 실행 가능한 항목을 선택한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const selected = () => document.getElementById(input.getAttribute("aria-activedescendant") ?? "")?.textContent;
    const before = Array.from(host.querySelectorAll("button")).find(button => button.textContent === t("palette.resumeAll"))!;
    act(() => { before.dispatchEvent(new MouseEvent("mousemove", { bubbles: true })); });
    expect(selected()).toBe(t("palette.resumeAll"));
    press(input, "ArrowDown");
    expect(selected()).toBe(t("palette.missionSettings"));
    press(input, "ArrowUp");
    expect(selected()).toBe(t("palette.resumeAll"));

    edit(input, "team");
    expect(host.querySelectorAll('[role="option"][aria-disabled="true"]')).toHaveLength(2);
    expect(selected()).toBe(t("palette.missionSettings"));
    press(input, "ArrowUp");
    expect(selected()).toBe(t("palette.missionSettings"));
  });

  it("실행 가능한 결과가 없으면 Enter로 닫히지 않고 다음 검색을 계속한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    for (const query of [t("palette.missionNew"), "no-such-command-12345"]) {
      edit(input, query);
      press(input, "ArrowDown");
      expect(input.hasAttribute("aria-activedescendant")).toBe(false);
      expect(host.querySelector('[aria-selected="true"]')).toBeNull();
      press(input, "Enter");
      expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    }
    edit(input, t("palette.paste"));
    press(input, "Enter");
    expect(dispatchShortcut.mock.calls).toEqual([["paste"]]);
  });

  it.each([
    ["조합 중", { isComposing: true }],
    ["WebKit 후보 확정", { isComposing: false, keyCode: 229 }],
  ] as const)("%s Enter는 명령을 실행하지 않고 확정 후 Enter는 한 번 실행한다", (_, ime) => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const query = t("palette.paste");
    edit(input, query);
    expect(host.querySelector('[aria-selected="true"]')?.textContent).toBe(query);
    expect(press(input, "Enter", ime).defaultPrevented).toBe(false);
    expect(dispatchShortcut).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    expect(input.value).toBe(query);
    press(input, "Enter");
    expect(dispatchShortcut.mock.calls).toEqual([["paste"]]);
    expect(useWorkbenchStore.getState().modal).toBeNull();
  });

  it("후보 선택용 방향키는 입력기에 남겨 두고 일반 방향키로 선택한 명령만 실행한다", () => {
    const input = host.querySelector('[role="combobox"]')!;
    const selected = () => input.getAttribute("aria-activedescendant");
    const first = selected();
    expect(press(input, "ArrowDown", { isComposing: true }).defaultPrevented).toBe(false);
    expect(selected()).toBe(first);
    press(input, "ArrowDown");
    expect(selected()).not.toBe(first);
    expect(press(input, "ArrowUp", { keyCode: 229 }).defaultPrevented).toBe(false);
    press(input, "Enter");
    expect(dispatchShortcut.mock.calls).toEqual([["split-column"]]);
  });

  it.each(['[role="combobox"]', ".palette-list button"])("조합을 취소한 뒤 일반 Esc로 팔레트를 닫는다 (%s)", (selector) => {
    const target = host.querySelector<HTMLElement>(selector)!;
    act(() => target.focus());
    expect(press(target, "Escape", { isComposing: true }).defaultPrevented).toBe(false);
    expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    press(target, "Escape");
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(dispatchShortcut).not.toHaveBeenCalled();
  });
});
