import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useShellProfileStore } from "../../stores/shellProfileStore";
import { mockSystemProbe } from "../bridge/systemProbe";
import { ShellPicker } from "./ShellPicker";
import { setShellProbe } from "./shellDeps";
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
  await mount();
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
  act(() => button(".shell-picker-toggle").click());
  expect([...host.querySelectorAll(".shell-picker-label")].map(el => el.textContent)).toEqual(["zsh", added.label]);
  expect(listShells).toHaveBeenCalledTimes(1);
  act(() => button(".shell-picker > button").click());
  expect(onNewTerminal).toHaveBeenCalledWith({ program: added.program, argv: [], label: added.label });
});
