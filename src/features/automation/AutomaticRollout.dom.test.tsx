import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRolloutDecision } from "../../generated/AutomationRolloutDecision";
import { t } from "../../i18n";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import { registerCatalog } from "../../i18n/core";
import { DecisionReport } from "./AutomaticRollout";
import { defaultPolicy } from "./rolloutPolicy";

registerCatalog("automationPage", automationPageCatalog);

it("여러 자동 판정 영역을 후보 버전으로 구분하고 관찰 중인 보고서만 갱신을 알린다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  const row = { version: 1, approved: 10, rejected: 0, errors: 0, executed: 10 };
  const decision: AutomationRolloutDecision = {
    candidate: { ...row, version: 2 }, control: row, policy: defaultPolicy, observe_seconds: 30,
    max_errors: 2, max_rejections: 2, elapsed_seconds: 31, reason: "passed", phase: "promoted", at_ms: 1000,
  };
  act(() => root.render(<>
    <DecisionReport decision={decision} />
    <DecisionReport live decision={{ ...decision, candidate: { ...row, version: 3 },
      control: decision.candidate, phase: "observing", reason: "observing", elapsed_seconds: 10 }} />
  </>));
  const reports = [...host.querySelectorAll("section")];
  expect(reports.map(report => report.getAttribute("aria-label"))).toEqual(
    [2, 3].map(version => `${t("automation.auto.title")} · v${version}`),
  );
  expect(reports.map(report => report.querySelector("[aria-live]")?.getAttribute("aria-live"))).toEqual(["off", "polite"]);
});
