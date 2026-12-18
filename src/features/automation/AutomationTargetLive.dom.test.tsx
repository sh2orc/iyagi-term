import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { t, useI18nStore } from "../../i18n";
import { AutomationDelivery } from "./AutomationDelivery";

function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const heading = document.body.appendChild(document.createElement("h1"));
  heading.tabIndex = -1;
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    heading.remove();
    useI18nStore.setState({ language });
    vi.unstubAllGlobals();
  });
  function render(targets: AutomationTargetState[], status: AutomationRuleSnapshot["status"] = "active") {
    const rule: AutomationRuleSnapshot = {
      rule_id: "r", rule_revision: "v", status, created_at_ms: 1, updated_at_ms: 1, targets,
      spec: { name: "build", target: { kind: "all" }, writer: { goal: "private" }, trigger: { kind: "idle", quiet_ms: 300000 },
        text: "", submit: true, pause_on_user_input: true },
    };
    act(() => root.render(<AutomationDelivery rules={[rule]} labelFor={id => id}
      live={new Set(["a", "b"])} onOpen={vi.fn()} headingRef={{ current: heading }} />));
  }
  const writing = (id: string): AutomationTargetState => ({
    session_id: id, phase: "watching", fires: 0, reason_code: "ai-writing", in_flight: true, detail: "private",
  });
  return { host, heading, render, a: writing("a"), b: writing("b") };
}

it("구 데몬이 in_flight를 생략해도 작성 중임을 알리고 명시적인 false는 존중한다", () => {
  const { host, heading, render, a } = mount();
  heading.focus();
  const legacy = { ...a, in_flight: undefined };
  render([legacy]);
  const status = host.querySelector('[role="status"][aria-live="polite"]')!;
  expect(status.textContent).toBe("build · a · AI가 다음 지시를 쓰는 중");
  render([{ ...a, in_flight: false }]);
  expect(status.textContent).toBe("");
  render([legacy]);
  expect(status.textContent).toBe("build · a · AI가 다음 지시를 쓰는 중");
  expect(document.activeElement).toBe(heading);
});

it("동시에 바뀐 대상만 함께 읽고 폴링·정렬·남은 시간 변경은 다시 읽지 않는다", () => {
  const { host, render, a, b } = mount();
  render([a, b]);
  const region = host.querySelector(".automation-target-live")!;
  expect(region.textContent).toBe("build · a · AI가 다음 지시를 쓰는 중. build · b · AI가 다음 지시를 쓰는 중");
  const original = region.firstChild;
  render([b, { ...a, next_fire_at_ms: 123 }]);
  expect(region.firstChild).toBe(original);
  render([{ ...b, reason_code: "ai-review-writing" }, a]);
  expect(region.textContent).toBe("build · b · 자동 입력 꺼짐 · 검토용 초안 작성 중");
  render([{ ...b, in_flight: false, phase: "paused", reason_code: "cli-draft" }, a]);
  expect(region.textContent).toBe("build · b · 초안 준비됨 · 직접 확인 후 전송");
  render([]);
  expect(region.textContent).toBe("");
});

it("이전 취소를 재생하지 않고 취소 요청과 실제 취소, Enter가 전달된 완료를 구분한다", () => {
  const { host, render, a, b } = mount();
  const cancelled = { ...a, in_flight: false, reason_code: "ai-cancelled" };
  render([cancelled], "paused");
  const status = host.querySelector(".automation-target-live")!;
  expect(status.textContent).toBe("");
  render([a, b]);
  render([a, b], "paused");
  expect(status.textContent).toContain("build · a · AI 작성 취소 중");
  expect(status.textContent).not.toContain("입력하지 않았습니다");
  render([cancelled, { ...b, in_flight: false, reason_code: null, last_pty_submitted: true, fires: 1 }], "paused");
  expect(status.textContent).toBe("build · a · AI 작성 취소됨 · 입력하지 않았습니다");
  const result = host.querySelector('[aria-live="polite"][aria-relevant="additions"] [aria-atomic="true"]')!;
  expect(result.textContent).toContain("build · b");
  expect(result.textContent).toContain("Enter 전송됨");
  expect(result.textContent).not.toContain("private");
});

it("언어만 바뀌면 처음 조회한 과거 완료를 다시 알리지 않고 새 완료는 공지한다", () => {
  const { host, render, a, b } = mount();
  const done = { ...b, phase: "done" as const, in_flight: false, reason_code: "ai-done" };
  render([a, done]);
  const status = host.querySelector(".automation-target-live")!;
  expect(status.textContent).toBe("build · a · AI가 다음 지시를 쓰는 중");
  act(() => useI18nStore.setState({ language: "en" }));
  expect(status.textContent).toBe("build · a · the AI is writing the next instruction");
  render([{ ...done, session_id: a.session_id }, done], "ended");
  expect(status.textContent).toBe(`build · a · ${t("automation.reason.ai-done")}`);
});

it("언어를 바꾸면 같은 규칙의 현재 작성 안내도 새 언어로 갱신한다", () => {
  const { host, render, a } = mount();
  render([a]);
  const status = host.querySelector(".automation-target-live")!;
  expect(status.textContent).toBe("build · a · AI가 다음 지시를 쓰는 중");
  act(() => useI18nStore.setState({ language: "en" }));
  expect(status.textContent).toBe("build · a · the AI is writing the next instruction");
});
