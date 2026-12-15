import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { useShellProfileStore } from "../../stores/shellProfileStore";
import { TerminalPanel } from "./TerminalPanel";
import { itemsInGroup } from "./schema";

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

it("사용자 셸 이름 충돌을 해소하면 중복 오류를 지우고 작성한 경로와 인자로 저장한다", () => {
  const [name, program, args] = host.querySelectorAll<HTMLInputElement>(".custom-shell-form input");
  const add = host.querySelector<HTMLButtonElement>(".custom-shell-form button")!;
  const alert = () => host.querySelector(".custom-shells [role=alert]");
  enter(name, "Dev");
  enter(program, "cmd.exe");
  act(() => add.click());
  enter(name, "Dev");
  enter(program, "pwsh.exe");
  enter(args, "-NoLogo");
  act(() => add.click());
  expect(alert()?.textContent).toBe(t("settings.customShell.duplicate"));
  enter(name, "Dev ");
  expect(alert()?.textContent).toBe(t("settings.customShell.duplicate"));
  enter(name, "Dev 2");
  expect(alert()).toBeNull();
  enter(name, "Dev");
  act(() => add.click());
  expect(alert()?.textContent).toBe(t("settings.customShell.duplicate"));
  act(() => host.querySelector<HTMLButtonElement>(".custom-shell-list button")!.click());
  expect(alert()).toBeNull();
  act(() => add.click());
  expect(useShellProfileStore.getState().custom).toMatchObject([
    { label: "Dev", program: "pwsh.exe", argv: ["-NoLogo"] },
  ]);
});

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

it("글꼴 미리보기는 저장 전에 입력값과 크기를 반영하고 이름을 지우면 자동 글꼴로 돌아간다", () => {
  const { fontFamily, baseFontSize } = usePreferences.getState();
  const input = host.querySelector<HTMLInputElement>('[data-setting-id="fontFamily"] input')!;
  const size = host.querySelector<HTMLInputElement>('[data-setting-id="fontSize"] input[type="range"]')!;
  const preview = host.querySelector<HTMLElement>(".setting-font-preview")!;
  try {
    act(() => usePreferences.setState({ fontFamily: null, baseFontSize: 13 }));
    const automatic = preview.style.fontFamily;
    expect(automatic).toContain("monospace");
    expect(preview.textContent).toContain("한글");
    expect(preview.textContent).toContain("0O 1Il");
    input.focus();
    enter(input, "  Menlo, monospace  ");
    expect(preview.style.fontFamily).toBe("Menlo, monospace");
    expect(usePreferences.getState().fontFamily).toBeNull();
    act(() => input.blur());
    expect(usePreferences.getState().fontFamily).toBe("Menlo, monospace");
    enter(size, "20");
    expect(preview.style.fontSize).toBe("20px");
    enter(input, "");
    expect(preview.style.fontFamily).toBe(automatic);
    expect(usePreferences.getState().fontFamily).toBe("Menlo, monospace");
  } finally {
    act(() => usePreferences.setState({ fontFamily, baseFontSize }));
  }
});

it("확정한 글꼴 목록에서 이 컴퓨터에 없는 글꼴을 칸 아래에 알리고, 하나도 없으면 경고색으로 이름을 확인하라고 한다", () => {
  // 가짜 캔버스: Menlo만 설치돼 있다 — 앞에 오면 generic과 폭이 달라진다.
  const real = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
    if (tag !== "canvas") return real(tag);
    let font = "";
    return { getContext: () => ({
      set font(value: string) { font = value; },
      get font() { return font; },
      measureText: () => ({ width: font.includes('"Menlo"') ? 97 : font.endsWith("serif") ? 90 : 100 }),
    }) } as unknown as HTMLCanvasElement;
  }) as typeof document.createElement);
  try {
    const input = host.querySelector<HTMLInputElement>('[data-setting-id="fontFamily"] input')!;
    const commit = (text: string) => {
      enter(input, text);
      act(() => void input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    };
    const hint = () => host.querySelector<HTMLElement>('[data-testid="font-family-missing"]');

    commit("D2Codng");
    expect(hint()?.textContent).toBe(t("settings.item.fontFamily.noneInstalled", { list: "D2Codng" }));
    expect(hint()?.className).toContain("setting-hint-warn");
    expect(input.getAttribute("aria-describedby")).toBe(hint()?.id);

    commit("D2Codng, Menlo, monospace");
    expect(hint()?.textContent).toBe(t("settings.item.fontFamily.missing", { list: "D2Codng" }));
    expect(hint()?.className).not.toContain("setting-hint-warn");

    commit("Menlo, monospace");
    expect(hint()).toBeNull();
    expect(input.hasAttribute("aria-describedby")).toBe(false);
  } finally {
    vi.restoreAllMocks();
    act(() => usePreferences.getState().resetPreference("fontFamily"));
  }
});

it("Option을 Meta로 쓰는 토글은 macOS에만 있고, 켜고 끄면 설정이 바뀐다", async () => {
  expect(host.querySelector('[data-setting-id="optionAsMeta"]')).toBeNull();
  await act(async () => root.render(<TerminalPanel platform="darwin" />));
  const toggle = host.querySelector<HTMLInputElement>('[data-setting-id="optionAsMeta"] input[type="checkbox"]')!;
  expect(toggle.checked).toBe(false);
  act(() => toggle.click());
  expect(usePreferences.getState().optionAsMeta).toBe(true);
  expect(toggle.checked).toBe(true);
  act(() => toggle.click());
  expect(usePreferences.getState().optionAsMeta).toBe(false);
});

it("선택하면 바로 복사는 모든 OS에 있고 기본은 꺼져 있다 — 켜고 끄면 설정이 바뀐다", () => {
  const toggle = host.querySelector<HTMLInputElement>('[data-setting-id="copyOnSelect"] input[type="checkbox"]')!;
  expect(host.querySelector('[data-setting-id="copyOnSelect"]')?.textContent).toContain(t("settings.item.copyOnSelect.label"));
  expect(toggle.checked).toBe(false);
  act(() => toggle.click());
  expect(usePreferences.getState().copyOnSelect).toBe(true);
  act(() => toggle.click());
  expect(usePreferences.getState().copyOnSelect).toBe(false);
});

it("Kimi pane의 색조를 다른 에이전트와 따로 고를 수 있다", () => {
  const previous = usePreferences.getState().agentBackgroundColors;
  try {
    const row = host.querySelector('[data-setting-id="agentBackgroundColors"]')!;
    const input = Array.from(row.querySelectorAll<HTMLInputElement>('input[type="color"]'))
      .find((candidate) => candidate.getAttribute("aria-label")?.endsWith(" — Kimi"));
    expect(input).toBeDefined();
    enter(input!, "#ff00ff");
    expect(usePreferences.getState().agentBackgroundColors.kimi).toBe("#ff00ff");
    expect(usePreferences.getState().agentBackgroundColors.codex).toBe(previous.codex);
  } finally {
    act(() => usePreferences.setState({ agentBackgroundColors: previous }));
  }
});

it("MiniMax Code pane의 색조를 다른 에이전트와 따로 고를 수 있다", () => {
  const previous = usePreferences.getState().agentBackgroundColors;
  try {
    const row = host.querySelector('[data-setting-id="agentBackgroundColors"]')!;
    const input = Array.from(row.querySelectorAll<HTMLInputElement>('input[type="color"]'))
      .find((candidate) => candidate.getAttribute("aria-label")?.endsWith(" — MiniMax Code"));
    expect(input).toBeDefined();
    enter(input!, "#00ff00");
    expect(usePreferences.getState().agentBackgroundColors.mcode).toBe("#00ff00");
    expect(usePreferences.getState().agentBackgroundColors.kimi).toBe(previous.kimi);
    expect(usePreferences.getState().agentBackgroundColors.codex).toBe(previous.codex);
  } finally {
    act(() => usePreferences.setState({ agentBackgroundColors: previous }));
  }
});

it("행은 묶음 설명·schema 순서대로 글꼴 크기부터 보인다", () => {
  // 글꼴 크기가 개입 배지 아래 12번째 줄에 있어 "글꼴 크기, 기본 셸…"을 보고 들어와도 창 아래로 스크롤해야 찾았다.
  const shown = Array.from(host.querySelectorAll<HTMLElement>("[data-setting-id]"), (row) => row.dataset.settingId);
  expect(shown[0]).toBe("fontSize");
  expect(shown).toEqual(itemsInGroup("terminal").map((item) => item.id).filter((id) => shown.includes(id)));
});
