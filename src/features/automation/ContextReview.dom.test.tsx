import { act } from "react";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { ControllerContext } from "../../app/controllerContext";
import { ProjectFiles } from "../../app/ProjectFiles";
import { saveFile } from "../../store/projectFiles";
import type { SessionController } from "../terminal/sessionController";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationContextResult } from "../../generated/AutomationContextResult";
import { t } from "../../i18n";
import { RpcClientError, type AutomationRuleSnapshot, type DaemonClient } from "../daemon/client";
import { useAutomationStore } from "./automationStore";
import { ContextReview } from "./ContextReview";

const rule: AutomationRuleSnapshot = {
  rule_id: "r", rule_revision: "1", status: "active", created_at_ms: 1, updated_at_ms: 1,
  spec: {
    name: "Review", target: { kind: "all" }, trigger: { kind: "manual_context" },
    writer: { goal: "Check" }, text: "", protected: true, submit: true, pause_on_user_input: true,
  },
  targets: [{ session_id: "s", phase: "watching", fires: 0 }],
};

function preview(ticket: string): AutomationContextResult {
  return {
    kind: "preview", ticket, user: ticket, system: "system", model: "local", provider: "fixture",
    sources: [], input_tokens: 1, output_tokens: 2, cost_usd: 0, expires_in_seconds: 120,
  };
}

function pending() {
  let resolve!: (result: AutomationContextResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<AutomationContextResult>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function client() {
  return {
    automationList: vi.fn(async () => ({ rules: [rule], history: [] })),
    automationContext: vi.fn<NonNullable<DaemonClient["automationContext"]>>().mockImplementation(async (request): Promise<AutomationContextResult> => {
      if (request.action === "cancel") return { kind: "status", status: "cancelled" };
      throw Error("Unexpected request");
    }),
  };
}

function mount(connection: ReturnType<typeof client>, snapshot = rule, labelFor = (id: string) => id, controller: SessionController | null = null) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
  });
  function render(next: typeof connection | null, nextRule = snapshot) {
    act(() => root.render(next && <ControllerContext.Provider value={controller}>
      <ContextReview client={next} rule={nextRule} labelFor={labelFor} blocked={false} />
    </ControllerContext.Provider>));
  }
  render(connection);
  const panel = host.querySelector("details")!;
  function toggle(open: boolean) {
    act(() => {
      panel.open = open;
      panel.dispatchEvent(new Event("toggle"));
    });
  }
  toggle(true);
  const click = async (selector: string) => {
    await act(async () => { panel.querySelector<HTMLElement>(selector)!.click(); });
  };
  return { panel, render, toggle, click, start: () => click("fieldset button"), status: panel.querySelector('[role="status"]')! };
}

it("편집기 파일은 선택한 경우에만 최신 본문을 보내고 편집·파일 전환 시 이전 승인을 해제한다", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const controller = { projects: { id: "p", name: "Project" } } as SessionController;
  const host = document.createElement("div");
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  for (const file of ["A.txt", "B.txt"]) await saveFile("p", file, "saved " + file);
  act(() => root.render(<ProjectFiles projects={controller.projects!} id="p" />));
  act(() => { host.querySelector("details")!.open = true; });
  async function settle() {
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
      expect(host.querySelector("button:not([disabled])")).not.toBeNull();
    });
  }
  async function fileAction(label: string) {
    act(() => [...host.querySelectorAll("button")].find(b => b.textContent === label)!.click());
    await settle();
  }
  const type = (text: string) => act(() => {
    const field = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
  await fileAction("A.txt");
  type("early A");
  const daemon = client();
  const { panel, start } = mount(daemon, rule, undefined, controller);
  const checkbox = () => [...panel.querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]')]
    .find(input => /[AB]\.txt/.test(input.parentElement!.textContent!))!;
  const submit = async (ticket: string) => {
    daemon.automationContext.mockResolvedValueOnce(preview(ticket));
    await start();
    return daemon.automationContext.mock.calls.at(-1)![0];
  };
  expect(checkbox().checked).toBe(false);
  expect(await submit("default")).not.toHaveProperty("editor");
  act(() => checkbox().click());
  type("latest A");
  expect(await submit("a")).toMatchObject({ editor: { name: "A.txt", text: "latest A" } });
  act(() => panel.querySelector<HTMLInputElement>("section input")!.click());
  type("newer A");
  expect(panel.querySelector("section")).toBeNull();
  expect(daemon.automationContext).toHaveBeenCalledWith({ action: "cancel", ticket: "a" });
  type("한".repeat(2731));
  const calls = daemon.automationContext.mock.calls.length;
  await start();
  expect(daemon.automationContext).toHaveBeenCalledTimes(calls);
  expect(panel.querySelector('[role="status"]')?.textContent).toBe(t("context.limit"));
  await fileAction(t("project.fileDiscard"));
  await fileAction("B.txt");
  type("latest B\n두 번째 줄");
  act(() => root.render(null));
  expect(checkbox().parentElement?.textContent).toContain("B.txt");
  expect(checkbox().checked).toBe(false);
  act(() => checkbox().click());
  const request = await submit("b");
  expect(request).toHaveProperty("editor", { name: "B.txt", text: "latest B\n두 번째 줄" });
  expect(JSON.stringify(request)).not.toMatch(/A\.txt|latest A|newer A|saved B/);
});

it("추가 경로 입력은 대상 세션 목록을 다시 만들지 않고 대상 변경은 반영한다", () => {
  const daemon = client();
  const targets = Array.from({ length: 500 }, (_, i) => ({ ...rule.targets[0], session_id: `session-${i}` }));
  const labelFor = vi.fn((id: string) => id);
  const { panel, render } = mount(daemon, { ...rule, targets }, labelFor);
  const select = panel.querySelector("select")!;
  expect(select.options.length).toBe(targets.length);
  expect(labelFor).toHaveBeenCalledTimes(targets.length);
  labelFor.mockClear();
  const paths = panel.querySelector("textarea")!;
  for (const char of "src/example/index.ts") {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(paths, paths.value + char);
      paths.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  expect(labelFor).not.toHaveBeenCalled();
  render(daemon, rule);
  expect(select.querySelector('option[value="s"]')).not.toBeNull();
  expect(paths.value).toBe("src/example/index.ts");
});

it("뒤늦게 도착한 첫 세션은 미리볼 수 있고 선택 대상이 사라져도 다른 세션으로 바꾸지 않는다", async () => {
  const daemon = client();
  const { panel, render, start } = mount(daemon, { ...rule, targets: [] });
  const button = panel.querySelector<HTMLButtonElement>("fieldset button")!;
  const select = panel.querySelector("select")!;
  expect(button.disabled).toBe(true);
  render(daemon, rule);
  expect(select.value).toBe("s");
  expect(button.disabled).toBe(false);
  expect(daemon.automationContext).not.toHaveBeenCalled();
  daemon.automationContext.mockResolvedValueOnce(preview("first"));
  await start();
  expect(daemon.automationContext).toHaveBeenCalledWith(expect.objectContaining({ action: "preview", session_id: "s" }));
  render(daemon, { ...rule, targets: [{ ...rule.targets[0], session_id: "other" }] });
  expect(select.value).not.toBe("other");
  expect(button.disabled).toBe(true);
});

it("중복 경로는 입력 그대로 두고 문서와 추가 파일을 한 번씩만 집계해 미리본다", async () => {
  const daemon = client();
  daemon.automationContext.mockResolvedValueOnce(preview("unique"));
  const { panel, click, start } = mount(daemon);
  await click(".context-docs input");
  const paths = panel.querySelector("textarea")!;
  const value = "src/main.ts\nREADME.md\nlib/util.ts\n src/main.ts \ntests/main.ts";
  const edit = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(paths, text);
    paths.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const button = panel.querySelector<HTMLButtonElement>("fieldset button")!;
  edit(value + "\nsrc/extra.ts");
  expect(button.disabled).toBe(true);
  edit(value);
  expect(paths.value).toBe(value);
  expect(panel.querySelector("fieldset small")?.textContent).toContain("(4/4)");
  expect(button.disabled).toBe(false);
  await start();
  expect(daemon.automationContext).toHaveBeenCalledWith(expect.objectContaining({
    action: "preview", documents: ["README.md"], files: ["src/main.ts", "lib/util.ts", "tests/main.ts"],
  }));
});

it("단가 설정을 접어도 잘못된 항목을 알리고 두 단가를 고치면 미리보기를 허용한다", async () => {
  const daemon = client();
  daemon.automationContext.mockResolvedValueOnce(preview("rates"));
  const { panel, start } = mount(daemon);
  const settings = panel.querySelector("fieldset details")!;
  const summary = settings.querySelector("summary")!;
  const [input, output] = settings.querySelectorAll<HTMLInputElement>('input[type="number"]');
  const button = panel.querySelector<HTMLButtonElement>("fieldset button")!;
  function edit(field: HTMLInputElement, value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  act(() => summary.click());
  edit(input, "");
  edit(output, "10001");
  act(() => summary.click());
  expect(settings.hasAttribute("open")).toBe(false);
  expect(panel.querySelectorAll('[role="alert"]')).toHaveLength(2);
  for (const [field, label] of [[input, "context.inRate"], [output, "context.outRate"]] as const) {
    const errorId = field.getAttribute("aria-describedby")!;
    const message = document.getElementById(errorId)!;
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(settings.contains(message)).toBe(false);
    expect(message.textContent).toContain(t(label));
    expect(summary.getAttribute("aria-describedby")).toContain(errorId);
    expect(button.getAttribute("aria-describedby")).toContain(errorId);
  }
  await start();
  expect(daemon.automationContext).not.toHaveBeenCalled();
  act(() => summary.click());
  edit(input, "0");
  expect(input.hasAttribute("aria-invalid")).toBe(false);
  expect(panel.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(button.disabled).toBe(true);
  edit(output, "10000");
  expect(panel.querySelector('[role="alert"]')).toBeNull();
  expect(summary.hasAttribute("aria-describedby")).toBe(false);
  expect(button.disabled).toBe(false);
  await start();
  expect(daemon.automationContext).toHaveBeenCalledWith(expect.objectContaining({
    action: "preview", input_rate: 0, output_rate: 10000,
  }));
});

it("취소한 A가 B보다 늦게 성공하면 A만 폐기하고 현재 선택과 B의 승인을 유지한다", async () => {
  const first = pending(), next = pending();
  const daemon = client();
  const rpc = daemon.automationContext;
  rpc.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
  const { panel, click, start, status } = mount(daemon);
  await start();
  await click('[role="status"] + button');
  const output = 'fieldset input[type="checkbox"]';
  await click(output);
  await start();
  const a = rpc.mock.calls[0][0], b = rpc.mock.calls[1][0];
  if (a.action !== "preview" || b.action !== "preview" || !a.request_order) throw Error("missing preview order");
  expect(a.output).toBe(false);
  expect(b.output).toBe(true);
  expect(b.request_order).toEqual([a.request_order[0], a.request_order[1] + 1]);
  await act(async () => next.resolve(preview("B")));
  await click("section input");
  await act(async () => first.resolve(preview("A")));
  expect(rpc).toHaveBeenLastCalledWith({ action: "cancel", ticket: "A" });
  expect(status.textContent).toBe(t("context.ready"));
  expect(panel.querySelector("pre")?.textContent).toContain("user\nB");
  expect(panel.querySelector<HTMLInputElement>(output)!.checked).toBe(true);
  expect(panel.querySelector<HTMLButtonElement>("section button")!.disabled).toBe(false);
  rpc.mockResolvedValueOnce({ kind: "status", status: "completed" });
  await click("section button");
  expect(rpc).toHaveBeenLastCalledWith({ action: "approve", ticket: "B" });
  expect(rpc).toHaveBeenCalledTimes(4);
});

it("취소한 미리보기의 지연 실패가 새 요청의 로딩과 잠금을 풀지 않는다", async () => {
  const first = pending(), next = pending();
  const daemon = client();
  daemon.automationContext.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
  const { panel, start, click, status } = mount(daemon);
  await start();
  await click('[role="status"] + button');
  expect(status.textContent).toBe(t("context.cancelled"));
  expect(document.activeElement).toBe(status);
  await start();
  await act(async () => first.reject(Error("late")));
  expect(status.textContent).toBe(t("context.loading"));
  expect(panel.querySelector("fieldset")!.disabled).toBe(true);
  await act(async () => next.resolve(preview("fresh")));
  expect(panel.querySelector("pre")?.textContent).toContain("fresh");
  expect(panel.querySelector("fieldset")!.disabled).toBe(false);
});

it("승인 대기 중 취소하면 늦은 승인 결과가 취소 잠금을 풀지 않고 응답 유실은 상태 조회로 복구한다", async () => {
  const daemon = client(), approval = pending(), cancel = pending();
  const rpc = daemon.automationContext;
  rpc.mockResolvedValueOnce(preview("A")).mockReturnValueOnce(approval.promise)
    .mockReturnValueOnce(cancel.promise).mockResolvedValueOnce({ kind: "status", status: "cancelled" })
    .mockResolvedValueOnce(preview("B"));
  const { panel, click, start, status } = mount(daemon);
  await start();
  await click("section input");
  await click("section button");
  expect(status.textContent).toBe(t("context.approving"));
  expect(document.activeElement).toBe(status);
  const stop = panel.querySelector<HTMLButtonElement>('[role="status"] + button')!;
  expect(stop.disabled).toBe(false);
  act(() => { stop.click(); stop.click(); });
  expect(rpc).toHaveBeenCalledTimes(3);
  expect(rpc).toHaveBeenLastCalledWith({ action: "cancel", ticket: "A" });
  await act(async () => approval.resolve({ kind: "status", status: "queued" }));
  expect(status.textContent).toBe(t("context.cancelling"));
  expect(stop.disabled).toBe(true);
  expect(panel.querySelector("fieldset")!.disabled).toBe(true);
  await act(async () => cancel.reject(Error("reply lost")));
  expect(status.textContent).toBe(t("context.unknown"));
  expect(panel.querySelector("fieldset")!.disabled).toBe(true);
  await click('[role="status"] + button');
  expect(rpc).toHaveBeenLastCalledWith({ action: "status", ticket: "A" });
  expect(status.textContent).toBe(t("context.cancelled"));
  await start();
  expect(panel.querySelector("pre")?.textContent).toContain("user\nB");
  expect(panel.querySelector<HTMLInputElement>("section input")!.checked).toBe(false);
  expect(rpc.mock.calls.map(([request]) => request.action)).toEqual(["preview", "approve", "cancel", "status", "preview"]);
});

it.each(["", undefined])("취소 응답의 상태가 비면 같은 요청을 확인한 뒤 새 미리보기로만 재시도한다 (%j)", async value => {
  const daemon = client();
  const rpc = daemon.automationContext;
  rpc.mockResolvedValueOnce(preview("A"))
    .mockResolvedValueOnce({ kind: "status", status: "sending" })
    .mockResolvedValueOnce({ kind: "status", status: value } as AutomationContextResult)
    .mockResolvedValueOnce({ kind: "status", status: "cancelled" })
    .mockResolvedValueOnce(preview("B"));
  const { panel, click, start, status } = mount(daemon);
  await start();
  await click("section input");
  await click("section button");
  await click('[role="status"] + button');
  expect(status.textContent).toBe(t("context.unknown"));
  expect(panel.querySelector("fieldset")!.disabled).toBe(true);
  await click('[role="status"] + button');
  expect(rpc).toHaveBeenLastCalledWith({ action: "status", ticket: "A" });
  expect(status.textContent).toBe(t("context.cancelled"));
  await start();
  expect(panel.querySelector("pre")?.textContent).toContain("user\nB");
  expect(panel.querySelector<HTMLButtonElement>("section button")!.disabled).toBe(true);
  expect(rpc.mock.calls.map(([request]) => request.action)).toEqual(["preview", "approve", "cancel", "status", "preview"]);
});

it("승인보다 취소가 늦으면 데몬이 확인한 완료 상태를 유지한다", async () => {
  const daemon = client(), approval = pending();
  daemon.automationContext.mockResolvedValueOnce(preview("sent")).mockReturnValueOnce(approval.promise)
    .mockResolvedValueOnce({ kind: "status", status: "completed" });
  const { panel, click, start, status } = mount(daemon);
  await start();
  await click("section input");
  await click("section button");
  await click('[role="status"] + button');
  expect(status.textContent).toBe(t("context.completed"));
  await act(async () => approval.reject(Error("lost approval response")));
  expect(status.textContent).toBe(t("context.completed"));
  expect(panel.querySelector("section")).toBeNull();
  expect(daemon.automationContext).toHaveBeenCalledTimes(3);
});

it.each([
  [{ kind: "status", status: "completed" } as const, "context.completed"],
  [{ kind: "status", status: "failed", reason_code: "ai-rate-limited" } as const, "context.rateLimited"],
] as const)("진행과 최종 결과를 같은 실시간 상태 영역에서 안내한다 (%s)", async (result, messageKey) => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const daemon = client(), previewRequest = pending(), approval = pending();
  daemon.automationContext.mockReturnValueOnce(previewRequest.promise)
    .mockReturnValueOnce(approval.promise).mockResolvedValueOnce(result);
  const { panel, start, click, status } = mount(daemon);
  expect(status.getAttribute("aria-live")).toBe("polite");
  expect(status.getAttribute("aria-atomic")).toBe("true");
  expect(status.textContent).toBe("");
  await start();
  expect(status.textContent).toBe(t("context.loading"));
  await act(async () => previewRequest.resolve(preview("ticket")));
  await click("section input");
  await click("section button");
  expect(status.textContent).toBe(t("context.approving"));
  await act(async () => approval.resolve({ kind: "status", status: "sending" }));
  expect(status.textContent).toBe(t("context.sending"));
  const outside = document.body.appendChild(document.createElement("button"));
  onTestFinished(() => outside.remove());
  outside.focus();
  await act(async () => { await vi.advanceTimersByTimeAsync(450); });
  expect(panel.querySelector('[role="status"]')).toBe(status);
  expect(status.textContent).toBe(t(messageKey));
  expect(document.activeElement).toBe(outside);
});

it("취소와 결과 조회 중 비활성화되는 버튼에서 상태 안내로 초점을 옮긴다", async () => {
  const daemon = client(), cancel = pending(), check = pending();
  daemon.automationContext.mockResolvedValueOnce(preview("ticket"))
    .mockResolvedValueOnce({ kind: "status", status: "sending" })
    .mockReturnValueOnce(cancel.promise).mockReturnValueOnce(check.promise);
  const { panel, start, click, status } = mount(daemon);
  await start();
  await click("section input");
  await click("section button");
  const cancelButton = panel.querySelector<HTMLButtonElement>('[role="status"] + button')!;
  cancelButton.focus();
  act(() => cancelButton.click());
  expect(document.activeElement).toBe(status);
  expect(status.textContent).toBe(t("context.cancelling"));
  await act(async () => cancel.reject(Error("lost reply")));
  const checkButton = panel.querySelector<HTMLButtonElement>('[role="status"] + button')!;
  checkButton.focus();
  act(() => checkButton.click());
  expect(document.activeElement).toBe(status);
  expect(status.textContent).toBe(t("context.checking"));
  const outside = document.body.appendChild(document.createElement("button"));
  onTestFinished(() => outside.remove());
  outside.focus();
  await act(async () => check.resolve({ kind: "status", status: "cancelled" }));
  expect(status.textContent).toBe(t("context.cancelled"));
  expect(document.activeElement).toBe(outside);
});

it("연결 변경 뒤 도착한 티켓은 원래 데몬에서만 취소하고 새 동의와 포커스를 유지한다", async () => {
  const old = client(), current = client(), first = pending();
  old.automationContext.mockReturnValueOnce(first.promise);
  current.automationContext.mockResolvedValueOnce(preview("new"));
  const { panel, render, start, click } = mount(old);
  await start();
  render(current);
  await start();
  await click("section input");
  const submit = panel.querySelector<HTMLButtonElement>("section button")!;
  submit.focus();
  await act(async () => first.resolve(preview("old")));
  expect(old.automationContext).toHaveBeenLastCalledWith({ action: "cancel", ticket: "old" });
  expect(current.automationContext).toHaveBeenCalledTimes(1);
  expect(panel.querySelector("pre")?.textContent).toContain("new");
  expect(submit.disabled).toBe(false);
  expect(document.activeElement).toBe(submit);
});

it("패널을 닫으면 승인 대기 티켓을 한 번 폐기하고 자료 선택만 남긴다", async () => {
  const daemon = client();
  daemon.automationContext.mockResolvedValueOnce(preview("first"));
  const { panel, toggle, start, click } = mount(daemon);
  await click('fieldset input[type="checkbox"]');
  await start();
  await click("section input");
  expect(panel.querySelector<HTMLButtonElement>("section button")!.disabled).toBe(false);
  toggle(false);
  toggle(true);
  expect(panel.querySelector("section")).toBeNull();
  expect(panel.querySelector<HTMLInputElement>('fieldset input[type="checkbox"]')!.checked).toBe(true);
  expect(daemon.automationContext).toHaveBeenCalledTimes(2);
  expect(daemon.automationContext).toHaveBeenLastCalledWith({ action: "cancel", ticket: "first" });
});

it("화면 이탈 후 늦게 완료된 승인 응답으로 목록을 갱신하지 않는다", async () => {
  const daemon = client(), approval = pending();
  await useAutomationStore.getState().refresh(daemon);
  daemon.automationList.mockClear();
  daemon.automationContext.mockResolvedValueOnce(preview("sent")).mockReturnValueOnce(approval.promise);
  const { render, start, click } = mount(daemon);
  await start();
  await click("section input");
  await click("section button");
  render(null);
  expect(daemon.automationContext).toHaveBeenLastCalledWith({ action: "cancel", ticket: "sent" });
  await act(async () => approval.resolve({ kind: "status", status: "completed" }));
  expect(daemon.automationList).not.toHaveBeenCalled();
});

it("진행 중 패널을 접어도 요청을 유지하고 다시 열면 상태 조회를 이어간다", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const daemon = client(), poll = pending();
  daemon.automationContext.mockResolvedValueOnce(preview("sent"))
    .mockResolvedValueOnce({ kind: "status", status: "sending" })
    .mockReturnValueOnce(poll.promise)
    .mockResolvedValueOnce({ kind: "status", status: "completed" });
  const { panel, toggle, start, click, status } = mount(daemon);
  await start();
  await click("section input");
  await click("section button");
  await act(async () => { await vi.advanceTimersByTimeAsync(450); });
  expect(daemon.automationContext).toHaveBeenLastCalledWith({ action: "status", ticket: "sent" });
  toggle(false);
  expect(daemon.automationContext).toHaveBeenCalledTimes(3);
  await act(async () => poll.resolve({ kind: "status", status: "cancelled" }));
  toggle(true);
  expect(status.textContent).toBe(t("context.sending"));
  expect(panel.querySelector("fieldset")!.disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(450); });
  expect(daemon.automationContext).toHaveBeenLastCalledWith({ action: "status", ticket: "sent" });
  expect(status.textContent).toBe(t("context.completed"));
  expect(panel.querySelector("fieldset")!.disabled).toBe(false);
});

it("취소 응답이 유실된 채 접었다 열어도 같은 요청의 결과를 확인한다", async () => {
  const daemon = client(), cancel = pending();
  daemon.automationContext.mockResolvedValueOnce(preview("ticket"))
    .mockResolvedValueOnce({ kind: "status", status: "queued" })
    .mockReturnValueOnce(cancel.promise)
    .mockResolvedValueOnce({ kind: "status", status: "cancelled" });
  const { panel, toggle, start, click, status } = mount(daemon);
  await start();
  await click("section input");
  await click("section button");
  await click('[role="status"] + button');
  toggle(false);
  await act(async () => cancel.reject(Error("reply lost")));
  toggle(true);
  expect(status.textContent).toBe(t("context.unknown"));
  expect(panel.querySelector("fieldset")!.disabled).toBe(true);
  await click('[role="status"] + button');
  expect(daemon.automationContext).toHaveBeenLastCalledWith({ action: "status", ticket: "ticket" });
  expect(status.textContent).toBe(t("context.cancelled"));
  expect(panel.querySelector("fieldset")!.disabled).toBe(false);
});

it("승인 응답을 기다리며 접어도 완료 결과를 보존하고 숨긴 패널로 초점을 옮기지 않는다", async () => {
  const daemon = client(), approval = pending();
  daemon.automationContext.mockResolvedValueOnce(preview("ticket")).mockReturnValueOnce(approval.promise);
  const { panel, toggle, start, click, status } = mount(daemon);
  await start();
  await click("section input");
  await click("section button");
  toggle(false);
  const outside = document.body.appendChild(document.createElement("button"));
  onTestFinished(() => outside.remove());
  outside.focus();
  await act(async () => approval.resolve({ kind: "status", status: "completed" }));
  expect(document.activeElement).toBe(outside);
  expect(daemon.automationContext).toHaveBeenCalledTimes(2);
  toggle(true);
  expect(status.textContent).toBe(t("context.completed"));
  expect(panel.querySelector("fieldset")!.disabled).toBe(false);
});

it.each(["cancel", "summary", "outside"] as const)(
  "생성 실패 시 사라지는 취소 버튼에서만 오류 안내로 초점을 복구한다 (%s)", async destination => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const daemon = client(), poll = pending();
    daemon.automationContext.mockResolvedValueOnce(preview("sent"))
      .mockResolvedValueOnce({ kind: "status", status: "sending" })
      .mockReturnValueOnce(poll.promise)
      .mockResolvedValueOnce(preview("new"));
    const { panel, click, start, status } = mount(daemon);
    await start();
    await click("section input");
    await click("section button");
    const cancel = panel.querySelector<HTMLButtonElement>('[role="status"] + button')!;
    cancel.focus();
    expect(document.activeElement).toBe(cancel);
    await act(async () => { await vi.advanceTimersByTimeAsync(450); });
    expect(daemon.automationContext).toHaveBeenLastCalledWith({ action: "status", ticket: "sent" });
    const outside = document.body.appendChild(document.createElement("input"));
    onTestFinished(() => outside.remove());
    const summary = panel.querySelector("summary")!;
    if (destination === "summary") summary.focus();
    if (destination === "outside") outside.focus();
    const expected = destination === "cancel" ? status : destination === "summary" ? summary : outside;
    await act(async () => poll.resolve({ kind: "status", status: "failed", reason_code: "ai-rate-limited" }));
    expect(cancel.isConnected).toBe(false);
    expect(document.activeElement).toBe(expected);
    expect(status.getAttribute("aria-atomic")).toBe("true");
    expect(status.textContent).toBe(t("context.rateLimited"));
    const retry = panel.querySelector<HTMLButtonElement>("fieldset button")!;
    expect(document.getElementById(retry.getAttribute("aria-describedby")!)).toBe(status);
    expect(daemon.automationContext).toHaveBeenCalledTimes(3);
    if (destination === "cancel") {
      retry.focus();
      await start();
      expect(retry.hasAttribute("aria-describedby")).toBe(false);
      expect(document.activeElement).toBe(panel.querySelector("h4"));
    }
  },
);

it.each([
  ["ai-rate-limited", "context.rateLimited"],
  ["ai-empty-reply", "context.emptyReply"],
] as const)("생성 실패 원인은 같은 티켓에서만 읽고 재시도에는 새 미리보기와 동의를 요구한다 (%s)", async (reason, key) => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const daemon = client();
  const rpc = daemon.automationContext;
  rpc.mockResolvedValueOnce(preview("first"))
    .mockResolvedValueOnce({ kind: "status", status: "queued" })
    .mockResolvedValueOnce({ kind: "status", status: "failed", reason_code: reason })
    .mockResolvedValueOnce(preview("next"))
    .mockResolvedValueOnce({ kind: "status", status: "failed", reason_code: "unknown-private-value" });
  const { panel, click, start, status } = mount(daemon);
  await click('fieldset input[type="checkbox"]');
  await start();
  await click("section input");
  await click("section button");
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(status.textContent).toBe(t(key));
  if (reason === "ai-empty-reply") expect(status.textContent).toContain(t("context.retry"));
  expect(panel.querySelector("section")).toBeNull();
  expect(panel.querySelector("fieldset button")?.textContent).toBe(t("context.retry"));
  expect(rpc).toHaveBeenCalledTimes(3);
  expect(rpc).toHaveBeenLastCalledWith({ action: "status", ticket: "first" });
  await start();
  expect(rpc.mock.calls[3][0]).toMatchObject({ action: "preview", output: true });
  expect(panel.querySelector("pre")?.textContent).toContain("user\nnext");
  expect(panel.querySelector<HTMLInputElement>("section input")!.checked).toBe(false);
  expect(panel.querySelector<HTMLButtonElement>("section button")!.disabled).toBe(true);
  await click("section input");
  await click("section button");
  expect(rpc).toHaveBeenLastCalledWith({ action: "approve", ticket: "next" });
  expect(status.textContent).toBe(t("context.failed"));
  expect(panel.textContent).not.toContain("unknown-private-value");
});

it.each([
  ["ai-auth", "context.authFailed"],
  ["ai-rejected", "context.rejected"],
  ["ai-empty-reply", "context.emptyReply"],
  ["ai-max-tokens", "context.maxTokens"],
  ["ai-quota", "context.quotaExhausted"],
  [undefined, "context.failed"],
] as const)("생성 실패 응답 유실 후 상태 조회로 확인한 원인만 표시한다 (%s)", async (reason, key) => {
  const daemon = client();
  daemon.automationContext.mockResolvedValueOnce(preview("sent"))
    .mockRejectedValueOnce(Error("lost reply"))
    .mockResolvedValueOnce({ kind: "status", status: "failed", reason_code: reason });
  const { click, start, status } = mount(daemon);
  await start();
  await click("section input");
  await click("section button");
  expect(status.textContent).toBe(t("context.unknown"));
  await click('[role="status"] + button');
  expect(status.textContent).toBe(t(key));
  expect(daemon.automationContext).toHaveBeenCalledTimes(3);
});

it.each(["", "  \n ", undefined])("승인 티켓이 비어 있거나 누락된 미리보기는 재시도 후 새 티켓으로만 승인한다 (%j)", async ticket => {
  const daemon = client();
  const invalid = { ...preview("검토할 내용"), ticket } as AutomationContextResult;
  daemon.automationContext.mockResolvedValueOnce(invalid)
    .mockResolvedValueOnce(preview("new"))
    .mockResolvedValueOnce({ kind: "status", status: "completed" });
  const { panel, start, click, status } = mount(daemon);
  await start();
  expect(status.textContent).toBe(t("context.failed"));
  expect(panel.querySelector("section")).toBeNull();
  expect(panel.querySelector("fieldset button")?.textContent).toBe(t("context.retry"));
  await start();
  expect(panel.querySelector<HTMLButtonElement>("section button")?.disabled).toBe(true);
  await click("section input");
  await click("section button");
  expect(daemon.automationContext.mock.calls.map(([request]) => request.action)).toEqual(["preview", "preview", "approve"]);
  expect(daemon.automationContext).toHaveBeenLastCalledWith({ action: "approve", ticket: "new" });
});

it("미리보기 실패는 오류 상태로 초점을 복구하고 화면 밖으로 이동한 초점은 빼앗지 않는다", async () => {
  const daemon = client();
  daemon.automationContext.mockRejectedValueOnce(Error("offline"));
  const { panel, start, status } = mount(daemon);
  const preview = panel.querySelector<HTMLButtonElement>("fieldset button")!;
  preview.focus();
  await start();
  expect(status.textContent).toBe(t("context.failed"));
  expect(document.activeElement).toBe(status);
  expect(panel.querySelector("fieldset")!.disabled).toBe(false);

  const next = pending();
  daemon.automationContext.mockReturnValueOnce(next.promise);
  const retry = panel.querySelector<HTMLButtonElement>("fieldset button")!;
  retry.focus();
  await start();
  const outside = document.body.appendChild(document.createElement("input"));
  onTestFinished(() => outside.remove());
  outside.focus();
  await act(async () => next.reject(Error("late failure")));
  expect(status.textContent).toBe(t("context.failed"));
  expect(document.activeElement).toBe(outside);
});

it.each(["status", "summary", "outside"] as const)(
  "미리보기가 늦게 완료되면 사용자가 이동한 초점을 존중한다 (%s)", async destination => {
    const daemon = client(), request = pending();
    daemon.automationContext.mockReturnValueOnce(request.promise);
    const { panel, start, status } = mount(daemon);
    const outside = document.body.appendChild(document.createElement("input"));
    onTestFinished(() => outside.remove());
    panel.querySelector<HTMLButtonElement>("fieldset button")!.focus();
    await start();
    expect(document.activeElement).toBe(status);
    const summary = panel.querySelector("summary")!;
    if (destination === "summary") summary.focus();
    if (destination === "outside") outside.focus();
    await act(async () => request.resolve(preview("ready")));
    expect(panel.querySelector("pre")?.textContent).toContain("ready");
    expect(document.activeElement).toBe(destination === "status" ? panel.querySelector("h4")
      : destination === "summary" ? summary : outside);
  },
);

it.each(["section h4", "section pre", "section input", "section button", '[role="status"] + button', "summary", "outside"])(
  "미리보기 만료로 사라지는 요소에 초점이 있을 때만 만료 안내로 옮긴다 (%s)", async selector => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const daemon = client();
    daemon.automationContext.mockResolvedValueOnce(preview("expiring"));
    const { panel, start, click, status } = mount(daemon);
    await start();
    await click("section input");
    const outside = document.body.appendChild(document.createElement("input"));
    onTestFinished(() => outside.remove());
    const focused = selector === "outside" ? outside : panel.querySelector<HTMLElement>(selector)!;
    focused.focus();
    expect(document.activeElement).toBe(focused);

    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(status.textContent).toBe(t("context.expired"));
    expect(panel.querySelector("section")).toBeNull();
    expect(document.activeElement).toBe(selector === "summary" || selector === "outside" ? focused : status);
    const retry = panel.querySelector<HTMLButtonElement>("fieldset button")!;
    expect(retry.disabled).toBe(false);
    expect(retry.getAttribute("aria-describedby")).toBe(status.id);
    expect(daemon.automationContext).toHaveBeenCalledTimes(1);
  },
);

it("호환되지 않는 컨텍스트 프로토콜은 업데이트를 안내하고 반복 요청을 막는다", async () => {
  const daemon = client();
  daemon.automationContext.mockRejectedValueOnce(new RpcClientError(
    "INVALID_ARGUMENT", "invalid context request", false, { reason_code: "context_incompatible" },
  ));
  const { panel, start, status } = mount(daemon);
  await start();
  expect(status.textContent).toBe(t("context.unsupported"));
  expect(document.activeElement).toBe(status);
  expect(panel.querySelector<HTMLButtonElement>("fieldset button")!.disabled).toBe(true);
  expect(daemon.automationContext).toHaveBeenCalledTimes(1);
});

it("세션별로 AI 자료 선택을 분리하고 돌아오면 선택만 복원한다", async () => {
  const daemon = client();
  const rpc = daemon.automationContext;
  rpc.mockImplementation(async request => {
    if (request.action === "preview") return preview(request.session_id);
    if (request.action === "cancel") return { kind: "status", status: "cancelled" } as const;
    throw Error("Unexpected approval");
  });
  const { panel, start, click } = mount(daemon, {
    ...rule, targets: [...rule.targets, { session_id: "other", phase: "watching", fires: 0 }],
  });
  const select = panel.querySelector("select")!;
  const paths = panel.querySelector("textarea")!;
  const switchTo = (session: string) => act(() => {
    select.value = session;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const edit = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(paths, value);
    paths.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await click('fieldset input[type="checkbox"]');
  await click(".context-docs input");
  edit("src/main.ts");
  await start();
  await click("section input");
  expect(panel.querySelector<HTMLButtonElement>("section button")!.disabled).toBe(false);
  switchTo("other");
  expect(rpc).toHaveBeenLastCalledWith({ action: "cancel", ticket: "s" });
  expect(panel.querySelector("section")).toBeNull();
  expect(paths.value).toBe("");
  expect(panel.querySelectorAll("fieldset input:checked")).toHaveLength(0);
  edit("lib/other.ts");
  await start();
  expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({
    action: "preview", session_id: "other", output: false, documents: [], files: ["lib/other.ts"],
  }));

  switchTo("s");
  expect(paths.value).toBe("src/main.ts");
  await start();
  expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({
    action: "preview", session_id: "s", output: true, documents: ["README.md"], files: ["src/main.ts"],
  }));
  expect(panel.querySelector<HTMLButtonElement>("section button")!.disabled).toBe(true);
  expect(rpc.mock.calls.some(([request]) => request.action === "approve")).toBe(false);
});
