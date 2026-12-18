import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { VirtualizedRuleList } from "./VirtualizedRuleList";

it("스크롤로 초점이 있는 규칙이 사라질 때만 목록으로 초점을 옮긴다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const side = document.body.appendChild(document.createElement("div"));
  side.className = "automation-side";
  Object.defineProperty(side, "clientHeight", { value: 300 });
  const root = createRoot(side);
  onTestFinished(() => {
    act(() => root.unmount());
    side.remove();
    vi.unstubAllGlobals();
  });
  const rules = Array.from({ length: 100 }, (_, i) => ({ rule_id: String(i) } as AutomationRule));
  act(() => root.render(<>
    <input />
    <VirtualizedRuleList rules={rules} focusRule={vi.fn()} label="규칙" hint="이동" hintId="hint"
      renderRule={(rule, i) => <li className="automation-rule" aria-posinset={i + 1}>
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
  outside.focus();
  scroll(0);
  expect(document.activeElement).toBe(outside);
});
