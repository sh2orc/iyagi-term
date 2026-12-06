import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useShellProfileStore } from "../../stores/shellProfileStore";
import { TerminalPanel } from "./TerminalPanel";

let host: HTMLDivElement;
let root: Root;
const previous = useShellProfileStore.getState().custom;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useShellProfileStore.setState({ custom: [] });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<TerminalPanel platform="windows" />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useShellProfileStore.setState({ custom: previous });
  vi.unstubAllGlobals();
});

function enter(input: HTMLInputElement, text: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("잘못된 인자를 고친 뒤 공백이 있는 경로와 빈 인자를 각각 그대로 저장한다", () => {
  const [name, program, args] = host.querySelectorAll<HTMLInputElement>(".custom-shell-form input");
  const add = host.querySelector<HTMLButtonElement>(".custom-shell-form button")!;
  enter(name, "Dev shell");
  enter(program, "pwsh.exe");
  const incomplete = '-File "C:\\Dev Tools\\start.ps1';
  enter(args, incomplete);
  act(() => add.click());
  expect(host.querySelector("[role=alert]")?.textContent).toBe(t("settings.customShell.invalidArgs"));
  expect(useShellProfileStore.getState().custom).toHaveLength(0);
  expect([name.value, program.value, args.value]).toEqual(["Dev shell", "pwsh.exe", incomplete]);

  enter(args, incomplete + '" ""');
  act(() => add.click());
  expect(useShellProfileStore.getState().custom).toMatchObject([{
    label: "Dev shell", program: "pwsh.exe", argv: ["-File", "C:\\Dev Tools\\start.ps1", ""],
  }]);
  expect(host.querySelector("[role=alert]")).toBeNull();
});
