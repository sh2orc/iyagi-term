/**
 * 설정 숫자 칸(SettingNumber, 스크롤백·글꼴 크기): 값을 친 채 메뉴 명령으로 화면·설정 묶음이 바뀌면
 * 칸이 blur 없이 사라진다. 예전에는 그 값이 버려졌다 — 사라질 때도 친 값을 적용한다.
 * Enter·blur로 이미 확정한 값과 비운 칸은 다시 보내지 않는다.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SettingNumber } from "./controls";

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  return () => {
    host.remove();
    vi.unstubAllGlobals();
  };
});

function render(onChange: (value: number) => void): HTMLInputElement {
  act(() => root.render(<SettingNumber id="n" value={2000} min={500} max={100000} ariaLabel="scrollback" onChange={onChange} />));
  return host.querySelector<HTMLInputElement>("input[type=number]")!;
}

function type(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("친 값이 확정 전에 칸째 사라지면 그 값을 적용한다", () => {
  const onChange = vi.fn();
  const input = render(onChange);
  type(input, "20000");
  expect(onChange).not.toHaveBeenCalled();
  act(() => root.unmount());
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange).toHaveBeenCalledWith(20000);
});

it("손대지 않았거나, Enter로 확정했거나, 비운 칸은 사라질 때 보내지 않는다", () => {
  const untouched = vi.fn();
  render(untouched);
  act(() => root.unmount());
  expect(untouched).not.toHaveBeenCalled();

  root = createRoot(host);
  const onChange = vi.fn();
  const input = render(onChange);
  type(input, "20000");
  act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(onChange).toHaveBeenCalledTimes(1);
  type(input, "");
  act(() => root.unmount());
  expect(onChange).toHaveBeenCalledTimes(1);
});

it("슬라이더로 새 값을 고른 뒤 닫아도 이전 숫자 초안이 다시 적용되지 않는다", () => {
  const onChange = vi.fn();
  function Controlled() {
    const [value, setValue] = useState(2000);
    return <SettingNumber id="n" value={value} min={500} max={100000} ariaLabel="scrollback"
      onChange={(next) => { onChange(next); setValue(next); }} />;
  }
  act(() => root.render(<Controlled />));
  const input = host.querySelector<HTMLInputElement>('input[type="number"]')!;
  const slider = host.querySelector<HTMLInputElement>('input[type="range"]')!;
  type(input, "20000");
  type(slider, "4000");
  expect(input.value).toBe("4000");
  expect(onChange.mock.calls).toEqual([[4000]]);
  act(() => root.unmount());
  expect(onChange.mock.calls).toEqual([[4000]]);
});

it("외부 설정값이 초안을 대체한 뒤 닫아도 오래된 값을 보내지 않는다", () => {
  const onChange = vi.fn();
  const input = render(onChange);
  type(input, "20000");
  act(() => root.render(<SettingNumber id="n" value={4000} min={500} max={100000} ariaLabel="scrollback" onChange={onChange} />));
  expect(input.value).toBe("4000");
  act(() => root.unmount());
  expect(onChange).not.toHaveBeenCalled();
});
