import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useShellProfileStore } from "../../stores/shellProfileStore";
import { mockSystemProbe } from "../bridge/systemProbe";
import { ShellPicker } from "./ShellPicker";
import { setShellProbe } from "./shellDeps";
import { customProfile } from "./shellProfiles";

let host: HTMLDivElement;
let root: Root;
const shell = customProfile("작업 셸", "/opt/work/shell", []);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  useShellProfileStore.setState({ custom: [shell], defaultProfileId: shell.id });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setShellProbe(null);
  useShellProfileStore.setState({ custom: [], defaultProfileId: null });
  vi.unstubAllGlobals();
});

// 행마다 똑같은 "기본으로" 단추가 붙어, 화면 낭독기로는 어느 셸을 기본으로 삼는 단추인지 알 수 없었다.
it("각 행의 기본 셸 지정 단추는 보이는 글자로 시작하고 그 행의 셸 이름을 접근성 이름에 담는다", async () => {
  setShellProbe({
    ...mockSystemProbe(),
    listShells: async () => [
      { program: "/bin/bash", kind: "unix", distro: null, isDefault: true },
      { program: "/bin/zsh", kind: "unix", distro: null, isDefault: false },
    ],
  });
  await act(async () => root.render(<ShellPicker platform="darwin" onNewTerminal={() => {}} />));
  act(() => host.querySelector<HTMLButtonElement>(".shell-picker-toggle")!.click());

  const rows = [...host.querySelectorAll(".shell-picker-item")].filter((row) => row.querySelector(".shell-picker-setdefault"));
  expect(rows.length).toBeGreaterThanOrEqual(2);
  const names = rows.map((row) => {
    const button = row.querySelector<HTMLButtonElement>(".shell-picker-setdefault")!;
    return button.getAttribute("aria-label") ?? button.textContent!.trim();
  });
  const labels = rows.map((row) => row.querySelector(".shell-picker-label")!.textContent!);
  expect(new Set(names).size).toBe(names.length);
  names.forEach((name, index) => {
    // 보이는 글자가 이름 앞에 와야 음성 명령("기본으로 누르기")도 그대로 통한다.
    expect(name.startsWith(t("terminal.setDefault"))).toBe(true);
    expect(name).toContain(labels[index]);
  });
});
