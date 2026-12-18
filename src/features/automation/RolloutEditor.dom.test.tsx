import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import { registerCatalog } from "../../i18n/core";
import { RolloutEditor } from "./RolloutControls";

registerCatalog("automationPage", automationPageCatalog);

it("관찰 시간을 바꿀 때 대상 40행을 다시 만들지 않고 선택 시 최신 시간을 유지한다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const targets = Array.from({ length: 40 }, (_, i) => `session-${i}`);
  const filter = vi.spyOn(targets, "filter");
  const sort = vi.spyOn(targets, "sort");
  const labelFor = vi.fn((id: string) => id);
  const start = vi.fn();
  act(() => root.render(<RolloutEditor targets={targets} labelFor={labelFor} busy={false} start={start} />));
  const boxes = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect(boxes).toHaveLength(42); // 대상 40개와 자동 승격, 확인
  expect(labelFor).toHaveBeenCalledTimes(40);
  labelFor.mockClear();
  const seconds = host.querySelector<HTMLInputElement>('input[max="86400"]')!;
  for (const value of ["6", "60", "600"]) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(seconds, value);
      seconds.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  expect(filter).not.toHaveBeenCalled();
  expect(sort).not.toHaveBeenCalled();
  expect(labelFor).not.toHaveBeenCalled();
  act(() => boxes[0].click());
  expect(boxes[0].checked).toBe(true);
  act(() => boxes[41].click());
  act(() => host.querySelector("button")!.click());
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ sessions: [targets[0]], observe_seconds: 600 }));
});

it("자동 승격을 껐다 켜면 편집한 기준을 복원하고 다시 확인한 뒤에만 적용한다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  const start = vi.fn();
  act(() => root.render(<RolloutEditor targets={["a", "b"]} labelFor={id => id} busy={false} start={start} />));
  const [target, , auto, confirm] = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  const submit = host.querySelector("button")!;
  const samples = () => host.querySelector<HTMLInputElement>('fieldset fieldset input[max="1000"]')!;
  act(() => target.click());
  act(() => auto.click());
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(samples(), "50");
    samples().dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(samples().value).toBe("50");
  act(() => confirm.click());
  expect(submit.disabled).toBe(false);
  act(() => auto.click());
  expect(confirm.checked).toBe(false);
  expect(samples()).toBeNull();
  act(() => auto.click());
  expect(samples().value).toBe("50");
  expect(submit.disabled).toBe(true);
  act(() => confirm.click());
  act(() => submit.click());
  expect(start.mock.calls[0][0].auto.min_samples).toBe(50);
  act(() => auto.click());
  act(() => confirm.click());
  act(() => submit.click());
  expect(start.mock.calls[1][0].auto).toBeUndefined();
});
