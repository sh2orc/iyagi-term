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
