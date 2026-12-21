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
    expect(row.textContent).not.toContain(language === "ko" ? "다음 시도 예상" : "Estimated retry");
    act(() => row.querySelector("button")!.click());
    expect(locate).toHaveBeenLastCalledWith("build", `s${index}`, true);
  });
  // 데몬은 쓰지 못한 보냄을 간격을 두고 스스로 다시 한다. 그 예상 시각이 없으면 멈춘 실패처럼 읽힌다.
  const retryAt = Date.parse("2026-12-21T12:00:00+09:00");
  render({ ...rule, targets: rule.targets.map(target => ({ ...target, next_fire_at_ms: retryAt })) });
  const estimate = `${language === "ko" ? "다음 시도 예상" : "Estimated retry"} ${new Date(retryAt).toLocaleTimeString(language)}`;
  host.querySelectorAll(".automation-recovery-row").forEach(row => expect(row.textContent).toContain(estimate));

  // 시각이 없으면 규칙 종류가 정한 실제 조건만 보인다(decide.rs `due`). 수동 문맥은 시각이 와도 다시 보내지 않는다.
  // 조건이 생겨도 데몬은 재시도 간격(30초부터 두 배씩, 최대 30분)과 안전 확인을 기다린다 — 곧바로 보낸다고 읽히면 안 된다.
  const copy = language === "ko"
    ? { manual: "자동으로 다시 보내지 않습니다.", turn: "AI CLI가 다음 응답을 마친 뒤 재시도 간격과 안전 확인을 거쳐 다시 시도합니다.", phrase: "지정한 출력 문구가 새로 나온 뒤 재시도 간격과 안전 확인을 거쳐 다시 시도합니다." }
    : { manual: "Won't resend automatically.", turn: "Retries after the AI CLI finishes its next reply, once the retry interval and safety checks allow.", phrase: "Retries after the trigger phrase appears again, once the retry interval and safety checks allow." };
  const note = (trigger: AutomationRule["spec"]["trigger"], phase: AutomationTargetState["phase"], next_fire_at_ms?: number) => {
    render({ ...rule, spec: { ...rule.spec, trigger }, targets: [{ ...rule.targets[1], phase, next_fire_at_ms }] });
    expect(host.querySelector(".automation-recovery-row")?.textContent).toContain(t("automation.reason.write-failed"));
    return host.querySelector(".automation-recovery-next")?.textContent ?? null;
  };
  expect(note({ kind: "manual_context" }, "watching")).toBe(copy.manual);
  expect(note({ kind: "manual_context" }, "watching", retryAt)).toBe(copy.manual);
  expect(note({ kind: "manual_context" }, "paused")).toBe(copy.manual);
  expect(note({ kind: "agent_done" }, "watching")).toBe(copy.turn);
  expect(note({ kind: "agent_done" }, "watching", retryAt)).toBe(estimate);
  expect(note({ kind: "output", phrase: "private phrase" }, "watching")).toBe(copy.phrase);
  expect(host.textContent).not.toContain("private phrase");
  for (const condition of [copy.turn, copy.phrase]) {
    expect(condition).not.toMatch(language === "ko" ? /(마치면|나오면) 다시 보냅니다/ : /^Resends/);
  }
  // 구분할 수 없거나 다시 보낸다고 보장할 수 없으면 실패 사유만 두고 재시도를 암시하지 않는다.
  expect(note({ kind: "agent_done" }, "paused")).toBeNull();
  expect(note({ kind: "output", phrase: "private phrase" }, "paused", retryAt)).toBeNull();
  expect(note({ kind: "idle", quiet_ms: 300_000 }, "watching")).toBeNull();
  expect(note({ kind: "every", interval_ms: 60_000 }, "watching")).toBeNull();
  expect(note({ kind: "future" } as unknown as AutomationRule["spec"]["trigger"], "watching")).toBeNull();
  render({ ...rule, targets: rule.targets.map(target => ({ ...target, in_flight: true })) });
  expect(host.querySelectorAll(".automation-recovery-row")).toHaveLength(0);
  render({ ...rule, status: "paused" });
  expect(host.querySelectorAll(".automation-recovery-row")).toHaveLength(0);
});
