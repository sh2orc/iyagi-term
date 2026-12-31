import { ControllerContext } from "../../app/controllerContext";
import { modalControls } from "../../app/dialogFocus";
import type { AutomationFieldChoice } from "../../generated/AutomationFieldChoice";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { SessionController } from "../terminal/sessionController";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { AutomationBadge } from "./AutomationBadge";
import { AutomationButton } from "./AutomationButton";
import { submitReview, useAutomationStore } from "./automationStore";
import { wireBytes } from "./fieldReport";

let root: Root | null = null;
let host: HTMLElement | null = null;

function fieldReport(text: string) {
  // 데몬과 같은 전송 크기(JSON 인코딩)여야 reportError가 응답을 모순으로 보지 않는다.
  const rows = text.split("\n").map(line => ({
    bytes: wireBytes(line), issue: null, confidence: 50, accepted: 0, misses: 0,
  }));
  return { rows, text, bytes: wireBytes(text), limit: 4000, submit: true, issue: null, confirmation: false };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  useAutomationStore.setState({ rules: [] });
  vi.unstubAllGlobals();
});

it("직접 보낼 초안이 있는 터미널만 경고하고 확인 뒤 정상 배지로 돌아간다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  const rule: AutomationRule = {
    rule_id: "rule-1", status: "active", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
    spec: { name: "driver", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "continue", submit: true, stop_phrase: null, max_fires: null, pause_on_user_input: true },
    targets: [
      { session_id: "s-1", phase: "paused", fires: 1, reason_code: "cli-draft" },
      { session_id: "s-2", phase: "watching", fires: 0 },
    ],
  };
  useAutomationStore.setState({ rules: [rule] });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<>
    <AutomationButton />
    <AutomationBadge leafId="leaf-1" sessionId="s-1" />
    <AutomationBadge leafId="leaf-2" sessionId="s-2" />
  </>));

  const [draft, watching] = host.querySelectorAll<HTMLButtonElement>(".pane-automation");
  expect(draft.classList.contains("held")).toBe(true);
  expect(draft.title).toContain(t("automation.reason.cli-draft"));
  expect(draft.getAttribute("aria-label")).toContain(t("automation.reason.cli-draft"));
  expect(watching.classList.contains("held")).toBe(false);
  expect(host.querySelector(".automation-button.attention")).not.toBeNull();
  act(() => draft.click());
  expect(useWorkbenchStore.getState()).toMatchObject({ page: "automation", automationLeafId: "leaf-1" });

  act(() => useAutomationStore.setState({ rules: [{ ...rule, targets: [
    { session_id: "s-1", phase: "watching", fires: 1 }, rule.targets[1],
  ] }] }));
  expect(draft.classList.contains("held")).toBe(false);
  expect(host.querySelector(".automation-button.attention")).toBeNull();
});

it("AI 작성·검토·초안 상태를 현재 터미널에만 알리고 전환 범위를 제한한다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  const rule: AutomationRuleSnapshot = {
    rule_id: "writer", rule_revision: "0", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: { name: "build", target: { kind: "sessions", session_ids: ["s-1"] },
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "verify" },
      submit: true, pause_on_user_input: true },
    targets: [{ session_id: "s-1", phase: "watching", fires: 0, in_flight: true, reason_code: "ai-writing" }],
  };
  const controller = { hostManager: { local: {} } } as SessionController;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(
    <ControllerContext.Provider value={controller}>
      <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      <AutomationBadge leafId="leaf-2" sessionId="s-2" />
    </ControllerContext.Provider>,
  ));
  const show = (snapshot: AutomationRuleSnapshot) =>
    act(() => useAutomationStore.setState({ rules: [snapshot] }));
  const review = () => host!.querySelector(".pane-review-only");
  const status = () => host!.querySelector('[role="status"]')?.textContent;
  show(rule);
  expect(host.querySelectorAll(".pane-automation")).toHaveLength(1);
  expect(status()).toContain("build · AI 작성 중 · 터미널 입력 후 Enter");
  const live = host.querySelector<HTMLElement>(".pane-detached-announcement[role=status]")!;
  expect(live.getAttribute("aria-live")).toBe("polite");
  expect(live.getAttribute("aria-atomic")).toBe("true");
  expect(review()).not.toBeNull();
  show({ ...rule, rule_revision: undefined });
  expect(review()).toBeNull();
  show({ ...rule, spec: { ...rule.spec, target: { kind: "all" }, submit: false } });
  expect(status()).not.toContain("Enter");
  expect(review()).toBeNull();
  const protectedSpec = { ...rule.spec, protected: true };
  show({ ...rule, spec: protectedSpec });
  expect(status()).toBe("build · 초안 작성 중");
  expect(review()).toBeNull();
  show({ ...rule, spec: { ...protectedSpec, full_access: true, submit: false } });
  expect(status()).toContain("build · AI 작성 중 · 터미널 입력 후 Enter");
  expect(review()).toBeNull();
  show({ ...rule, status: "paused", targets: [{ ...rule.targets[0], reason_code: "ai-review-writing" }] });
  expect(host.querySelector(".pane-detached-announcement[role=status]")).toBe(live);
  expect(status()).toBe("build · 초안 작성 중");
  expect(review()).toBeNull();
  show({ ...rule, status: "paused", targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: "cli-draft" }] });
  expect(status()).toBe("build · 초안 준비됨");
  expect(host.querySelector(".pane-automation.held")).not.toBeNull();
  show({ ...rule, status: "ended" });
  expect(host.querySelector(".pane-automation")).toBeNull();
});

it.each([
  "ai-empty-reply", "ai-error", "ai-rate-limited", "ai-not-configured", "write-failed", "input-blocked", "cli-not-reading",
  "ai-cancelled", "ai-input-cancelled", "ai-turn-cancelled", "ai-focus-changed",
  "ai-input-changed", "ai-owner-changed", "ai-shell-changed",
] as const)(
  "터미널의 AI 작성 실패·취소 시 배지에 키보드 초점과 대상별 안내를 유지한다 (%s)", reason => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    useI18nStore.setState({ language: "ko" });
    const writing = { session_id: "s-1", phase: "watching" as const, fires: 0, in_flight: true, reason_code: "ai-writing" };
    const rule: AutomationRuleSnapshot = {
      rule_id: "writer", rule_revision: "1", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "build", target: { kind: "sessions", session_ids: ["s-1"] },
        trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "private goal" },
        submit: true, pause_on_user_input: true },
      targets: [writing],
    };
    const show = (next: AutomationRuleSnapshot) => act(() => useAutomationStore.setState({ rules: [next] }));
    useAutomationStore.setState({ rules: [rule], error: null });
    const controller = { hostManager: { local: {} } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(<ControllerContext.Provider value={controller}>
      <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      <AutomationBadge leafId="leaf-2" sessionId="s-2" />
    </ControllerContext.Provider>));
    const badge = host.querySelector<HTMLButtonElement>(".pane-automation")!;
    const shortcut = host.querySelector<HTMLButtonElement>(".pane-review-only")!;
    const live = host.querySelector('[role="status"][aria-live="polite"][aria-atomic="true"]')!;
    expect(live.textContent).toContain("AI 작성 중");
    const stopped = reason === "ai-cancelled";
    // 작성이 취소된 채 멈춰 사람의 재개·취소를 기다리는 사유다(데몬은 스스로 다시 시도하지 않는다).
    const interrupted = reason === "ai-input-cancelled" || reason === "ai-turn-cancelled" || reason === "ai-focus-changed"
      || reason === "ai-input-changed" || reason === "ai-owner-changed" || reason === "ai-shell-changed";
    (stopped ? badge : shortcut).focus();
    if (stopped) {
      show({ ...rule, status: "paused" });
      expect(live.textContent).toBe(`build · ${t("automation.target.cancelling")}`);
      expect(document.activeElement).toBe(badge);
    }
    const result: AutomationRuleSnapshot = {
      ...rule, status: stopped ? "paused" : "active",
      targets: [{ ...writing, phase: interrupted ? "paused" : "watching", in_flight: false, reason_code: reason }],
    };
    show(result);
    const message = t(stopped ? "automation.target.cancelled" : `automation.reason.${reason}`);
    expect(live.isConnected).toBe(true);
    expect(live.textContent).toContain(message);
    expect(live.textContent).not.toMatch(/private goal|입력 후 Enter/);
    expect(badge.getAttribute("aria-label")).toContain(message);
    expect(badge.getAttribute("aria-label")).toContain(stopped || interrupted ? "취소됨" : "자동 입력 오류");
    expect(host.querySelectorAll(".pane-automation")).toHaveLength(1);
    expect(shortcut.isConnected).toBe(false);
    expect(document.activeElement).toBe(badge);

    const text = live.firstChild;
    show(structuredClone(result));
    expect(live.firstChild).toBe(text);
    show(rule);
    expect(live.textContent).toContain("AI 작성 중");
    expect(live.textContent).not.toContain(message);
    expect(document.activeElement).toBe(badge);

    const outside = document.body.appendChild(document.createElement("input"));
    onTestFinished(() => outside.remove());
    outside.focus();
    show(result);
    expect(document.activeElement).toBe(outside);
  },
);

it("승인 대기 중인 AI 입력과 데몬이 설명한 실패를 화면을 열지 않고 알린다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  const base: AutomationRule = {
    rule_id: "rule-1", status: "paused", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
    spec: { name: "driver", target: { kind: "sessions", session_ids: ["s-1"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true, writer: { goal: "verify" } },
    targets: [],
  };
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<AutomationBadge leafId="leaf-1" sessionId="s-1" />));
  const show = (rule: AutomationRule) => act(() => useAutomationStore.setState({ rules: [rule] }));
  const badge = () => host!.querySelector<HTMLButtonElement>(".pane-automation")!;
  const status = () => host!.querySelector('[role="status"]')?.textContent;

  // 멈춘 규칙이어도 사람에게 남은 검토는 터미널에서 바로 보인다 — 무엇이 실행을 기다리는지까지.
  show({ ...base, targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: "ai-approval",
    review_status: "pending", pending_text: "rm -rf build\nmake", draft_stale: true }] });
  expect(badge().textContent).toContain("검토 대기");
  expect(badge().classList.contains("held")).toBe(true);
  expect(badge().title).toContain(t("automation.reason.ai-approval"));
  expect(badge().title).toContain("rm -rf build ⏎…");
  expect(badge().title).toContain(t("automation.review.stale"));
  expect(status()).toBe("검토 대기");

  // 데몬이 풀어 쓴 실패 설명은 툴팁에만 묻히지 않고 배지에 실린다.
  show({ ...base, status: "active", targets: [{ session_id: "s-1", phase: "paused", fires: 0,
    reason_code: "ai-policy-blocked", detail: "policy refused" }] });
  expect(badge().textContent).toContain("자동 입력 오류");
  expect(badge().classList.contains("held")).toBe(true);
  expect(badge().title).toContain(t("automation.reason.ai-policy-blocked"));
  expect(badge().title).toContain("policy refused");

  // 일부만 입력된 입력은 복구 대상으로 보인다.
  show({ ...base, status: "active", targets: [{ session_id: "s-1", phase: "paused", fires: 1,
    reason_code: "left-unsent", review_status: "partial", pending_text: "make test" }] });
  expect(badge().textContent).toContain("일부만 입력됨");
  expect(badge().title).toContain("make test");

  // 기다리는 것도 실패도 없으면 평소 배지로 돌아가고, 알릴 것이 없으면 배지 자체가 없다.
  show({ ...base, status: "active", targets: [{ session_id: "s-1", phase: "watching", fires: 0 }] });
  expect(badge().textContent).toContain(t("automation.badge"));
  expect(badge().title).not.toContain("make test");
  expect(status()).toBe("");
  show({ ...base, targets: [] });
  expect(host.querySelector(".pane-automation")).toBeNull();
});

it("아는 AI 실패 원인은 배지 설명에 우리말로 실리고, 모르는 문구는 원문 그대로 남는다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  const rule: AutomationRule = {
    rule_id: "rule-1", status: "active", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
    spec: { name: "driver", target: { kind: "sessions", session_ids: ["s-1"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true, writer: { goal: "verify" } },
    targets: [],
  };
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<AutomationBadge leafId="leaf-1" sessionId="s-1" />));
  const show = (detail: string) => act(() => useAutomationStore.setState({ rules: [{ ...rule, targets: [
    { session_id: "s-1", phase: "watching", fires: 0, reason_code: "ai-error", detail },
  ] }] }));
  const badge = () => host!.querySelector<HTMLButtonElement>(".pane-automation")!;

  // 그날 밤 가장 잦았던 실패("provider circuit open") — 툴팁과 읽기 도구 이름 모두 데몬의 영어 대신 우리말이다.
  show("provider circuit open");
  expect(badge().title).toContain("AI 공급자 오류가 거듭돼 잠시 쉬고 있습니다");
  expect(badge().title).not.toContain("provider circuit open");
  expect(badge().getAttribute("aria-label")).toContain("AI 공급자 오류가 거듭돼 잠시 쉬고 있습니다");
  act(() => useI18nStore.setState({ language: "en" }));
  expect(badge().title).toContain("The AI provider kept failing");
  expect(badge().title).not.toContain("provider circuit open");
  act(() => useI18nStore.setState({ language: "ko" }));

  // 모르는 문구는 가려 두지 않고 원문 그대로 — 새 문구가 생겨도 이유를 알 수 있다.
  show("policy refused");
  expect(badge().title).toContain("policy refused");
});

/** 요청 한 번이 끝날 때까지(목록 갱신까지) 기다린다. */
async function click(element: HTMLElement) {
  await act(async () => { element.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
}

function edit(input: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("pane에서 대기 원문을 확인하고 고쳐 적용한 뒤 승인한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  // jsdom에는 showModal이 없어 열기·닫기만 흉내 낸다.
  const proto = Object.getPrototypeOf(document.createElement("dialog")) as HTMLDialogElement;
  const show = proto.showModal;
  const close = proto.close;
  proto.showModal = function (this: HTMLDialogElement) { this.setAttribute("open", ""); };
  proto.close = function (this: HTMLDialogElement) { this.removeAttribute("open"); };
  try {
    let current: AutomationRuleSnapshot = {
      rule_id: "rule-1", rule_revision: "v1", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "driver", target: { kind: "sessions", session_ids: ["s-1"] },
        trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "verify" }, submit: true, pause_on_user_input: true },
      targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: "ai-approval", review_status: "pending",
        review_id: "review-1", pending_text: "make", pending_submit: true }],
    };
    const fields = vi.fn(async (request: { action: string; choices: AutomationFieldChoice[] }) => {
      const text = request.action === "undo" ? "make"
        : request.choices.map(choice => choice.kind === "edit" ? choice.text : "make").join("\n");
      // 적용하면 데몬이 검토 ID를 교체한다.
      if (request.action === "apply") {
        current = { ...current, targets: [{ ...current.targets[0], review_id: "review-2", pending_text: text, fields_applied: true }] };
      } else if (request.action === "undo") {
        current = { ...current, targets: [{ ...current.targets[0], review_id: "review-3", pending_text: text, fields_applied: false }] };
      }
      return fieldReport(text);
    });
    const update = vi.fn(async () => {
      current = { ...current, targets: [{ ...current.targets[0], phase: "watching", reason_code: "approved", review_status: "approved" }] };
      return current;
    });
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: update,
      automationFields: fields,
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    const button = (label: string) =>
      [...host!.querySelectorAll<HTMLButtonElement>("dialog button")].find(item => item.textContent === label)!;
    const status = () => host!.querySelector("dialog [role=status]")!.textContent ?? "";

    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    // 대기 원문이 그대로 보인다.
    expect(host.querySelector("dialog pre")!.textContent).toBe("make");
    expect(host.querySelector<HTMLTextAreaElement>("dialog textarea")!.value).toBe("make");
    expect(button("승인").disabled).toBe(false);

    // 고친 내용은 적용하기 전까지 승인할 수 없다 — 화면에 없는 원문이 전송되면 안 된다.
    edit(host.querySelector<HTMLTextAreaElement>("dialog textarea")!, "make test");
    expect(button("승인").disabled).toBe(true);
    expect(status()).toContain("수정 내용이 아직 적용되지 않았습니다");
    expect(button("수정 적용").disabled).toBe(true);

    await click(button("검증"));
    expect(fields).toHaveBeenNthCalledWith(1, expect.objectContaining({
      action: "preview", rule_id: "rule-1", session_id: "s-1", review_id: "review-1", submit: true,
      choices: [{ kind: "edit", text: "make test" }],
    }));
    expect(status()).toContain("검증을 통과했습니다");
    expect(button("수정 적용").disabled).toBe(false);

    await click(button("수정 적용"));
    expect(fields).toHaveBeenNthCalledWith(2, expect.objectContaining({ action: "apply", review_id: "review-1" }));
    // 적용 뒤에는 교체된 검토본(고친 원문)을 다시 보여 준다.
    expect(host.querySelector("dialog pre")!.textContent).toBe("make test");
    expect(status()).toContain("수정이 적용된 원문");
    expect(button("승인").disabled).toBe(false);
    expect(host.querySelector<HTMLTextAreaElement>("dialog textarea")!.readOnly).toBe(true);
    expect([...host.querySelectorAll("dialog button")].some(item => item.textContent === "검증")).toBe(false);

    await click(button("수정 적용 되돌리기"));
    expect(fields).toHaveBeenNthCalledWith(3, {
      action: "undo", rule_id: "rule-1", session_id: "s-1", review_id: "review-2", choices: [], submit: false,
    });
    expect(host.querySelector("dialog pre")!.textContent).toBe("make");
    expect(host.querySelector<HTMLTextAreaElement>("dialog textarea")!.readOnly).toBe(false);
    edit(host.querySelector<HTMLTextAreaElement>("dialog textarea")!, "make test");
    await click(button("검증"));
    await click(button("수정 적용"));
    expect(fields).toHaveBeenNthCalledWith(5, expect.objectContaining({ action: "apply", review_id: "review-3" }));

    await click(button("승인"));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      action: "approve", rule_id: "rule-1", session_id: "s-1", review_id: "review-2",
    }));
    expect(host.querySelector("dialog")).toBeNull();
    expect(useWorkbenchStore.getState().toast).toContain("승인");
  } finally {
    proto.showModal = show;
    proto.close = close;
  }
});

it("초안만 받기 요청이 거절된 것과 전환을 확인하지 못한 것을 나눠 알린다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  const rule: AutomationRuleSnapshot = {
    rule_id: "writer", rule_revision: "0", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: { name: "build", target: { kind: "sessions", session_ids: ["s-1"] },
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "verify" },
      submit: true, pause_on_user_input: true },
    targets: [{ session_id: "s-1", phase: "watching", fires: 0, in_flight: true, reason_code: "ai-writing" }],
  };
  useAutomationStore.setState({ rules: [rule], error: null });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  const update = vi.fn();
  const client = {
    automationList: async () => ({ rules: [rule], history: [] }),
    automationUpdate: update,
  } as unknown as DaemonClient;
  const controller = { hostManager: { local: client } } as SessionController;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(
    <ControllerContext.Provider value={controller}>
      <AutomationBadge leafId="leaf-1" sessionId="s-1" />
    </ControllerContext.Provider>,
  ));
  const review = () => host!.querySelector<HTMLButtonElement>(".pane-review-only")!;
  const toast = () => useWorkbenchStore.getState().toast ?? "";
  const again = async (failure: unknown) => {
    useWorkbenchStore.setState({ toast: null });
    update.mockRejectedValueOnce(failure);
    await click(review());
  };

  // 버전 충돌 — 데몬이 거절했다.
  const live = host.querySelector('[role="status"][aria-live="polite"][aria-atomic="true"]')!;
  const writing = live.textContent;
  let refuse!: (error: Error) => void;
  update.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
  review().focus();
  await click(review());
  expect(review().disabled).toBe(true);
  expect(review().textContent).toBe("전환 중");
  expect(host.querySelector('[role="status"][aria-live="polite"][aria-atomic="true"]')).toBe(live);
  expect(live.textContent).toBe(`${writing} · 초안만 받기 · 전환 중`);
  expect(review().getAttribute("aria-label")).toBe("초안만 받기 · build · 전환 중");
  await act(async () => {
    refuse(new RpcClientError("REVISION_CONFLICT", "automation rule changed", false, { reason_code: "automation_rule_changed" }));
  });
  expect(live.isConnected).toBe(true);
  expect(live.textContent).toBe(writing);
  expect(review().disabled).toBe(false);
  expect(review().getAttribute("aria-label")).not.toContain("전환 중");
  expect(toast()).toContain("규칙이 그 사이 바뀌어 초안 전환 요청이 거절됐습니다");
  expect(toast()).not.toContain("확인하지 못했습니다");

  // 처리 중 — 데몬이 거절했다.
  await again(new RpcClientError("BUSY", "busy", true));
  expect(toast()).toContain("다른 요청이 처리 중이라");

  // 그 밖의 거절 — 사유를 함께 보여 준다.
  await again(new RpcClientError("INVALID_STATE", "not writing", false, { reason_code: "automation_not_writing" }));
  expect(toast()).toContain("초안 전환 요청이 거절됐습니다");
  expect(toast()).toContain("automation_not_writing");

  // 답을 받지 못했다 — 적용됐을 수도 있으니 거절이라고 하지 않는다.
  await again(new Error("socket closed"));
  expect(toast()).toContain("닿았는지 확인하지 못했습니다");
  expect(toast()).not.toContain("거절");

  for (const failure of [
    new RpcClientError("BUSY", "rpc timed out", true, { reason_code: "rpc_deadline" }),
    new RpcClientError("BUSY", "rpc timed out", true),
    new RpcClientError("PROTOCOL_MISMATCH", "connection changed", true),
    new RpcClientError("OUTCOME_UNKNOWN", "lost reply", false),
    new RpcClientError("INPUT_OUTCOME_UNKNOWN", "partial write", false),
  ]) {
    await again(failure);
    expect(toast()).toContain("닿았는지 확인하지 못했습니다");
    expect(toast()).not.toContain("거절");
  }

  // 응답은 받았지만 전환이 확인되지 않았다.
  useWorkbenchStore.setState({ toast: null });
  update.mockResolvedValueOnce(rule);
  await click(review());
  expect(toast()).toContain("초안 전환을 확인하지 못했습니다");
});

/** jsdom·happy-dom에는 showModal이 없어 열기·닫기만 흉내 낸다. */
function stubDialog() {
  const proto = Object.getPrototypeOf(document.createElement("dialog")) as HTMLDialogElement;
  const show = proto.showModal;
  const close = proto.close;
  proto.showModal = function (this: HTMLDialogElement) { this.setAttribute("open", ""); };
  proto.close = function (this: HTMLDialogElement) { this.removeAttribute("open"); };
  return () => { proto.showModal = show; proto.close = close; };
}

/** 키보드 조작을 실제 이벤트처럼 흘려보낸다. */
async function press(element: Element, key: string) {
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

/** 대기 원문 하나가 승인을 기다리는 규칙. */
function pendingReview(): AutomationRuleSnapshot {
  return {
    rule_id: "rule-1", rule_revision: "v1", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: { name: "driver", target: { kind: "sessions", session_ids: ["s-1"] },
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "verify" }, submit: true, pause_on_user_input: true },
    targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: "ai-approval", review_status: "pending",
      review_id: "review-1", pending_text: "make", pending_submit: true }],
  };
}

/** 이전 시험이 남긴 요청 잠금·오류 상태를 비운다. */
function resetAutomation() {
  useAutomationStore.setState({
    rules: [], reviewRequests: [], fieldMutations: [], regenerations: [], error: null, reviewSyncRequired: false,
  });
}

async function openEditableReview(rule = pendingReview()) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  onTestFinished(stubDialog());
  let current = rule;
  const fields = vi.fn(async ({ choices }: { choices: AutomationFieldChoice[] }) => {
    const source = current.targets[0].pending_text!.split("\n");
    const text = choices.map((choice, i) => choice.kind === "edit" ? choice.text : source[i]).join("\n");
    return fieldReport(text);
  });
  const update = vi.fn();
  const client = {
    automationList: async () => ({ rules: [current], history: [] }),
    automationFields: fields, automationUpdate: update,
  } as unknown as DaemonClient;
  const refresh = () => act(async () => { await useAutomationStore.getState().refresh(client); });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await refresh();
  act(() => root!.render(
    <ControllerContext.Provider value={{ hostManager: { local: client } } as SessionController}>
      <AutomationBadge leafId="leaf-1" sessionId="s-1" />
    </ControllerContext.Provider>,
  ));
  const button = (label: string) =>
    [...host!.querySelectorAll<HTMLButtonElement>("dialog button")].find(item => item.textContent === label)!;
  const input = () => host!.querySelector<HTMLTextAreaElement>("dialog textarea")!;
  await click(host.querySelector<HTMLButtonElement>(".pane-review-open")!);
  const replace = async (reviewId: string, text: string, risk = false) => {
    current = { ...rule, targets: [{
      ...rule.targets[0], review_id: reviewId, pending_text: text, risk_confirmation_required: risk,
    }] };
    await refresh();
  };
  return { fields, update, button, input, replace, client };
}

it.each([
  [undefined, true, true],
  [undefined, false, false],
  [false, true, false],
] as const)("검토본 Enter 설정 %s와 규칙 설정 %s에 맞게 승인 동작을 표시한다", async (pending, configured, enter) => {
  const rule = pendingReview();
  rule.spec.submit = configured;
  rule.targets[0].pending_submit = pending;
  const { button, update } = await openEditableReview(rule);
  expect(host!.querySelector("dialog")?.textContent).toContain(enter
    ? "승인하면 입력하고 Enter까지 보냅니다." : "승인하면 입력만 하고 Enter는 보내지 않습니다.");
  expect(button(enter ? "승인" : "승인(입력만)")).toBeDefined();
  expect(update).not.toHaveBeenCalled();
});

it("Escape로 닫고 같은 제안을 다시 열면 수동 수정만 복구하고 새 제안에는 넘기지 않는다", async () => {
  const { button, fields, input, replace, update } = await openEditableReview();
  const reopen = () => click(host!.querySelector<HTMLButtonElement>(".pane-review-open")!);
  edit(input(), "make test");
  await click(button("검증"));
  expect(button("수정 적용").disabled).toBe(false);
  await press(input(), "Escape");
  expect(host!.querySelector("dialog")).toBeNull();
  await reopen();
  expect(input().value).toBe("make test");
  expect(host!.querySelector("dialog pre")?.textContent).toBe("make");
  expect(button("수정 적용").disabled).toBe(true);
  expect(button("승인").disabled).toBe(true);
  expect(fields).toHaveBeenCalledTimes(1);
  await click(button("검증"));
  expect(button("수정 적용").disabled).toBe(false);
  await press(input(), "Escape");
  await replace("review-2", "make");
  await reopen();
  expect(input().value).toBe("make");
  expect(update).not.toHaveBeenCalled();
});

it("다시 연 제안에서 원문으로 되돌리거나 민감값으로 바꾸면 이전 수정본을 남기지 않는다", async () => {
  const { input, button, fields, update } = await openEditableReview();
  const reopen = () => click(host!.querySelector<HTMLButtonElement>(".pane-review-open")!);
  for (const value of ["make", "token=private-example"]) {
    edit(input(), "make test");
    await click(button("닫기"));
    await reopen();
    expect(input().value).toBe("make test");
    edit(input(), value);
    await press(input(), "Escape");
    await reopen();
    expect(input().value).toBe("make");
  }
  expect(fields).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it.each(["text", "submit", "confirmation"])("수정 적용 응답의 %s가 검증과 맞지 않으면 결과 미확인을 알리고 중복 전송 없이 닫는다", async field => {
  const { fields, button, input, update } = await openEditableReview();
  edit(input(), "make test");
  await click(button("검증"));
  const reply = fieldReport(field === "text" ? "make lint" : "make test");
  if (field === "submit") reply.submit = false;
  if (field === "confirmation") Reflect.set(reply, "confirmation", "false");
  fields.mockResolvedValueOnce(reply);
  await click(button("수정 적용"));
  const status = host!.querySelector("dialog [role=status]")!;
  expect(status.getAttribute("data-outcome")).toBe("unconfirmed");
  expect(status.textContent).toContain("처리 결과를 확인하지 못했습니다");
  expect(input().value).toBe("make test");
  expect(button("수정 적용").disabled).toBe(true);
  expect(button("닫기").closest("footer")?.getAttribute("aria-busy")).toBe("false");
  expect(button("닫기").disabled).toBe(false);
  await click(button("닫기"));
  expect(host!.querySelector("dialog")).toBeNull();
  expect(fields).toHaveBeenCalledTimes(2);
  expect(update).not.toHaveBeenCalled();
});

it.each(["누락", "잘못된 바이트 수"])("AI 검증 행 %s 시 편집값과 기존 줄을 유지하고 재검증 후에만 적용한다", async issue => {
  const rule = pendingReview();
  rule.targets[0].pending_text = "원문\n기존 값";
  const { fields, button, input, update } = await openEditableReview(rule);
  edit(input(), "직접 수정");
  const invalid = fieldReport("직접 수정\n기존 값");
  if (issue === "누락") invalid.rows.pop();
  else invalid.rows[1].bytes++;
  fields.mockResolvedValueOnce(invalid);
  await click(button("검증"));
  expect(button("수정 적용").disabled).toBe(true);
  expect(host!.querySelector("dialog [role=status]")?.textContent).toContain("응답을 이해하지 못해");
  expect([...host!.querySelectorAll<HTMLTextAreaElement>("dialog textarea")].map(row => row.value))
    .toEqual(["직접 수정", "기존 값"]);
  await click(button("검증"));
  expect(fields).toHaveBeenCalledTimes(2);
  expect(fields.mock.calls[0][0]).toMatchObject({
    action: "preview", choices: [{ kind: "edit", text: "직접 수정" }, { kind: "accept" }],
  });
  expect(fields.mock.calls[1]).toEqual(fields.mock.calls[0]);
  expect(host!.querySelector("dialog [role=status]")?.textContent).toContain("검증을 통과했습니다");
  expect(button("수정 적용").disabled).toBe(false);
  expect(update).not.toHaveBeenCalled();
});

it("보이지 않는 제안 줄은 빈칸을 차지하지 않고 다음 제안의 표시 가능한 내용만 채운다", async () => {
  const rule = pendingReview();
  rule.targets[0].pending_text = "원문\n\n끝";
  const { input, replace } = await openEditableReview(rule);
  const values = () => Array.from(host!.querySelectorAll<HTMLTextAreaElement>("dialog textarea"), field => field.value);
  edit(input(), "직접 수정");
  await replace("review-2", "새 원문\n \u200b\u2060 \n끝");
  expect(values()).toEqual(["직접 수정", "", "끝"]);
  await replace("review-3", "다음 원문\n  확인 👩‍💻\n끝");
  expect(values()).toEqual(["직접 수정", "  확인 👩‍💻", "끝"]);
});

it("AI 제안 조회 중 직접 고친 줄과 기존 값은 유지하고 손대지 않은 빈 줄만 채운다", async () => {
  const rule = pendingReview();
  rule.targets[0].pending_text = "원문\n\n기존 값\n지울 값";
  const { client, button, fields, update, replace } = await openEditableReview(rule);
  const inputs = () => [...host!.querySelectorAll<HTMLTextAreaElement>("dialog textarea")];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const next = pendingReview();
  Object.assign(next.targets[0], { review_id: "review-2", pending_text: "새 원문\n빈칸 제안\n다른 값\n복원하지 않음" });
  vi.spyOn(client, "automationList").mockImplementationOnce(async () => {
    await gate;
    return { rules: [next], history: [] };
  });
  const pending = useAutomationStore.getState().refresh(client);
  edit(inputs()[0], "직접 수정");
  edit(inputs()[3], "");
  await act(async () => { release(); await pending; });

  const expected = ["직접 수정", "빈칸 제안", "기존 값", ""];
  expect(inputs().map(field => field.value)).toEqual(expected);
  await replace("review-3", "다음 원문\n다음 제안\n다른 값\n마지막 줄");
  expect(inputs().map(field => field.value)).toEqual(expected);
  expect(button("승인").disabled).toBe(true);
  await click(button("취소"));
  expect(inputs().map(field => field.value)).toEqual(expected);
  expect(fields).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it.each(["새 제안 적용", "취소"])("AI 입력 검토에서 새 제안을 받으면 직접 고친 줄을 보존한다 · %s", async decision => {
  const { fields, update, button, input, replace } = await openEditableReview();
  edit(input(), "make test");
  await click(button("검증"));
  expect(button("수정 적용").disabled).toBe(false);

  await replace("review-2", "make check");
  expect(input().value).toBe("make test");
  expect(host!.querySelector("dialog pre")?.textContent).toBe("make check");
  expect(button("수정 적용").disabled).toBe(true);
  expect(button("승인").disabled).toBe(true);
  await press(host!.querySelector("dialog")!, "Enter");
  await click(button(decision));
  expect(fields).toHaveBeenCalledTimes(1);
  expect(update).not.toHaveBeenCalled();
  expect(button("새 제안 적용")).toBeUndefined();
  expect(button("수정 적용").disabled).toBe(true);
  expect(input().value).toBe(decision === "취소" ? "make test" : "make check");
  expect(button("승인").disabled).toBe(decision === "취소");
  if (decision === "취소") {
    await click(button("검증"));
    expect(fields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "preview", review_id: "review-2", choices: [{ kind: "edit", text: "make test" }],
    }));
    expect(button("수정 적용").disabled).toBe(false);
  }
});

it("검증 실패 뒤 새 제안을 다시 볼 때 교체 안내를 표시하고 취소하면 수동 입력으로 재시도한다", async () => {
  const { fields, update, button, input, replace } = await openEditableReview();
  edit(input(), "manual edit");
  await replace("review-2", "new proposal");
  await click(button("취소"));
  fields.mockRejectedValueOnce(new Error("offline"));
  await click(button("검증"));
  const status = () => host!.querySelector("dialog [role=status]")!.textContent;
  expect(status()).toContain("처리 결과를 확인하지 못했습니다");
  expect(input().value).toBe("manual edit");
  await click(button("새 제안 다시 보기"));
  expect(status()).toContain("처리 결과를 확인하지 못했습니다");
  expect(status()).toContain("적용하면 편집 중인 내용이 새 원문으로 바뀝니다");
  expect(input().value).toBe("manual edit");
  await click(button("취소"));
  await click(button("검증"));
  expect(status()).toContain("검증을 통과했습니다");
  expect(fields).toHaveBeenCalledTimes(2);
  expect(fields).toHaveBeenLastCalledWith(expect.objectContaining({
    action: "preview", review_id: "review-2", choices: [{ kind: "edit", text: "manual edit" }],
  }));
  expect(button("수정 적용").disabled).toBe(false);
  await click(button("새 제안 다시 보기"));
  await click(button("새 제안 적용"));
  expect(input().value).toBe("new proposal");
  expect(button("수정 적용").disabled).toBe(true);
  expect(update).not.toHaveBeenCalled();
});

it("줄 수가 같은 새 제안도 취소 후 다시 적용할 수 있고 이전 수정의 검증은 남지 않는다", async () => {
  const { fields, update, button, input, replace } = await openEditableReview();
  edit(input(), "make test");
  await replace("review-2", "make check");
  await click(button("취소"));
  edit(input(), "make test-all");
  await click(button("검증"));
  expect(button("수정 적용").disabled).toBe(false);
  expect(button("새 제안 다시 보기")).toBeDefined();
  await click(button("새 제안 다시 보기"));
  expect(input().value).toBe("make test-all");
  expect(button("승인").disabled).toBe(true);
  await click(button("새 제안 적용"));
  expect(input().value).toBe("make check");
  expect(button("수정 적용").disabled).toBe(true);
  expect(button("새 제안 다시 보기")).toBeUndefined();
  expect(fields).toHaveBeenCalledTimes(1);
  expect(update).not.toHaveBeenCalled();
});

it("AI 입력 검토에서 줄 수가 달라져도 직접 비운 줄을 남기고 재검토하면 최신 제안만 적용한다", async () => {
  const { fields, update, button, input, replace } = await openEditableReview();
  const lines = () => [...host!.querySelectorAll<HTMLTextAreaElement>("dialog textarea")].map(row => row.value);
  edit(input(), "");
  await replace("review-2", "make check");
  await replace("review-3", "make test\nmake build");
  expect(lines()).toEqual([""]);
  expect(host!.querySelector("dialog pre")?.textContent).toBe("make test\nmake build");
  await click(button("취소"));
  expect(lines()).toEqual([""]);
  expect(host!.querySelector("dialog [role=status]")?.textContent).toContain("줄 수가 달라");
  expect(button("검증").disabled).toBe(true);
  expect(button("승인").disabled).toBe(true);
  await click(button("새 제안 다시 보기"));
  await click(button("새 제안 적용"));
  expect(lines()).toEqual(["make test", "make build"]);
  expect(fields).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it("AI 입력 검토에서 원문만 보던 중에는 새 제안을 바로 표시하고 이전 위험 확인은 재사용하지 않는다", async () => {
  const { button, input, replace, update } = await openEditableReview();
  const risk = () => host!.querySelector<HTMLInputElement>('dialog input[type="checkbox"]')!;
  await replace("review-2", "make check", true);
  expect(input().value).toBe("make check");
  expect(button("새 제안 적용")).toBeUndefined();
  await click(risk());
  edit(input(), "make test");
  await replace("review-3", "make build", true);
  expect(risk().checked).toBe(false);
  await click(button("새 제안 적용"));
  expect(input().value).toBe("make build");
  expect(button("승인").disabled).toBe(true);
  await click(risk());
  expect(button("승인").disabled).toBe(false);
  expect(update).not.toHaveBeenCalled();
});

it("검토 창은 Enter로 승인하고 Esc로 닫는다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    let current = pendingReview();
    const update = vi.fn(async () => {
      current = { ...current, targets: [{ ...current.targets[0], phase: "watching", reason_code: "approved", review_status: "approved" }] };
      return current;
    });
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: update,
      automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    const open = () => act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const dialog = () => host!.querySelector("dialog");

    open();
    expect(dialog()).not.toBeNull();

    // Esc는 아무 요청 없이 창만 닫는다.
    await press(dialog()!, "Escape");
    expect(dialog()).toBeNull();
    expect(update).not.toHaveBeenCalled();

    // 편집칸의 Enter는 줄바꿈이므로 승인하지 않는다.
    open();
    await press(host!.querySelector("dialog textarea")!, "Enter");
    expect(update).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();

    // 창에서 누른 Enter는 승인이다 — 창이 닫혀도 결과는 pane 낭독 영역에 남는다.
    await press(dialog()!, "Enter");
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ action: "approve", review_id: "review-1" }));
    expect(dialog()).toBeNull();
    const outcome = host!.querySelector<HTMLElement>(".pane-review-outcome")!;
    expect(outcome.getAttribute("role")).toBe("status");
    expect(outcome.getAttribute("aria-live")).toBe("polite");
    expect(outcome.getAttribute("data-outcome")).toBe("approved");
    expect(outcome.textContent).toBe("AI 입력을 승인했습니다.");
  } finally {
    restore();
  }
});

it.each([
  { scenario: "Escape로 닫은 뒤 승인 안내를 다시 띄우지 않는다", dismiss: true, reopen: false },
  { scenario: "Escape로 닫고 다시 연 검토 창에 영향을 주지 않는다", dismiss: true, reopen: true },
  { scenario: "승인으로 자동으로 닫혔다면 정상 결과를 알린다", dismiss: false, reopen: false },
  { scenario: "같은 창에서 편집 중인 다음 제안을 닫지 않는다", dismiss: false, reopen: false, editNext: true },
])("승인 후속 조회가 늦어져도 $scenario", async ({ dismiss, reopen, editNext }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    let first = pendingReview();
    const next = { ...pendingReview(), rule_id: "rule-2", targets: [
      { ...first.targets[0], review_id: "review-2", pending_text: "make check" },
    ] };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const update = vi.fn(async () => {
      first = { ...first, targets: [{ ...first.targets[0], phase: "watching", reason_code: "approved", review_status: "approved" }] };
      return first;
    });
    const list = vi.fn(async () => {
      if (first.targets[0].review_status === "approved") await gate;
      return { rules: dismiss || editNext ? [first, next] : [first], history: [] };
    });
    const client = { automationList: list, automationUpdate: update, automationFields: editNext ? vi.fn() : undefined } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    const open = () => act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const dialog = () => host!.querySelector("dialog");
    open();
    await press(dialog()!, "Enter");
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ action: "approve", review_id: "review-1" }));
    expect(list).toHaveBeenCalledTimes(2);
    if (editNext) {
      const input = dialog()!.querySelector("textarea")!;
      expect(input.value).toBe("make check");
      act(() => input.focus());
      edit(input, "make check-all");
      await act(async () => { release(); await gate; });
      expect(dialog()?.querySelector("textarea")).toBe(input);
      expect(input.value).toBe("make check-all");
      expect(document.activeElement).toBe(input);
      expect(useWorkbenchStore.getState().toast).toBeNull();
      expect(update).toHaveBeenCalledTimes(1);
      return;
    }
    if (dismiss) {
      // 첫 승인의 후속 조회 중에 같은 터미널의 다음 검토본을 닫는다.
      expect(dialog()?.querySelector("pre")?.textContent).toBe("make check");
      await press(dialog()!, "Escape");
    }
    expect(dialog()).toBeNull();
    if (reopen) open();
    const visible = dialog();
    if (reopen) expect(visible).not.toBeNull();
    const focusTarget = reopen ? visible!.querySelector<HTMLButtonElement>("button")!
      : host!.appendChild(document.createElement("button"));
    act(() => focusTarget.focus());
    expect(document.activeElement).toBe(focusTarget);
    await act(async () => { release(); await gate; });
    expect(dialog()).toBe(visible);
    expect(document.activeElement).toBe(focusTarget);
    expect(host.querySelector(".pane-review-outcome")?.getAttribute("data-outcome")).toBe(dismiss ? "" : "approved");
    expect(useWorkbenchStore.getState().toast).toBe(dismiss ? null : "AI 입력을 승인했습니다.");
    expect(update).toHaveBeenCalledTimes(1);
  } finally {
    restore();
  }
});

it("승인 후 터미널을 바꾸면 이전 응답이 새 터미널의 검토 창을 닫지 않는다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    let first = pendingReview();
    const second = { ...pendingReview(), rule_id: "rule-2", targets: [
      { ...first.targets[0], session_id: "s-2", review_id: "review-2", pending_text: "make check" },
    ] };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const update = vi.fn(async () => {
      first = { ...first, targets: [{ ...first.targets[0], phase: "watching", reason_code: "approved", review_status: "approved" }] };
      return first;
    });
    const client = {
      automationList: async () => {
        if (first.targets[0].review_status === "approved") await gate;
        return { rules: [first, second], history: [] };
      },
      automationUpdate: update,
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    const render = (sessionId: string) => act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId={sessionId} />
      </ControllerContext.Provider>,
    ));
    render("s-1");
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    await press(host!.querySelector("dialog")!, "Enter");
    render("s-2");
    expect(host.querySelector("dialog")).toBeNull();
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const dialog = host.querySelector("dialog");
    expect(dialog?.querySelector("pre")?.textContent).toBe("make check");
    await act(async () => { release(); await gate; });
    expect(host.querySelector("dialog")).toBe(dialog);
    expect(host.querySelector(".pane-review-outcome")?.getAttribute("data-outcome")).toBe("");
    expect(useWorkbenchStore.getState().toast).toBeNull();
    expect(update).toHaveBeenCalledTimes(1);
  } finally {
    restore();
  }
});

it("거절된 요청과 확인하지 못한 요청을 낭독 영역에 다르게 드러낸다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    const current = pendingReview();
    const update = vi.fn();
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: update,
      automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    const approve = () =>
      [...host!.querySelectorAll<HTMLButtonElement>("dialog button")].find(item => item.textContent === "승인")!;
    const status = () => host!.querySelector<HTMLElement>("dialog [role=status]")!;
    const outcome = () => host!.querySelector<HTMLElement>(".pane-review-outcome")!;
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());

    // 데몬이 코드로 거절했다 — 거절로 알린다.
    update.mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "not pending", false, { reason_code: "automation_not_pending" }));
    await click(approve());
    expect(host.querySelector("dialog")).not.toBeNull();
    expect(status().getAttribute("aria-live")).toBe("polite");
    expect(status().getAttribute("aria-atomic")).toBe("true");
    expect(status().getAttribute("data-outcome")).toBe("refused");
    expect(status().textContent).toContain("거절됐습니다");
    expect(status().textContent).not.toContain("확인하지 못했습니다");
    // 창이 열려 있는 동안에는 pane 낭독 영역에 같은 말을 다시 싣지 않는다.
    expect(outcome().getAttribute("data-outcome")).toBe("");
    expect(outcome().textContent).toBe("");

    // 답을 받지 못했다 — 적용됐을 수도 있으니 거절이라고 하지 않는다.
    update.mockRejectedValueOnce(new Error("socket closed"));
    await click(approve());
    expect(host.querySelector("dialog")).not.toBeNull();
    expect(status().getAttribute("data-outcome")).toBe("unconfirmed");
    expect(status().textContent).toContain("확인하지 못했습니다");
    expect(status().textContent).not.toContain("거절");
    expect(outcome().textContent).toBe("");
  } finally {
    restore();
  }
});

it("데몬이 사유 코드로 거절하면 pane 검토 창에 원문 코드 대신 풀어 쓴 문구를 보여 준다", async () => {
  const { button, fields, update } = await openEditableReview();
  const status = () => host!.querySelector<HTMLElement>("dialog [role=status]")!;

  // 위험 확인 없이 승인 — 데몬이 사유 코드로 거절한다.
  update.mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "risk acknowledgement required", false, { reason_code: "version_risk" }));
  await click(button("승인"));
  expect(status().getAttribute("data-outcome")).toBe("refused");
  expect(status().textContent).toContain(t("automation.error.rejected.version_risk"));
  expect(status().textContent).not.toContain("version_risk");

  // 검증 요청이 "검토본이 바뀌었다"는 사유로 거절된다.
  fields.mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "refresh pending review", false, { reason_code: "automation_review_changed" }));
  await click(button("검증"));
  expect(status().getAttribute("data-outcome")).toBe("refused");
  expect(status().textContent).toContain(t("automation.error.rejected.automation_review_changed"));
  expect(status().textContent).not.toContain("automation_review_changed");

  // 풀어 쓸 문구가 없는 거절은 지금처럼 원문 코드를 함께 보여 준다.
  update.mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "not pending", false, { reason_code: "automation_not_pending" }));
  await click(button("승인"));
  expect(status().textContent).toContain("automation_not_pending");
});

it("검토 창은 열리면 창에 포커스가 있고 닫히면 트리거로 돌아온다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    let current = pendingReview();
    const update = vi.fn(async () => {
      current = { ...current, targets: [{ ...current.targets[0], phase: "watching", reason_code: "approved", review_status: "approved" }] };
      return current;
    });
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: update,
      automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    const open = () => host!.querySelector<HTMLButtonElement>(".pane-review-open")!;
    const badge = () => host!.querySelector<HTMLButtonElement>(".pane-automation")!;
    const dialog = () => host!.querySelector("dialog");

    // 진입 포커스는 창 자신이다 — 편집칸에 커서가 들어가면 첫 Enter가 줄바꿈이 되고 첫 키가 초안을 고친다.
    act(() => open().click());
    expect(dialog()).not.toBeNull();
    expect(document.activeElement).toBe(dialog());
    expect(document.activeElement).not.toBe(host!.querySelector("dialog textarea"));

    // Esc로 닫으면 트리거(검토 버튼)로 돌아온다.
    await press(dialog()!, "Escape");
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(open());

    // Enter로 승인하면 트리거가 사라지므로 같은 pane의 배지로 돌아온다.
    act(() => open().click());
    await press(dialog()!, "Enter");
    expect(dialog()).toBeNull();
    expect(host.querySelector(".pane-review-open")).toBeNull();
    expect(document.activeElement).toBe(badge());
  } finally {
    restore();
  }
});

it("늦은 목록 갱신이 검토 창을 닫아도 다른 곳으로 이동한 포커스를 유지한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    const current = pendingReview();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const finished = { ...current, targets: [{ ...current.targets[0], phase: "watching" as const,
      reason_code: "approved", review_status: "approved" as const }] };
    const list = vi.fn().mockResolvedValueOnce({ rules: [current], history: [] })
      .mockImplementationOnce(async () => { await gate; return { rules: [finished], history: [] }; });
    const client = { automationList: list } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    expect(document.activeElement).toBe(host.querySelector("dialog"));
    let refreshing!: Promise<void>;
    act(() => { refreshing = useAutomationStore.getState().refresh(client); });
    const outside = host.appendChild(document.createElement("button"));
    act(() => outside.focus());
    expect(document.activeElement).toBe(outside);
    await act(async () => { release(); await refreshing; });
    expect(host.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(outside);
  } finally {
    restore();
  }
});

it("검토 창의 이름과 설명이 ARIA로 실제 요소에 연결된다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    const current = pendingReview();
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: vi.fn(),
      automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const dialog = host!.querySelector("dialog")!;

    // 이름 — 가리키는 제목 요소가 실제로 있고, 창 이름에 규칙 이름까지 담긴다.
    const nameId = dialog.getAttribute("aria-labelledby") ?? "";
    const name = nameId === "" ? null : document.getElementById(nameId);
    expect(nameId).not.toBe("");
    expect(name).not.toBeNull();
    expect(name!.tagName).toBe("H2");
    expect(name!.textContent).toContain("AI 입력 검토");
    expect(name!.textContent).toContain("driver");

    // 설명 — 가리키는 상태 문구가 실제로 있고 낭독 영역이다.
    const descId = dialog.getAttribute("aria-describedby") ?? "";
    const desc = descId === "" ? null : document.getElementById(descId);
    expect(descId).not.toBe("");
    expect(desc).not.toBeNull();
    expect(desc!.getAttribute("role")).toBe("status");
    expect(desc!.getAttribute("aria-live")).toBe("polite");
    expect(desc!.textContent).not.toBe("");
  } finally {
    restore();
  }
});

it("검토 창의 닫기 버튼은 Escape 취소 단축키를 ARIA로 알린다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    const current = pendingReview();
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: vi.fn(),
      automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const close = [...host!.querySelectorAll<HTMLButtonElement>("dialog button")].find(item => item.textContent === "닫기")!;
    expect(close.getAttribute("aria-keyshortcuts")).toBe("Escape");
  } finally {
    restore();
  }
});

it("검토 창은 Tab과 Shift+Tab을 양 끝에서 창 안으로 순환한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    const current = pendingReview();
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: vi.fn(),
      automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const dialog = host!.querySelector("dialog")!;
    const controls = modalControls(dialog);
    const outside = host!.appendChild(document.createElement("button"));
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(dialog);
    const tab = (shiftKey = false) => {
      const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
      act(() => { document.activeElement!.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
    };
    // 진입점부터 전체 순서를 양방향으로 돈다. 비활성화된 적용 단추는 건너뛴다.
    expect(host!.querySelector<HTMLButtonElement>("dialog button:nth-child(3)")?.disabled).toBe(true);
    for (const expected of [...controls, controls[0]]) {
      tab();
      expect(document.activeElement).toBe(expected);
    }
    for (const expected of [...controls.slice(1).reverse(), controls[0]]) {
      tab(true);
      expect(document.activeElement).toBe(expected);
    }
    for (const [start, shiftKey, expected] of [
      [controls.at(-1)!, false, controls[0]],
      [controls[0], true, controls.at(-1)!],
    ] as const) {
      start.focus();
      const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
      act(() => { start.dispatchEvent(event); });
      if (!event.defaultPrevented) outside.focus();
      expect(document.activeElement).toBe(expected);
    }
  } finally {
    restore();
  }
});

it("Escape는 입력기 조합과 반복 키를 무시하고 키보드로 닫으면 검토 버튼에 돌아간다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    const current = pendingReview();
    const update = vi.fn();
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: update, automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    const open = host.querySelector<HTMLButtonElement>(".pane-review-open")!;
    act(() => open.click());
    const dialog = host.querySelector("dialog")!;
    const editor = dialog.querySelector("textarea")!;
    act(() => editor.focus());
    for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
      act(() => editor.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Escape", bubbles: true, cancelable: true, ...options,
      })));
      expect(host.querySelector("dialog")).toBe(dialog);
      expect(document.activeElement).toBe(editor);
    }
    act(() => editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    act(() => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(host.querySelector("dialog")).toBe(dialog);
    act(() => editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
    await press(editor, "Escape");
    expect(host.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(open);
    expect(update).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

it.each([
  { language: "ko", button: "검증", pending: "수정 내용을 검증하는 중입니다.", failed: "확인하지 못했습니다" },
  { language: "en", button: "Validate", pending: "Validating the edits.", failed: "could not be confirmed" },
] as const)("검증 대기와 오류를 같은 낭독 영역에 알린다 ($language)", async ({ language, button, pending, failed }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    const current = pendingReview();
    let fail!: (error: Error) => void;
    const fields = vi.fn(() => new Promise((_, reject) => { fail = reject; }));
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: vi.fn(), automationFields: fields,
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const dialog = host.querySelector("dialog")!;
    const status = dialog.querySelector<HTMLElement>('[role="status"]')!;
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.getAttribute("aria-atomic")).toBe("true");
    expect(dialog.getAttribute("aria-describedby")).toBe(status.id);
    const validate = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === button)!;
    await click(validate);
    expect(dialog.querySelector("footer")!.getAttribute("aria-busy")).toBe("true");
    expect(dialog.querySelector('[role="status"]')).toBe(status);
    expect(status.textContent).toBe(pending);
    await act(async () => { fail(new Error("transport unavailable")); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(dialog.querySelector("footer")!.getAttribute("aria-busy")).toBe("false");
    expect(dialog.querySelector('[role="status"]')).toBe(status);
    expect(status.textContent).toContain(failed);
    expect(status.getAttribute("data-outcome")).toBe("unconfirmed");
    expect(fields).toHaveBeenCalledTimes(1);
  } finally {
    restore();
  }
});

it("승인 처리 중에는 다시 들어갈 수 없고 대기 상태를 알린다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    let current = pendingReview();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const update = vi.fn(async () => {
      await gate;
      current = { ...current, targets: [{ ...current.targets[0], phase: "watching", reason_code: "approved", review_status: "approved" }] };
      return current;
    });
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: update,
      automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const dialog = () => host!.querySelector("dialog")!;
    const status = () => host!.querySelector<HTMLElement>("dialog [role=status]")!;
    const button = (label: string) =>
      [...host!.querySelectorAll<HTMLButtonElement>("dialog button")].find(item => item.textContent === label)!;

    // 같은 틱에 두 번 눌러도 요청은 한 번만 나간다.
    await act(async () => {
      const element = dialog();
      element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(update).toHaveBeenCalledTimes(1);

    // 처리 중 문구가 aria-busy 영역 안에 있으면 창이 닫힐 때까지 낭독이 보류될 수 있다.
    expect(status().closest('[aria-busy="true"]')).toBeNull();
    expect(dialog().getAttribute("aria-describedby")).toBe(status().id);
    expect(document.getElementById(dialog().getAttribute("aria-labelledby")!)?.textContent).toContain("AI");
    expect(dialog().querySelector("footer")!.getAttribute("aria-busy")).toBe("true");
    expect(status().getAttribute("aria-live")).toBe("polite");
    expect(status().getAttribute("aria-atomic")).toBe("true");
    expect(status().textContent).toContain("승인 요청을 처리하는 중입니다");
    expect(button("승인").disabled).toBe(true);
    expect(button("거절").disabled).toBe(true);
    expect(button("닫기").disabled).toBe(true);

    // 처리 중에는 Enter도 거절 버튼도 새 요청을 만들지 않는다.
    await press(dialog(), "Enter");
    await click(button("거절"));
    expect(update).toHaveBeenCalledTimes(1);
    expect(dialog().querySelector("footer")!.getAttribute("aria-busy")).toBe("true");
    expect(status().textContent).toContain("승인 요청을 처리하는 중입니다");

    // 요청이 끝나면 창이 닫힌다.
    await act(async () => { release(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector("dialog")).toBeNull();
    expect(update).toHaveBeenCalledTimes(1);
  } finally {
    restore();
  }
});

it("거절 처리 중에는 다시 들어갈 수 없고 대기 상태를 알린다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    const current = pendingReview();
    // 응답을 붙잡아 대기 상태를 본다.
    const update = vi.fn(() => new Promise<AutomationRuleSnapshot>(() => {}));
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: update,
      automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const dialog = () => host!.querySelector("dialog")!;
    const status = () => host!.querySelector<HTMLElement>("dialog [role=status]")!;
    const button = (label: string) =>
      [...host!.querySelectorAll<HTMLButtonElement>("dialog button")].find(item => item.textContent === label)!;

    // 거절을 같은 틱에 두 번 눌러도 요청은 한 번만 나간다.
    await act(async () => {
      const reject = button("거절");
      reject.focus();
      reject.click();
      reject.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(update).toHaveBeenCalledTimes(1);
    expect(dialog().querySelector("footer")!.getAttribute("aria-busy")).toBe("true");
    expect(status().textContent).toContain("거절 요청을 처리하는 중입니다");
    expect(button("승인").disabled).toBe(true);
    expect(button("거절").disabled).toBe(true);

    expect(document.activeElement).toBe(dialog());
    await press(dialog(), "Tab");
    expect(document.activeElement).toBe(dialog());
    await press(dialog(), "Escape");
    expect(document.activeElement).toBe(dialog());

    // 처리 중에는 Enter로 승인이 섞이지 않는다.
    await press(dialog(), "Enter");
    expect(update).toHaveBeenCalledTimes(1);
    expect(status().textContent).toContain("거절 요청을 처리하는 중입니다");
  } finally {
    restore();
  }
});

it("처리 중 검토본이 바뀌어 폼이 교체돼도 대기 상태를 지키고 거절로 알리지 않는다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    const current = pendingReview();
    // 응답을 붙잡아 요청이 끝나지 않은 동안을 본다.
    const update = vi.fn(() => new Promise<AutomationRuleSnapshot>(() => {}));
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: update,
      automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const dialog = () => host!.querySelector("dialog")!;
    const status = () => host!.querySelector<HTMLElement>("dialog [role=status]")!;
    const button = (label: string) =>
      [...host!.querySelectorAll<HTMLButtonElement>("dialog button")].find(item => item.textContent === label)!;

    await press(dialog(), "Enter");
    expect(update).toHaveBeenCalledTimes(1);
    const first = dialog();

    // 요청이 끝나기 전에 데몬이 검토본을 갱신한다 — 폼은 교체되지만 요청은 아직 처리 중이다.
    act(() => useAutomationStore.setState({
      rules: [{ ...current, targets: [{ ...current.targets[0], config_version: 2 }] }],
    }));
    expect(first.isConnected).toBe(false);
    expect(dialog()).not.toBe(first);

    // 새 폼도 대기 상태를 알아야 한다 — 처리 중인데 거절로 알리면 안 된다.
    expect(dialog().querySelector("footer")!.getAttribute("aria-busy")).toBe("true");
    expect(status().textContent).toContain("승인 요청을 처리하는 중입니다");
    expect(status().getAttribute("data-outcome")).toBe("");
    expect(button("승인").disabled).toBe(true);
    expect(button("거절").disabled).toBe(true);
    expect(button("닫기").disabled).toBe(true);

    // 다시 눌러도 새 요청이 나가지 않고, Esc로 닫을 수도 없다.
    await press(dialog(), "Enter");
    await click(button("거절"));
    await press(dialog(), "Escape");
    expect(update).toHaveBeenCalledTimes(1);
    expect(host.querySelector("dialog")).not.toBeNull();
    expect(status().getAttribute("data-outcome")).toBe("");
    expect(status().textContent).toContain("승인 요청을 처리하는 중입니다");
  } finally {
    restore();
  }
});

it.each([
  { action: "거절", error: new RpcClientError("INVALID_STATE", "not pending", false, { reason_code: "automation_not_pending" }),
    outcome: "refused", message: "거절됐습니다" },
  { action: "거절", error: new Error("socket closed"), outcome: "unconfirmed", message: "확인하지 못했습니다" },
  { action: "승인", error: new Error("socket closed"), outcome: "refused", message: "실행 충돌" },
] as const)("처리 중 폼이 교체돼도 $action 결과를 알리고 새 검토본에는 남기지 않는다", async ({ action, error, outcome, message }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    let current = pendingReview();
    let fail!: (error: Error) => void;
    const update = vi.fn(() => new Promise<AutomationRuleSnapshot>((_, reject) => { fail = reject; }));
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: update,
      automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const dialog = () => host!.querySelector("dialog")!;
    const status = () => host!.querySelector<HTMLElement>("dialog [role=status]")!;
    const button = (label: string) =>
      [...host!.querySelectorAll<HTMLButtonElement>("dialog button")].find(item => item.textContent === label)!;
    await click(button(action));
    const old = dialog();
    current = { ...current, targets: [{ ...current.targets[0], config_version: 2 }] };
    act(() => useAutomationStore.setState({ rules: [current] }));
    expect(old.isConnected).toBe(false);
    expect(dialog().querySelector("footer")!.getAttribute("aria-busy")).toBe("true");
    await act(async () => { fail(error); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(status().getAttribute("data-outcome")).toBe(outcome);
    expect(status().textContent).toContain(message);
    expect(update).toHaveBeenCalledTimes(1);
    current = { ...current, targets: [{ ...current.targets[0], review_id: "review-2", pending_text: "make check" }] };
    act(() => useAutomationStore.setState({ rules: [current] }));
    expect(status().getAttribute("data-outcome")).toBe("");
    expect(status().textContent).not.toContain(message);
    await click(button("닫기"));
    expect(host.querySelector("dialog")).toBeNull();
  } finally {
    restore();
  }
});

it("다른 화면이 먼저 보낸 결정은 거절이 아니라 처리 중으로 알린다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ page: "terminal", automationLeafId: null, toast: null });
  resetAutomation();
  const restore = stubDialog();
  try {
    const current = pendingReview();
    const update = vi.fn(() => new Promise<AutomationRuleSnapshot>(() => {}));
    const client = {
      automationList: async () => ({ rules: [current], history: [] }),
      automationUpdate: update,
      automationFields: vi.fn(),
    } as unknown as DaemonClient;
    const controller = { hostManager: { local: client } } as SessionController;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    act(() => root!.render(
      <ControllerContext.Provider value={controller}>
        <AutomationBadge leafId="leaf-1" sessionId="s-1" />
      </ControllerContext.Provider>,
    ));
    act(() => host!.querySelector<HTMLButtonElement>(".pane-review-open")!.click());
    const dialog = () => host!.querySelector("dialog")!;
    const status = () => host!.querySelector<HTMLElement>("dialog [role=status]")!;
    const button = (label: string) =>
      [...host!.querySelectorAll<HTMLButtonElement>("dialog button")].find(item => item.textContent === label)!;
    expect(dialog().querySelector("footer")!.getAttribute("aria-busy")).toBe("false");

    // 자동 입력 화면이 같은 검토본의 승인을 먼저 보낸다 — 이 창의 클릭과 같은 틱이라 창은 아직 모른다.
    await act(async () => {
      void submitReview(client, { rule_id: "rule-1", action: "approve", session_id: "s-1", review_id: "review-1" });
      button("승인").click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    // 보낸 요청은 다른 화면의 하나뿐이고, 창은 거절이 아니라 처리 중으로 알린다.
    expect(update).toHaveBeenCalledTimes(1);
    expect(dialog().querySelector("footer")!.getAttribute("aria-busy")).toBe("true");
    expect(status().getAttribute("data-outcome")).toBe("");
    expect(status().textContent).toContain("승인 요청을 처리하는 중입니다");
    expect(status().textContent).not.toContain("거절");
    expect(button("승인").disabled).toBe(true);
    expect(button("거절").disabled).toBe(true);
  } finally {
    restore();
  }
});

it.each(["검증", "승인", "수정 적용"])("입력 이벤트 없이 바뀐 제안은 이전 값으로 %s하지 않고 다시 검증한다", async action => {
  const { fields, update, button, input, replace } = await openEditableReview();
  await replace("review-2", "make check");
  if (action === "수정 적용") {
    edit(input(), "make test");
    await click(button("검증"));
    fields.mockClear();
  }
  expect(button(action).disabled).toBe(false);
  input().setRangeText("make all", 0, input().value.length);
  await click(button(action));
  expect(update).not.toHaveBeenCalled();
  expect(fields).not.toHaveBeenCalled();
  expect(input().value).toBe("make all");
  expect(button("승인").disabled).toBe(true);
  expect(button("수정 적용").disabled).toBe(true);

  fields.mockRejectedValueOnce(new Error("offline"));
  await click(button("검증"));
  expect(input().value).toBe("make all");
  expect(button("수정 적용").disabled).toBe(true);
  await click(button("검증"));
  await click(button("수정 적용"));
  expect(fields).toHaveBeenLastCalledWith(expect.objectContaining({
    action: "apply", review_id: "review-2", choices: [{ kind: "edit", text: "make all" }],
  }));
});

it("AI 제안 조회 응답 직전 input 없이 바뀐 편집값도 교체를 확인할 때까지 유지한다", async () => {
  const { client, input, button, fields, update, replace } = await openEditableReview();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const next = pendingReview();
  Object.assign(next.targets[0], { review_id: "review-2", pending_text: "second" });
  vi.spyOn(client, "automationList").mockImplementationOnce(async () => {
    await gate;
    return { rules: [next], history: [] };
  });
  const pending = useAutomationStore.getState().refresh(client);
  input().focus();
  input().setRangeText("during", 0, input().value.length);
  await act(async () => { release(); await pending; });
  expect(input().value).toBe("during");
  expect(button("승인").disabled).toBe(true);
  await click(button("취소"));
  expect(input().value).toBe("during");

  edit(input(), "after");
  await replace("review-3", "third");
  expect(input().value).toBe("after");
  await click(button("새 제안 적용"));
  expect(input().value).toBe("third");
  expect(fields).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});
