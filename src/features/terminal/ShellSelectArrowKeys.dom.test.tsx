/**
 * 시작 터미널 선택 대화상자의 화살표 이동 — happy-dom(*.dom.test.tsx).
 *
 * 다른 탭으로 이동 목록처럼 위·아래 화살표가 셸 단추 사이로 초점을 옮기고, 끝에서는
 * 멈춘다(예전에는 화살표가 아무 일도 하지 않아 Tab으로만 옮겨 갈 수 있었다).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ShellSelectDialog } from "./ShellSelectDialog";
import { detectShellProfiles, setShellProbe } from "./shellDeps";
import type { SystemProbe } from "../bridge/systemProbe";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | null = null;
let container: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function press(key: string): void {
  act(() => {
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

const focused = () => document.activeElement?.getAttribute("title");

describe("ShellSelectDialog 화살표 이동", () => {
  it("위·아래 화살표로 셸 사이를 옮겨 다니고 끝에서 멈춘다", async () => {
    setShellProbe({
      listShells: async () => [
        { program: "/bin/zsh", kind: "unix", distro: null, isDefault: true },
        { program: "/bin/bash", kind: "unix", distro: null },
      ],
    } as unknown as SystemProbe);
    await detectShellProfiles("darwin");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<ShellSelectDialog platform="darwin" onPick={() => undefined} />);
    });
    container.querySelector<HTMLButtonElement>(".shell-select-item")?.focus();
    expect(focused()).toBe("/bin/zsh -l -i");
    const group = container.querySelector('[role="group"]')!;
    expect(group.getAttribute("aria-label")).toBeTruthy();
    expect(document.getElementById(group.getAttribute("aria-describedby")!)?.textContent).toBeTruthy();
    for (const options of [{ isComposing: true }, { keyCode: 229 }, { ctrlKey: true }]) {
      const event = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true, ...options });
      act(() => { document.activeElement!.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
      expect(focused()).toBe("/bin/zsh -l -i");
    }

    press("ArrowDown");
    expect(focused()).toBe("/bin/bash -l -i");
    press("ArrowDown");
    expect(focused()).toBe("/bin/bash -l -i");
    press("ArrowUp");
    expect(focused()).toBe("/bin/zsh -l -i");
  });

  it("Home·End로 처음·마지막 셸에 바로 간다 — 탭 이동 목록과 같다", async () => {
    // 예전에는 Home·End가 아무 일도 하지 않았다(셸이 많은 Windows·WSL에서 끝까지 화살표를 여러 번 눌러야 했다).
    setShellProbe({
      listShells: async () => [
        { program: "/bin/zsh", kind: "unix", distro: null, isDefault: true },
        { program: "/bin/bash", kind: "unix", distro: null },
        { program: "/opt/homebrew/bin/fish", kind: "unix", distro: null },
      ],
    } as unknown as SystemProbe);
    await detectShellProfiles("darwin");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<ShellSelectDialog platform="darwin" onPick={() => undefined} />);
    });
    const items = [...container.querySelectorAll<HTMLButtonElement>(".shell-select-item")];
    items[0].focus();

    press("End");
    expect(document.activeElement).toBe(items[items.length - 1]);
    press("Home");
    expect(document.activeElement).toBe(items[0]);
  });
});
