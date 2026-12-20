import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { VirtualizedRuleList } from "./VirtualizedRuleList";

it.each(["ArrowDown", "ArrowUp"])("스크롤로 초점이 있는 규칙이 사라지면 보이는 규칙에서 %s 탐색을 이어간다", key => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const side = document.body.appendChild(document.createElement("div"));
  side.className = "automation-side";
  Object.defineProperty(side, "clientHeight", { value: 300 });
  side.getBoundingClientRect = () => new DOMRect(0, 0, 300, 300);
  const root = createRoot(side);
  onTestFinished(() => {
    act(() => root.unmount());
    side.remove();
    vi.unstubAllGlobals();
  });
  const rules = Array.from({ length: 100 }, (_, i) => ({ rule_id: String(i) } as AutomationRule));
  act(() => root.render(<>
    <input />
    <VirtualizedRuleList rules={rules} label="규칙" hint="이동" hintId="hint"
      focusRule={id => side.querySelector<HTMLElement>(`[data-rule-status="${id}"]`)?.focus()}
      renderRule={(rule, i) => <li className="automation-rule" aria-posinset={i + 1}>
        <output tabIndex={-1} data-rule-status={rule.rule_id} />
        <button>{rule.rule_id}</button>
      </li>} />
  </>));
  const list = side.querySelector("ul")!;
  const first = list.querySelector("button")!;
  const outside = side.querySelector("input")!;
  const scroll = (offset: number) => {
    list.getBoundingClientRect = () => new DOMRect(0, -offset, 300, 6200);
    act(() => { side.dispatchEvent(new Event("scroll")); });
  };
  first.focus();
  scroll(100);
  expect(document.activeElement).toBe(first);
  scroll(3000);
  expect(first.isConnected).toBe(false);
  expect(document.activeElement === list).toBe(true);
  // 렌더링된 규칙 중 49~52번 상태만 화면에 온전히 들어온다.
  for (const status of list.querySelectorAll<HTMLElement>("[data-rule-status]")) {
    status.getBoundingClientRect = () => new DOMRect(0, Number(status.dataset.ruleStatus) * 62 - 3000, 80, 20);
  }
  act(() => { list.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  expect(document.activeElement?.getAttribute("data-rule-status")).toBe(key === "ArrowDown" ? "49" : "52");
  outside.focus();
  scroll(0);
  expect(document.activeElement).toBe(outside);
});
