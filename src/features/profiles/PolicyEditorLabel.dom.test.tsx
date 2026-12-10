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
