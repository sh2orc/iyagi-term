import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AutomationQuality } from "../../generated/AutomationQuality";
import type { AutomationQualityPage } from "../../generated/AutomationQualityPage";
import { t } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import { QualityPanel } from "./QualityPanel";

registerCatalog("automationPage", automationPageCatalog);

const row = (n: number): AutomationQuality => ({
  rule_id: `rule-${n}`, name: `규칙 ${n}`, proposed: 1, approved: 1, rejected: 0, sent: 1, failed: 0, delivered: 1,
  unresolved: 0, duplicates: 0, suppressed: 0, false_positives: 0, wrong_context: 0, already_done: 0,
  duplicate_reports: 0, unsafe_reports: 0, approval_rate: 100, rejection_rate: 0, failure_rate: 0,
  false_positive_rate: 0, score: 100,
});
const rows = Array.from({ length: 20 }, (_, i) => row(i + 1));

it("새 기록으로 순위를 다시 읽는 동안 보던 목록과 그 안의 초점을 남기고 페이지 이동만 막는다", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let arrive!: (page: AutomationQualityPage) => void;
  const automationQuality = vi.fn<(offset?: number, revision?: string) => Promise<AutomationQualityPage>>()
    .mockResolvedValueOnce({ rows, total: 21, revision: "1", pending_save: false })
    .mockImplementationOnce(() => new Promise(resolve => { arrive = resolve; }));
  const client = { automationQuality };
  const panel = (revision: string) =>
    <QualityPanel client={client} revision={revision} showHistory={() => {}} goToForm={() => {}} />;
  const next = () => host.querySelector<HTMLButtonElement>("nav button:last-child")!;
  try {
    await act(async () => root.render(panel("1")));
    await act(async () => host.querySelector("summary")!.click());
    const status = host.querySelector('[role="status"]')!;
    expect(status.textContent).toBe(t("automation.quality.range", { total: 21, start: 1, end: 20 }));
    const button = host.querySelector<HTMLButtonElement>(".automation-quality-row:nth-child(8) button")!;
    button.focus();

    // 다른 규칙이 실행돼 기록이 한 건 늘었고, 다시 읽은 순위는 아직 오지 않았다.
    await act(async () => root.render(panel("2")));
    expect(automationQuality).toHaveBeenCalledTimes(2);
    expect(host.querySelectorAll(".automation-quality-row")).toHaveLength(20);
    expect(document.activeElement).toBe(button);
    expect(status.textContent).toBe(t("automation.quality.range", { total: 21, start: 1, end: 20 }));
    // 표시한 순위의 버전은 이미 지났다. 그 버전으로 다음 페이지를 청하면 데몬이 거절한다.
    expect(next().getAttribute("aria-disabled")).toBe("true");
    await act(async () => next().click());
    expect(automationQuality).toHaveBeenCalledTimes(2);

    await act(async () => arrive({ rows: [...rows.slice(0, 19), { ...row(20), name: "바뀐 규칙" }], total: 22, revision: "2", pending_save: false }));
    expect(host.querySelector(".automation-quality-row:nth-child(20) strong")!.textContent).toContain("바뀐 규칙");
    expect(status.textContent).toBe(t("automation.quality.range", { total: 22, start: 1, end: 20 }));
    expect(document.activeElement).toBe(button);
    expect(next().getAttribute("aria-disabled")).toBe("false");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
