import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { AutomationButton } from "./AutomationButton";
import { useAutomationStore } from "./automationStore";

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

function render(rules: AutomationRule[]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useAutomationStore.setState({ rules });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<AutomationButton />));
  return host.querySelector<HTMLButtonElement>(".automation-button")!;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  useAutomationStore.setState({ rules: [], pauseFailures: new Map(), history: [], loaded: false, unsupported: false, error: null });
  useWorkbenchStore.setState({ page: "terminal" });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("실행과 멈춤은 아이콘 하나에 설명으로만 표시하고 클릭하면 관리 화면을 연다", () => {
  const open = render([rule()]);
  const description = () => document.getElementById(open.getAttribute("aria-describedby")!);
  expect(host!.querySelectorAll("button")).toHaveLength(1);
  expect(host!.querySelector(".automation-global-badge")).toBeNull();
  expect(description()?.hidden).toBe(true);
  expect(description()?.textContent).toBe(t("automation.runningCount", { n: 1 }));
  expect(open.title).toContain(description()!.textContent);
  act(() => useAutomationStore.setState({ rules: [rule("r-1", "paused")] }));
  expect(host!.querySelectorAll("button")).toHaveLength(1);
  expect(host!.querySelector(".automation-global-badge")).toBeNull();
  expect(description()?.textContent).toBe(t("automation.pausedCount", { n: 1 }));
  act(() => open.click());
  expect(useWorkbenchStore.getState().page).toBe("automation");
});

it("실행·멈춤이 섞여 있어도 상단에 숫자를 붙이지 않는다", () => {
  const open = render([rule(), rule("r-2", "paused")]);
  expect(host!.querySelector(".automation-global-badge")).toBeNull();
  expect(open.title).toContain(t("automation.runningCount", { n: 1 }));
  expect(open.title).toContain(t("automation.pausedCount", { n: 1 }));
  act(() => useAutomationStore.setState({ rules: [] }));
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
