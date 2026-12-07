import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useI18nStore } from "../../i18n";
import { useShellProfileStore } from "../../stores/shellProfileStore";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { mockSystemProbe } from "../bridge/systemProbe";
import { makeLeaf } from "./splitTree";
import type { SessionController } from "./sessionController";
import { ShellPicker } from "./ShellPicker";
import { detectShellProfiles, setShellProbe } from "./shellDeps";
import { customProfile, type DetectedShell } from "./shellProfiles";

let host: HTMLDivElement;
let root: Root;
const onNewTerminal = vi.fn();
const shell = customProfile("작업 셸", "/opt/old/shell", ["--old"]);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  onNewTerminal.mockClear();
  useShellProfileStore.setState({ custom: [shell], defaultProfileId: shell.id });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setShellProbe(null);
  useShellProfileStore.setState({ custom: [], defaultProfileId: null });
  vi.unstubAllGlobals();
});

function mount() {
  return act(async () => root.render(<ShellPicker platform="darwin" onNewTerminal={onNewTerminal} />));
}

function button(selector: string) {
  return host.querySelector<HTMLButtonElement>(selector)!;
}

it("메뉴를 열어 둔 채 기본 셸을 삭제하고 같은 이름으로 다시 등록하면 새 실행 파일과 인자를 사용한다", async () => {
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] });
  await mount();
  act(() => button(".shell-picker-toggle").click());
  const settings = useShellProfileStore.getState();
  act(() => settings.removeCustom(shell.id));
  expect(host.querySelectorAll(".shell-picker-start")).toHaveLength(1);
  act(() => button(".shell-picker > button").click());
  expect(onNewTerminal).toHaveBeenLastCalledWith({ program: "/bin/bash", argv: ["-l", "-i"], label: "bash" });

  const updated = customProfile(shell.label, "/opt/new/shell", ["--config", "work profile"]);
  act(() => { settings.addCustom(updated); });
  act(() => button(".shell-picker-toggle").click());
  const choices = [...host.querySelectorAll<HTMLButtonElement>(".shell-picker-start")];
  expect(choices.map(choice => choice.querySelector(".shell-picker-label")?.textContent)).toEqual(["bash", shell.label]);
  const row = choices[1].closest(".shell-picker-item")!;
  act(() => row.querySelector<HTMLButtonElement>(".shell-picker-setdefault")!.click());
  act(() => choices[1].click());
  act(() => button(".shell-picker > button").click());
  const expected = { program: updated.program, argv: updated.argv, label: updated.label };
  expect(onNewTerminal.mock.calls.slice(1)).toEqual([[expected], [expected]]);
});

it("내장 셸 탐지가 늦게 끝나도 그사이 추가하거나 삭제한 사용자 셸을 현재 설정대로 표시한다", async () => {
  let finish!: (shells: DetectedShell[]) => void;
  const listShells = vi.fn(() => new Promise<DetectedShell[]>(resolve => { finish = resolve; }));
  setShellProbe({ ...mockSystemProbe(), listShells });
  const startup = detectShellProfiles("darwin");
  await mount();
  expect(listShells).toHaveBeenCalledTimes(1);
  const added = customProfile("새 셸", "/opt/tools/nu", []);
  const settings = useShellProfileStore.getState();
  act(() => {
    settings.removeCustom(shell.id);
    settings.addCustom(added);
  });
  expect(button(".shell-picker > button").disabled).toBe(true);
  act(() => settings.setDefault(added.id));
  expect(button(".shell-picker > button").disabled).toBe(false);
  await act(async () => finish([{ program: "/bin/zsh", kind: "unix", distro: null }]));
  expect((await startup).map(profile => profile.program)).toEqual(["/bin/zsh"]);
  act(() => button(".shell-picker-toggle").click());
  expect([...host.querySelectorAll(".shell-picker-label")].map(el => el.textContent)).toEqual(["zsh", added.label]);
  expect(listShells).toHaveBeenCalledTimes(1);
  act(() => button(".shell-picker > button").click());
  expect(onNewTerminal).toHaveBeenCalledWith({ program: added.program, argv: [], label: added.label });
});

describe("ShellPicker 초점", () => {
  const focusPaneTerminal = vi.fn();

  /** 워크벤치 안에서: 보고 있는 터미널("a")이 있고 감지된 셸이 두 개다. */
  async function mountInWorkbench() {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    useI18nStore.setState({ language: "ko" });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: {
        a: {
          leafId: "a", viewId: "view-a", sessionId: "sess-a", workloadId: "wl-a", title: "zsh", cwd: null,
          phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
        } as PaneMeta,
      },
      activeTabId: "tab-1",
      focusedLeafId: "a",
      page: "terminal",
      modal: null,
      renamingTabId: null,
    });
    focusPaneTerminal.mockClear();
    setShellProbe({
      ...mockSystemProbe(),
      listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }, { program: "/bin/bash", kind: "unix", distro: null }],
    });
    await act(async () => root.render(
      <ControllerContext.Provider value={{ focusPaneTerminal } as unknown as SessionController}>
        <ShellPicker platform="darwin" onNewTerminal={onNewTerminal} />
      </ControllerContext.Provider>,
    ));
    // 탐지가 끝나 항목이 갖춰질 때까지(목록은 메뉴를 열어야 그려진다).
    for (let i = 0; i < 20 && button(".shell-picker > button").textContent?.includes(shell.label) === false; i++) {
      await act(async () => { await Promise.resolve(); });
    }
    expect(button(".shell-picker > button").textContent).toContain(shell.label);
  }

  const menuOpen = () => host.querySelector(".shell-picker-menu") !== null;
  const firstItem = () => host.querySelector<HTMLButtonElement>(".shell-picker-start");
  const escape = () => {
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  };

  it("▾는 마우스로 눌러도 초점을 가져가지 않는다", async () => {
    await mountInWorkbench();
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => { button(".shell-picker-toggle").dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  });

  it("마우스로 열면 초점이 첫 항목으로 가고, Esc로 닫으면 보고 있는 터미널로 돌아간다", async () => {
    await mountInWorkbench();
    act(() => button(".shell-picker-toggle").click());
    expect(menuOpen()).toBe(true);
    expect(host.querySelectorAll(".shell-picker-start")).toHaveLength(3);
    expect(document.activeElement).toBe(firstItem());
    escape();
    expect(menuOpen()).toBe(false);
    expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
    expect(focusPaneTerminal).toHaveBeenCalledWith("a");
  });

  it("'기본으로 저장'을 누르면 그 단추가 표시로 바뀌고 초점은 메뉴 틀로 — 메뉴는 그대로 열려 있다", async () => {
    await mountInWorkbench();
    act(() => button(".shell-picker-toggle").click());
    const setDefault = host.querySelector<HTMLButtonElement>(".shell-picker-setdefault")!;
    const id = useShellProfileStore.getState().defaultProfileId;
    act(() => setDefault.click());
    expect(useShellProfileStore.getState().defaultProfileId).not.toBe(id);
    expect(menuOpen()).toBe(true);
    expect(document.activeElement).toBe(host.querySelector(".shell-picker-menu"));
    expect(onNewTerminal).not.toHaveBeenCalled();
    escape();
    expect(menuOpen()).toBe(false);
    expect(focusPaneTerminal).toHaveBeenCalledWith("a");
  });

  it("항목을 골라 메뉴가 닫히면(그 단추가 사라진다) 보고 있는 터미널로 돌아간다", async () => {
    await mountInWorkbench();
    act(() => button(".shell-picker-toggle").click());
    act(() => firstItem()!.click());
    expect(onNewTerminal).toHaveBeenCalledTimes(1);
    expect(menuOpen()).toBe(false);
    expect(focusPaneTerminal).toHaveBeenCalledWith("a");
  });

  it("키보드로 열면 ▾에 초점이 머물고, 안의 단추를 두고 Esc로 닫으면 ▾로 돌아온다", async () => {
    await mountInWorkbench();
    const toggle = button(".shell-picker-toggle");
    act(() => toggle.focus());
    act(() => toggle.click());
    expect(menuOpen()).toBe(true);
    expect(document.activeElement).toBe(toggle);
    act(() => firstItem()!.focus());
    escape();
    expect(menuOpen()).toBe(false);
    expect(document.activeElement).toBe(toggle);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
  });
});
