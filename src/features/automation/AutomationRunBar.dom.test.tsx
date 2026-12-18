import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import { useI18nStore } from "../../i18n";
import { AutomationRunBar } from "./AutomationRunBar";

const rule = (id: string): AutomationRuleSnapshot => ({
  rule_id: id, rule_revision: "v-" + id, status: "active", created_at_ms: 1, updated_at_ms: 1,
  spec: { name: id, target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
    writer: { goal: "verify" }, text: "", submit: true, pause_on_user_input: true },
  targets: [{ session_id: "session-" + id, phase: "watching", in_flight: true, reason_code: "ai-writing", fires: 0 }],
});

function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const heading = document.body.appendChild(document.createElement("h1"));
  heading.tabIndex = -1;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onStop = vi.fn();
  const onReview = vi.fn();
  const render = (rules: AutomationRuleSnapshot[], pending = "") => {
    act(() => root.render(<AutomationRunBar rules={rules} draftsOnly={r => r.rule_id === "protected"}
      labelFor={id => id.replace("session-", "터미널 ")}
      disabled={id => pending === id} stopDisabled={id => pending === id} onReview={onReview} onStop={onStop} headingRef={{ current: heading }} />));
  };
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    heading.remove();
    useI18nStore.setState({ language });
    vi.unstubAllGlobals();
  });
  return { host, render, heading, onStop, onReview };
}

it("현재 작성 중인 터미널만 세고 한 곳만 남으면 이전 개수를 지운다", () => {
  const { host, render } = mount();
  const current = rule("batch");
  const target = current.targets[0];
  const status = () => host.querySelector(".automation-run-status strong")?.textContent;
  render([{ ...current, targets: [
    target,
    { ...target, session_id: "second" },
    { ...target, session_id: "finished", phase: "done" },
    { ...target, session_id: "idle", in_flight: false },
    { ...target, session_id: "other", reason_code: "other" },
  ] }]);
  expect(status()).toBe("AI 작성 중 · 터미널 2개");
  act(() => useI18nStore.setState({ language: "en" }));
  expect(status()).toBe("AI writing · 2 terminals");
  render([current]);
  expect(status()).toBe("AI writing");
});

it("같은 이름의 규칙은 작성 중인 터미널로 구분하고 순서가 바뀌어도 선택한 대상을 표시한다", () => {
  const { host, render } = mount();
  const a = rule("A");
  const b = rule("B");
  a.spec.name = b.spec.name = "코드 검토";
  b.targets.unshift({ ...b.targets[0], session_id: "session-C", in_flight: false });
  render([a, b]);
  const select = host.querySelector("select")!;
  expect(select.options[0].textContent).toContain("터미널 A");
  expect(select.options[1].textContent).toContain("터미널 B");
  expect(select.textContent).not.toContain("터미널 C");
  act(() => { select.value = b.rule_id; select.dispatchEvent(new Event("change", { bubbles: true })); });
  render([b, a]);
  expect(select.value).toBe(b.rule_id);
  const title = () => host.querySelector(".automation-run-status span")!.textContent;
  expect(title()).toContain("터미널 B");
  expect(title()).toContain("코드 검토");
  for (const button of host.querySelectorAll("button")) {
    expect(button.getAttribute("aria-label")).toContain("터미널 B");
  }
  render([b]);
  expect(title()).toBe("코드 검토");
});

it("선택한 규칙을 목록 순서와 무관하게 유지하고 표시된 버전으로만 검토 전환한다", () => {
  const { host, render, heading, onStop, onReview } = mount();
  const a = rule("first");
  const b = rule("second");
  render([a, b]);
  const select = host.querySelector("select")!;
  const label = host.querySelector("label")!;
  expect(label.htmlFor).toBe(select.id);
  expect(label.textContent).toBe("작성 중인 규칙");
  const status = host.querySelector('[role="status"]')!;
  for (const control of host.querySelectorAll("select, button")) {
    expect(document.getElementById(control.getAttribute("aria-describedby")!)).toBe(status);
  }
  render([b, a]);
  expect(select.value).toBe(a.rule_id);
  act(() => { select.value = b.rule_id; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(status.textContent).toContain("second");
  render([b, a], b.rule_id);
  expect(select.value).toBe(b.rule_id);
  expect([...host.querySelectorAll("button")].every(button => button.disabled)).toBe(true);
  render([b, a]);
  const review = host.querySelector("button")!;
  review.focus();
  act(() => review.click());
  expect(document.activeElement).toBe(heading);
  expect(onReview).toHaveBeenCalledWith("second", "v-second");
  expect(onStop).not.toHaveBeenCalled();
  render([a]);
  expect(host.querySelector("select")).toBeNull();
  expect(host.querySelector('[role="status"]')?.textContent).toContain("first");
});

it.each(["select", ".automation-run-stop", ".automation-run-actions button:first-child"])(
  "다른 곳에서 작성이 완료되어 %s가 사라지면 제목으로 복귀하고 다음 규칙은 실행하지 않는다", selector => {
    const { host, render, heading, onStop, onReview } = mount();
    const a = rule("first");
    const b = rule("second");
    render([a, b]);
    const control = host.querySelector<HTMLElement>(selector)!;
    control.focus();
    expect(document.activeElement).toBe(control);
    render([b]);
    expect(control.isConnected).toBe(false);
    expect(document.activeElement).toBe(heading);
    expect(onStop).not.toHaveBeenCalled();
    expect(onReview).not.toHaveBeenCalled();
  },
);

it("작성이 끝나도 사용자가 이동한 입력 칸의 초점을 빼앗지 않는다", () => {
  const { host, render } = mount();
  const outside = document.body.appendChild(document.createElement("input"));
  onTestFinished(() => outside.remove());
  render([rule("first")]);
  host.querySelector<HTMLButtonElement>(".automation-run-stop")!.focus();
  outside.focus();
  render([]);
  expect(document.activeElement).toBe(outside);
});

it("구 데몬의 in_flight 없는 작성 대상도 진행 목록에 보이고 선택한 규칙을 중단한다", () => {
  const { host, render, onStop } = mount();
  const legacy = rule("legacy");
  legacy.targets = [{ session_id: "session-legacy", phase: "watching", reason_code: "ai-writing", fires: 0 }];
  const current = rule("current");
  render([legacy, current]);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("legacy");
  const select = host.querySelector("select")!;
  expect(host.querySelectorAll("option")).toHaveLength(2);

  act(() => { select.value = "current"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  act(() => host.querySelector<HTMLButtonElement>(".automation-run-stop")!.click());
  expect(onStop).toHaveBeenCalledWith("current");
});

it("보호된 작성·버전 없는 규칙·검토 중에는 중단만 가능하고 종료·완료 후에는 제어를 없앤다", () => {
  const { host, render, onStop } = mount();
  const current = rule("current");
  const target = current.targets[0];
  const paused = { ...current, status: "paused" as const };
  for (const item of [rule("protected"), { ...current, rule_revision: undefined },
    { ...paused, targets: [{ ...target, reason_code: "ai-review-writing" }] }]) {
    render([item]);
    expect(host.querySelectorAll("button")).toHaveLength(1);
    expect(host.querySelector(".automation-run-stop")).not.toBeNull();
  }
  act(() => host.querySelector<HTMLButtonElement>("button")!.click());
  expect(onStop).toHaveBeenCalledWith(current.rule_id);
  render([paused]);
  expect(host.textContent).toContain("취소 중");
  expect(host.querySelector("button")).toBeNull();
  render([{ ...current, status: "ended" }, { ...current, targets: [{ ...target, in_flight: false }] }]);
  expect(host.childElementCount).toBe(0);
});
