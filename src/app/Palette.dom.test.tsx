import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import type { AutomationRule } from "../generated/AutomationRule";
import { useAutomationStore } from "../features/automation/automationStore";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import type { PaletteRequest } from "../generated/PaletteRequest";
import { CommandEditor, CommandLibrary } from "./CommandLibrary";
import { ModalHost } from "./Modals";

let host: HTMLDivElement;
let root: Root;
const dispatchShortcut = vi.fn();
const pauseAllAutomation = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkbenchStore.getState().openModal({ kind: "palette" });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(
    <ControllerContext.Provider value={{ dispatchShortcut, pauseAllAutomation } as unknown as SessionController}>
      <ModalHost platform="darwin" />
    </ControllerContext.Provider>,
  ));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useWorkbenchStore.getState().closeModal();
  dispatchShortcut.mockClear();
  pauseAllAutomation.mockClear();
  useAutomationStore.setState({ rules: [] });
  // 다음 시험은 데몬이 프로토콜을 선언하지 않은 기본 상태에서 시작한다.
  useWorkbenchStore.setState({ missionProtocol: null });
  vi.unstubAllGlobals();
});

function press(target: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}

function edit(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  act(() => {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("명령 팔레트 키보드", () => {
  it.each(["templates", "recent"] as const)("전역 검색에서 %s 조회만 실패하면 다른 결과를 유지하고 재시도로 복구한다", async failed => {
    vi.useFakeTimers();
    try {
      let offline = true;
      const client = { terminalPalette: async (request: PaletteRequest) => {
        if (request.action !== "search" || (offline && request.scope === failed)) throw new Error("timeout");
        const entry = { id: request.scope, name: request.scope, pattern: "echo xyz789", at_ms: 1,
          pinned: false, outcome: request.scope === "recent" ? "sent" as const : null };
        return { kind: "page" as const, entries: [entry], total: 1 };
      } };
      act(() => root.render(<ControllerContext.Provider value={{ paletteClient: () => client } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>));
      const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
      edit(input, "xyz789");
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      const options = () => Array.from(host.querySelectorAll('[role="option"]'), row => row.textContent);
      expect(options()).toEqual([expect.stringContaining(failed === "templates" ? "recent" : "templates")]);
      const alert = host.querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain(t("library." + failed));
      offline = false;
      act(() => alert.querySelector("button")!.click());
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(input.value).toBe("xyz789");
      expect(options()).toEqual([expect.stringContaining("templates"), expect.stringContaining("recent")]);
      expect(host.querySelector('[role="alert"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["ready", "pending"])("입력 권한을 잃어도 초안은 유지하고 이전 미리보기는 폐기한다 (%s)", async state => {
    const { panes, focusedLeafId } = useWorkbenchStore.getState();
    const pane = { leafId: "a", viewId: "v", sessionId: "s", workloadId: null, title: "sh",
      cwd: null, phase: "live" as const, error: null, usage: null, flowBlocked: false };
    const access = (readOnly: boolean) => act(() => {
      useWorkbenchStore.setState({ focusedLeafId: "a", panes: { a: { ...pane, readOnly } } });
    });
    const reply = { kind: "preview", ticket: "one", command: "echo build", high_risk: true };
    let resolve!: () => void;
    const terminalPalette = vi.fn().mockResolvedValue(reply);
    if (state === "pending") terminalPalette.mockReturnValueOnce(new Promise(done => { resolve = () => done(reply); }));
    const client = { terminalPalette };
    const preview = () => host.querySelector<HTMLButtonElement>("fieldset .library-add")!;
    const variable = () => host.querySelector<HTMLInputElement>('input[id$="-variable-0"]')!;
    try {
      access(false);
      act(() => root.render(<ControllerContext.Provider value={{ paletteClient: () => client } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>));
      act(() => host.querySelector<HTMLButtonElement>(".library-nav .library-add")!.click());
      edit(host.querySelector("textarea")!, "echo {{target}}");
      edit(variable(), "build");
      await act(async () => preview().click());
      if (state === "ready") act(() => host.querySelector<HTMLInputElement>(".library-preview input")!.click());
      access(true);
      expect(host.querySelector("textarea")!.value).toBe("echo {{target}}");
      expect(preview().disabled).toBe(true);
      access(false);
      if (state === "pending") await act(async () => resolve());
      expect(variable().value).toBe("build");
      expect(host.querySelector(".library-preview")).toBeNull();
      await act(async () => preview().click());
      expect(host.querySelector<HTMLButtonElement>(".library-preview button")!.disabled).toBe(true);
      expect(terminalPalette.mock.calls.map(([request]) => request.action)).toEqual(["preview", "preview"]);
    } finally {
      act(() => useWorkbenchStore.setState({ panes, focusedLeafId }));
    }
  });

  it("조합 표시 없는 키도 조합 종료 전에는 선택·실행·닫기를 하지 않는다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const selected = input.getAttribute("aria-activedescendant");
    act(() => { input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    for (const key of ["ArrowDown", "Enter", "Escape"]) {
      expect(press(input, key).defaultPrevented).toBe(false);
      expect(input.getAttribute("aria-activedescendant")).toBe(selected);
      expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    }
    expect(dispatchShortcut).not.toHaveBeenCalled();
    act(() => { input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
    press(input, "Enter");
    expect(dispatchShortcut).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().modal).toBeNull();
  });

  it("템플릿 검색 입력을 라벨과 연결하고 민감값을 지우면 해당 오류 연결도 제거한다", () => {
    const templates = Array.from(host.querySelectorAll(".library-nav button"))
      .find(button => button.textContent === t("library.templates")) as HTMLButtonElement;
    act(() => templates.click());
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const label = host.querySelector<HTMLLabelElement>("label.palette-query-label")!;
    expect(label.htmlFor).toBe(input.id);
    expect(label.textContent).toBe(t("library.search"));
    edit(input, "token=hidden-example");
    expect(input.value).toBe("[redacted]");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const message = () => document.getElementById(input.getAttribute("aria-describedby")!)!;
    expect(message().textContent).toBe(t("library.palette_sensitive"));
    expect(input.getAttribute("aria-errormessage")).toBe(message().id);
    edit(input, "");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-errormessage")).toBe(false);
    expect(message().textContent).not.toBe(t("library.palette_sensitive"));
  });

  it("빈 검색 결과에서 검색어를 지우고 전체 명령 목록으로 복구한다", async () => {
    const entry = { id: "build", name: "Build", pattern: "npm run build", at_ms: 1, pinned: false, outcome: null };
    const terminalPalette = vi.fn(async (request: PaletteRequest) => {
      const empty = request.action === "search" && request.query === "missing";
      return { kind: "page" as const, entries: empty ? [] : [entry], total: empty ? 0 : 1 };
    });
    await act(async () => {
      root.render(<CommandLibrary client={{ terminalPalette }} target="host" session="s"
        view={{ scope: "templates" }} navigate={vi.fn()} />);
      await new Promise(resolve => setTimeout(resolve, 60));
    });
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    edit(input, "missing");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 220)); });
    const status = document.getElementById(input.getAttribute("aria-describedby")!)!;
    expect(status.textContent).toContain(t("library.none"));
    const clear = [...status.querySelectorAll("button")].find(button => button.textContent === t("library.clearSearch"));
    expect(clear).not.toBeUndefined();

    act(() => clear!.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(host.querySelector('[role="option"]')?.textContent).toContain("Build");
    expect(status.textContent).toBe(t("library.count", { n: 1 }));
  });

  it("새 명령의 라벨과 오류를 각 입력에 연결하고 수정 후에는 오류 참조를 제거한다", () => {
    act(() => host.querySelector<HTMLButtonElement>(".library-nav .library-add")!.click());
    const fields = host.querySelector("fieldset")!;
    expect(document.getElementById(fields.getAttribute("aria-labelledby")!)?.textContent).toBe(t("library.new"));
    expect(document.getElementById(fields.getAttribute("aria-describedby")!)?.textContent).toBeTruthy();
    const name = fields.querySelector("input")!;
    const pattern = fields.querySelector("textarea")!;
    const error = (field: HTMLElement) => document.getElementById(field.getAttribute("aria-errormessage")!)?.textContent;
    edit(name, "token=hidden-example");
    expect(error(name)).toBe(t("library.palette_sensitive"));
    edit(name, "작업");
    expect(name.hasAttribute("aria-errormessage")).toBe(false);
    edit(pattern, "echo {{unfinished");
    expect(error(pattern)).toBe(t("library.palette_variables"));
    edit(pattern, "echo {{folder}}");
    expect(pattern.hasAttribute("aria-errormessage")).toBe(false);
    const variable = fields.querySelector<HTMLInputElement>('input[id$="-variable-0"]')!;
    for (const field of [name, pattern, variable, fields.querySelector('input[type="checkbox"]')!]) {
      expect(field.id).toBeTruthy();
      expect(field.closest("label")?.htmlFor).toBe(field.id);
    }
    edit(variable, "token=hidden-example");
    expect(error(variable)).toBe(t("library.palette_sensitive"));
    expect(host.innerHTML).not.toContain("hidden-example");
    edit(variable, "workspace");
    expect(variable.hasAttribute("aria-errormessage")).toBe(false);
    expect(fields.querySelector('[role="alert"]')).toBeNull();
    name.focus();
    press(name, "Tab");
    expect(document.activeElement).toBe(pattern);
    press(pattern, "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(name);
  });

  it("템플릿 이름이 160바이트를 넘으면 이름 칸에 알리고 수정하면 기존 변수로 미리 볼 수 있다", async () => {
    const terminalPalette = vi.fn().mockResolvedValue({
      kind: "preview", ticket: "one", command: "echo build", high_risk: false,
    });
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: "new" }} />));
    const name = host.querySelector<HTMLInputElement>('input[id$="-name"]')!;
    const pattern = host.querySelector("textarea")!;
    edit(pattern, "echo {{target}}");
    edit(host.querySelector<HTMLInputElement>('input[id$="-variable-0"]')!, "build");
    const button = (key: string) => [...host.querySelectorAll("button")].find(b => b.textContent === t(key))!;
    const save = button("library.save");
    const preview = button("library.preview");
    edit(name, "한".repeat(54));
    expect(name.getAttribute("aria-invalid")).toBe("true");
    const error = document.getElementById(name.getAttribute("aria-errormessage")!)!;
    expect(error.getAttribute("role")).toBe("alert");
    expect(name.getAttribute("aria-describedby")).toBe(error.id);
    expect(error.textContent).toContain("162");
    expect(error.textContent).toContain("160");
    expect(save.disabled).toBe(true);
    expect(preview.disabled).toBe(true);
    act(() => { save.click(); preview.click(); });
    expect(terminalPalette).not.toHaveBeenCalled();

    const limit = "한".repeat(53) + "a";
    edit(name, " " + limit + " ");
    expect(error.isConnected).toBe(false);
    expect(name.hasAttribute("aria-invalid")).toBe(false);
    expect(name.hasAttribute("aria-errormessage")).toBe(false);
    expect(name.hasAttribute("aria-describedby")).toBe(false);
    expect(save.disabled).toBe(false);
    expect(preview.disabled).toBe(false);
    await act(async () => preview.click());
    expect(terminalPalette).toHaveBeenCalledWith({
      action: "preview", session_id: "s", name: limit, pattern: "echo {{target}}", values: { target: "build" },
    });
  });

  it("위험 확인란이 실제 전송 대상과 명령을 설명하고 명시적 확인 전에는 실행을 막는다", async () => {
    const terminalPalette = vi.fn().mockResolvedValue({
      kind: "preview", ticket: "one", command: "echo example", high_risk: true,
    });
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: "new" }} />));
    edit(host.querySelector("textarea")!, "echo example");
    await act(async () => { host.querySelector<HTMLButtonElement>("fieldset .library-add")!.click(); });
    const preview = host.querySelector<HTMLElement>(".library-preview")!;
    expect(document.activeElement).toBe(preview);
    expect(preview.tabIndex).toBe(0);
    const check = preview.querySelector("input")!;
    expect(check.closest("label")?.htmlFor).toBe(check.id);
    const [target, command] = check.getAttribute("aria-describedby")!.split(" ").map(id => document.getElementById(id)!.textContent);
    expect(target).toContain("host");
    expect(command).toBe("echo example");
    expect(preview.querySelector("button")!.disabled).toBe(true);
    expect(terminalPalette).toHaveBeenCalledTimes(1);
  });

  it.each(["unsent", "blocked", "uncertain"] as const)("전달되지 않았거나 확인할 수 없는 결과에서는 변수 값을 유지해 다시 미리 본다 (%s)", async outcome => {
    const entry = { id: "one", name: "작업", pattern: "echo {{target}}", at_ms: 1, pinned: false, outcome: null };
    const terminalPalette = vi.fn()
      .mockResolvedValueOnce({ kind: "preview", ticket: "one", command: "echo build", high_risk: false })
      .mockResolvedValueOnce({ kind: "execution", outcome })
      .mockResolvedValueOnce({ kind: "preview", ticket: "two", command: "echo build", high_risk: false });
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: entry }} />));
    const variable = host.querySelector<HTMLInputElement>('input[id$="-variable-0"]')!;
    edit(variable, "build");
    await act(async () => host.querySelector<HTMLButtonElement>("fieldset .library-add")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".library-preview .primary")!.click());
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t(`library.${outcome}`));
    expect(variable.value).toBe("build");

    await act(async () => host.querySelector<HTMLButtonElement>("fieldset .library-add")!.click());
    expect(terminalPalette.mock.calls[2][0]).toMatchObject({ action: "preview", values: { target: "build" } });
  });

  it("sent 결과에서는 변수를 비워 다음 입력을 새로 시작한다", async () => {
    const entry = { id: "one", name: "작업", pattern: "echo {{target}}", at_ms: 1, pinned: false, outcome: null };
    const terminalPalette = vi.fn()
      .mockResolvedValueOnce({ kind: "preview", ticket: "one", command: "echo build", high_risk: false })
      .mockResolvedValueOnce({ kind: "execution", outcome: "sent" });
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: entry }} />));
    const variable = host.querySelector<HTMLInputElement>('input[id$="-variable-0"]')!;
    edit(variable, "build");
    await act(async () => host.querySelector<HTMLButtonElement>("fieldset .library-add")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".library-preview .primary")!.click());
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("library.sent"));
    expect(variable.value).toBe("");
  });

  it("템플릿 삭제 확인은 취소에 초점을 두고 Tab을 순환하며 Esc로 삭제 단추에 돌아간다", () => {
    const terminalPalette = vi.fn();
    const entry = { id: "one", name: "작업", pattern: "pwd", at_ms: 1, pinned: false, outcome: null };
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: entry }} />));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
    act(() => trigger.click());
    const group = document.getElementById(trigger.getAttribute("aria-controls")!)!;
    const [cancel, confirm] = group.querySelectorAll("button");
    expect(document.activeElement).toBe(cancel);
    expect(cancel.getAttribute("aria-keyshortcuts")).toBe("Escape");
    expect(document.getElementById(confirm.getAttribute("aria-describedby")!)?.textContent).toBe(entry.name);
    for (const shiftKey of [true, false]) {
      press(cancel, "Tab", { shiftKey });
      expect(document.activeElement).toBe(confirm);
      press(confirm, "Tab", { shiftKey });
      expect(document.activeElement).toBe(cancel);
    }
    expect(press(cancel, "Escape", { isComposing: true }).defaultPrevented).toBe(false);
    expect(group.isConnected).toBe(true);
    expect(press(cancel, "Escape").defaultPrevented).toBe(true);
    expect(group.isConnected).toBe(false);
    expect(trigger.hasAttribute("aria-controls")).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(terminalPalette).not.toHaveBeenCalled();
  });

  it("입력 라벨과 민감값 안내를 연결하고 값을 지우면 오류와 실행 차단을 해제한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const label = host.querySelector<HTMLLabelElement>('label[for="palette-query"]')!;
    expect(label.htmlFor).toBe(input.id);
    expect(label.textContent).toBe(t("palette.aria"));
    expect(document.getElementById(input.getAttribute("aria-controls")!)).toBe(host.querySelector('[role="listbox"]'));
    edit(input, "token=hidden-example");
    expect(input.value).toBe("[redacted]");
    expect(host.innerHTML).not.toContain("hidden-example");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(t("library.palette_sensitive"));
    expect(input.getAttribute("aria-describedby")).toBe(alert.id);
    expect(input.getAttribute("aria-errormessage")).toBe(alert.id);
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    press(input, "Enter");
    expect(dispatchShortcut).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    edit(input, "");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    expect(input.hasAttribute("aria-errormessage")).toBe(false);
    expect(alert.isConnected).toBe(false);
    expect(input.hasAttribute("aria-activedescendant")).toBe(true);
  });

  it("자동 입력 중지 명령이 앞에 추가돼도 방향키로 선택한 명령을 실행한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const rows = Array.from(host.querySelectorAll('[role="option"]:not([aria-disabled="true"])'));
    const index = rows.findIndex(row => row.textContent?.startsWith(t("palette.nextAwaiting")));
    expect(index).toBeGreaterThan(0);
    act(() => input.focus());
    for (let i = 0; i < index; i++) press(input, "ArrowDown");
    const active = () => document.getElementById(input.getAttribute("aria-activedescendant")!);
    expect(active()).toBe(rows[index]);
    act(() => useAutomationStore.setState({ rules: [{ status: "active" } as AutomationRule] }));
    expect(document.activeElement).toBe(input);
    expect(active()?.textContent).toContain(t("palette.nextAwaiting"));
    press(input, "Enter");
    expect(pauseAllAutomation).not.toHaveBeenCalled();
    expect(dispatchShortcut).toHaveBeenCalledWith("next-awaiting");
    expect(useWorkbenchStore.getState().modal).toBeNull();
  });

  it("목록 앞쪽이 갱신돼도 결과 단추의 초점을 유지하고 Escape로 닫는다", () => {
    const button = Array.from(host.querySelectorAll(".palette-list button"))
      .find(row => row.textContent?.startsWith(t("palette.nextAwaiting"))) as HTMLButtonElement;
    act(() => button.focus());
    act(() => useAutomationStore.setState({ rules: [{ status: "active" } as AutomationRule] }));
    expect(document.activeElement).toBe(button);
    press(button, "Escape");
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(dispatchShortcut).not.toHaveBeenCalled();
    expect(pauseAllAutomation).not.toHaveBeenCalled();
  });

  it("비활성 명령을 건너뛰고 검색 결과의 첫 실행 가능한 항목을 선택한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const selected = () => document.getElementById(input.getAttribute("aria-activedescendant") ?? "")?.textContent;
    // 단축키가 있는 명령은 라벨 뒤에 조합(kbd)이 붙는다 — 라벨로 찾는다.
    const before = Array.from(host.querySelectorAll("button"))
      .find(button => button.textContent?.startsWith(t("palette.resumeAll")))!;
    act(() => { before.dispatchEvent(new MouseEvent("mousemove", { bubbles: true })); });
    expect(selected()?.startsWith(t("palette.resumeAll"))).toBe(true);
    press(input, "ArrowDown");
    expect(selected()).toBe(t("palette.missionSettings"));
    press(input, "ArrowUp");
    expect(selected()?.startsWith(t("palette.resumeAll"))).toBe(true);

    edit(input, "team");
    expect(host.querySelectorAll('[role="option"][aria-disabled="true"]')).toHaveLength(2);
    expect(selected()).toBe(t("palette.missionSettings"));
    press(input, "ArrowUp");
    expect(selected()).toBe(t("palette.missionSettings"));
  });

  it("앱 업데이트가 필요한 명령을 검색하면 마우스를 올리지 않아도 사유를 읽을 수 있다", () => {
    act(() => useWorkbenchStore.setState({ missionProtocol: 99 }));
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    edit(input, t("palette.missionNew"));
    press(input, "Enter");
    expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    const reason = t("missions.newMission.updateApp");
    expect(host.textContent).toContain(reason);
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe(reason);
    edit(input, t("palette.paste"));
    expect(host.textContent).not.toContain(reason);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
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
    // 선택된 행의 라벨 — 조합(kbd)은 접근 이름에 들어가지 않으므로 라벨로 확인한다.
    expect(host.querySelector('[aria-selected="true"]')?.textContent?.startsWith(query)).toBe(true);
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


describe("명령 팔레트 단축키 표시", () => {
  it("단축키가 있는 명령은 행에 조합을 보여 주고 보조기술에는 aria-keyshortcuts로만 알린다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    edit(input, t("palette.splitRow"));
    const row = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(option => option.textContent?.includes(t("palette.splitRow")))!;
    expect(row).toBeDefined();
    const button = row.querySelector("button")!;
    const hint = button.querySelector("kbd")!;
    // macOS 표기(⇧⌘D가 아니라 ⌘D — 좌우 분할은 Cmd+D).
    expect(hint.textContent).toBe("⌘D");
    // 화면에만 보이는 글자다 — 접근 이름에 섞이면 라벨과 조합이 두 번 읽힌다.
    expect(hint.getAttribute("aria-hidden")).toBe("true");
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Meta+D");
    expect(button.textContent).toBe(t("palette.splitRow") + "⌘D");
    // 행 높이를 위해 감싼 요소가 아니라 라벨 옆에 그대로 붙는다.
    expect(row.querySelectorAll("kbd")).toHaveLength(1);
  });

  it("단축키가 없는 명령은 예전 그대로다 — 조합도 aria-keyshortcuts도 없다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    edit(input, t("palette.renameTab"));
    const row = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(option => option.textContent === t("palette.renameTab"))!;
    expect(row).toBeDefined();
    const button = row.querySelector("button")!;
    expect(button.querySelector("kbd")).toBeNull();
    expect(button.hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(button.textContent).toBe(t("palette.renameTab"));
    expect(button.classList.contains("palette-with-shortcut")).toBe(false);
  });

  it("단축키와 같은 동작을 하는 새 AI 작업 명령도 조합을 보여 준다", () => {
    // 데몬이 프로토콜을 선언한 상태(쓸 수 있음)에서 본다.
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    edit(input, t("palette.missionNew"));
    const row = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(option => option.textContent?.includes(t("palette.missionNew")))!;
    expect(row).toBeDefined();
    const button = row.querySelector("button")!;
    expect(button.disabled).toBe(false);
    expect(button.querySelector("kbd")?.textContent).toBe("⇧⌘M");
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Meta+Shift+M");
  });
});

describe("자동 입력 전체 정지", () => {
  it("활성 규칙이 있을 때만 명령을 보여주고 Enter로 실행한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    expect(host.textContent).not.toContain(t("palette.pauseAllAutomation"));
    act(() => useAutomationStore.setState({ rules: [{ status: "active" } as AutomationRule] }));
    expect(host.textContent).toContain(t("palette.pauseAllAutomation"));
    edit(input, t("palette.pauseAllAutomation"));
    press(input, "Enter");
    expect(pauseAllAutomation).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().modal).toBeNull();
    act(() => useAutomationStore.setState({ rules: [] }));
    expect(host.textContent).not.toContain(t("palette.pauseAllAutomation"));
  });
});
