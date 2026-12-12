import { expect, it } from "vitest";
import { t } from "../../i18n";
import { ResultReview } from "./ResultReview";
import { fakeCandidate, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

it("labels the requirements table, its columns, and each status glyph", async () => {
  resetAllMissionState();
  installMockClient();
  const mission = fakeMission({ phase: "awaiting_acceptance" });
  const candidate = fakeCandidate(mission.id);
  mission.candidate_id = candidate.id;
  seedStore({ missions: [mission], candidates: [candidate] });
  const ui = renderUi(<ResultReview mission={mission} onRefresh={() => {}} />);
  try {
    await flushAsync();
    const table = ui.container.querySelector<HTMLTableElement>('[data-testid="req-table"]')!;
    expect(table.querySelector("caption")?.textContent).toBe(t("missions.result.requirements"));
    expect([...table.querySelectorAll('thead th[scope="col"]')].map((cell) => cell.textContent)).toEqual([
      t("missions.result.requirementsStatusColumn"),
      t("missions.result.requirementsTextColumn"),
      t("missions.result.requirementsVerificationColumn"),
    ]);
    const row = table.querySelector<HTMLElement>('[data-testid="req-row"]')!;
    const status = row.dataset.status;
    expect(status).toBe("missing");
    expect(row.querySelector('[data-testid="req-status"] [role="img"]')?.getAttribute("aria-label"))
      .toBe(t(`missions.result.commandStatus.${status}`));
    expect(row.textContent).toContain(mission.requirements[0].text);
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});
