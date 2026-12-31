import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationProviderRequest } from "../../generated/AutomationProviderRequest";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import type { SessionController } from "../terminal/sessionController";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { AutomationButton } from "./AutomationButton";
import { startAutomationSync, useAutomationStore } from "./automationStore";

let root: Root | null = null;
let host: HTMLElement | null = null;

function rule(ruleId = "r-1", status: AutomationRule["status"] = "active"): AutomationRule {
  return {
    rule_id: ruleId,
    status,
    created_at_ms: 1,
    updated_at_ms: 1,
    ended_reason: null,
    spec: {
      name: "driver",
      target: { kind: "all" },
      agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "continue",
      submit: true,
      stop_phrase: null,
      max_fires: null,
      pause_on_user_input: true,
    },
    targets: [],
  };
}

function render(rules: AutomationRule[], client?: Pick<DaemonClient, "automationProviders">) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useAutomationStore.setState({ rules });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const content = <AutomationButton />;
  act(() => root!.render(client
    ? <ControllerContext.Provider value={{ hostManager: { local: client } } as unknown as SessionController}>{content}</ControllerContext.Provider>
    : content));
  return host.querySelector<HTMLButtonElement>(".automation-button")!;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  useAutomationStore.setState({ rules: [], pauseFailures: new Map(), history: [], loaded: false, unsupported: false, error: null, providerPaused: false, providerRevision: null });
  useWorkbenchStore.setState({ page: "terminal" });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("실행과 멈춤은 상단 배지로 보여 주고 클릭하면 관리 화면을 연다", () => {
  const open = render([rule()]);
  const description = () => document.getElementById(open.getAttribute("aria-describedby")!);
  const badge = () => host!.querySelector(".automation-global-badge");
  expect(host!.querySelectorAll("button")).toHaveLength(1);
  expect(badge()?.textContent).toBe(t("automation.global.running", { n: 1 }));
  expect(badge()?.getAttribute("role")).toBeNull();
  expect(description()?.hidden).toBe(true);
  expect(description()?.textContent).toBe(t("automation.runningCount", { n: 1 }));
  expect(open.title).toContain(description()!.textContent);
  act(() => useAutomationStore.setState({ rules: [rule("r-1", "paused")] }));
  expect(host!.querySelectorAll("button")).toHaveLength(1);
  expect(badge()?.textContent).toBe(t("automation.global.paused", { n: 1 }));
  expect(description()?.textContent).toBe(t("automation.pausedCount", { n: 1 }));
  act(() => open.click());
  expect(useWorkbenchStore.getState().page).toBe("automation");
});

it("실행·멈춤이 섞이면 실행 수를 보이고 전체 요약은 설명에 유지한다", () => {
  const open = render([rule(), rule("r-2", "paused")]);
  expect(host!.querySelector(".automation-global-badge")?.textContent)
    .toBe(t("automation.global.running", { n: 1 }));
  expect(open.title).toContain(t("automation.runningCount", { n: 1 }));
  expect(open.title).toContain(t("automation.pausedCount", { n: 1 }));
  act(() => useAutomationStore.setState({ rules: [] }));
  expect(open.hasAttribute("aria-describedby")).toBe(false);
  expect(host!.querySelector(".automation-global-badge")).toBeNull();
});

it("AI 호출 잔량이 64회 중 7회에서 6회로 줄어 10% 이하가 될 때만 곧 멈춤을 알린다", () => {
  const ai = (remaining: number) => ({
    ...rule(),
    spec: { ...rule().spec, text: "", writer: { goal: "작업 검토" } },
    call_budget: { remaining, limit: 64 },
  });
  const open = render([ai(7)]);
  const badge = () => host!.querySelector(".automation-global-badge")!;
  expect(open.title).toContain("7/64");
  expect(badge().textContent).not.toContain("곧 멈춤");
  expect(badge().getAttribute("role")).toBeNull();

  act(() => useAutomationStore.setState({ rules: [ai(6)] }));
  expect(open.title).toContain("6/64");
  expect(badge().textContent).toContain("곧 멈춤");
  expect(badge().getAttribute("role")).toBe("status");
});

it("전체 자동 실행 일시정지는 개별 규칙 실행 수보다 우선해 보인다", () => {
  const open = render([rule()]);
  act(() => useAutomationStore.setState({ providerPaused: true }));
  const badge = () => host!.querySelector(".automation-global-badge");
  expect(badge()?.textContent).toBe(t("automation.provider.paused"));
  expect(open.title).toContain(t("automation.provider.paused"));
  expect(open.title).toContain(t("automation.runningCount", { n: 1 }));

  act(() => useAutomationStore.setState({ rules: [] }));
  expect(badge()?.textContent).toBe(t("automation.provider.paused"));
  expect(open.getAttribute("aria-describedby")).toBeTruthy();
  act(() => useAutomationStore.setState({ providerPaused: false, providerRevision: null }));
  expect(badge()).toBeNull();
  expect(open.hasAttribute("aria-describedby")).toBe(false);
});

it("멈춤을 확인할 수 없을 때는 화면과 읽기 도구에 알린다", () => {
  const open = render([rule()]);
  act(() => useAutomationStore.setState({ pauseFailures: new Map([["r-1", new Error("offline")]]) }));
  const badge = host!.querySelector('[role="status"]');
  expect(badge?.textContent).toBe(t("automation.global.unconfirmed", { n: 1 }));
  expect(badge?.getAttribute("aria-live")).toBe("polite");
  expect(badge?.getAttribute("aria-atomic")).toBe("true");
  expect(open.getAttribute("aria-label")).toBe(t("automation.openAttention"));
  act(() => useAutomationStore.setState({ pauseFailures: new Map() }));
  expect(host!.querySelector('[role="status"]')).toBeNull();
});


it("상단에서 전체 실행을 한 번만 정지·재개하고 데몬이 확인한 상태를 배지에 반영한다", async () => {
  let report = { revision: 1, paused: false, providers: [], recent: [] };
  const automationProviders = vi.fn(async (request: AutomationProviderRequest) => {
    if (request.action !== "read") {
      expect(request.revision).toBe(report.revision);
      report = { ...report, revision: report.revision + 1, paused: request.action === "pause" };
    }
    return structuredClone(report);
  });
  render([rule()], { automationProviders });
  automationProviders.mockClear();
  const toggle = host!.querySelector<HTMLButtonElement>(".automation-global-toggle")!;
  expect(toggle.getAttribute("aria-label")).toBe(t("automation.provider.pause"));

  await act(async () => {
    toggle.click();
    toggle.click();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
  expect(automationProviders.mock.calls.map(([request]) => request.action)).toEqual(["read", "pause"]);
  expect(useAutomationStore.getState().providerPaused).toBe(true);
  expect(toggle.getAttribute("aria-label")).toBe(t("automation.provider.resume"));
  expect(host!.querySelector(".automation-global-badge")?.textContent).toBe(t("automation.provider.paused"));

  await act(async () => {
    toggle.click();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
  expect(automationProviders.mock.calls.map(([request]) => request.action)).toEqual(["read", "pause", "read", "resume"]);
  expect(useAutomationStore.getState().providerPaused).toBe(false);
  expect(toggle.getAttribute("aria-label")).toBe(t("automation.provider.pause"));
  expect(host!.querySelector(".automation-global-badge")?.textContent).toBe(t("automation.global.running", { n: 1 }));
});

it("워크벤치 진입 시 상단 버튼과 동기화가 전체 실행 상태를 한 번만 읽는다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const read = vi.spyOn(client, "automationProviders").mockResolvedValue({
    revision: 4, paused: true, providers: [], recent: [],
  });
  let stop: (() => void) | undefined;
  try {
    render([], client);
    await act(async () => { stop = startAutomationSync(client); });
    expect(read.mock.calls).toEqual([[{ action: "read" }]]);
    expect(useAutomationStore.getState().providerRevision).toBe(4);
    expect(host!.querySelector(".automation-global-toggle")?.getAttribute("aria-label")).toBe(t("automation.provider.resume"));
  } finally {
    stop?.();
    client.dispose();
  }
});

// 실제 브라우저는 초점을 가진 버튼이 disabled가 되면 초점을 문서로 옮긴다(automation-global-toggle-focus.spec.ts).
it("응답을 기다리는 동안에도 전체 정지 버튼은 disabled가 아니어서 초점을 지키고, 그동안의 누름과 길게 누른 Enter는 요청을 더 보내지 않는다", async () => {
  let report = { revision: 1, paused: false, providers: [], recent: [] };
  let release = () => {};
  const automationProviders = vi.fn(async (request: AutomationProviderRequest) => {
    if (request.action === "read") return structuredClone(report);
    await new Promise<void>(resolve => { release = resolve; });
    report = { ...report, revision: report.revision + 1, paused: request.action === "pause" };
    return structuredClone(report);
  });
  const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });
  render([rule()], { automationProviders });
  await settle();
  automationProviders.mockClear();
  const toggle = host!.querySelector<HTMLButtonElement>(".automation-global-toggle")!;
  const state = () => [toggle.disabled, toggle.getAttribute("aria-disabled"), toggle.getAttribute("aria-busy"), document.activeElement === toggle];
  toggle.focus();
  expect(state()).toEqual([false, "false", "false", true]);

  toggle.click();
  await settle();
  expect(state()).toEqual([false, "true", "true", true]);
  toggle.click();
  await settle();
  expect(automationProviders.mock.calls.map(([request]) => request.action)).toEqual(["read", "pause"]);

  release();
  await settle();
  expect(state()).toEqual([false, "false", "false", true]);
  expect(toggle.getAttribute("aria-label")).toBe(t("automation.provider.resume"));

  // 길게 누른 Enter의 반복 keydown은 클릭으로 이어지지 않게 막고, 새로 누른 Enter와 다른 키는 그대로 둔다.
  const stopped = (key: string, repeat: boolean) => {
    const event = new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true });
    act(() => { toggle.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  expect([stopped("Enter", true), stopped("Enter", false), stopped("Tab", true)]).toEqual([true, false, false]);
});

it("데몬에 저장된 전체 일시정지를 초기 표시에 반영하고 첫 클릭에서 재개한다", async () => {
  let report = { revision: 4, paused: true, providers: [], recent: [] };
  const automationProviders = vi.fn(async (request: AutomationProviderRequest) => {
    if (request.action !== "read") {
      expect(request.revision).toBe(report.revision);
      report = { ...report, revision: report.revision + 1, paused: request.action === "pause" };
    }
    return structuredClone(report);
  });
  render([rule()], { automationProviders });
  await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });
  const toggle = host!.querySelector<HTMLButtonElement>(".automation-global-toggle")!;
  expect(toggle.getAttribute("aria-label")).toBe(t("automation.provider.resume"));
  expect(host!.querySelector(".automation-global-badge")?.textContent).toBe(t("automation.provider.paused"));

  await act(async () => {
    toggle.click();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
  expect(automationProviders.mock.calls.map(([request]) => request.action)).toEqual(["read", "read", "resume"]);
  expect(useAutomationStore.getState().providerPaused).toBe(false);
});

it.each([false, true])("전체 실행 상태가 이미 바뀌었으면 버튼과 반대되는 요청을 보내지 않는다 (기존 일시정지 %s)", async paused => {
  let report = { revision: 1, paused, providers: [], recent: [] };
  const automationProviders = vi.fn(async (_request: AutomationProviderRequest) => structuredClone(report));
  render([rule()], { automationProviders });
  await act(async () => { await Promise.resolve(); });
  const toggle = host!.querySelector<HTMLButtonElement>(".automation-global-toggle")!;
  expect(toggle.getAttribute("aria-label")).toBe(t(paused ? "automation.provider.resume" : "automation.provider.pause"));
  expect(toggle.title).toContain(t(paused ? "automation.provider.resumeHint" : "automation.provider.hint"));

  // 다른 창에서 같은 조작을 먼저 완료했지만 상단 버튼에는 아직 반영되지 않았다.
  report = { ...report, revision: 2, paused: !paused };
  automationProviders.mockClear();
  await act(async () => { toggle.click(); });
  expect(automationProviders.mock.calls.map(([request]) => request.action)).toEqual(["read"]);
  expect(toggle.getAttribute("aria-label")).toBe(t(paused ? "automation.provider.pause" : "automation.provider.resume"));
  expect(toggle.disabled).toBe(false);
  expect(useAutomationStore.getState().providerRevision).toBe(2);
});

it("provider_conflict 거절이면 충돌 문구만 토스트로 알리고 일반 실패 문구는 띄우지 않는다", async () => {
  const report = { revision: 1, paused: false, providers: [], recent: [] };
  const automationProviders = vi.fn(async (request: AutomationProviderRequest) => {
    if (request.action === "read") return structuredClone(report);
    throw new RpcClientError("REQUEST_CONFLICT", "refresh provider status", false, { reason_code: "provider_conflict" });
  });
  render([rule()], { automationProviders });
  await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });
  const toggle = host!.querySelector<HTMLButtonElement>(".automation-global-toggle")!;

  await act(async () => {
    toggle.click();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });

  expect(automationProviders.mock.calls.map(([request]) => request.action)).toEqual(["read", "read", "pause"]);
  const toast = useWorkbenchStore.getState().toast;
  expect(toast).toBe(t("automation.provider.conflict"));
  expect(toast).not.toContain(t("automation.provider.error"));
  useWorkbenchStore.setState({ toast: null });
});
it("사용량 한도 재시도는 상세 오류가 없어도 상단에서 가장 이른 예약을 안내하고 작성이 시작되면 갱신한다", () => {
  const first = Date.now() + 60_000;
  const second = first + 120_000;
  const current: AutomationRule = {
    ...rule(),
    spec: { ...rule().spec, writer: { goal: "g" } },
    targets: [
      { session_id: "a", phase: "paused", fires: 0, reason_code: "ai-quota", next_fire_at_ms: second },
      { session_id: "b", phase: "held", fires: 0, reason_code: "cli-quota", next_fire_at_ms: first },
    ],
  };
  const open = render([current]);
  const description = () => document.getElementById(open.getAttribute("aria-describedby")!)!.textContent;
  const retry = (at: number) => `약 ${new Date(at).toLocaleTimeString("ko")}에 다시 시도`;
  expect(open.title).toContain(retry(first));
  expect(description()).toContain(retry(first));
  expect(description()).not.toContain("AI 오류");
  act(() => useAutomationStore.setState({ rules: [{ ...current, targets: [
    current.targets[0], { ...current.targets[1], in_flight: true },
  ] }] }));
  expect(description()).toContain(retry(second));
  expect(open.title).not.toContain(retry(first));
  act(() => useAutomationStore.setState({ rules: [rule()] }));
  expect(description()).not.toContain("다시 시도");
});

it("AI 실패가 있으면 설명에 원인을 우리말로 싣는다 — 모르는 원인은 실패 수만 알린다", () => {
  const failed = (detail: string): AutomationRule => ({
    ...rule(),
    spec: { ...rule().spec, writer: { goal: "g" } },
    targets: [{ session_id: "s1", phase: "watching", fires: 0, reason_code: "ai-error", detail }],
  });
  const open = render([failed("provider circuit open")]);
  const description = () => document.getElementById(open.getAttribute("aria-describedby")!)?.textContent ?? "";
  expect(description()).toContain("AI 오류 1건");
  expect(description()).toContain("AI 공급자 오류가 거듭돼 잠시 쉬고 있습니다");
  expect(open.title).toContain("AI 공급자 오류가 거듭돼 잠시 쉬고 있습니다");
  act(() => useI18nStore.setState({ language: "en" }));
  expect(description()).toContain("The AI provider kept failing");
  act(() => useI18nStore.setState({ language: "ko" }));

  // 알 수 없는 문구는 번역하지 않고 실패 수만 알린다.
  act(() => useAutomationStore.setState({ rules: [failed("policy refused")] }));
  expect(description()).toContain("AI 오류 1건");
  expect(description()).not.toContain("policy refused");

  const mixed = failed("policy refused");
  mixed.targets = [...mixed.targets, { ...failed("provider circuit open").targets[0], session_id: "s2" }];
  act(() => useAutomationStore.setState({ rules: [mixed] }));
  expect(description()).toContain("AI 오류 2건");
  expect(description()).toContain("AI 공급자 오류가 거듭돼 잠시 쉬고 있습니다");

  // AI가 사용자를 기다리자고 한 이유는 사용자가 할 일이라 pane 배지처럼 상단 바에도 싣는다.
  act(() => useAutomationStore.setState({ rules: [failed("the AI asked to wait for the user (approve the DB migration) — asking again later")] }));
  expect(description()).toContain("AI가 사용자 응답을 기다리자고 답했습니다 (approve the DB migration)");
  expect(open.title).toContain("approve the DB migration");
});

it("FULL ACCESS가 답을 버리고 기다리면 상단에 알리고 늘어난 재시도 시각으로 갱신한다", () => {
  const first = Date.now() + 30_000;
  const second = first + 60_000;
  const waiting = (at: number, over: Partial<AutomationRule["targets"][number]> = {}): AutomationRule => ({
    ...rule(),
    spec: { ...rule().spec, writer: { goal: "g" } },
    targets: [{ session_id: "s1", phase: "watching", fires: 0, reason_code: "reply-dropped", next_fire_at_ms: at, ...over }],
  });
  const open = render([waiting(first)]);
  const description = () => document.getElementById(open.getAttribute("aria-describedby")!)?.textContent ?? "";
  const badge = () => host!.querySelector(".automation-global-badge")?.textContent ?? "";
  const retry = (at: number) => `약 ${new Date(at).toLocaleTimeString("ko")}에 다시 시도`;
  expect(description()).toContain("버린 AI 답 1건 — 다시 묻기 전 대기");
  expect(description()).toContain(retry(first));
  expect(description()).not.toContain("AI 오류");
  expect(badge()).toContain("답 버림 1");
  // 또 버려 backoff가 늘면 새 시각으로 바뀐다.
  act(() => useAutomationStore.setState({ rules: [waiting(second)] }));
  expect(description()).toContain(retry(second));
  expect(open.title).not.toContain(retry(first));
  // 다시 묻기 시작하면 대기 안내를 거둔다.
  act(() => useAutomationStore.setState({ rules: [waiting(second, { in_flight: true })] }));
  expect(description()).not.toContain("버린 AI 답");
  expect(description()).not.toContain("다시 시도");
  expect(badge()).not.toContain("답 버림");
});

it("상태가 그대로여도 재시도까지 남은 시간이 매초 줄고, 시각이 지나면 안내와 타이머를 거둔다", () => {
  vi.useFakeTimers({ now: new Date("2026-12-21T03:00:00Z") });
  try {
    const open = render([{
      ...rule(),
      spec: { ...rule().spec, writer: { goal: "g" } },
      targets: [{ session_id: "s1", phase: "watching", fires: 0, reason_code: "reply-dropped", next_fire_at_ms: Date.now() + 3_000 }],
    }]);
    const description = () => document.getElementById(open.getAttribute("aria-describedby")!)?.textContent ?? "";
    const badge = () => host!.querySelector(".automation-global-badge")?.textContent ?? "";
    expect(description()).toContain("(3초 남음)");
    expect(open.title).toContain("(3초 남음)");
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(description()).toContain("(2초 남음)");
    expect(open.title).toContain("(2초 남음)");
    // 알림 영역인 배지 글자에는 매초 바뀌는 시간을 넣지 않는다.
    expect(badge()).not.toContain("남음");
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(description()).not.toContain("다시 시도");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
