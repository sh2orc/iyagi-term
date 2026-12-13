import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { useI18nStore } from "../../i18n";
import { AutomationRecovery } from "./AutomationRecovery";

it("실패·자동 대기와 취소·초안을 구별하고 현재 대상의 복구 위치만 연다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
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
      live={new Set(["zsh"])} onOpen={open} onLocate={locate} />));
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
  act(() => { retry.click(); view.click(); fix.click(); });
  expect(locate.mock.calls).toEqual([["build", "zsh", true], ["build", "sh", true]]);
  expect(open.mock.calls).toEqual([["zsh"]]);
  render([waiting], "paused");
  expect(host.textContent).toBe("");
  render([{ ...waiting, reason_code: "ai-cancelled" }], "paused");
  expect(live.textContent).toBe("");
  expect(host.textContent).toContain("취소됨");
  expect(host.textContent).not.toContain("재시도");
  render([{ ...waiting, phase: "paused", reason_code: "cli-draft", draft_stale: true }], "paused");
  expect(host.textContent).toContain("이전 초안을 검토");
  expect(host.textContent).not.toMatch(/private|Enter/);
  render([waiting], "ended");
  expect(host.textContent).toBe("");
});
