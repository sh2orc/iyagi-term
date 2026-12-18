import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { ResultReview } from "./ResultReview";
import {
  click, fakeCandidate, fakeMission, flushAsync, installMockClient,
  renderUi, resetAllMissionState, seedStore, uploadMockText,
} from "./testSupport";

it("경로가 일부 누락된 변경 목록은 전체 개수로 표시하지 않고 재시도로 복원한다", async () => {
  resetAllMissionState();
  const client = installMockClient();
  const mission = fakeMission({ phase: "awaiting_acceptance", state: "running" });
  const text = JSON.stringify({ entries: [
    { path: "a.ts", change: "modified" },
    { path: "b.ts", change: "added" },
  ] });
  const manifest = await uploadMockText(client, text);
  const candidate = fakeCandidate(mission.id, { manifest_ref: manifest });
  mission.candidate_id = candidate.id;
  seedStore({ missions: [mission], candidates: [candidate] });

  const read = client.artifactRead.bind(client);
  let attempts = 0;
  const spy = vi.spyOn(client, "artifactRead").mockImplementation(async params => {
    const page = await read(params);
    if (params.artifact_id !== manifest.id || ++attempts > 1) return page;
    return { ...page, data_b64: btoa(text.replace('"path":"b.ts"', '"xxxx":"b.ts"')) };
  });
  const ui = renderUi(<ResultReview mission={mission} onRefresh={() => undefined} />);
  try {
    await flushAsync();
    const summary = () => ui.container.querySelector('[data-testid="result-diff-summary"]')!;
    const section = summary().closest("section")!;
    expect(summary().getAttribute("role")).toBe("alert");
    const retry = [...section.querySelectorAll("button")].find(b => b.textContent === t("missions.common.retry"));
    click(retry!);
    await flushAsync();
    expect(attempts).toBe(2);
    expect(summary().getAttribute("role")).toBe("status");
    expect([...section.querySelectorAll(".result-review-path")].map(el => el.textContent)).toEqual(["a.ts", "b.ts"]);
  } finally {
    ui.unmount();
    spy.mockRestore();
  }
});
