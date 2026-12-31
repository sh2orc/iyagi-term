import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { createShellProfileStore, useShellProfileStore } from "../../stores/shellProfileStore";
import { TerminalPanel } from "./TerminalPanel";
import { itemsInGroup } from "./schema";

let host: HTMLDivElement;
let root: Root;
const previous = useShellProfileStore.getState().custom;
const preferencesKey = "iyagi.terminal-preferences.v1";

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

it("기본 셸 저장 실패 후 설정을 다시 열어 재시도하면 새로고침에도 선택이 유지된다", async () => {
  const { setDefault, defaultProfileId } = useShellProfileStore.getState();
  const select = () => host.querySelector<HTMLSelectElement>('[data-setting-id="defaultShell"] select')!;
  const restored = () => createShellProfileStore(localStorage).getState().defaultProfileId;
  act(() => { setDefault(null); });
  const write = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  try {
    act(() => {
      select().value = "powershell";
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(restored()).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(t("terminal.select.saveFailed"));
    act(() => root.render(null));
    await act(async () => root.render(<TerminalPanel platform="windows" />));
    expect(select().value).toBe("powershell");
    const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button');
    expect(retry?.textContent).toBe(t("settings.retrySave"));
    act(() => retry!.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(restored()).toBe("powershell");
  } finally {
    write.mockRestore();
    act(() => { setDefault(defaultProfileId); });
  }
});

it.each([true, false])("사용자 셸 추가 후 기본 셸의 실제 저장 여부에 맞게 실패를 표시한다 (저장 성공: %s)", saved => {
  const { setDefault, defaultProfileId } = useShellProfileStore.getState();
  act(() => { setDefault(null); });
  const write = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  try {
    const select = host.querySelector<HTMLSelectElement>('[data-setting-id="defaultShell"] select')!;
    act(() => {
      select.value = "powershell";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const restored = () => createShellProfileStore(localStorage).getState().defaultProfileId;
    expect(restored()).toBeNull();
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(t("terminal.select.saveFailed"));
    if (!saved) write.mockImplementationOnce(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const [name, program] = host.querySelectorAll<HTMLInputElement>(".custom-shell-form input");
    enter(name, "Dev");
    enter(program, "cmd.exe");
    act(() => host.querySelector<HTMLButtonElement>(".custom-shell-form button")!.click());
    expect(restored()).toBe(saved ? "powershell" : null);
    expect(host.querySelector('[role="alert"]')).toBe(saved ? null : alert);
  } finally {
    write.mockRestore();
    act(() => { setDefault(defaultProfileId); });
  }
});

it("기본 셸 저장 실패를 알리고 같은 선택을 다시 저장한 뒤 선택란에 초점을 돌린다", () => {
  const { setDefault, defaultProfileId } = useShellProfileStore.getState();
  let canSave = false;
  const save = vi.fn((id: string | null) => {
    useShellProfileStore.setState({ defaultProfileId: id });
    return canSave;
  });
  try {
    act(() => useShellProfileStore.setState({ setDefault: save, defaultProfileId: null }));
    const select = host.querySelector<HTMLSelectElement>('[data-setting-id="defaultShell"] select')!;
    select.focus();
    act(() => {
      select.value = "powershell";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(select.value).toBe("powershell");
    expect(document.activeElement).toBe(select);
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(t("terminal.select.saveFailed"));
    const retry = alert.querySelector("button")!;
    expect(retry.textContent).toBe(t("settings.retrySave"));
    canSave = true;
    retry.focus();
    act(() => retry.click());
    expect(save.mock.calls).toEqual([["powershell"], ["powershell"]]);
    expect(alert.isConnected).toBe(false);
    expect(document.activeElement).toBe(select);
  } finally {
    act(() => useShellProfileStore.setState({ setDefault, defaultProfileId }));
  }
});

it.each([false, true])("사용자 셸 삭제 취소와 저장 실패 후 목록과 기본 셸을 유지하고 재시도한다 (다른 창 변경 %s)", external => {
  const [name, program] = host.querySelectorAll<HTMLInputElement>(".custom-shell-form input");
  enter(name, "Dev");
  enter(program, "cmd.exe");
  act(() => host.querySelector<HTMLButtonElement>(".custom-shell-form button")!.click());
  const { defaultProfileId, setDefault, custom } = useShellProfileStore.getState();
  const id = custom[0].id;
  act(() => { setDefault(id); });
  const remove = () => host.querySelector<HTMLButtonElement>(".custom-shell-list button")!;
  const confirm = () => host.querySelector<HTMLButtonElement>(".custom-shell-list button + button")!;
  const alert = () => host.querySelector(".custom-shells [role=alert]");
  const restored = () => createShellProfileStore(localStorage).getState();
  const write = vi.spyOn(localStorage, "setItem");
  try {
    act(() => remove().click());
    expect(write).not.toHaveBeenCalled();
    expect(remove().textContent).toBe(t("settings.cancel"));
    act(() => remove().click());
    expect(confirm()).toBeNull();
    expect(restored()).toMatchObject({ custom, defaultProfileId: id });
    expect(useShellProfileStore.getState()).toMatchObject({ custom, defaultProfileId: id });
    const expectedDefault = external ? "powershell" : id;
    if (external) expect(restored().setDefault(expectedDefault)).toBe(true);
    write.mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    act(() => remove().click());
    confirm().focus();
    expect(confirm().getAttribute("aria-label")).toContain("Dev");
    act(() => confirm().click());
    expect(restored()).toMatchObject({ custom, defaultProfileId: expectedDefault });
    expect(useShellProfileStore.getState()).toMatchObject({ custom, defaultProfileId: expectedDefault });
    expect(alert()?.textContent).toContain(t("settings.customShell.removeFailed"));
    expect(document.activeElement).toBe(remove());
    expect(remove().getAttribute("aria-label")).toBe(t("settings.customShell.removeAria", { label: "Dev" }));
    act(() => remove().click());
    confirm().focus();
    act(() => confirm().click());
    expect(alert()).toBeNull();
    expect(remove()).toBeNull();
    expect(document.activeElement).toBe(name);
    expect(restored()).toMatchObject({ custom: [], defaultProfileId: external ? expectedDefault : null });
  } finally {
    write.mockRestore();
    act(() => { setDefault(defaultProfileId); });
  }
});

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
  act(() => host.querySelector<HTMLButtonElement>(".custom-shell-list button + button")!.click());
  expect(alert()).toBeNull();
  act(() => add.click());
  expect(useShellProfileStore.getState().custom).toMatchObject([
    { label: "Dev", program: "pwsh.exe", argv: ["-NoLogo"] },
  ]);
});

it("사용자 셸 삭제 단추는 새로 누른 것만 받는다 — 더블클릭·두 번 두드리기의 둘째 누름과 길게 누른 Enter의 반복은 확인을 여닫지도 다른 셸을 건드리지도 않는다", () => {
  const [name, program] = host.querySelectorAll<HTMLInputElement>(".custom-shell-form input");
  const add = host.querySelector<HTMLButtonElement>(".custom-shell-form button")!;
  for (const label of ["Alpha", "Bravo"]) {
    enter(name, label);
    enter(program, "cmd.exe");
    act(() => add.click());
  }
  const rows = () => [...host.querySelectorAll(".custom-shell-list li")];
  // 줄의 첫 단추는 삭제·취소, 확인을 기다리는 줄에만 둘째 단추(삭제 확인)가 있다.
  const buttons = (row: number) => [...rows()[row].querySelectorAll<HTMLButtonElement>("button")];
  const pending = () => rows().map(row => row.querySelectorAll("button").length > 1);
  const shells = () => useShellProfileStore.getState().custom.map(profile => profile.label);
  // 누른 수단은 pointerdown에만 실린다 — 클릭은 누름 횟수와 시각만 가지고, 키보드로 누르면 pointerdown이 없다.
  const press = (target: Element, pointerType: string, detail: number, at: number) => act(() => {
    if (detail > 0) target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType }));
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, detail });
    Object.defineProperty(click, "timeStamp", { value: at });
    target.dispatchEvent(click);
  });
  // 마우스 더블클릭: 둘째 클릭(누름 횟수 2)은 방금 연 확인을 닫지 않고, 취소에서는 다시 열지 않는다.
  press(buttons(0)[0], "mouse", 1, 1000);
  press(buttons(0)[0], "mouse", 2, 1100);
  expect(pending()).toEqual([true, false]);
  press(buttons(0)[0], "mouse", 1, 2000);
  press(buttons(0)[0], "mouse", 2, 2100);
  expect(pending()).toEqual([false, false]);
  // 삭제 확인을 더블클릭하면 그 셸만 지운다 — 그 자리에 올라온 다른 셸의 삭제는 누르지 않는다.
  press(buttons(0)[0], "mouse", 1, 3000);
  press(buttons(0)[1], "mouse", 1, 3700);
  expect(shells()).toEqual(["Bravo"]);
  press(buttons(0)[0], "mouse", 2, 3800);
  expect(pending()).toEqual([false]);
  // 마우스로 새로 누른 것(누름 횟수 1)은 바로 듣는다.
  press(buttons(0)[0], "mouse", 1, 3801);
  expect(pending()).toEqual([true]);
  press(buttons(0)[0], "mouse", 1, 3802);
  expect(pending()).toEqual([false]);
  // 길게 누른 Enter의 반복은 누름으로 이어지지 않고, 새로 누른 Enter는 그대로 간다.
  const keydown = (repeat: boolean) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
    act(() => { buttons(0)[0].dispatchEvent(event); });
    return event.defaultPrevented;
  };
  expect(keydown(true)).toBe(true);
  expect(keydown(false)).toBe(false);
  // 터치: 둘째 두드림이 누름 횟수 1로 와도 앞선 두드림에서 0.5초 안이면 듣지 않는다.
  press(buttons(0)[0], "touch", 1, 5000);
  press(buttons(0)[0], "touch", 1, 5499);
  press(buttons(0)[1], "touch", 1, 5499);
  expect(pending()).toEqual([true]);
  expect(shells()).toEqual(["Bravo"]);
  // 키보드(누름 횟수 0)는 기다리지 않는다.
  press(buttons(0)[0], "keyboard", 0, 5499);
  expect(pending()).toEqual([false]);
  // 0.5초는 받은 두드림부터 센다 — 받지 않은 두드림이 기다림을 늘리지 않는다.
  press(buttons(0)[0], "touch", 1, 9000);
  press(buttons(0)[1], "touch", 1, 9499);
  expect(shells()).toEqual(["Bravo"]);
  press(buttons(0)[1], "touch", 1, 9500);
  expect(shells()).toEqual([]);
});

it("사용자 셸 삭제 확인 중 Esc는 확인만 취소하고 초점을 그 줄의 삭제 단추에 둔다 — 확인이 없을 때와 목록 밖의 Esc는 가져가지 않는다", () => {
  const [name, program] = host.querySelectorAll<HTMLInputElement>(".custom-shell-form input");
  const add = host.querySelector<HTMLButtonElement>(".custom-shell-form button")!;
  for (const label of ["Alpha", "Bravo"]) {
    enter(name, label);
    enter(program, "cmd.exe");
    act(() => add.click());
  }
  const buttons = (row: number) =>
    [...host.querySelectorAll(".custom-shell-list li")[row].querySelectorAll<HTMLButtonElement>("button")];
  // 설정 화면은 아무도 처리하지 않은 Esc에만 터미널로 돌아간다 — 목록이 처리했는지를 돌려준다.
  const escape = (target: Element, key = "Escape") => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    act(() => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  expect(escape(buttons(0)[0])).toBe(false);
  // 클릭이 단추에 초점을 주지 않는 WebKit에서도 Esc가 목록에 닿도록, 확인을 열 때 삭제 단추에 초점을 둔다.
  act(() => buttons(0)[0].click());
  expect(document.activeElement).toBe(buttons(0)[0]);
  expect(buttons(0)[0].getAttribute("aria-keyshortcuts")).toBe("Escape");
  // 다른 키는 확인을 닫지 않는다.
  expect(escape(buttons(0)[0], "Tab")).toBe(false);
  expect(buttons(0)).toHaveLength(2);
  expect(escape(buttons(0)[0])).toBe(true);
  expect(buttons(0)).toHaveLength(1);
  expect(document.activeElement).toBe(buttons(0)[0]);
  expect(buttons(0)[0].hasAttribute("aria-keyshortcuts")).toBe(false);
  // 삭제 확인 단추에서 누른 Esc: 사라지는 단추 대신 그 줄의 삭제 단추가 초점을 받는다.
  act(() => buttons(0)[0].click());
  buttons(0)[1].focus();
  expect(escape(buttons(0)[1])).toBe(true);
  expect(buttons(0)).toHaveLength(1);
  expect(document.activeElement).toBe(buttons(0)[0]);
  // 다른 줄에 초점이 있어도 목록 안의 Esc는 열린 확인을 닫고 그 초점은 그대로 둔다.
  act(() => buttons(0)[0].click());
  buttons(1)[0].focus();
  expect(escape(buttons(1)[0])).toBe(true);
  expect(buttons(0)).toHaveLength(1);
  expect(document.activeElement).toBe(buttons(1)[0]);
  // 셸은 지워지지 않고, 확인이 닫힌 뒤의 Esc는 다시 설정 화면의 것이다.
  expect(useShellProfileStore.getState().custom.map(profile => profile.label)).toEqual(["Alpha", "Bravo"]);
  expect(escape(buttons(1)[0])).toBe(false);
  // 취소로 닫을 때는 초점을 옮기지 않고, 목록 밖(입력란)의 Esc는 확인이 열려 있어도 가져가지 않는다.
  act(() => buttons(0)[0].click());
  name.focus();
  act(() => buttons(0)[0].click());
  expect(document.activeElement).toBe(name);
  act(() => buttons(0)[0].click());
  expect(escape(name)).toBe(false);
  expect(buttons(0)).toHaveLength(2);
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

it.each([
  ["fontSize", "18"],
  ["scrollback", "15000"],
  ["fontFamily", "Consolas"],
])("입력 중 페이지를 새로고침해도 %s 설정을 복원한다", async (id, value) => {
  const { baseFontSize, scrollbackLines, fontFamily } = usePreferences.getState();
  const initial = { baseFontSize: 13, scrollbackLines: 2000, fontFamily: "Menlo" };
  const field = () => host.querySelector<HTMLInputElement>(`[data-setting-id="${id}"] input:not([type=range])`)!;
  try {
    act(() => usePreferences.setState(initial));
    field().focus();
    enter(field(), value);
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    // 새 문서에는 React 정리 함수가 실행되기 전까지 저장된 값만 전달된다.
    const saved = localStorage.getItem(preferencesKey)!;
    act(() => root.render(null));
    usePreferences.setState(initial);
    localStorage.setItem(preferencesKey, saved);
    await usePreferences.persist.rehydrate();
    await act(async () => root.render(<TerminalPanel platform="windows" />));
    expect(field().value).toBe(value);
  } finally {
    act(() => usePreferences.setState({ baseFontSize, scrollbackLines, fontFamily }));
  }
});

it.each(["Enter", "blur", "unmount"])("200자를 넘는 글꼴 목록은 기존 저장값을 지우지 않는다 (%s)", async mode => {
  const { fontFamily } = usePreferences.getState();
  const field = () => host.querySelector<HTMLInputElement>('[data-setting-id="fontFamily"] input')!;
  try {
    act(() => usePreferences.getState().setFontFamily("Menlo"));
    const input = field();
    input.focus();
    const draft = "Consolas, ".repeat(20) + "X";
    enter(input, draft);
    act(() => {
      if (mode === "Enter") input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      else if (mode === "blur") input.blur();
      else root.render(null);
    });
    expect(JSON.parse(localStorage.getItem(preferencesKey)!).state.fontFamily).toBe("Menlo");
    if (mode !== "unmount") {
      expect(input.value).toBe(draft);
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toContain("200");
      enter(input, "Consolas");
      expect(input.hasAttribute("aria-invalid")).toBe(false);
      act(() => root.render(null));
    }
    await act(async () => { await usePreferences.persist.rehydrate(); });
    await act(async () => root.render(<TerminalPanel platform="windows" />));
    expect(field().value).toBe(mode === "unmount" ? "Menlo" : "Consolas");
  } finally {
    act(() => usePreferences.setState({ fontFamily }));
  }
});

it.each([{ isComposing: true }, { keyCode: 229 }])("글꼴 입력 중 한글 조합을 확정하는 Enter는 설정을 저장하지 않는다 (%j)", options => {
  const { fontFamily } = usePreferences.getState();
  const input = host.querySelector<HTMLInputElement>('[data-setting-id="fontFamily"] input')!;
  const saved = () => JSON.parse(localStorage.getItem(preferencesKey)!).state.fontFamily;
  const pressEnter = (init: KeyboardEventInit = {}) => act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...init }));
  });
  try {
    act(() => usePreferences.getState().setFontFamily("Menlo"));
    input.focus();
    enter(input, "나눔고딕");
    pressEnter(options);
    expect(saved()).toBe("Menlo");
    expect(usePreferences.getState().fontFamily).toBe("Menlo");
    expect(input.value).toBe("나눔고딕");
    enter(input, "나눔고딕코딩");
    pressEnter();
    expect(saved()).toBe("나눔고딕코딩");
  } finally {
    act(() => usePreferences.setState({ fontFamily }));
  }
});

it("글꼴 입력 중 포커스 이동 없이 설정을 닫아도 다시 열면 입력한 글꼴이 유지된다", async () => {
  const { fontFamily } = usePreferences.getState();
  const field = () => host.querySelector<HTMLInputElement>('[data-setting-id="fontFamily"] input')!;
  try {
    act(() => usePreferences.setState({ fontFamily: null }));
    field().focus();
    enter(field(), "  Courier New  ");
    expect(usePreferences.getState().fontFamily).toBeNull();
    act(() => root.render(null));
    await act(async () => root.render(<TerminalPanel platform="windows" />));
    expect(field().value).toBe("Courier New");
    expect(JSON.parse(localStorage.getItem("iyagi.terminal-preferences.v1")!).state.fontFamily).toBe("Courier New");
  } finally {
    act(() => usePreferences.setState({ fontFamily }));
  }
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

    // 저장 전에도 미리보기와 다른 글꼴의 경고를 읽어 주지 않는다.
    enter(input, "Menlo");
    expect(hint()).toBeNull();
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    expect(usePreferences.getState().fontFamily).toBe("D2Codng");
    enter(input, "D2Codng");
    expect(hint()?.textContent).toContain("D2Codng");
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
