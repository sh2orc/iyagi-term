import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { useI18nStore } from "../../i18n";
import { AutomationDelivery, deliveryLabel } from "./AutomationDelivery";

const target = (id: string, fires: number, submitted?: boolean): AutomationTargetState => ({
  session_id: id, phase: "watching", fires, last_fired_at_ms: fires * 1000, last_pty_submitted: submitted,
});

it("설정이나 횟수만으로는 Enter 전송을 단정하지 않는다", () => {
  expect(deliveryLabel(target("a", 1), "ko")).toBeNull();
  expect(deliveryLabel({ ...target("a", 1, true), in_flight: true }, "ko")).toBeNull();
  expect(deliveryLabel({ ...target("a", 1, true), reason_code: "cli-draft" }, "ko")).toBeNull();
  expect(deliveryLabel(target("a", 1, false), "en")).toContain("Enter not sent");
  expect(deliveryLabel(target("a", 1, true), "en")).toContain("Enter sent");
});

it("전송 횟수가 그대로인 초안 적용도 새 PTY 결과로 알린다", () => {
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
  const render = (current: AutomationTargetState) => {
    const rule: AutomationRuleSnapshot = {
      rule_id: "run", rule_revision: "1", status: "active", created_at_ms: 1, updated_at_ms: 1, targets: [current],
      spec: { name: "build", target: { kind: "all" }, writer: { goal: "private" }, trigger: { kind: "idle", quiet_ms: 300000 },
        text: "", submit: true, pause_on_user_input: true },
    };
    act(() => root.render(<AutomationDelivery rules={[rule]} labelFor={id => id}
      live={new Set(["zsh"])} onOpen={vi.fn()} headingRef={{ current: null }} />));
  };

  render(target("zsh", 1));
  expect(host.querySelector(".automation-delivery-row")).toBeNull();
  render(target("zsh", 1, false));
  expect(host.querySelector(".automation-delivery-row")?.textContent).toContain("Enter 미전송");
  expect(host.querySelector(".automation-delivery-row")?.textContent).toContain("제출 전 입력줄을 확인하세요.");
});

it("새 PTY 결과만 대상별로 알리고 닫은 결과와 교체된 규칙을 재생하지 않는다", () => {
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
  const open = vi.fn();
  function render(targets: AutomationTargetState[], revision = "1") {
    const rule: AutomationRuleSnapshot = {
      rule_id: "run", rule_revision: revision, status: "active", created_at_ms: 1, updated_at_ms: 1, targets,
      spec: { name: "build", target: { kind: "all" }, writer: { goal: "private" }, trigger: { kind: "idle", quiet_ms: 300000 },
        text: "", submit: true, pause_on_user_input: true },
    };
    act(() => root.render(<AutomationDelivery rules={[rule]} labelFor={id => id}
      live={new Set(["zsh"])} onOpen={open} headingRef={{ current: heading }} />));
  }
  render([target("zsh", 1, true), target("sh", 0)]);
  const live = host.querySelector('[aria-live="polite"]')!;
  expect(live.textContent).toBe("");
  const results = [target("sh", 1, true), target("zsh", 2, false)];
  render(results);
  expect(live.textContent).toContain("Enter 미전송");
  expect(live.textContent).toContain("Enter 전송됨");
  expect(live.textContent).not.toContain("private");
  const [view, close] = host.querySelectorAll("button");
  const description = () => document.getElementById(view.getAttribute("aria-describedby")!)!.textContent;
  expect(description()).toContain("Enter 미전송");
  expect(description()).toContain("제출 전 입력줄을 확인하세요.");
  expect(description()).not.toContain("Enter 전송됨");
  const observer = new MutationObserver(() => {});
  observer.observe(live, { subtree: true, childList: true, characterData: true, attributes: true });
  render(results.map(item => ({ ...item })));
  expect(observer.takeRecords()).toHaveLength(0);
  // 폴링에서 대상 순서만 바뀌어도 additions 영역에 기존 결과가 다시 삽입되면 안 된다.
  render([...results].reverse());
  const changes = observer.takeRecords();
  expect(changes.flatMap(change => [...change.addedNodes])).toHaveLength(0);
  expect(changes).toHaveLength(0);
  render([target("bash", 0), ...results]);
  render([target("bash", 1, true), ...[...results].reverse()]);
  const additions = observer.takeRecords().flatMap(change => [...change.addedNodes]);
  observer.disconnect();
  expect(additions).toHaveLength(1);
  expect(additions[0].textContent).toContain("build · bash");
  expect(description()).toContain("Enter 미전송");
  act(() => view.click());
  expect(open).toHaveBeenCalledWith("zsh");
  act(() => close.click());
  expect(document.activeElement).toBe(heading);
  render([...results].reverse());
  expect(live.textContent).toBe("");
  render([target("sh", 2, true)]);
  expect(live.textContent).toContain("Enter 전송됨");
  render([target("sh", 3, true)], "2");
  expect(live.textContent).toBe("");
  render([target("zsh", 0)], "2");
  render([target("zsh", 1, true)], "2");
  const next = live.querySelector("button")!;
  const result = document.getElementById(next.getAttribute("aria-describedby")!)!;
  expect(result.textContent).toContain("Enter 전송됨");
  expect(result.textContent).toContain("터미널에서 결과를 확인하세요.");
  next.focus();
  expect(document.activeElement).toBe(next);
  render([], "2");
  expect(next.isConnected).toBe(false);
  expect(document.activeElement).toBe(heading);
  expect(open).toHaveBeenCalledTimes(1);
});
