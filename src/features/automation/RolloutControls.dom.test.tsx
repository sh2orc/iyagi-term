import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import type { AutomationVersions } from "../../generated/AutomationVersions";
import { RolloutStatus } from "./RolloutControls";

registerCatalog("automationPage", automationPageCatalog);

it("배포 롤백 확인에서 Escape로 취소하고 원래 버튼에 초점을 돌려준다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const book = {
    rollout: {
      stable: 1, candidate: 2, phase: "observing", ready: false,
      plan: { sessions: ["session-1"], observe_seconds: 300, max_errors: 1, max_rejections: 1 },
      started_at_ms: 1, changed_at_ms: 1, stop_reason: null,
    },
    history: [], candidate_policy: null, draft: null,
  } as unknown as AutomationVersions;
  const run = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    useI18nStore.setState({ language });
    vi.unstubAllGlobals();
  });
  act(() => root.render(<RolloutStatus book={book} paused={false} labelFor={id => id} busy={false} run={run} />));
  const revert = [...host.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent === t("automation.roll.revert", { n: 1 }))!;
  act(() => revert.click());
  const group = host.querySelector<HTMLElement>('[role="group"][aria-label="' + t("automation.roll.confirmChange") + '"]')!;
  const cancel = [...group.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent === t("automation.roll.cancel"))!;
  expect(document.activeElement).toBe(cancel);

  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => { cancel.dispatchEvent(event); });

  expect(event.defaultPrevented).toBe(true);
  expect(host.querySelector('[aria-label="' + t("automation.roll.confirmChange") + '"]')).toBeNull();
  expect(document.activeElement).toBe(revert);
  expect(run).not.toHaveBeenCalled();
});

// 실제 브라우저에서 Enter keydown을 막으면 단추의 클릭이 생기지 않는다(automation-rollout-confirm-held-enter.spec.ts).
it("배포 확인을 여는 단추와 확인 안의 단추는 누르고 있는 Enter의 반복을 받지 않고, 새로 누른 Enter는 받는다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const book = {
    rollout: {
      stable: 1, candidate: 2, phase: "observing", ready: false,
      plan: { sessions: ["session-1"], observe_seconds: 300, max_errors: 1, max_rejections: 1 },
      started_at_ms: 1, changed_at_ms: 1, stop_reason: null,
    },
    history: [], candidate_policy: null, draft: null,
  } as unknown as AutomationVersions;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  act(() => root.render(<RolloutStatus book={book} paused={false} labelFor={id => id} busy={false} run={vi.fn()} />));
  const stopped = (target: HTMLElement, repeat: boolean) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
    act(() => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  const revert = [...host.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent === t("automation.roll.revert", { n: 1 }))!;
  expect([stopped(revert, true), stopped(revert, false)]).toEqual([true, false]);
  act(() => revert.click());
  const cancel = host.querySelector<HTMLButtonElement>('[role="group"] button[aria-keyshortcuts="Escape"]')!;
  expect([stopped(cancel, true), stopped(cancel, false)]).toEqual([true, false]);
});
