import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { t, useI18nStore } from "../../i18n";
import { AutomationRecovery } from "./AutomationRecovery";

it("실패·자동 대기와 취소·초안을 구별하고 현재 대상의 복구 위치만 연다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const host = document.body.appendChild(document.createElement("div"));
  const heading = document.body.appendChild(document.createElement("h1"));
  heading.tabIndex = -1;
  const outside = document.body.appendChild(document.createElement("input"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    heading.remove();
    outside.remove();
    useI18nStore.setState({ language });
    vi.unstubAllGlobals();
  });
  const locate = vi.fn();
  const open = vi.fn();
  function render(targets: AutomationTargetState[], status: AutomationRule["status"] = "active") {
    const rule: AutomationRule = {
      rule_id: "build", status, created_at_ms: 1, updated_at_ms: 1, targets,
      spec: { name: "build", target: { kind: "all" }, writer: { goal: "private" },
        trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, pause_on_user_input: true },
    };
    act(() => root.render(<AutomationRecovery rules={[rule]} visibleRules={[]} requests={new Map()} pending={new Set()} labelFor={id => id}
      live={new Set(["zsh"])} onOpen={open} onLocate={locate} headingRef={{ current: heading }} />));
  }
  const waiting = { session_id: "zsh", phase: "watching", fires: 1, reason_code: "ai-rate-limited",
    last_pty_submitted: true, detail: "private token" } as const;
  render([{ ...waiting, in_flight: true }]);
  const live = host.querySelector('[aria-live="polite"]')!;
  expect(host.textContent).toBe("");
  render([waiting, { session_id: "sh", phase: "paused", fires: 0, reason_code: "ai-auth" }]);
  expect(live.textContent).toContain("자동 재시도 대기");
  expect(live.textContent).toContain("다음 실행 조건");
  expect(live.textContent).toContain("AI 작성 실패");
  expect(live.textContent).not.toMatch(/private|Enter/);
  const [retry, view, fix] = host.querySelectorAll("button");
  for (const button of [retry, view, fix]) {
    const description = document.getElementById(button.getAttribute("aria-describedby")!);
    expect(description).toBe(button.closest(".automation-recovery-row")!.querySelector("[id]"));
    expect(description?.textContent).toContain(button === fix ? "build · sh" : "build · zsh");
  }
  act(() => { retry.click(); view.click(); fix.click(); });
  expect(locate.mock.calls).toEqual([["build", "zsh", true], ["build", "sh", true]]);
  expect(open.mock.calls).toEqual([["zsh"]]);
  fix.focus();
  expect(document.activeElement).toBe(fix);
  render([waiting], "paused");
  expect(document.activeElement).toBe(heading);
  expect(host.textContent).toBe("");
  render([{ ...waiting, reason_code: "ai-cancelled" }], "paused");
  expect(live.textContent).toBe("");
  expect(host.textContent).toContain("취소됨");
  expect(host.textContent).not.toContain("재시도");
  render([{ ...waiting, phase: "paused", reason_code: "cli-draft", draft_stale: true }], "paused");
  expect(host.textContent).toContain("이전 초안을 검토");
  expect(host.textContent).not.toMatch(/private|Enter/);
  const review = host.querySelector("button")!;
  act(() => { review.click(); });
  expect(document.activeElement).toBe(review);
  expect(locate).toHaveBeenLastCalledWith("build", "zsh", true);
  outside.focus();
  render([waiting], "ended");
  expect(document.activeElement).toBe(outside);
  expect(host.textContent).toBe("");

  const retryAt = Date.parse("2026-12-13T12:00:00+09:00");
  render([
    { ...waiting, phase: "paused", reason_code: "ai-quota", next_fire_at_ms: retryAt },
    { ...waiting, session_id: "sh", phase: "held", reason_code: "cli-quota", next_fire_at_ms: retryAt },
  ]);
  expect(host.querySelectorAll(".automation-recovery-row")).toHaveLength(2);
  expect(host.textContent?.match(/자동 재시도 대기/g)).toHaveLength(2);
  expect(host.textContent).toContain(`다음 시도 예상 ${new Date(retryAt).toLocaleTimeString("ko")}`);
  expect(host.textContent).toContain("자동 입력 API 할당량이 소진되었습니다");
  expect(host.textContent).toContain("Kimi 사용량 한도입니다");
  expect(host.textContent).not.toContain("AI 작성 실패");
});

it.each(["ko", "en"] as const)("터미널 입력 실패를 대상별로 표시하고 복구 위치를 연다 (%s)", language => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previousLanguage = useI18nStore.getState().language;
  useI18nStore.setState({ language });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    useI18nStore.setState({ language: previousLanguage });
    vi.unstubAllGlobals();
  });
  const locate = vi.fn();
  const reasons = ["input-blocked", "write-failed", "cli-not-reading"] as const;
  const rule: AutomationRule = {
    rule_id: "build", status: "active", created_at_ms: 1, updated_at_ms: 1,
    targets: reasons.map((reason_code, index) => ({ session_id: `s${index}`, phase: "watching", fires: 0, reason_code })),
    spec: { name: "build", target: { kind: "all" }, writer: { goal: "private" },
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, pause_on_user_input: true },
  };
  const render = (current: AutomationRule) => act(() => root.render(<AutomationRecovery rules={[current]} visibleRules={[]}
    requests={new Map()} pending={new Set()} labelFor={id => id} live={new Set()}
    onOpen={vi.fn()} onLocate={locate} headingRef={{ current: null }} />));
  render(rule);
  const rows = host.querySelectorAll<HTMLElement>(".automation-recovery-row");
  expect(rows).toHaveLength(3);
  rows.forEach((row, index) => {
    expect(row.textContent).toContain(language === "ko" ? "터미널 입력 실패" : "Terminal input failed");
    expect(row.textContent).toContain(t(`automation.reason.${reasons[index]}`));
    expect(row.textContent).toContain(`build · s${index}`);
    act(() => row.querySelector("button")!.click());
    expect(locate).toHaveBeenLastCalledWith("build", `s${index}`, true);
  });
  render({ ...rule, targets: rule.targets.map(target => ({ ...target, in_flight: true })) });
  expect(host.querySelectorAll(".automation-recovery-row")).toHaveLength(0);
  render({ ...rule, status: "paused" });
  expect(host.querySelectorAll(".automation-recovery-row")).toHaveLength(0);
});
