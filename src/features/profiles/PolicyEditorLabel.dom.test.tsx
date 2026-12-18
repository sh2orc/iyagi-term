/**
 * 자원 정책 편집기: "메모리 예약" 라벨 글자를 눌러도 값이 바뀌지 않는다.
 * 라벨이 감싼 첫 버튼("−")이 라벨의 대상이 되어, 글자나 설명 줄을 누를 때마다 예약이 0.25 GiB씩 줄었다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { PolicyEditor } from "./PolicyEditor";
import { defaultPolicyDraft } from "./policyDraft";

let host: HTMLDivElement;
let root: Root;
const onChange = vi.fn();

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  onChange.mockClear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(
    <PolicyEditor draft={defaultPolicyDraft()} onChange={onChange} capabilities={null} idPrefix="test" />,
  ));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("자원 정책 라디오는 선택 전에도 각 적용 방식의 설명을 제공한다", () => {
  const hints = {
    observe: "상한을 적용하지 않고 자원 사용을 관측합니다.",
    prefer: "적용 가능한 상한만 적용하고 누락 기능을 표시합니다.",
    require: "요청한 상한을 적용하지 못하면 실행하지 않습니다.",
  };
  for (const [value, hint] of Object.entries(hints)) {
    const radio = host.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!;
    const description = document.getElementById(radio.getAttribute("aria-describedby") ?? "");
    expect(description?.textContent).toBe(hint);
    expect(description?.hidden).toBe(!radio.checked);
    expect(radio.closest("label")!.querySelector(".enforcement-hint")?.getAttribute("aria-hidden")).toBe("true");
  }
});

it("예약 라벨은 숫자 입력 칸을 가리키고, 라벨을 눌러도 값을 바꾸지 않는다", async () => {
  const label = host.querySelector<HTMLLabelElement>(".policy-numbers label")!;
  const input = host.querySelector<HTMLInputElement>('input[aria-label="메모리 예약 GiB"]')!;
  expect(label.control).toBe(input);
  await act(async () => label.click());
  await act(async () => label.querySelector<HTMLElement>(".muted")!.click());
  expect(onChange).not.toHaveBeenCalled();
  // 단추는 그대로 한 칸씩 움직인다.
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="예약 감소"]')!.click());
  expect(onChange).toHaveBeenLastCalledWith({ reservationGiB: defaultPolicyDraft().reservationGiB - 0.25 });
});

it("CPU 상한은 2코어·1.5코어 같은 값을 브라우저 검증이 막지 않는다(단계가 min 0.1부터 0.5씩이었다)", () => {
  const cpu = host.querySelector<HTMLInputElement>(".caps-editor label:nth-of-type(2) input")!;
  expect(cpu.closest("label")!.textContent).toContain("CPU");
  // HTML 규칙을 직접 적용한다(단계는 min부터 센다) — jsdom의 stepMismatch는 WebKit·Chromium과 달리 2를 통과시킨다.
  const min = Number(cpu.min);
  const allowed = (value: number): boolean => {
    if (cpu.step === "any") return true;
    const steps = (value - min) / Number(cpu.step);
    return Math.abs(steps - Math.round(steps)) < 1e-9;
  };
  expect(["1", "1.5", "2", "4", "0.25"].filter((value) => !allowed(Number(value)))).toEqual([]);
  // 하한은 그대로다(데몬은 0을 거절한다).
  expect(min).toBe(0.1);
});
