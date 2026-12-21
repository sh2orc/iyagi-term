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
  // 하한은 0보다 크다(데몬은 0을 거절한다) — Linux cgroup이 적용하는 최소 할당량 0.01코어.
  expect(min).toBe(0.01);
});

it.each([
  [null, "ArrowUp", 0.01],
  [null, "ArrowDown", 0.01],
  [0.3, "ArrowUp", 0.31],
  [0.3, "ArrowDown", 0.29],
  // 바닥·끝을 넘지 않고, 눈금에 없는 값(0.125)에서는 보이는 자리(0.13)에서 출발한다.
  [0.01, "ArrowDown", 0.01],
  [0.125, "ArrowUp", 0.14],
  [0.125, "ArrowDown", 0.12],
  [2 ** 34 - 1, "ArrowUp", 2 ** 34 - 1],
  [2 ** 34 - 1, "ArrowDown", 17179869182.99],
  [2 ** 34, "ArrowUp", 2 ** 34 - 1],
] as const)("메모리 상한 화살표 키: %s GiB에서 %s → %s", async (memoryMaxGiB, key, expected) => {
  await act(async () => root.render(
    <PolicyEditor draft={{ ...defaultPolicyDraft(), memoryMaxGiB }} onChange={onChange} capabilities={null} idPrefix="test" />,
  ));
  const memory = host.querySelector<HTMLInputElement>(".caps-editor label:nth-of-type(1) input")!;
  // 눈금은 없다 — 어떤 값이든 입력할 수 있다. 그래서 브라우저 기본 동작은 1 GiB씩이고, 그것을 막고 0.01씩 움직인다.
  expect(memory.step).toBe("any");
  let allowed = true;
  await act(async () => {
    allowed = memory.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  expect(allowed, "브라우저 기본 동작(1 GiB)은 막는다").toBe(false);
  expect(onChange).toHaveBeenLastCalledWith({ memoryMaxGiB: expected });
});

it("메모리 상한의 다른 키는 그대로 둔다", async () => {
  const memory = host.querySelector<HTMLInputElement>(".caps-editor label:nth-of-type(1) input")!;
  let allowed = true;
  await act(async () => {
    allowed = memory.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
  });
  expect(allowed).toBe(true);
  expect(onChange).not.toHaveBeenCalled();
});

// 마우스·터치용 증감 단추. 칸의 네이티브 ▲▼은 눈금(step="any")대로 1 GiB씩 움직여 profiles.css가 가린다.
it.each([
  ["−", null, 0.01],
  ["+", null, 0.01],
  ["−", 0.3, 0.29],
  ["+", 0.3, 0.31],
  ["−", 0.01, 0.01],
  ["+", 2 ** 34 - 1, 2 ** 34 - 1],
  ["−", 0.125, 0.12],
] as const)("메모리 상한 %s 단추: %s GiB에서 누르면 %s", async (button, memoryMaxGiB, expected) => {
  await act(async () => root.render(
    <PolicyEditor draft={{ ...defaultPolicyDraft(), memoryMaxGiB }} onChange={onChange} capabilities={null} idPrefix="test" />,
  ));
  const steppers = host.querySelectorAll(".caps-editor .stepper");
  expect(steppers, "단추는 메모리 상한 칸에만 있다").toHaveLength(1);
  const target = [...steppers[0].querySelectorAll("button")].find((node) => node.textContent?.trim() === button)!;
  expect(target.getAttribute("aria-label")).toBe(`메모리 상한 ${button}`);
  await act(async () => target.click());
  expect(onChange).toHaveBeenLastCalledWith({ memoryMaxGiB: expected });
});

it("메모리 상한 라벨 글자를 눌러도 값이 바뀌지 않는다 — 라벨의 대상은 입력 칸이다", async () => {
  const label = host.querySelector<HTMLLabelElement>(".caps-editor label")!;
  const input = label.querySelector<HTMLInputElement>("input")!;
  expect(label.control).toBe(input);
  // 라벨 안에 단추가 들어와도 입력 칸의 이름은 그대로다.
  expect(input.getAttribute("aria-label")).toBe("메모리 상한 (GiB, 비움 = 미설정)");
  await act(async () => label.click());
  expect(onChange).not.toHaveBeenCalled();
});
