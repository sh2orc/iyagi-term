import { ControllerContext } from "../../app/controllerContext";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { SessionController } from "../terminal/sessionController";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { AutomationBadge } from "./AutomationBadge";
import { AutomationButton } from "./AutomationButton";
import { useAutomationStore } from "./automationStore";

let root: Root | null = null;
let host: HTMLElement | null = null;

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
  expect(status()).toContain("build · AI 작성 중 · 입력 후 Enter");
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
  expect(status()).toContain("build · AI 작성 중 · 입력 후 Enter");
  expect(review()).toBeNull();
  show({ ...rule, status: "paused", targets: [{ ...rule.targets[0], reason_code: "ai-review-writing" }] });
  expect(status()).toBe("build · 초안 작성 중");
  expect(review()).toBeNull();
  show({ ...rule, status: "paused", targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: "cli-draft" }] });
  expect(status()).toBe("build · 초안 준비됨");
  expect(host.querySelector(".pane-automation.held")).not.toBeNull();
  show({ ...rule, status: "ended" });
  expect(host.querySelector(".pane-automation")).toBeNull();
});
